import { test } from "node:test";
import assert from "node:assert/strict";
import { isUnsafePath, safePath } from "../src/names.ts";
import { SyncEngine } from "../src/engine.ts";
import { FakeDevice, FakeServer, MemStore, enc } from "./helpers/fakes.ts";

test("names other devices can't create are found and made safe", () => {
  assert.equal(isUnsafePath("Health/Q-CBC (INCLUDES DIFF:PLT).pdf"), true);
  assert.equal(isUnsafePath('a/what? "now" <x>|y*.md'), true);
  assert.equal(isUnsafePath("Folder./note.md"), true);
  assert.equal(isUnsafePath("Health/23-09-22-4286 HBV DNA, PCR QUANT.pdf"), false);
  assert.equal(isUnsafePath("Daily/2026-12-14.md"), false);
  assert.equal(safePath("Health/Q-CBC (INCLUDES DIFF:PLT).pdf"), "Health/Q-CBC (INCLUDES DIFF-PLT).pdf");
  assert.equal(safePath("Folder./a?.md"), "Folder/a-.md");
});

function setup() {
  const server = new FakeServer();
  const mk = (name: string) => {
    const fs = new FakeDevice();
    const engine = new SyncEngine(fs, server, new MemStore(), { deviceName: name });
    return { fs, sync: () => engine.run() };
  };
  return { server, mac: mk("Mac"), phone: mk("iPhone") };
}

test("a device renames a file with ':' before uploading it", async () => {
  const { server, mac, phone } = setup();
  mac.fs.files.set("Lab/W:EGFR.pdf", { data: enc("pdf"), mtime: 1 });
  const r = await mac.sync();
  assert.deepEqual(r.renamed, [{ from: "Lab/W:EGFR.pdf", to: "Lab/W-EGFR.pdf" }]);
  assert.deepEqual(r.uploaded, ["Lab/W-EGFR.pdf"]);
  assert.deepEqual([...server.files.keys()], ["Lab/W-EGFR.pdf"]);
  assert.deepEqual((await phone.sync()).downloaded, ["Lab/W-EGFR.pdf"]);
});

test("an already synced bad name is renamed on the server too, and a taken name gets a number", async () => {
  const { server, mac } = setup();
  server.write("A:B.md", "old");
  server.write("A-B.md", "other");
  // An old device synced it: the server has it, and so does this device.
  mac.fs.files.set("A:B.md", { data: enc("old"), mtime: 1 });
  mac.fs.files.set("A-B.md", { data: enc("other"), mtime: 1 });
  const r = await mac.sync();
  assert.deepEqual(r.renamed, [{ from: "A:B.md", to: "A-B 2.md" }]);
  assert.equal(server.text("A-B 2.md"), "old");
  assert.equal(server.text("A-B.md"), "other");
  // Adopted, not renamed: the bad name is still on the server until a run that knows it was synced.
  assert.equal(server.files.has("A:B.md"), true);
});

test("a bad name on the server is reported, not retried as an error", async () => {
  const { server, phone } = setup();
  server.write("Lab/DIFF:PLT.pdf.md", "note");
  const r = await phone.sync();
  assert.deepEqual(r.badNames, ["Lab/DIFF:PLT.pdf.md"]);
  assert.deepEqual(r.errors, []);
  assert.equal(phone.fs.files.size, 0);
});

test("a bad name this device already synced is renamed everywhere", async () => {
  const server = new FakeServer();
  const fs = new FakeDevice();
  const store = new MemStore();
  // An older plugin without renames synced "W:EGFR.pdf" up from this device.
  const old = new SyncEngine(Object.assign(fs, { rename: undefined }), server, store, { deviceName: "Old" });
  fs.files.set("W:EGFR.pdf", { data: enc("pdf"), mtime: 1 });
  await old.run();
  assert.equal(server.files.has("W:EGFR.pdf"), true);
  delete (fs as { rename?: unknown }).rename;
  const r = await new SyncEngine(fs, server, store, { deviceName: "New" }).run();
  assert.deepEqual(r.renamed, [{ from: "W:EGFR.pdf", to: "W-EGFR.pdf" }]);
  assert.deepEqual(r.movedRemote, [{ from: "W:EGFR.pdf", to: "W-EGFR.pdf" }]);
  assert.deepEqual([r.uploaded, r.deletedRemote], [[], []]);
  assert.deepEqual([...server.files.keys()], ["W-EGFR.pdf"]);
});
