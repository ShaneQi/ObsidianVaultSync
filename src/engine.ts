// One sync run: compare every file on the device and on the server with the
// version both last agreed on (the base), then upload, download, delete or
// merge. Merging happens here on the device; the server only accepts writes
// whose If-Match etag still holds, so a change made meanwhile anywhere else is
// never overwritten: the run fetches it and merges again.
//
//   device vs base | server vs base | action
//   unchanged      | unchanged      | nothing
//   changed / new  | unchanged/none | upload
//   unchanged      | changed / new  | download
//   changed / new  | changed / new  | merge (text) or keep both (other files)
//   deleted        | unchanged      | delete on the server
//   unchanged      | deleted        | move to the trash on the device
//   deleted        | changed        | download (an edit wins over a delete)
//   changed        | deleted        | upload again
//
// Moves come first. A move shows up as a path that is gone and a new path with
// the same contents, so before the table above runs, such pairs are moved on
// the other side (Remote.move, LocalFs.moveIfUnchanged) and nothing is
// transferred. A pair that can't be moved (edited as well, name taken, a server
// without the move call) goes through the table like any other files: an
// upload and a delete, or a download and a delete.
//
// The user can edit a file at any moment of a run. So each file is looked at
// again when its turn comes, a file the run is about to replace or delete is
// compared with the base by its contents and not by its time and size, and what
// was compared is what LocalFs then requires the file to still hold. An edit
// that lands later than that leaves the file to the next run.
import SparkMD5 from "spark-md5";
import { merge2, merge3 } from "./merge.ts";
import { pairMoves, type Move } from "./moves.ts";
import { isUnsafePath, safePath } from "./names.ts";
import type { BaseRecord, BaseStore, LocalFile, LocalFs, Remote, RemoteEntry } from "./types.ts";

export const MAX_MERGE_BYTES = 1_000_000;
const MERGEABLE = /\.(md|txt)$/i;
const MAX_ATTEMPTS = 4;

export interface SyncOptions {
  /** Names this device in conflict markers and conflict copies. */
  deviceName: string;
  now?: () => Date;
}

export interface SyncReport {
  uploaded: string[];
  downloaded: string[];
  merged: string[];
  deletedLocal: string[];
  deletedRemote: string[];
  /** Moved on this device because they were moved elsewhere (nothing downloaded). */
  movedLocal: Move[];
  /** Moved on the server because they were moved on this device (nothing uploaded). */
  movedRemote: Move[];
  adopted: number;
  /** Device files renamed because some device could not create their old name. */
  renamed: { from: string; to: string }[];
  /** Server files whose names this device cannot create: rename them on the server. */
  badNames: string[];
  /** Notes with conflict markers, and files kept as conflict copies. */
  conflicts: { path: string; copy?: string; count?: number }[];
  /** Left for the next run, for example because the file was being edited. */
  skipped: { path: string; reason: string }[];
  errors: { path: string; message: string }[];
}

/** Thrown before anything changes when a run would delete most of the vault. */
export class SafetyError extends Error {}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export async function sha256(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const md5 = (data: Uint8Array): string =>
  SparkMD5.ArrayBuffer.hash(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);

const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

function text(data: Uint8Array): string | null {
  try {
    return decoder.decode(data);
  } catch {
    return null;
  }
}

const mergeable = (path: string, ...datas: Uint8Array[]) => MERGEABLE.test(path) && datas.every((d) => d.length <= MAX_MERGE_BYTES);

/** "Folder/Note (conflict 2026-12-14 iPhone).md" */
export function conflictName(path: string, device: string, date: Date, n = 1): string {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const file = path.slice(slash + 1);
  const dot = file.lastIndexOf(".");
  const stem = dot > 0 ? file.slice(0, dot) : file;
  const ext = dot > 0 ? file.slice(dot) : "";
  const day = date.toISOString().slice(0, 10);
  return `${dir}${stem} (conflict ${day} ${device}${n > 1 ? ` ${n}` : ""})${ext}`;
}

/** `path`, or "name 2.ext", "name 3.ext"… if a file already has it. */
function freeName(path: string, taken: Set<string>): string {
  if (!taken.has(path)) return path;
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  const [stem, ext] = dot > slash + 1 ? [path.slice(0, dot), path.slice(dot)] : [path, ""];
  for (let n = 2; ; n++) if (!taken.has(`${stem} ${n}${ext}`)) return `${stem} ${n}${ext}`;
}

type LocalState = "none" | "new" | "same" | "changed" | "deleted";
type RemoteState = "none" | "new" | "same" | "changed" | "deleted";

export class SyncEngine {
  private base: Record<string, BaseRecord> = {};
  private report!: SyncReport;
  private now: () => Date;
  private local: LocalFs;
  private remote: Remote;
  private store: BaseStore;
  private opts: SyncOptions;

  constructor(local: LocalFs, remote: Remote, store: BaseStore, opts: SyncOptions) {
    this.local = local;
    this.remote = remote;
    this.store = store;
    this.opts = opts;
    this.now = opts.now ?? (() => new Date());
  }

  async run({ force = false } = {}): Promise<SyncReport> {
    this.report = { uploaded: [], downloaded: [], merged: [], deletedLocal: [], deletedRemote: [], movedLocal: [], movedRemote: [], adopted: 0, renamed: [], badNames: [], conflicts: [], skipped: [], errors: [] };
    const [remoteList, firstList, base] = await Promise.all([this.remote.manifest(), this.local.list(), this.store.load()]);
    const localList = (await this.renameUnsafe(firstList, remoteList)) ? await this.local.list() : firstList;
    this.base = base;
    const remote = new Map(remoteList.map((r) => [r.path, r]));
    const local = new Map(localList.map((l) => [l.path, l]));

    const sent = await this.findDeviceMoves(local, remote);
    const received = this.findServerMoves(local, remote);

    const known = Object.keys(base);
    if (!force && known.length >= 10) {
      // A moved file isn't missing: its contents are still there, at the new path.
      const movedHere = new Set(sent.map((m) => m.from));
      const movedThere = new Set(received.map((m) => m.from));
      const goneRemote = known.filter((p) => !remote.has(p) && !movedThere.has(p)).length;
      const goneLocal = known.filter((p) => !local.has(p) && !movedHere.has(p)).length;
      if (goneRemote > known.length / 2) {
        throw new SafetyError(`The server is missing ${goneRemote} of ${known.length} synced files, so nothing was changed. If you deleted them on purpose, run "Sync now (allow mass deletion)".`);
      }
      if (goneLocal > known.length / 2) {
        throw new SafetyError(`This device is missing ${goneLocal} of ${known.length} synced files, so nothing was changed. If you deleted them on purpose, run "Sync now (allow mass deletion)".`);
      }
    }

    await this.sendMoves(sent, local, remote);
    await this.receiveMoves(received, local, remote);

    const paths = [...new Set([...remote.keys(), ...local.keys(), ...Object.keys(this.base)])].sort();
    let unsaved = 0;
    for (const path of paths) {
      const before = this.base[path];
      try {
        await this.syncPath(path, local.get(path) ?? null, remote.get(path) ?? null);
      } catch (e) {
        this.report.errors.push({ path, message: e instanceof Error ? e.message : String(e) });
      }
      if (this.base[path] !== before && ++unsaved >= 25) {
        await this.store.save(this.base);
        unsaved = 0;
      }
    }
    await this.store.save(this.base);
    return this.report;
  }

  /**
   * Gives device files whose names another device can't create (":" from a
   * Mac or iPhone, for example) a safe name before anything syncs, so they
   * reach every device. A file already synced under the old name is then
   * deleted there like any other rename. True if anything was renamed.
   */
  private async renameUnsafe(localList: LocalFile[], remoteList: RemoteEntry[]): Promise<boolean> {
    if (!this.local.rename) return false;
    const taken = new Set([...localList.map((l) => l.path), ...remoteList.map((r) => r.path)]);
    for (const { path } of localList) {
      if (!isUnsafePath(path)) continue;
      const to = freeName(safePath(path), taken);
      try {
        if (await this.local.rename(path, to)) {
          taken.add(to);
          this.report.renamed.push({ from: path, to });
        }
      } catch (e) {
        this.report.errors.push({ path, message: `could not rename to ${to}: ${e instanceof Error ? e.message : e}` });
      }
    }
    return this.report.renamed.length > 0;
  }

  /**
   * Files moved on this device: a synced path that is gone here and unchanged
   * on the server, and a new file here with the same contents. Only new files
   * with the size of a missing one are read. Empty files all look the same
   * and have nothing to transfer, so they are left to the normal rules.
   */
  private async findDeviceMoves(local: Map<string, LocalFile>, remote: Map<string, RemoteEntry>): Promise<Move[]> {
    const gone = Object.entries(this.base).filter(([p, b]) => b.size > 0 && !local.has(p) && remote.get(p)?.etag === b.etag);
    if (!gone.length) return [];
    const sizes = new Set(gone.map(([, b]) => b.size));
    const fresh: { path: string; key: string }[] = [];
    for (const { path, size } of local.values()) {
      if (this.base[path] || remote.has(path) || !sizes.has(size) || isUnsafePath(path)) continue;
      try {
        fresh.push({ path, key: await sha256(await this.local.read(path)) });
      } catch {
        // Gone again or unreadable: the normal rules report it.
      }
    }
    return pairMoves(gone.map(([path, b]) => ({ path, key: b.hash })), fresh);
  }

  /** Files moved elsewhere: a synced path that is gone from the server, and a new server path with the etag this device has. */
  private findServerMoves(local: Map<string, LocalFile>, remote: Map<string, RemoteEntry>): Move[] {
    const gone = Object.entries(this.base).filter(([p, b]) => b.size > 0 && !remote.has(p) && local.has(p));
    if (!gone.length) return [];
    const fresh = [...remote.values()].filter((r) => !this.base[r.path] && !local.has(r.path) && !isUnsafePath(r.path));
    return pairMoves(gone.map(([path, b]) => ({ path, key: b.etag })), fresh.map((r) => ({ path: r.path, key: r.etag })));
  }

  /** Moves files on the server. What can't be moved stays as it is in `local` and `remote`, for the normal rules. */
  private async sendMoves(moves: Move[], local: Map<string, LocalFile>, remote: Map<string, RemoteEntry>) {
    for (const { from, to } of moves) {
      const B = this.base[from];
      const L = local.get(to)!;
      try {
        const res = await this.remote.move(from, to, B.etag, L.mtime);
        if (!res.ok) {
          if (res.unsupported) return;
          continue;
        }
        remote.delete(from);
        remote.set(to, { path: to, etag: res.etag, size: L.size, mtime: L.mtime / 1000 });
        // L is from before the contents were compared, so an edit made since still shows as one.
        await this.moveBase(from, to, { ...B, etag: res.etag, size: L.size, mtime: L.mtime });
        this.report.movedRemote.push({ from, to });
      } catch {
        // Whether or not the server got to it, an upload and a delete end up right, and report their own errors.
      }
    }
  }

  /** Moves files on this device, unless they were edited here or the new name is taken: then the normal rules apply. */
  private async receiveMoves(moves: Move[], local: Map<string, LocalFile>, remote: Map<string, RemoteEntry>) {
    for (const { from, to } of moves) {
      try {
        const L = await this.local.stat(from);
        const data = L && (await this.local.read(from));
        if (data && (await sha256(data)) === this.base[from].hash && (await this.local.moveIfUnchanged(from, to, data))) {
          local.delete(from);
          local.set(to, { ...L, path: to });
          // L is from before the contents were checked, so an edit made since still shows as one.
          await this.moveBase(from, to, { ...this.base[from], etag: remote.get(to)!.etag, size: L.size, mtime: L.mtime });
          this.report.movedLocal.push({ from, to });
          continue;
        }
      } catch {
        // Not movable here: the normal rules download it and trash the old copy, or report why not.
      }
      // Those rules must see the file as it is now, with any edit made since the run began.
      const now = await this.local.stat(from);
      if (now) local.set(from, now);
      else local.delete(from);
    }
  }

  private async moveBase(from: string, to: string, record: BaseRecord) {
    const t = await this.store.getText(from);
    if (t != null) await this.store.putText(to, t);
    this.base[to] = record;
    await this.dropBase(from);
  }

  private async setBase(path: string, etag: string, data: Uint8Array, stat: LocalFile | null) {
    const st = stat ?? { path, size: data.length, mtime: 0 };
    this.base[path] = { etag, hash: await sha256(data), size: st.size, mtime: st.mtime };
    const t = mergeable(path, data) ? text(data) : null;
    if (t != null) await this.store.putText(path, t);
    else await this.store.removeText(path);
  }

  private async dropBase(path: string) {
    delete this.base[path];
    await this.store.removeText(path);
  }

  /**
   * The file's stat, to record with `data` as its base, or null if the file no
   * longer holds `data`. Recording the time and size of an edit made since the
   * write would make the next run take that edit for the synced version.
   */
  private async statOf(path: string, data: Uint8Array): Promise<LocalFile | null> {
    // In this order: an edit after the stat changes the time that was recorded.
    const stat = await this.local.stat(path);
    if (!stat || stat.size !== data.length) return null;
    const now = await this.local.read(path).catch(() => null); // null: deleted just now
    return now && equal(now, data) ? stat : null;
  }

  /**
   * How the file on the device compares with the base, and its contents unless
   * it is "same" going by time and size alone. `verify` always compares the
   * contents: an edit may not show in the time and size yet, or come later.
   */
  private async localState(path: string, L: LocalFile | null, verify: boolean): Promise<{ state: LocalState; data: Uint8Array | null }> {
    const B = this.base[path];
    if (!L) return { state: B ? "deleted" : "none", data: null };
    const data = B && !verify && L.mtime === B.mtime && L.size === B.size ? null : await this.local.read(path);
    if (!B) return { state: "new", data };
    if (!data) return { state: "same", data: null };
    if ((await sha256(data)) === B.hash) {
      this.base[path] = { ...B, size: L.size, mtime: L.mtime };
      return { state: "same", data };
    }
    return { state: "changed", data };
  }

  /** `listed`: the file as it was when the run began. */
  private async syncPath(path: string, listed: LocalFile | null, R: RemoteEntry | null): Promise<void> {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const B = this.base[path];
      const rs: RemoteState = !R ? (B ? "deleted" : "none") : !B ? "new" : R.etag === B.etag ? "same" : "changed";
      const L = await this.local.stat(path);
      // Gone since the run began: the next run deletes it on the server, after
      // its check for a mass deletion has counted it.
      if (listed && !L && rs === "same") return;
      // Unless the server is unchanged too, "same" means the file gets replaced or deleted here.
      const { state: ls, data: localData } = await this.localState(path, L, rs !== "same");

      let retryWith: { etag: string | null } | null = null;
      switch (`${ls}/${rs}`) {
        case "none/none":
        case "same/same":
          return;
        case "deleted/deleted":
          await this.dropBase(path);
          return;

        case "new/none":
        case "changed/same":
        case "changed/deleted": {
          const data = localData!;
          const put = await this.remote.put(path, data, rs === "same" ? B.etag : null, L!.mtime);
          if (put.ok) {
            await this.setBase(path, put.etag, data, L);
            this.report.uploaded.push(path);
            return;
          }
          retryWith = put;
          break;
        }

        case "same/changed":
        case "none/new":
        case "deleted/changed": {
          if (ls !== "same" && isUnsafePath(path)) {
            this.report.badNames.push(path);
            return;
          }
          const got = await this.remote.get(path);
          if (!got) {
            retryWith = { etag: null };
            break;
          }
          if (!(await this.local.writeIfUnchanged(path, got.data, localData))) {
            this.report.skipped.push({ path, reason: "changed on this device during the sync" });
            return;
          }
          await this.setBase(path, got.etag, got.data, await this.statOf(path, got.data));
          this.report.downloaded.push(path);
          return;
        }

        case "deleted/same": {
          const del = await this.remote.delete(path, B.etag);
          if (del.ok) {
            await this.dropBase(path);
            this.report.deletedRemote.push(path);
            return;
          }
          retryWith = del;
          break;
        }

        case "same/deleted": {
          if (await this.local.deleteIfUnchanged(path, localData!)) {
            await this.dropBase(path);
            this.report.deletedLocal.push(path);
          } else {
            this.report.skipped.push({ path, reason: "changed on this device during the sync" });
          }
          return;
        }

        case "new/new":
        case "changed/changed": {
          const outcome = await this.merge(path, L!, R!, localData!);
          if (outcome === "done") return;
          retryWith = outcome;
          break;
        }

        default:
          throw new Error(`unexpected state ${ls}/${rs}`);
      }

      // The server changed while we worked: look again with what it holds now.
      R = retryWith.etag ? { path, etag: retryWith.etag, size: -1, mtime: 0 } : null;
    }
    throw new Error("the file kept changing during the sync; the next run tries again");
  }

  /** Both sides changed. Returns "done", or the server's new etag when it changed meanwhile. */
  private async merge(path: string, L: LocalFile, R: RemoteEntry, localData: Uint8Array): Promise<"done" | { etag: string | null }> {
    // A first sync of a file both sides already have: same bytes, nothing to move.
    if (!this.base[path] && R.etag === md5(localData)) {
      await this.setBase(path, R.etag, localData, L);
      this.report.adopted++;
      return "done";
    }
    const got = await this.remote.get(path);
    if (!got) return { etag: null };
    if (equal(got.data, localData)) {
      if (!this.base[path]) this.report.adopted++;
      await this.setBase(path, got.etag, localData, L);
      return "done";
    }

    const localText = mergeable(path, localData, got.data) ? text(localData) : null;
    const remoteText = localText != null ? text(got.data) : null;
    if (localText != null && remoteText != null) {
      const baseText = this.base[path] ? await this.store.getText(path) : null;
      const labels = { local: this.opts.deviceName, remote: "server" };
      const m = baseText != null ? merge3(localText, baseText, remoteText, labels) : merge2(localText, remoteText, labels);
      const merged = encoder.encode(m.text);
      if (!equal(merged, localData) && !(await this.local.writeIfUnchanged(path, merged, localData))) {
        this.report.skipped.push({ path, reason: "changed on this device during the sync" });
        return "done";
      }
      // Written locally first: if the upload then fails, the device holds the
      // merge and the next attempt merges it with the server's newer version.
      const put = await this.remote.put(path, merged, got.etag, this.now().getTime());
      if (!put.ok) return put;
      await this.setBase(path, put.etag, merged, await this.statOf(path, merged));
      this.report.merged.push(path);
      if (m.conflicts) this.report.conflicts.push({ path, count: m.conflicts });
      return "done";
    }

    // Not mergeable: the server's version keeps the name, this device's is kept
    // next to it as a conflict copy (uploaded by the next run).
    let copy = conflictName(path, this.opts.deviceName, this.now());
    for (let n = 2; (await this.local.stat(copy)) && n < 100; n++) copy = conflictName(path, this.opts.deviceName, this.now(), n);
    if (!(await this.local.writeIfUnchanged(copy, localData, null)) || !(await this.local.writeIfUnchanged(path, got.data, localData))) {
      this.report.skipped.push({ path, reason: "changed on this device during the sync" });
      return "done";
    }
    await this.setBase(path, got.etag, got.data, await this.statOf(path, got.data));
    this.report.conflicts.push({ path, copy });
    return "done";
  }
}
