// The device side of a sync, on top of Obsidian's vault API (desktop and iOS).
import { normalizePath, TFile, type App } from "obsidian";
import type { LogFiles } from "./sync-log.ts";
import type { BaseRecord, BaseStore, LocalFile, LocalFs } from "./types.ts";

/** Paths that never sync: dot folders and files (.obsidian, .trash) and Remotely Save's own files. */
export const isHidden = (path: string) =>
  path.split("/").some((p) => p.startsWith(".")) || path.startsWith("_remotely-save-metadata-on-remote.");

const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const toBuffer = (d: Uint8Array) => d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer;

/**
 * `d` as a string that writes back as exactly these bytes, or null. Also null
 * with a byte order mark or a carriage return, in case the vault's text calls
 * treat those specially.
 */
function plainText(d: Uint8Array): string | null {
  try {
    const t = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(d);
    return /[\uFEFF\r]/.test(t) ? null : t;
  } catch {
    return null;
  }
}

const stat = (f: TFile): LocalFile => ({ path: f.path, mtime: f.stat.mtime, size: f.stat.size });

export class ObsidianFs implements LocalFs {
  private app: App;
  constructor(app: App) {
    this.app = app;
  }

  async list(): Promise<LocalFile[]> {
    return this.app.vault.getFiles().filter((f) => !isHidden(f.path)).map(stat);
  }

  async stat(path: string) {
    const f = this.app.vault.getFileByPath(path);
    return f ? stat(f) : null;
  }

  async read(path: string) {
    const f = this.app.vault.getFileByPath(path);
    if (!f) throw new Error(`${path} is gone from this device`);
    return new Uint8Array(await this.app.vault.readBinary(f));
  }

  private async ensureFolder(path: string) {
    const dir = path.split("/").slice(0, -1).join("/");
    if (!dir || this.app.vault.getAbstractFileByPath(dir)) return;
    await this.app.vault.createFolder(dir).catch(() => {
      // created meanwhile by another write
    });
  }

  async writeIfUnchanged(path: string, data: Uint8Array, expected: Uint8Array | null) {
    path = normalizePath(path);
    const f = this.app.vault.getFileByPath(path);
    if (expected === null) {
      if (f || (await this.app.vault.adapter.exists(path))) return false;
      await this.ensureFolder(path);
      await this.app.vault.createBinary(path, toBuffer(data));
      return true;
    }
    if (!f) return false;
    // Re-read right before writing: the editor may have saved since the sync read it.
    const current = new Uint8Array(await this.app.vault.readBinary(f));
    if (!eq(current, expected)) return false;
    const before = plainText(expected);
    const after = plainText(data);
    if (before !== null && after !== null) {
      // Obsidian runs process() as one step, so a save can't land between this check and the write.
      let unchanged = false;
      await this.app.vault.process(f, (now) => {
        unchanged = now === before;
        return unchanged ? after : now;
      });
      return unchanged;
    }
    // There is no such call for binary files: a save in the instant after the read above would be lost.
    await this.app.vault.modifyBinary(f, toBuffer(data));
    return true;
  }

  async rename(from: string, to: string) {
    const f = this.app.vault.getFileByPath(from);
    to = normalizePath(to);
    if (!f || this.app.vault.getAbstractFileByPath(to) || (await this.app.vault.adapter.exists(to))) return false;
    await this.ensureFolder(to);
    // Updates links to the file when "Automatically update internal links" is on.
    await this.app.fileManager.renameFile(f, to);
    return true;
  }

  async moveIfUnchanged(from: string, to: string, expected: Uint8Array) {
    const { vault } = this.app;
    const f = vault.getFileByPath(from);
    if (!f || to !== normalizePath(to)) return false;
    const dir = (p: string) => p.slice(0, p.lastIndexOf("/") + 1);
    // On a Mac or iPhone "note.md" and "Note.md" are the same file, so a change
    // of case alone finds itself at the new path: ask for that exact name.
    const caseOnly = from.toLowerCase() === to.toLowerCase() && dir(from) === dir(to);
    if (vault.getAbstractFileByPath(to) || (await vault.adapter.exists(to, caseOnly))) return false;
    const current = new Uint8Array(await vault.readBinary(f));
    if (!eq(current, expected)) return false;
    await this.ensureFolder(to);
    // Not fileManager.renameFile, which would rewrite links in other notes a second time.
    await vault.rename(f, to);
    return true;
  }

  async deleteIfUnchanged(path: string, expected: Uint8Array) {
    const f = this.app.vault.getFileByPath(path);
    if (!f) return true;
    const current = new Uint8Array(await this.app.vault.readBinary(f));
    if (!eq(current, expected)) return false;
    // Follows the user's "Deleted files" setting (system trash or .trash).
    await this.app.fileManager.trashFile(f);
    return true;
  }
}

/**
 * Base records and base texts, kept in the plugin's folder under the config
 * folder (never synced): state/index.json and state/base/<sha256 of path>.
 */
export class AdapterStore implements BaseStore {
  private app: App;
  private dir: string;
  constructor(app: App, pluginDir: string) {
    this.app = app;
    this.dir = normalizePath(`${pluginDir}/state`);
  }

  private async key(path: string) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(path));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  private async mkdirs() {
    const a = this.app.vault.adapter;
    for (const d of [this.dir, `${this.dir}/base`]) if (!(await a.exists(d))) await a.mkdir(d);
  }

  async load(): Promise<Record<string, BaseRecord>> {
    const file = `${this.dir}/index.json`;
    if (!(await this.app.vault.adapter.exists(file))) return {};
    return JSON.parse(await this.app.vault.adapter.read(file)).files ?? {};
  }

  async save(records: Record<string, BaseRecord>) {
    await this.mkdirs();
    // Written to a temp file first, so a crash never leaves half an index.
    const tmp = `${this.dir}/index.json.tmp`;
    await this.app.vault.adapter.write(tmp, JSON.stringify({ version: 1, files: records }));
    const file = `${this.dir}/index.json`;
    if (await this.app.vault.adapter.exists(file)) await this.app.vault.adapter.remove(file);
    await this.app.vault.adapter.rename(tmp, file);
  }

  async getText(path: string) {
    const file = `${this.dir}/base/${await this.key(path)}`;
    return (await this.app.vault.adapter.exists(file)) ? this.app.vault.adapter.read(file) : null;
  }

  async putText(path: string, text: string) {
    await this.mkdirs();
    await this.app.vault.adapter.write(`${this.dir}/base/${await this.key(path)}`, text);
  }

  async removeText(path: string) {
    const file = `${this.dir}/base/${await this.key(path)}`;
    if (await this.app.vault.adapter.exists(file)) await this.app.vault.adapter.remove(file);
  }

  /** Forget every base: the next run adopts or merges every file again. */
  async reset() {
    if (await this.app.vault.adapter.exists(this.dir)) await this.app.vault.adapter.rmdir(this.dir, true);
  }
}

/** The sync log's files, on Obsidian's adapter (works on iOS too). */
export class AdapterLogFiles implements LogFiles {
  private app: App;
  constructor(app: App) {
    this.app = app;
  }
  exists(path: string) {
    return this.app.vault.adapter.exists(normalizePath(path));
  }
  async size(path: string) {
    return (await this.app.vault.adapter.stat(normalizePath(path)))?.size ?? null;
  }
  read(path: string) {
    return this.app.vault.adapter.read(normalizePath(path));
  }
  async append(path: string, text: string) {
    const a = this.app.vault.adapter;
    path = normalizePath(path);
    const dir = path.split("/").slice(0, -1).join("/");
    if (dir && !(await a.exists(dir))) await a.mkdir(dir);
    if (await a.exists(path)) await a.append(path, text);
    else await a.write(path, text);
  }
  remove(path: string) {
    return this.app.vault.adapter.remove(normalizePath(path));
  }
  rename(from: string, to: string) {
    return this.app.vault.adapter.rename(normalizePath(from), normalizePath(to));
  }
}
