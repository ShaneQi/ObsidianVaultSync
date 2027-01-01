// ObsidianFs on a stand-in for Obsidian's vault: saves that land between a
// careful write's check and the write itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { dec, enc } from "./helpers/fakes.ts";

// The "obsidian" package holds only types, so give the import something to run.
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "obsidian"
      ? { url: "data:text/javascript,export const normalizePath = (p) => p; export class TFile {}", shortCircuit: true }
      : next(specifier, context),
});
const { ObsidianFs } = await import("../src/obsidian-fs.ts");

function setup(path: string, content: string | Uint8Array) {
  const files = new Map([[path, typeof content === "string" ? enc(content) : content]]);
  const calls: string[] = [];
  const vault = {
    /** Called once the check has read the file: the user saves right then. */
    afterRead: () => {},
    getFileByPath: (p: string) => (files.has(p) ? { path: p } : null),
    readBinary: async (f: { path: string }) => {
      const data = files.get(f.path)!.slice();
      vault.afterRead();
      return data.buffer;
    },
    modifyBinary: async (f: { path: string }, data: ArrayBuffer) => {
      calls.push("modifyBinary");
      files.set(f.path, new Uint8Array(data));
    },
    process: async (f: { path: string }, fn: (data: string) => string) => {
      calls.push("process");
      files.set(f.path, enc(fn(dec(files.get(f.path)!))));
    },
  };
  const fs = new ObsidianFs({ vault } as unknown as ConstructorParameters<typeof ObsidianFs>[0]);
  return { fs, files, vault, calls };
}

test("a note is replaced in one step with the check, so a save in between is kept", async () => {
  const { fs, files, vault, calls } = setup("N.md", "a\n");
  assert.equal(await fs.writeIfUnchanged("N.md", enc("server é\n"), enc("a\n")), true);
  assert.equal(dec(files.get("N.md")!), "server é\n");
  vault.afterRead = () => files.set("N.md", enc("typed\n"));
  assert.equal(await fs.writeIfUnchanged("N.md", enc("newer\n"), enc("server é\n")), false);
  assert.equal(dec(files.get("N.md")!), "typed\n");
  assert.deepEqual(calls, ["process", "process"]);
});

test("files that aren't plain text, and notes whose bytes text calls might change, are written as bytes", async () => {
  for (const [path, old, data] of [
    ["img.png", new Uint8Array([0x89, 0xff]), new Uint8Array([0x89, 0xfe, 0])],
    ["bom.md", enc("\uFEFFa"), enc("\uFEFFb")],
    ["crlf.md", enc("a\r\n"), enc("b\r\n")],
  ] as const) {
    const { fs, files, calls } = setup(path, old);
    assert.equal(await fs.writeIfUnchanged(path, data, old), true);
    assert.deepEqual([files.get(path), calls], [data, ["modifyBinary"]]);
  }
});
