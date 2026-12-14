import { test } from "node:test";
import assert from "node:assert/strict";
import { SafetyError, SyncEngine, conflictName } from "../src/engine.ts";
import { FakeDevice, FakeServer, MemStore, dec, enc } from "./helpers/fakes.ts";

function setup() {
  const server = new FakeServer();
  const mk = (name: string) => {
    const fs = new FakeDevice();
    const store = new MemStore();
    const engine = new SyncEngine(fs, server, store, { deviceName: name, now: () => new Date("2026-12-14T12:00:00Z") });
    return { fs, store, sync: (force = false) => engine.run({ force }) };
  };
  return { server, mac: mk("Mac"), phone: mk("iPhone") };
}

test("a new note goes up from one device and down to the other", async () => {
  const { server, mac, phone } = setup();
  mac.fs.edit("Inbox.md", "# Inbox\n");
  assert.deepEqual((await mac.sync()).uploaded, ["Inbox.md"]);
  assert.equal(server.text("Inbox.md"), "# Inbox\n");
  assert.deepEqual((await phone.sync()).downloaded, ["Inbox.md"]);
  assert.equal(phone.fs.text("Inbox.md"), "# Inbox\n");
  // nothing left to do on either side
  for (const d of [mac, phone]) {
    const r = await d.sync();
    assert.deepEqual([r.uploaded, r.downloaded, r.merged], [[], [], []]);
  }
});

test("the lost-edit case: phone, Mac and Claude all edit one note between syncs, and all three survive", async () => {
  const { server, mac, phone } = setup();
  mac.fs.edit("Daily.md", "# Today\n- buy milk\n- call mom\n- gym\n");
  await mac.sync();
  await phone.sync();

  phone.fs.edit("Daily.md", "# Today\n- buy oat milk\n- call mom\n- gym\n"); // offline on the phone
  mac.fs.edit("Daily.md", "# Today\n- buy milk\n- call mom\n- gym at 6\n"); // on the Mac
  server.write("Daily.md", (server.text("Daily.md") ?? "") + "- added by Claude\n"); // MCP append

  const m = await mac.sync();
  assert.deepEqual(m.merged, ["Daily.md"]);
  const p = await phone.sync();
  assert.deepEqual(p.merged, ["Daily.md"]);
  await mac.sync();

  const want = "# Today\n- buy oat milk\n- call mom\n- gym at 6\n- added by Claude\n";
  assert.equal(server.text("Daily.md"), want);
  assert.equal(phone.fs.text("Daily.md"), want);
  assert.equal(mac.fs.text("Daily.md"), want);
  assert.deepEqual([...m.conflicts, ...p.conflicts], []);
});

test("the same line edited on two devices keeps both between markers", async () => {
  const { server, mac, phone } = setup();
  mac.fs.edit("N.md", "a\nb\nc\n");
  await mac.sync();
  await phone.sync();
  mac.fs.edit("N.md", "a\nmac\nc\n");
  phone.fs.edit("N.md", "a\nphone\nc\n");
  await mac.sync();
  const r = await phone.sync();
  assert.deepEqual(r.conflicts, [{ path: "N.md", count: 1 }]);
  const want = "a\n<<<<<<< iPhone\nphone\n=======\nmac\n>>>>>>> server\nc\n";
  assert.equal(phone.fs.text("N.md"), want);
  assert.equal(server.text("N.md"), want);
  await mac.sync();
  assert.equal(mac.fs.text("N.md"), want);
});

test("deletes propagate; an edit wins over a delete", async () => {
  const { server, mac, phone } = setup();
  mac.fs.edit("A.md", "a");
  mac.fs.edit("B.md", "b");
  await mac.sync();
  await phone.sync();

  phone.fs.files.delete("A.md");
  assert.deepEqual((await phone.sync()).deletedRemote, ["A.md"]);
  assert.deepEqual((await mac.sync()).deletedLocal, ["A.md"]);
  assert.deepEqual(mac.fs.trash, ["A.md"]);
  assert.equal(server.files.has("A.md"), false);

  // B: deleted on the phone while the Mac edits it
  phone.fs.files.delete("B.md");
  mac.fs.edit("B.md", "b edited");
  await mac.sync();
  const r = await phone.sync();
  assert.deepEqual(r.downloaded, ["B.md"]);
  assert.equal(phone.fs.text("B.md"), "b edited");

  // a server-side delete (MCP delete_note) reaches both
  server.files.delete("B.md");
  await mac.sync();
  await phone.sync();
  assert.equal(mac.fs.text("B.md"), undefined);
  assert.equal(phone.fs.text("B.md"), undefined);
});

test("a device edit uploads again over a server delete", async () => {
  const { server, mac } = setup();
  mac.fs.edit("A.md", "a");
  await mac.sync();
  server.files.delete("A.md");
  mac.fs.edit("A.md", "a2");
  assert.deepEqual((await mac.sync()).uploaded, ["A.md"]);
  assert.equal(server.text("A.md"), "a2");
});

test("first sync adopts identical files without transferring them, and merges different ones", async () => {
  const { server, mac } = setup();
  for (let i = 0; i < 5; i++) {
    const body = `note ${i}\n`;
    mac.fs.edit(`N${i}.md`, body);
    await server.put(`N${i}.md`, enc(body), null, 0); // what Remotely Save left (etag = MD5)
  }
  mac.fs.edit("Diff.md", "a\nlocal\n");
  server.write("Diff.md", "a\nremote\n");
  server.requests = 0;
  const r = await mac.sync();
  assert.equal(r.adopted, 5);
  assert.deepEqual(r.merged, ["Diff.md"]);
  assert.equal(server.requests, 3, "manifest, plus one get and one put for Diff.md");
  assert.equal(mac.fs.text("Diff.md"), "a\n<<<<<<< Mac\nlocal\n=======\nremote\n>>>>>>> server\n");
});

test("a run that would delete most of the vault stops before changing anything", async () => {
  const { server, mac } = setup();
  for (let i = 0; i < 12; i++) mac.fs.edit(`N${i}.md`, `${i}`);
  await mac.sync();
  server.files.clear();
  await assert.rejects(mac.sync(), SafetyError);
  assert.equal(mac.fs.files.size, 12);
  const r = await mac.sync(true);
  assert.equal(r.deletedLocal.length, 12);
});

test("other files: the server keeps the name, the device's copy is kept beside it", async () => {
  const { server, mac, phone } = setup();
  mac.fs.edit("img.png", "PNG1");
  await mac.sync();
  await phone.sync();
  mac.fs.edit("img.png", "PNG-mac");
  phone.fs.edit("img.png", "PNG-phone");
  await mac.sync();
  const r = await phone.sync();
  const copy = "img (conflict 2026-12-14 iPhone).png";
  assert.deepEqual(r.conflicts, [{ path: "img.png", copy }]);
  assert.equal(phone.fs.text("img.png"), "PNG-mac");
  assert.equal(phone.fs.text(copy), "PNG-phone");
  await phone.sync();
  assert.equal(server.text(copy), "PNG-phone");
});

test("a server change between the manifest and the upload is merged, not overwritten", async () => {
  const { server, mac } = setup();
  mac.fs.edit("N.md", "a\nb\n");
  await mac.sync();
  mac.fs.edit("N.md", "A\nb\n");
  let once = true;
  server.beforeWrite = (p) => {
    if (once) server.write(p, "a\nb\nfrom Claude\n");
    once = false;
  };
  const r = await mac.sync();
  assert.deepEqual(r.merged, ["N.md"]);
  assert.equal(server.text("N.md"), "A\nb\nfrom Claude\n");
  assert.equal(mac.fs.text("N.md"), "A\nb\nfrom Claude\n");
});

test("typing during a download skips the file until the next run", async () => {
  const { server, mac } = setup();
  mac.fs.edit("N.md", "a\n");
  await mac.sync();
  server.write("N.md", "a\nserver\n");
  mac.fs.beforeLocalWrite = (p) => mac.fs.edit(p, "a\ntyping\n");
  const r = await mac.sync();
  assert.deepEqual(r.skipped.map((s) => s.path), ["N.md"]);
  mac.fs.beforeLocalWrite = null;
  await mac.sync();
  assert.equal(mac.fs.text("N.md"), "a\ntyping\nserver\n");
  assert.equal(server.text("N.md"), "a\ntyping\nserver\n");
});

test("an interrupted run keeps the bases it saved and resumes cleanly", async () => {
  const { server, mac, phone } = setup();
  for (let i = 0; i < 30; i++) mac.fs.edit(`N${i}.md`, `${i}`);
  await mac.sync();
  // phone downloads, but the 20th get fails
  let n = 0;
  const get = server.get.bind(server);
  server.get = async (p: string) => {
    if (++n === 20) throw new Error("network down");
    return get(p);
  };
  const r = await phone.sync();
  assert.equal(r.errors.length, 1);
  server.get = get;
  const r2 = await phone.sync();
  assert.deepEqual(r2.downloaded.length, 1);
  assert.equal(phone.fs.files.size, 30);
});

test("conflict copy names", () => {
  const d = new Date("2026-12-14T00:00:00Z");
  assert.equal(conflictName("a/b/Pic.jpeg", "Mac", d), "a/b/Pic (conflict 2026-12-14 Mac).jpeg");
  assert.equal(conflictName("README", "Mac", d, 2), "README (conflict 2026-12-14 Mac 2)");
  assert.equal(dec(enc("x")), "x");
});
