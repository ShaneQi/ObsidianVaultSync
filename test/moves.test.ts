import { test } from "node:test";
import assert from "node:assert/strict";
import { SafetyError, SyncEngine, type SyncReport } from "../src/engine.ts";
import { pairMoves } from "../src/moves.ts";
import { WorkerRemote, type HttpRequest } from "../src/remote.ts";
import { FakeDevice, FakeServer, MemStore } from "./helpers/fakes.ts";

function setup() {
  const server = new FakeServer();
  const transfers: string[] = [];
  const { get, put } = { get: server.get.bind(server), put: server.put.bind(server) };
  server.get = (p) => (transfers.push(`get ${p}`), get(p));
  server.put = (p, ...rest) => (transfers.push(`put ${p}`), put(p, ...rest));
  const mk = (name: string) => {
    const fs = new FakeDevice();
    const store = new MemStore();
    const engine = new SyncEngine(fs, server, store, { deviceName: name, now: () => new Date("2026-12-14T12:00:00Z") });
    return { fs, store, sync: (force = false) => engine.run({ force }) };
  };
  /** Puts files on the Mac, syncs both devices, and forgets the transfers so far. */
  const both = async (files: Record<string, string>) => {
    for (const [p, t] of Object.entries(files)) mac.fs.edit(p, t);
    await mac.sync();
    await phone.sync();
    transfers.length = 0;
  };
  const mac = mk("Mac");
  const phone = mk("iPhone");
  return { server, transfers, mac, phone, both };
}

const quiet = (r: SyncReport) =>
  assert.deepEqual([r.uploaded, r.downloaded, r.merged, r.deletedLocal, r.deletedRemote, r.movedLocal, r.movedRemote, r.conflicts, r.skipped, r.errors], [[], [], [], [], [], [], [], [], [], []]);

test("a file moved on one device moves on the server and the other device, with no transfer", async () => {
  const { server, transfers, mac, phone, both } = setup();
  await both({ "Scan.pdf": "pdf bytes", "Plan.md": "a\nb\nc\n" });
  mac.fs.userMove("Scan.pdf", "Health/2026/Scan.pdf");
  mac.fs.userMove("Plan.md", "Archive/Roadmap.md");

  const m = await mac.sync();
  const moves = [{ from: "Plan.md", to: "Archive/Roadmap.md" }, { from: "Scan.pdf", to: "Health/2026/Scan.pdf" }];
  assert.deepEqual(m.movedRemote, moves);
  assert.deepEqual([m.uploaded, m.deletedRemote, m.errors], [[], [], []]);
  const p = await phone.sync();
  assert.deepEqual(p.movedLocal, moves);
  assert.deepEqual([p.downloaded, p.deletedLocal, p.errors], [[], [], []]);
  assert.deepEqual(phone.fs.trash, []);
  assert.deepEqual(transfers, []);
  for (const files of [server.files, mac.fs.files, phone.fs.files]) assert.deepEqual([...files.keys()].sort(), ["Archive/Roadmap.md", "Health/2026/Scan.pdf"]);
  quiet(await mac.sync());
  quiet(await phone.sync());

  // The text last agreed on moved along, so later edits still merge three ways.
  mac.fs.edit("Archive/Roadmap.md", "A\nb\nc\n");
  phone.fs.edit("Archive/Roadmap.md", "a\nb\nC\n");
  await mac.sync();
  const r = await phone.sync();
  assert.deepEqual([r.merged, r.conflicts], [["Archive/Roadmap.md"], []]);
  assert.equal(server.text("Archive/Roadmap.md"), "A\nb\nC\n");
  assert.deepEqual([...phone.store.texts.keys()], ["Archive/Roadmap.md"]);
});

test("a move by Claude or the web editor moves the file on every device; notes whose links it changed download", async () => {
  const { server, transfers, mac, phone, both } = setup();
  await both({ "Scan.pdf": "pdf bytes", "Index.md": "[[Scan.pdf]]\n" });
  server.rename("Scan.pdf", "Docs/Report.pdf");
  server.write("Index.md", "[[Report.pdf]]\n");
  for (const d of [mac, phone]) {
    const r = await d.sync();
    assert.deepEqual(r.movedLocal, [{ from: "Scan.pdf", to: "Docs/Report.pdf" }]);
    assert.deepEqual(r.downloaded, ["Index.md"]);
    assert.equal(d.fs.text("Docs/Report.pdf"), "pdf bytes");
  }
  assert.deepEqual(transfers, ["get Index.md", "get Index.md"]);
});

test("a file moved several times between syncs, and the same move made on both devices", async () => {
  const { server, transfers, mac, phone, both } = setup();
  await both({ "a.png": "A", "b.png": "BB" });
  server.rename("a.png", "x/a.png");
  server.rename("x/a.png", "y/a.png");
  mac.fs.userMove("b.png", "y/b.png");
  phone.fs.userMove("b.png", "y/b.png");
  const m = await mac.sync();
  assert.deepEqual([m.movedLocal, m.movedRemote], [[{ from: "a.png", to: "y/a.png" }], [{ from: "b.png", to: "y/b.png" }]]);
  const p = await phone.sync();
  assert.deepEqual([p.movedLocal, p.adopted, p.errors], [[{ from: "a.png", to: "y/a.png" }], 1, []]);
  assert.deepEqual(transfers, []);
});

test("moved and edited before the sync: the new contents upload and the old path goes", async () => {
  const { server, mac, both } = setup();
  await both({ "N.md": "one\n" });
  mac.fs.userMove("N.md", "F/N.md");
  mac.fs.edit("F/N.md", "two\n");
  const r = await mac.sync();
  assert.deepEqual([r.uploaded, r.deletedRemote, r.movedRemote], [["F/N.md"], ["N.md"], []]);
  assert.equal(server.text("F/N.md"), "two\n");
});

test("the server's copy changed: a device's move never takes the change away", async () => {
  const { server, mac, both } = setup();
  await both({ "N.md": "one\n", "M.md": "uno\n" });
  // Known before the run...
  server.write("N.md", "one\nfrom Claude\n");
  mac.fs.userMove("N.md", "F/N.md");
  // ...and changed during it.
  mac.fs.userMove("M.md", "F/M.md");
  server.beforeWrite = (p) => {
    if (p === "M.md") server.write(p, "uno\nfrom Claude\n");
    server.beforeWrite = null;
  };
  const r = await mac.sync();
  assert.deepEqual([r.movedRemote, r.errors], [[], []]);
  for (const side of [server, mac.fs]) {
    assert.equal(side.text("N.md"), "one\nfrom Claude\n");
    assert.equal(side.text("M.md"), "uno\nfrom Claude\n");
    assert.equal(side.text("F/N.md"), "one\n");
    assert.equal(side.text("F/M.md"), "uno\n");
  }
});

test("a new path taken on the server meanwhile is merged, not overwritten", async () => {
  const { server, mac, both } = setup();
  await both({ "N.md": "one\n" });
  mac.fs.userMove("N.md", "F/N.md");
  server.beforeWrite = () => {
    server.beforeWrite = null;
    server.write("F/N.md", "other\n");
  };
  const r = await mac.sync();
  assert.deepEqual([r.movedRemote, r.merged, r.deletedRemote], [[], ["F/N.md"], ["N.md"]]);
  assert.match(server.text("F/N.md")!, /one[^]*other/);
});

test("a local edit is not moved away or lost when the file moved elsewhere", async () => {
  const { server, mac, both } = setup();
  await both({ "N.md": "one\n", "M.md": "uno\n" });
  server.rename("N.md", "F/N.md");
  server.rename("M.md", "F/M.md");
  mac.fs.edit("N.md", "one\nmine\n"); // before the run
  mac.fs.beforeLocalWrite = (p) => {
    if (p === "M.md") mac.fs.edit(p, "uno\ntyping\n"), (mac.fs.beforeLocalWrite = null); // during it
  };
  const r = await mac.sync();
  assert.deepEqual([r.movedLocal, r.errors], [[], []]);
  assert.equal(mac.fs.text("N.md"), "one\nmine\n");
  assert.equal(mac.fs.text("M.md"), "uno\ntyping\n");
  await mac.sync();
  assert.equal(server.text("N.md"), "one\nmine\n");
  assert.equal(server.text("M.md"), "uno\ntyping\n");
  assert.equal(server.text("F/N.md"), "one\n");
});

test("a name already taken on the device is never overwritten by a move", async () => {
  const { server, mac, both } = setup();
  await both({ "a.png": "A" });
  server.rename("a.png", "F/a.png");
  mac.fs.edit("F/a.png", "mine");
  const r = await mac.sync();
  assert.deepEqual(r.movedLocal, []);
  assert.deepEqual(r.conflicts, [{ path: "F/a.png", copy: "F/a (conflict 2026-12-14 Mac).png" }]);
  assert.equal(mac.fs.text("F/a (conflict 2026-12-14 Mac).png"), "mine");
  assert.equal(mac.fs.text("F/a.png"), "A");
});

test("identical files: each is moved once, paired by the most similar path; a copy uploads", async () => {
  const { server, transfers, mac, phone, both } = setup();
  await both({ "Old/1/cover.png": "same", "Old/2/cover.png": "same", "one.png": "same" });
  mac.fs.userMove("Old/1/cover.png", "New/1/cover.png");
  mac.fs.userMove("Old/2/cover.png", "New/2/cover.png");
  mac.fs.userMove("one.png", "uno.png");
  mac.fs.edit("copy.png", "same");
  const r = await mac.sync();
  assert.equal(r.movedRemote.length, 3);
  assert.deepEqual(r.movedRemote.slice(0, 2), [{ from: "Old/1/cover.png", to: "New/1/cover.png" }, { from: "Old/2/cover.png", to: "New/2/cover.png" }]);
  assert.equal(r.uploaded.length, 1);
  assert.equal(transfers.length, 1);
  await phone.sync();
  const want = ["New/1/cover.png", "New/2/cover.png", "copy.png", "uno.png"];
  for (const files of [server.files, phone.fs.files]) assert.deepEqual([...files.keys()].sort(), want);
});

test("empty files and deletions are never taken for moves", async () => {
  const { mac, phone, both } = setup();
  await both({ "empty.md": "", "gone.md": "text\n" });
  mac.fs.files.delete("empty.md");
  mac.fs.files.delete("gone.md");
  mac.fs.edit("Untitled.md", "");
  const m = await mac.sync();
  assert.deepEqual([m.movedRemote, m.uploaded, m.deletedRemote], [[], ["Untitled.md"], ["empty.md", "gone.md"]]);
  const p = await phone.sync();
  assert.deepEqual([p.movedLocal, p.downloaded, p.deletedLocal], [[], ["Untitled.md"], ["empty.md", "gone.md"]]);
});

test("two files that swapped names still sync right", async () => {
  const { server, mac, phone, both } = setup();
  await both({ "a.md": "aaa\n", "b.md": "bbb\n" });
  mac.fs.userMove("a.md", "tmp");
  mac.fs.userMove("b.md", "a.md");
  mac.fs.userMove("tmp", "b.md");
  mac.fs.files.get("a.md")!.mtime++;
  await mac.sync();
  await phone.sync();
  for (const side of [server, phone.fs]) assert.deepEqual([side.text("a.md"), side.text("b.md")], ["bbb\n", "aaa\n"]);
});

test("moving most of the vault doesn't trip the safety stop, but deletions beside it still can", async () => {
  const { transfers, mac, phone, both } = setup();
  const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`Notes/N${i}.md`, `note ${i}\n`]));
  await both(files);
  for (const p of Object.keys(files)) mac.fs.userMove(p, `Archive/${p}`);
  assert.equal((await mac.sync()).movedRemote.length, 12);
  assert.equal((await phone.sync()).movedLocal.length, 12);
  assert.deepEqual(transfers, []);
  // 5 moved, 7 deleted: the 7 count.
  for (let i = 0; i < 5; i++) mac.fs.userMove(`Archive/Notes/N${i}.md`, `N${i}.md`);
  for (let i = 5; i < 12; i++) mac.fs.files.delete(`Archive/Notes/N${i}.md`);
  await assert.rejects(mac.sync(), (e: unknown) => e instanceof SafetyError && /missing 7 of 12/.test(e.message));
});

test("an older Worker without the move call: an upload and a delete, asked only once a run", async () => {
  const { server, mac, both } = setup();
  await both({ "a.md": "aaa\n", "b.md": "bbb\n" });
  server.canMove = false;
  mac.fs.userMove("a.md", "F/a.md");
  mac.fs.userMove("b.md", "F/b.md");
  server.requests = 0;
  const r = await mac.sync();
  assert.deepEqual([r.movedRemote, r.uploaded, r.deletedRemote, r.errors], [[], ["F/a.md", "F/b.md"], ["a.md", "b.md"], []]);
  assert.equal(server.requests, 6, "manifest, one move call, two puts, two deletes");
});

test("a move whose answer is lost ends right, whether or not the server made it", async () => {
  for (const reached of [true, false]) {
    const { server, mac, both } = setup();
    await both({ "a.md": "aaa\n" });
    mac.fs.userMove("a.md", "F/a.md");
    server.move = async (from, to) => {
      if (reached) server.rename(from, to);
      throw new Error("network down");
    };
    const r = await mac.sync();
    assert.deepEqual(r.errors, []);
    assert.deepEqual([...server.files.keys()], ["F/a.md"]);
    quiet(await mac.sync());
  }
});

test("a run cut off after moving keeps nothing wrong: the next run adopts the files", async () => {
  const { transfers, mac, both } = setup();
  await both({ "a.md": "aaa\n" });
  mac.fs.userMove("a.md", "F/a.md");
  const save = mac.store.save.bind(mac.store);
  mac.store.save = async () => {
    throw new Error("app closed");
  };
  await assert.rejects(mac.sync());
  mac.store.save = save;
  const r = await mac.sync();
  assert.deepEqual([r.adopted, r.errors], [1, []]);
  assert.deepEqual(transfers, []);
  quiet(await mac.sync());
});

test("pairMoves: same contents only, most similar path first, no path used twice", () => {
  const c = (key: string, ...paths: string[]) => paths.map((path) => ({ path, key }));
  assert.deepEqual(pairMoves([...c("k", "a/x.md"), ...c("j", "b.md")], [...c("k", "c/y.md"), ...c("i", "b2.md")]), [{ from: "a/x.md", to: "c/y.md" }]);
  assert.deepEqual(pairMoves(c("k", "a/x.md", "b/y.md"), c("k", "z/y.md")), [{ from: "b/y.md", to: "z/y.md" }]);
  assert.deepEqual(pairMoves(c("k", "a.md"), c("k", "b.md", "c.md")), [{ from: "a.md", to: "b.md" }]);
  assert.deepEqual(pairMoves(c("k", "a.md"), []), []);
  const many = Array.from({ length: 3000 }, (_, i) => i);
  assert.equal(pairMoves(c("k", ...many.map((i) => `a/${i}.md`)), c("k", ...many.map((i) => `b/${i}.md`))).every((m) => m.to === m.from.replace("a/", "b/")), true);
});

test("the move request, and what each answer means", async () => {
  const seen: HttpRequest[] = [];
  const answer = (status: number, body: unknown, type = "application/json") => ({
    status,
    headers: { "Content-Type": type },
    body: new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body)).buffer as ArrayBuffer,
  });
  const answers = [
    answer(200, { path: "é/b.md", from: "a.md", etag: "e1", size: 1, mtime: 2 }),
    answer(412, { error: "CHANGED", etag: "e2" }),
    answer(409, { error: "EXISTS" }),
    answer(404, "Not found\n", "text/plain"),
    answer(500, "boom", "text/plain"),
  ];
  const remote = new WorkerRemote(async (req) => (seen.push(req), answers.shift()!), { serverUrl: "https://sync.example", clientId: "id", clientSecret: "s" });
  const move = () => remote.move("a.md", "é/b.md", "e1", 2500);
  assert.deepEqual(await move(), { ok: true, etag: "e1" });
  assert.deepEqual([seen[0].method, seen[0].url, seen[0].headers["If-Match"], seen[0].headers["X-Mtime"]], ["POST", "https://sync.example/sync/move", '"e1"', "2.5"]);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(seen[0].body)), { from: "a.md", to: "é/b.md" });
  assert.deepEqual(await move(), { ok: false, unsupported: false });
  assert.deepEqual(await move(), { ok: false, unsupported: false });
  assert.deepEqual(await move(), { ok: false, unsupported: true });
  await assert.rejects(move(), /Server error 500/);
});

test("an edit made after the run began is never taken for the moved contents", async () => {
  const { server, mac, both } = setup();
  await both({ "N.md": "one\n" });
  server.rename("N.md", "F/N.md");
  const list = mac.fs.list.bind(mac.fs);
  mac.fs.list = async () => {
    const files = await list();
    mac.fs.list = list;
    mac.fs.edit("N.md", "one\nlate\n");
    return files;
  };
  await mac.sync();
  await mac.sync();
  assert.equal(mac.fs.text("N.md"), "one\nlate\n");
  assert.equal(server.text("N.md"), "one\nlate\n");
  assert.equal(server.text("F/N.md"), "one\n");
});
