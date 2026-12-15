// Sets the plugin version everywhere it is recorded:
// manifest.json, package.json, package-lock.json and versions.json.
// Usage: node scripts/set-version.mjs 0.1.2
import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
  console.error("usage: node scripts/set-version.mjs <major.minor.patch>");
  process.exit(1);
}
const read = (f) => JSON.parse(readFileSync(f, "utf8"));
const write = (f, v) => writeFileSync(f, JSON.stringify(v, null, 2) + "\n");

const manifest = read("manifest.json");
manifest.version = version;
write("manifest.json", manifest);

const pkg = read("package.json");
pkg.version = version;
write("package.json", pkg);

const lock = read("package-lock.json");
lock.version = version;
if (lock.packages?.[""]) lock.packages[""].version = version;
write("package-lock.json", lock);

const versions = read("versions.json");
versions[version] = manifest.minAppVersion;
write("versions.json", versions);

console.log(`version ${version} (minAppVersion ${manifest.minAppVersion})`);
