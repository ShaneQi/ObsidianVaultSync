// Edits made on the device while a sync run is going. Each must be treated as
// an edit (merged, kept or uploaded), never overwritten or trashed unseen.
import { test } from "node:test";
import assert from "node:assert/strict";
import { SyncEngine } from "../src/engine.ts";
import type { BaseRecord } from "../src/types.ts";
import { FakeDevice, FakeServer, MemStore, dec } from "./helpers/fakes.ts";

type Step = "listed" | "stat" | "read" | "written" | "moved" | "get" | "put" | "delete" | "move";

/** A Mac and a server that call `during` at each step of a run, where the user can make an edit. */
function setup() {
  let during: ((step: Step, path: string) => void) | null = null;
  const at = (step: Step, path = "") => during?.(step, path);
  class Device extends FakeDevice {
    async list() {
      const files = await super.list();
      at("listed");
      return files;
    }
    async stat(path: string) {
      const s = await super.stat(path);
      at("stat", path);
      return s;
    }
    async read(path: string) {
      const data = await super.read(path);
      at("read", path);
      return data;
    }
    async writeIfUnchanged(path: string, data: Uint8Array, expected: Uint8Array | null) {
      const old = this.files.get(path)?.data;
      const ok = await super.writeIfUnchanged(path, data, expected);
      if (ok) {
        if (old) lost(path, old, data);
        at("written", path);
      }
      return ok;
    }
    async moveIfUnchanged(from: string, to: string, expected: Uint8Array) {
      const ok = await super.moveIfUnchanged(from, to, expected);
      if (ok) at("moved", to);
      return ok;
    }
    async deleteIfUnchanged(path: string, expected: Uint8Array) {
      const ok = await super.deleteIfUnchanged(path, expected);
      if (ok) lost(path, expected, null);
      return ok;
    }
  }
  class Server extends FakeServer {
    /** Every line the server has ever held: whoever removed it there did so on purpose. */
    seen = new Set<string>();
    remember() {
      for (const f of this.files.values()) for (const line of dec(f.data).split("\n")) this.seen.add(line);
    }
    async manifest() {
      this.remember();
      return super.manifest();
    }
    async get(path: string) {
      const got = await super.get(path);
      at("get", path);
      return got;
    }
    async put(path: string, data: Uint8Array, ifMatch: string | null, mtime: number) {
      const res = await super.put(path, data, ifMatch, mtime);
      this.remember();
      at("put", path);
      return res;
    }
    async delete(path: string, ifMatch: string) {
      const res = await super.delete(path, ifMatch);
      at("delete", path);
      return res;
    }
    async move(from: string, to: string, ifMatch: string, mtime: number) {
      const res = await super.move(from, to, ifMatch, mtime);
      at("move", to);
      return res;
    }
  }
  const server = new Server();
  const fs = new Device();
  const store = new MemStore();
  const engine = new SyncEngine(fs, server, store, { deviceName: "Mac", now: () => new Date("2026-12-14T12:00:00Z") });

  /** Lines the sync took off the device although they were nowhere else. */
  const losses: string[] = [];
  function lost(path: string, old: Uint8Array, by: Uint8Array | null) {
    const kept = new Set([...fs.files.values(), ...(by ? [{ data: by }] : [])].flatMap((f) => dec(f.data).split("\n")));
    for (const line of dec(old).split("\n")) if (!server.seen.has(line) && !kept.has(line)) losses.push(`${path}: ${line}`);
  }

  return {
    server,
    fs,
    store,
    losses,
    sync: () => engine.run(),
    /** A run in which `edit` happens once, right after the given step. */
    syncWith: async (step: Step, path: string, edit: () => void) => {
      let done = false;
      during = (s, p) => {
        if (done || s !== step || p !== path) return;
        done = true;
        edit();
      };
      const r = await engine.run();
      during = null;
      assert.ok(done, `the run never got to ${step} ${path}`);
      return r;
    },
    onEveryStep: (fn: typeof during) => (during = fn),
  };
}

test("a note edited after the run listed it, and changed on the server, is merged", async () => {
  const { server, fs, sync, syncWith } = setup();
  fs.edit("N.md", "a\nb\nc\n");
  await sync();
  server.write("N.md", "a\nb\nc\nserver\n");
  const r = await syncWith("listed", "", () => fs.edit("N.md", "typed\nb\nc\n"));
  assert.deepEqual([r.merged, r.downloaded, r.conflicts, r.errors], [["N.md"], [], [], []]);
  for (const side of [fs, server]) assert.equal(side.text("N.md"), "typed\nb\nc\nserver\n");
});

test("the same line edited on both sides then gets conflict markers", async () => {
  const { server, fs, sync, syncWith } = setup();
  fs.edit("N.md", "a\nb\n");
  await sync();
  server.write("N.md", "server\nb\n");
  const r = await syncWith("listed", "", () => fs.edit("N.md", "typed\nb\n"));
  assert.deepEqual(r.conflicts, [{ path: "N.md", count: 1 }]);
  assert.equal(fs.text("N.md"), "<<<<<<< Mac\ntyped\n=======\nserver\n>>>>>>> server\nb\n");
});

test("a note edited while its new server version downloads is kept, and merged by the next run", async () => {
  const { server, fs, sync, syncWith } = setup();
  fs.edit("N.md", "a\nb\nc\n");
  await sync();
  server.write("N.md", "a\nb\nc\nserver\n");
  const r = await syncWith("get", "N.md", () => fs.edit("N.md", "typed\nb\nc\n"));
  assert.deepEqual([r.downloaded, r.skipped.map((s) => s.path)], [[], ["N.md"]]);
  assert.equal(fs.text("N.md"), "typed\nb\nc\n");
  assert.deepEqual((await sync()).merged, ["N.md"]);
  for (const side of [fs, server]) assert.equal(side.text("N.md"), "typed\nb\nc\nserver\n");
});

test("an edit the vault has not noticed yet (same time and size in its index) is still seen", async () => {
  const { server, fs, sync, syncWith } = setup();
  fs.edit("N.md", "a\nb\nc\n");
  await sync();
  server.write("N.md", "a\nb\nc\nserver\n");
  await syncWith("listed", "", () => {
    const { mtime } = fs.files.get("N.md")!;
    fs.edit("N.md", "A\nb\nc\n");
    fs.files.get("N.md")!.mtime = mtime;
  });
  for (const side of [fs, server]) assert.equal(side.text("N.md"), "A\nb\nc\nserver\n");
});

test("another file replaced during the run is kept beside the server's version", async () => {
  const { server, fs, sync, syncWith } = setup();
  fs.edit("img.png", "PNG1");
  await sync();
  server.write("img.png", "PNG-server");
  const r = await syncWith("listed", "", () => fs.edit("img.png", "PNG-mine"));
  const copy = "img (conflict 2026-12-14 Mac).png";
  assert.deepEqual(r.conflicts, [{ path: "img.png", copy }]);
  assert.deepEqual([fs.text("img.png"), fs.text(copy)], ["PNG-server", "PNG-mine"]);
});

test("a note deleted on the server and edited here during the run uploads again instead of going to the trash", async () => {
  const { server, fs, sync, syncWith } = setup();
  fs.edit("N.md", "a\n");
  await sync();
  server.files.delete("N.md");
  const r = await syncWith("listed", "", () => fs.edit("N.md", "a\ntyped\n"));
  assert.deepEqual([r.uploaded, r.deletedLocal, fs.trash], [["N.md"], [], []]);
  for (const side of [fs, server]) assert.equal(side.text("N.md"), "a\ntyped\n");
});

test("an edit made while a merge uploads goes up with the next run", async () => {
  const { server, fs, sync, syncWith } = setup();
  fs.edit("N.md", "a\nb\nc\n");
  await sync();
  fs.edit("N.md", "a\nb\nmine\n");
  server.write("N.md", "server\nb\nc\n");
  const r = await syncWith("put", "N.md", () => fs.edit("N.md", fs.text("N.md") + "typed\n"));
  assert.deepEqual(r.merged, ["N.md"]);
  assert.deepEqual((await sync()).uploaded, ["N.md"]);
  for (const side of [fs, server]) assert.equal(side.text("N.md"), "server\nb\nmine\ntyped\n");
});

test("an edit made right after a download was written goes up with the next run", async () => {
  const { server, fs, sync, syncWith } = setup();
  server.write("New.md", "a\n");
  await syncWith("written", "New.md", () => fs.edit("New.md", "b\n"));
  assert.deepEqual((await sync()).uploaded, ["New.md"]);
  for (const side of [fs, server]) assert.equal(side.text("New.md"), "b\n");
});

test("a file that is back by its turn (deleted and saved again) is not deleted on the server", async () => {
  const { server, fs, sync, syncWith } = setup();
  fs.edit("N.md", "a\n");
  await sync();
  fs.files.delete("N.md");
  const r = await syncWith("listed", "", () => fs.edit("N.md", "a\nsaved\n"));
  assert.deepEqual([r.deletedRemote, r.uploaded], [[], ["N.md"]]);
  assert.equal(server.text("N.md"), "a\nsaved\n");
});

test("a file edited right after the run moved it, on either side, uploads the edit", async () => {
  const { server, fs, sync, syncWith } = setup();
  fs.edit("A.md", "a\n");
  fs.edit("B.md", "b\n");
  await sync();
  fs.userMove("A.md", "F/A.md");
  const sent = await syncWith("move", "F/A.md", () => fs.edit("F/A.md", "a\ntyped\n"));
  assert.deepEqual([sent.movedRemote, sent.uploaded], [[{ from: "A.md", to: "F/A.md" }], ["F/A.md"]]);
  server.rename("B.md", "F/B.md");
  const received = await syncWith("moved", "F/B.md", () => fs.edit("F/B.md", "b\ntyped\n"));
  assert.deepEqual([received.movedLocal, received.uploaded], [[{ from: "B.md", to: "F/B.md" }], ["F/B.md"]]);
  assert.deepEqual([server.text("F/A.md"), server.text("F/B.md")], ["a\ntyped\n", "b\ntyped\n"]);
});

test("files that vanish during the run are left to the next one, whose mass-deletion stop counts them", async () => {
  const { server, fs, sync, syncWith } = setup();
  for (let i = 0; i < 12; i++) fs.edit(`N${i}.md`, `${i}`);
  await sync();
  const r = await syncWith("listed", "", () => fs.files.clear());
  assert.deepEqual([r.deletedRemote, r.errors, server.files.size], [[], [], 12]);
  await assert.rejects(sync(), /missing 12 of 12/);
});

test("an unchanged vault is not read", async () => {
  const { fs, sync, onEveryStep } = setup();
  fs.edit("N.md", "a\n");
  await sync();
  const steps: string[] = [];
  onEveryStep((s) => steps.push(s));
  await sync();
  assert.ok(!steps.includes("read"), steps.join());
});

test("edits and moves at random steps of many runs: nothing is lost and both sides end up equal", async () => {
  for (let seed = 1; seed <= 300; seed++) {
    let x = seed * 2654435761;
    const random = (n: number) => {
      x = (Math.imul(x ^ (x >>> 15), 2246822507) + 0x9e3779b9) | 0;
      return ((x ^ (x >>> 13)) >>> 0) % n;
    };
    const { server, fs, store, losses, sync, onEveryStep } = setup();
    const paths = ["A.md", "B.md", "C.png"];
    let n = 0;
    const change = (text: string | undefined, path: string, who: string) => {
      const line = `${who}${++n}`;
      if (!path.endsWith(".md")) return line;
      const lines = (text ?? "").split("\n");
      lines.splice(random(lines.length), 0, line);
      return lines.join("\n");
    };
    const edit = (path: string) => fs.edit(path, change(fs.text(path), path, "mac"));
    const userMove = (from: string, to: string) => {
      if (fs.files.has(from) && !fs.files.has(to)) fs.userMove(from, to);
    };
    for (const p of paths) edit(p);
    await sync();
    for (let run = 0; run < 6; run++) {
      for (const p of paths) {
        const moved = `Moved/${p}`;
        if (!random(4) && server.files.has(p) && !server.files.has(moved)) server.rename(p, moved);
        if (!random(6)) userMove(moved, p);
        if (random(2)) server.write(p, change(server.text(p), p, "server"));
        else if (!random(4)) server.files.delete(p);
        if (!random(4)) edit(p);
      }
      onEveryStep(() => {
        const p = paths[random(paths.length)];
        if (!random(5)) edit(random(4) || !fs.files.has(`Moved/${p}`) ? p : `Moved/${p}`);
        else if (!random(20)) userMove(p, `Moved/${p}`);
      });
      await sync();
      onEveryStep(null);
    }
    for (let i = 0; i < 3; i++) await sync();
    assert.deepEqual(losses, [], `seed ${seed}`);
    const texts = (files: Map<string, { data: Uint8Array }>) => [...files].map(([p, f]) => `${p}: ${dec(f.data)}`).sort();
    assert.deepEqual(texts(fs.files), texts(server.files), `seed ${seed}`);
    const etags = Object.entries(store.records).map(([p, b]: [string, BaseRecord]) => `${p} ${b.etag}`).sort();
    assert.deepEqual(etags, [...server.files].map(([p, f]) => `${p} ${f.etag}`).sort(), `seed ${seed}`);
  }
});
