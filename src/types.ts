// The interfaces the sync engine works through. main.ts provides them on top
// of Obsidian; the tests provide in-memory ones.

/** A file in the vault, as the device sees it. mtime in milliseconds. */
export interface LocalFile {
  path: string;
  mtime: number;
  size: number;
}

export interface LocalFs {
  /** Every file that syncs (hidden paths left out). */
  list(): Promise<LocalFile[]>;
  stat(path: string): Promise<LocalFile | null>;
  read(path: string): Promise<Uint8Array>;
  /**
   * Writes `data` only if the file still holds `expected` (null: only if it
   * does not exist), creating folders as needed. False if the file changed,
   * for example because the user is typing in it.
   */
  writeIfUnchanged(path: string, data: Uint8Array, expected: Uint8Array | null): Promise<boolean>;
  /** Moves the file to the trash only if it still holds `expected`. */
  deleteIfUnchanged(path: string, expected: Uint8Array): Promise<boolean>;
  /**
   * Moves the file only if it still holds `expected` and nothing is at `to`,
   * creating folders as needed. Links in other notes are left alone: whoever
   * moved the file updated them, and those edits sync by themselves.
   */
  moveIfUnchanged(from: string, to: string, expected: Uint8Array): Promise<boolean>;
  /** Renames a file (links to it follow the user's setting). False if `to` exists or `from` is gone. */
  rename?(from: string, to: string): Promise<boolean>;
}

/** A file on the server. mtime in seconds, as the Worker reports it. */
export interface RemoteEntry {
  path: string;
  etag: string;
  size: number;
  mtime: number;
}

export type PutResult = { ok: true; etag: string; size: number } | { ok: false; etag: string | null };
export type DeleteResult = { ok: true } | { ok: false; etag: string | null };
/** `unsupported`: the server is older than this plugin and has no move call. */
export type MoveResult = { ok: true; etag: string } | { ok: false; unsupported?: boolean };

export interface Remote {
  manifest(): Promise<RemoteEntry[]>;
  get(path: string): Promise<{ data: Uint8Array; etag: string } | null>;
  /** `ifMatch`: replace only that version; null: create only if absent. mtime in milliseconds. */
  put(path: string, data: Uint8Array, ifMatch: string | null, mtime: number): Promise<PutResult>;
  delete(path: string, ifMatch: string): Promise<DeleteResult>;
  /** Moves the file on the server if `from` still has that etag and `to` is free. mtime in milliseconds. */
  move(from: string, to: string, ifMatch: string, mtime: number): Promise<MoveResult>;
}

/** What device and server last agreed on for one file. */
export interface BaseRecord {
  /** Server etag of the agreed version. */
  etag: string;
  /** SHA-256 (hex) of the agreed content. */
  hash: string;
  /** Local size and mtime (ms) right after the sync, to skip re-hashing unchanged files. */
  size: number;
  mtime: number;
}

export interface BaseStore {
  load(): Promise<Record<string, BaseRecord>>;
  save(records: Record<string, BaseRecord>): Promise<void>;
  /** The agreed content of a text file, kept for 3-way merges. */
  getText(path: string): Promise<string | null>;
  putText(path: string, text: string): Promise<void>;
  removeText(path: string): Promise<void>;
}
