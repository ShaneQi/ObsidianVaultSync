import { test } from "node:test";
import assert from "node:assert/strict";
import { RemoteError, WorkerRemote, type HttpRequest } from "../src/remote.ts";

const settings = { serverUrl: "https://sync.example/", clientId: "id", clientSecret: "secret" };
const json = (status: number, body: unknown) => ({
  status,
  headers: { "Content-Type": "application/json" },
  body: new TextEncoder().encode(JSON.stringify(body)).buffer as ArrayBuffer,
});

test("reindex repeats POST /sync/reindex until done, with the service token", async () => {
  const seen: HttpRequest[] = [];
  const answers = [
    { indexed: 200, removed: 0, pending: 250, done: false },
    { indexed: 200, removed: 1, pending: 50, done: false },
    { indexed: 50, removed: 0, pending: 0, done: true },
  ];
  const remote = new WorkerRemote(async (req) => (seen.push(req), json(200, answers.shift())), settings);
  const progress: number[] = [];
  assert.equal(await remote.reindex((p) => progress.push(p)), 451);
  assert.deepEqual(progress, [250, 50]);
  assert.equal(seen.length, 3);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].url, "https://sync.example/sync/reindex");
  assert.equal(seen[0].headers["CF-Access-Client-Id"], "id");
});

test("reindex explains an old server (404)", async () => {
  const remote = new WorkerRemote(async () => json(404, { error: "Not found" }), settings);
  await assert.rejects(remote.reindex(), (e: unknown) => e instanceof RemoteError && /update the obsidian-vault-sync Worker/.test((e as Error).message));
});
