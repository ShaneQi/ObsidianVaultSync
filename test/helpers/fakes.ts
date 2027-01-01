// In-memory device, server and base store for engine tests.
import { createHash } from "node:crypto";
import type { BaseRecord, BaseStore, LocalFile, LocalFs, MoveResult, PutResult, Remote, RemoteEntry } from "../../src/types.ts";

export const enc = (s: string) => new TextEncoder().encode(s);
export const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const md5 = (b: Uint8Array) => createHash("md5").update(b).digest("hex");

/** Behaves like the Worker's /sync API on R2: etag = MD5 of the body (single-part upload). */
export class FakeServer implements Remote {
  files = new Map<string, { data: Uint8Array; etag: string; mtime: number }>();
  requests = 0;
  /** Called before each put/delete takes effect: lets a test change the file "meanwhile". */
  beforeWrite: ((path: string) => void) | null = null;

  /** A write that is not from a device (the MCP server, Remotely Save). */
  write(path: string, text: string) {
    const data = enc(text);
    this.files.set(path, { data, etag: md5(data) + "-" + Math.random().toString(16).slice(2, 6), mtime: Date.now() / 1000 });
  }
  text(path: string) {
    const f = this.files.get(path);
    return f ? dec(f.data) : undefined;
  }

  async manifest(): Promise<RemoteEntry[]> {
    this.requests++;
    return [...this.files].map(([path, f]) => ({ path, etag: f.etag, size: f.data.length, mtime: f.mtime }));
  }
  async get(path: string) {
    this.requests++;
    const f = this.files.get(path);
    return f ? { data: f.data.slice(), etag: f.etag } : null;
  }
  async put(path: string, data: Uint8Array, ifMatch: string | null, mtime: number): Promise<PutResult> {
    this.requests++;
    this.beforeWrite?.(path);
    const cur = this.files.get(path);
    if (ifMatch === null ? cur : cur?.etag !== ifMatch) return { ok: false, etag: cur?.etag ?? null };
    const etag = md5(data);
    this.files.set(path, { data: data.slice(), etag, mtime: mtime / 1000 });
    return { ok: true, etag, size: data.length };
  }
  async delete(path: string, ifMatch: string) {
    this.requests++;
    this.beforeWrite?.(path);
    const cur = this.files.get(path);
    if (cur?.etag !== ifMatch) return { ok: false as const, etag: cur?.etag ?? null };
    this.files.delete(path);
    return { ok: true as const };
  }
  /** false: a Worker from before /sync/move. */
  canMove = true;
  async move(from: string, to: string, ifMatch: string, mtime: number): Promise<MoveResult> {
    this.requests++;
    if (!this.canMove) return { ok: false, unsupported: true };
    this.beforeWrite?.(from);
    const cur = this.files.get(from);
    if (cur?.etag !== ifMatch || this.files.has(to)) return { ok: false };
    this.files.delete(from);
    this.files.set(to, { ...cur, mtime: mtime / 1000 });
    return { ok: true, etag: cur.etag };
  }
  /** A move that is not from a device (move_note, the web editor): the bytes, and so the etag, stay the same. */
  rename(from: string, to: string) {
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
  }
}

let clock = 1_700_000_000_000;

export class FakeDevice implements LocalFs {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  trash: string[] = [];
  /** Called inside writeIfUnchanged before the check: simulates typing during a sync. */
  beforeLocalWrite: ((path: string) => void) | null = null;

  edit(path: string, text: string) {
    this.files.set(path, { data: enc(text), mtime: ++clock });
  }
  text(path: string) {
    const f = this.files.get(path);
    return f ? dec(f.data) : undefined;
  }
  async list(): Promise<LocalFile[]> {
    return [...this.files].map(([path, f]) => ({ path, mtime: f.mtime, size: f.data.length }));
  }
  async stat(path: string) {
    const f = this.files.get(path);
    return f ? { path, mtime: f.mtime, size: f.data.length } : null;
  }
  async read(path: string) {
    const f = this.files.get(path);
    if (!f) throw new Error(`no ${path}`);
    return f.data.slice();
  }
  async writeIfUnchanged(path: string, data: Uint8Array, expected: Uint8Array | null) {
    this.beforeLocalWrite?.(path);
    const cur = this.files.get(path);
    if (expected === null ? cur : !cur || !eq(cur.data, expected)) return false;
    this.files.set(path, { data: data.slice(), mtime: ++clock });
    return true;
  }
  /** A move by the user, in Obsidian or the Files app: same bytes, same mtime. */
  userMove(from: string, to: string) {
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
  }
  async moveIfUnchanged(from: string, to: string, expected: Uint8Array) {
    this.beforeLocalWrite?.(from);
    const cur = this.files.get(from);
    if (!cur || this.files.has(to) || !eq(cur.data, expected)) return false;
    this.userMove(from, to);
    return true;
  }
  async rename(from: string, to: string) {
    const cur = this.files.get(from);
    if (!cur || this.files.has(to)) return false;
    this.files.delete(from);
    this.files.set(to, { data: cur.data, mtime: ++clock });
    return true;
  }
  async deleteIfUnchanged(path: string, expected: Uint8Array) {
    const cur = this.files.get(path);
    if (!cur || !eq(cur.data, expected)) return false;
    this.files.delete(path);
    this.trash.push(path);
    return true;
  }
}

export class MemStore implements BaseStore {
  records: Record<string, BaseRecord> = {};
  texts = new Map<string, string>();
  async load() {
    return structuredClone(this.records);
  }
  async save(r: Record<string, BaseRecord>) {
    this.records = structuredClone(r);
  }
  async getText(p: string) {
    return this.texts.get(p) ?? null;
  }
  async putText(p: string, t: string) {
    this.texts.set(p, t);
  }
  async removeText(p: string) {
    this.texts.delete(p);
  }
}
