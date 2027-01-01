import { test } from "node:test";
import assert from "node:assert/strict";
import type { SyncReport } from "../src/engine.ts";
import { SyncLog, formatRun, type LogFiles } from "../src/sync-log.ts";

class MemFiles implements LogFiles {
  files = new Map<string, string>();
  async exists(p: string) {
    return this.files.has(p);
  }
  async size(p: string) {
    const t = this.files.get(p);
    return t === undefined ? null : new TextEncoder().encode(t).length;
  }
  async read(p: string) {
    const t = this.files.get(p);
    if (t === undefined) throw new Error(`no ${p}`);
    return t;
  }
  async append(p: string, text: string) {
    this.files.set(p, (this.files.get(p) ?? "") + text);
  }
  async remove(p: string) {
    this.files.delete(p);
  }
  async rename(from: string, to: string) {
    if (this.files.has(to)) throw new Error(`${to} exists`);
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
  }
  total() {
    return [...this.files.values()].reduce((n, t) => n + t.length, 0);
  }
}

const empty = (): SyncReport => ({ uploaded: [], downloaded: [], merged: [], deletedLocal: [], deletedRemote: [], movedLocal: [], movedRemote: [], adopted: 0, renamed: [], badNames: [], conflicts: [], skipped: [], errors: [] });
const info = { device: "iPhone", trigger: "timer", started: new Date(2026, 11, 21, 13, 50, 1), finished: new Date(2026, 11, 21, 13, 50, 2, 250) };

test("a run's entry has its outcome on the first line and one line per file", () => {
  const r = { ...empty(), uploaded: ["Inbox.md"], downloaded: ["Daily/2026-12-21.md"], conflicts: [{ path: "Plan.md", count: 2 }], errors: [{ path: "Big.pdf", message: "Server error 500:\nboom" }] };
  const lines = formatRun(info, { report: r }).trimEnd().split("\n");
  assert.match(lines[0], /^2026-12-21 13:50:01 [+-]\d\d:\d\d \[iPhone\] sync \(timer\) finished with errors in 1\.3s: 1 up, 1 down, 1 conflicts, 1 errors$/);
  assert.deepEqual(lines.slice(1), ["  up Inbox.md", "  down Daily/2026-12-21.md", "  conflict Plan.md: 2 conflict(s) marked in the note", "  error Big.pdf: Server error 500: boom"]);
});

test("moves have their own lines and count", () => {
  const r = { ...empty(), movedRemote: [{ from: "a.pdf", to: "B/a.pdf" }], movedLocal: [{ from: "c.md", to: "D/c.md" }] };
  const lines = formatRun(info, { report: r }).trimEnd().split("\n");
  assert.match(lines[0], /ok in 1\.3s: 2 moved$/);
  assert.deepEqual(lines.slice(1), ["  moved on server a.pdf -> B/a.pdf", "  moved here c.md -> D/c.md"]);
});

test("an up-to-date run is one line, and a failed run says why", () => {
  assert.match(formatRun(info, { report: empty() }), /sync \(timer\) ok in 1\.3s: up to date\n$/);
  assert.match(formatRun(info, { error: "Cloudflare Access refused\nthe request", stopped: false }), /sync \(timer\) failed after 1\.3s: Cloudflare Access refused the request\n$/);
  assert.match(formatRun(info, { error: "The server is missing 90 of 100 synced files", stopped: true }), /stopped after 1\.3s: The server is missing/);
});

test("the log rotates at the size limit and keeps only the newest files", async () => {
  const files = new MemFiles();
  const log = new SyncLog(files, ".obsidian/plugins/vault-sync/logs/", { maxFileBytes: 100, keep: 2 });
  for (let i = 0; i < 20; i++) await log.write(`entry ${String(i).padStart(2, "0")} ${"x".repeat(30)}`);
  assert.deepEqual([...files.files.keys()].sort(), [".obsidian/plugins/vault-sync/logs/sync.1.log", ".obsidian/plugins/vault-sync/logs/sync.2.log", ".obsidian/plugins/vault-sync/logs/sync.log"]);
  for (const t of files.files.values()) assert.ok(t.length <= 100, `${t.length} bytes`);
  assert.ok(files.total() <= 300);
  // The newest entries survive, the oldest are gone.
  assert.match(files.files.get(".obsidian/plugins/vault-sync/logs/sync.log")!, /entry 19/);
  assert.ok(![...files.files.values()].some((t) => t.includes("entry 00")));
  assert.deepEqual((await log.recent(3)).map((e) => e.slice(0, 8)), ["entry 19", "entry 18", "entry 17"]);
});

test("the default limits keep all files at about 10 MB", async () => {
  const files = new MemFiles();
  const log = new SyncLog(files, "logs");
  const line = "y".repeat(1023) + "\n";
  for (let i = 0; i < 12 * 1024; i++) await log.write(line); // 12 MB written
  assert.equal(files.files.size, 5);
  assert.ok(files.total() <= 10 * 1024 * 1024, `${files.total()} bytes`);
  assert.ok(files.total() > 8 * 1024 * 1024);
});

test("a log that already has a file continues it, and rotates by its real size", async () => {
  const files = new MemFiles();
  files.files.set("logs/sync.log", "z".repeat(98) + "\n");
  const log = new SyncLog(files, "logs", { maxFileBytes: 100, keep: 1 });
  await log.write("next");
  assert.equal(files.files.get("logs/sync.log"), "next\n");
  assert.equal(files.files.get("logs/sync.1.log")!.length, 99);
});

test("recent() returns whole multi-line entries, newest first, across files", async () => {
  const files = new MemFiles();
  const log = new SyncLog(files, "logs", { maxFileBytes: 60, keep: 3 });
  await log.write("A ok\n  up a.md\n  up b.md\n");
  await log.write("B ok\n  down c.md\n");
  await log.write("C failed after 0.1s: offline\n");
  assert.deepEqual(await log.recent(10), ["C failed after 0.1s: offline", "B ok\n  down c.md", "A ok\n  up a.md\n  up b.md"]);
});

test("a log that can't be written never throws", async () => {
  const files = new MemFiles();
  files.append = async () => {
    throw new Error("disk full");
  };
  const warn = console.warn;
  console.warn = () => {};
  try {
    await new SyncLog(files, "logs").write("entry");
  } finally {
    console.warn = warn;
  }
});
