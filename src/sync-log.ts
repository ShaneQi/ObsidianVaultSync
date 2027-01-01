// A log of every sync run, kept on this device only: one entry per run with
// its outcome and the files it touched. Files rotate so that all of them
// together stay at about 10 MB: sync.log grows to 2 MB, then becomes
// sync.1.log, the old sync.1.log becomes sync.2.log, and so on up to
// sync.4.log, which is dropped.
import type { SyncReport } from "./engine.ts";

/** The few file operations the log needs. main.ts provides them on Obsidian's adapter; tests in memory. */
export interface LogFiles {
  exists(path: string): Promise<boolean>;
  /** Size in bytes, or null if the file doesn't exist. */
  size(path: string): Promise<number | null>;
  read(path: string): Promise<string>;
  /** Appends, creating the file (and its folder) if needed. */
  append(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

export interface SyncLogOptions {
  /** Size at which sync.log is rotated. */
  maxFileBytes?: number;
  /** Rotated files kept besides sync.log. */
  keep?: number;
}

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const KEEP = 4;

const encoder = new TextEncoder();

/** "2 up, 1 down" or "up to date". */
export function summarize(r: SyncReport): string {
  const parts: string[] = [];
  const n = (count: number, what: string) => count && parts.push(`${count} ${what}`);
  n(r.uploaded.length, "up");
  n(r.downloaded.length, "down");
  n(r.merged.length, "merged");
  n(r.movedLocal.length + r.movedRemote.length, "moved");
  n(r.deletedLocal.length + r.deletedRemote.length, "deleted");
  n(r.adopted, "matched");
  n(r.renamed.length, "renamed");
  return parts.length ? parts.join(", ") : "up to date";
}

/** "2026-12-21 13:50:01 -06:00", in the device's time zone. */
export function stamp(d: Date): string {
  const p = (n: number) => String(Math.abs(n)).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const zone = `${off < 0 ? "-" : "+"}${p(Math.trunc(off / 60))}:${p(off % 60)}`;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${zone}`;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const oneLine = (s: string) => s.replace(/\s*\n\s*/g, " ").trim();

export interface RunInfo {
  device: string;
  /** What started the run: "manual", "timer", "startup", "on save"… */
  trigger: string;
  started: Date;
  finished: Date;
}

/** The text of one run's entry: a header line, then one indented line per file. */
export function formatRun(info: RunInfo, outcome: { report: SyncReport } | { error: string; stopped: boolean }): string {
  const head = `${stamp(info.started)} [${info.device}] sync (${info.trigger})`;
  const took = seconds(info.finished.getTime() - info.started.getTime());
  if (!("report" in outcome)) {
    return `${head} ${outcome.stopped ? "stopped" : "failed"} after ${took}: ${oneLine(outcome.error)}\n`;
  }
  const r = outcome.report;
  const status = r.errors.length ? "finished with errors" : "ok";
  const extra = [[r.conflicts.length, "conflicts"], [r.skipped.length, "left for the next run"], [r.errors.length, "errors"]] as const;
  const more = extra.filter(([n]) => n).map(([n, what]) => `${n} ${what}`);
  const done = summarize(r);
  const counts = done === "up to date" && more.length ? more : [done, ...more];
  const lines = [`${head} ${status} in ${took}: ${counts.join(", ")}`];
  const add = (what: string, items: string[]) => items.forEach((i) => lines.push(`  ${what} ${oneLine(i)}`));
  add("renamed", r.renamed.map((x) => `${x.from} -> ${x.to}`));
  add("moved on server", r.movedRemote.map((x) => `${x.from} -> ${x.to}`));
  add("moved here", r.movedLocal.map((x) => `${x.from} -> ${x.to}`));
  add("up", r.uploaded);
  add("down", r.downloaded);
  add("merged", r.merged);
  add("deleted here", r.deletedLocal);
  add("deleted on server", r.deletedRemote);
  add("conflict", r.conflicts.map((c) => (c.copy ? `${c.path}: kept this device's version as ${c.copy}` : `${c.path}: ${c.count} conflict(s) marked in the note`)));
  add("bad name", r.badNames);
  add("skipped", r.skipped.map((s) => `${s.path}: ${s.reason}`));
  add("error", r.errors.map((e) => `${e.path}: ${e.message}`));
  return lines.join("\n") + "\n";
}

export class SyncLog {
  private files: LogFiles;
  private dir: string;
  private maxFileBytes: number;
  private keep: number;
  /** Size of sync.log as this log last knew it; null until first checked. */
  private size: number | null = null;
  /** Writes run one at a time, in order. */
  private queue: Promise<void> = Promise.resolve();

  constructor(files: LogFiles, dir: string, opts: SyncLogOptions = {}) {
    this.files = files;
    this.dir = dir.replace(/\/+$/, "");
    this.maxFileBytes = opts.maxFileBytes ?? MAX_FILE_BYTES;
    this.keep = opts.keep ?? KEEP;
  }

  /** sync.log for 0, sync.1.log for 1… */
  path(n = 0): string {
    return `${this.dir}/${n ? `sync.${n}.log` : "sync.log"}`;
  }

  /** Appends one entry. Never throws: a log that can't be written must not stop a sync. */
  write(entry: string): Promise<void> {
    const text = entry.endsWith("\n") ? entry : entry + "\n";
    this.queue = this.queue.then(() => this.append(text)).catch((e) => console.warn("Vault Sync: couldn't write the sync log:", e));
    return this.queue;
  }

  private async append(text: string) {
    const bytes = encoder.encode(text).length;
    if (this.size === null) this.size = (await this.files.size(this.path())) ?? 0;
    if (this.size > 0 && this.size + bytes > this.maxFileBytes) await this.rotate();
    await this.files.append(this.path(), text);
    this.size += bytes;
  }

  private async rotate() {
    const oldest = this.path(this.keep);
    if (await this.files.exists(oldest)) await this.files.remove(oldest);
    for (let n = this.keep - 1; n >= 0; n--) {
      if (await this.files.exists(this.path(n))) await this.files.rename(this.path(n), this.path(n + 1));
    }
    this.size = 0;
  }

  /** The newest entries, newest first, reading older files only as far as needed. */
  async recent(max: number): Promise<string[]> {
    await this.queue;
    const entries: string[] = [];
    for (let n = 0; n <= this.keep && entries.length < max; n++) {
      if (!(await this.files.exists(this.path(n)))) continue;
      const text = await this.files.read(this.path(n));
      // An entry starts at a line that isn't indented.
      const found = text.split(/\n(?=\S)/).map((e) => e.replace(/\n+$/, "")).filter(Boolean);
      entries.push(...found.reverse());
    }
    return entries.slice(0, max);
  }
}
