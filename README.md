# Vault Merge Sync

An Obsidian plugin (desktop and iOS) that syncs a vault to a Cloudflare R2 bucket
through the `obsidian-vault-sync` Worker of [ObsidianVaultMCP](https://github.com/ShaneQi/ObsidianVaultMCP), and
**merges** edits made on different devices, in the web editor, or by Claude through the MCP server,
instead of keeping only the newest copy as Remotely Save does.

Free: Workers free plan, R2 free tier, Cloudflare Access free plan.

```
Obsidian (Mac, iPhone) --this plugin--> Access --> obsidian-vault-sync /sync/* --+
Browser ------------------------------> Access --> obsidian-vault-web            --+--> R2 "obsidian-kb"
Claude -------------------------------> Access --> obsidian-vault-mcp /mcp        --+
```

## How it works

- The bucket keeps the same layout as with Remotely Save: one plain object per vault
  path. The MCP tools keep working unchanged.
- Each device remembers, per file, the version it last agreed on with the server (the
  *base*: server etag, content hash, and the text itself for notes). Plugin state lives
  in `.obsidian/plugins/vault-merge-sync/state/` and never syncs.
- A run lists the server, scans the vault, and compares both with the base:

  | Device vs base | Server vs base | Action |
  |---|---|---|
  | unchanged | unchanged | nothing |
  | changed or new | unchanged or missing | upload |
  | unchanged | changed or new | download |
  | changed | changed | **merge** |
  | deleted | unchanged | delete on the server (old version kept in `.history/`) |
  | unchanged | deleted | move to the trash on the device |
  | deleted | changed | download (an edit wins over a delete) |
  | changed | deleted | upload again |

- Every upload and delete carries the etag it was based on. If the server changed
  meanwhile (another device, the web editor, or Claude), the Worker answers `412` and the plugin fetches
  the new version and merges again. Nothing is overwritten unseen.
- You can keep editing during a run. Before it replaces or trashes a file on the device, the
  plugin compares the file's contents with the base, and it writes only if they are still the
  same. An edit made meanwhile is merged or uploaded like any other, in the same run or the next.
- A run that would delete more than half of a vault of 10 or more files stops before
  changing anything (command "Sync now (allow mass deletion)" overrides). Recognised moves
  don't count as deletions, so renaming a big folder doesn't trip it.

### Moves

A moved or renamed file syncs as a move: its contents aren't uploaded or downloaded again.
A run recognises one by a path that is gone and a new path with the same contents, so it
works for moves in Obsidian and in Finder or the Files app, and for whole folders.

- **Moved on this device:** the plugin asks the Worker to move the file (`POST /sync/move`,
  with the etag it knows and only if the new path is free).
- **Moved elsewhere** (another device, the web editor, Claude's `move_note`, the companion
  Worker): the new path has the etag this device already holds, so the plugin moves its own
  copy. It doesn't touch links in other notes; those were updated where the move was made and
  arrive as ordinary edits. A file edited here since, or a name already taken here, is never
  overwritten.
- **Falls back** to an upload or download plus a delete when a file was both moved and
  changed before the sync (including a note whose own links were rewritten by the move), when
  it takes the name of another synced file (swapped names), when the server's copy changed
  meanwhile, or when the Worker is older and has no `/sync/move`. Empty files always do, as
  they have nothing to transfer.
- Files with identical contents are paired by the most similar path. Any pairing gives the
  same result; only the names in the logs could differ.
- As before, a file's `.history/` stays under its old path, and a move made outside Obsidian
  doesn't update links to the file.

### Merging

Notes (`.md`, `.txt`, up to 1 MB) are merged line by line against the base, the way Git
merges:

- Different lines changed on each side: both changes kept.
- Neighbouring lines edited on each side (two front matter properties): both kept.
- One side edits a line while the other appends below it (Claude's `append_note`): both kept.
- Both sides append at the end: both kept, this device's lines first.
- The same lines changed differently: **both versions stay in the note** between markers,
  and a notice names the note:

  ```
  <<<<<<< iPhone
  - buy oat milk
  =======
  - buy almond milk
  >>>>>>> server
  ```

  Search the vault for `<<<<<<<` to find open conflicts; edit the block to what you want.

Other files (images, PDFs, `.canvas`) are not merged: the server's version keeps the
name and this device's version is saved beside it as
`name (conflict 2026-12-14 iPhone).ext`.

File names: Obsidian can't create a file whose name has `\ / :` on any device, or
`* ? " < > |` (or a trailing dot or space) on Windows, but macOS and iOS can hold such
files on disk (a `/` typed in Finder is a `:` on disk). So before a run uploads anything,
the plugin renames such a device file, replacing each of those characters with `-`
(`W:EGFR.pdf` becomes `W-EGFR.pdf`; a number is added if the name is taken), and shows
what it renamed. Links to it update if Obsidian's "Automatically update internal links"
is on. A server file with such a name is not downloaded and is listed in a notice instead
of failing on every run. The server fixes these by itself: new files with such names are
saved under the safe name when they're uploaded (by an older plugin, the web editor or
Claude), and the sync Worker's hourly cron renames any that are left (updating links), so
the notice clears within the hour and the next run downloads the renamed file.

## Setup

### 1. Worker

Deploy ObsidianVaultMCP (it deploys the `obsidian-vault-sync` Worker too), then (see its
README, "Sync API"):

1. Zero Trust > Access > Service credentials > **Service Tokens**: create one token per
   device, for example `obsidian-mac` and `obsidian-iphone`. Copy each Client ID and
   Client Secret (the secret is shown once).
2. Give `obsidian-vault-sync` its own custom domain, e.g. `obsidian-vault-sync.shaneqi.com`.
3. Zero Trust > Access > Applications: an application on that domain (here "Service
   tokens") with a policy whose action is **Service Auth** and that includes those tokens.
4. On `obsidian-vault-sync`, set `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` (that app's
   AUD). There is no on/off switch: the domain and the Access app are what let devices in.

### 2. Install the plugin

The plugin is not in the community store. Install it with
[BRAT](https://github.com/TfTHacker/obsidian42-brat) (free, works on iOS):

1. Community plugins > Browse > install and enable **BRAT**.
2. BRAT > Add beta plugin > `ShaneQi/ObsidianVaultSync`.
3. Enable **Vault Merge Sync**.

Or by hand on a desktop: copy `main.js` and `manifest.json` from the latest release into
`<vault>/.obsidian/plugins/vault-merge-sync/` and enable it.

### 3. Settings

| Setting | Default | |
|---|---|---|
| Server URL | | The sync Worker, `https://obsidian-vault-sync.shaneqi.com` (not the MCP hostname) |
| Access client ID / secret | | This device's service token |
| Device name | iPhone / Mac | Labels this side in conflict markers and copies |
| Schedule for auto run | every 1 minute | Same choices as Remotely Save: off, 1, 5, 10, 30 minutes |
| Run once on start up automatically | after 1 second | Off, 1, 10 or 30 seconds |
| Sync on save | on | Syncs 5 seconds after you stop changing files |

**Test connection** lists the server without changing anything. **Reset sync state**
forgets the bases: the next run matches identical files again and marks differences as
conflicts; it never deletes. **Rebuild server search index** has the server re-read
changed files into its D1 search index (Claude's `search_notes`, the web editor), 200
files per request until done (`POST /sync/reindex`). The server also does this hourly by
itself, so it's only needed when search misses files.

Commands: *Sync now*, *Sync now (allow mass deletion)*, *Show last sync report*,
*Show sync log*, *Rebuild server search index*. The
status bar shows the last result.

### Sync log

Every run is logged on the device, in `.obsidian/plugins/vault-merge-sync/logs/`: one
entry per run with its time, device, what started it (manual, timer, startup, on save),
how long it took, the outcome, and one line per file it uploaded, downloaded, merged, moved,
deleted, skipped or failed. A failed or stopped run logs its error. `sync.log` grows to
2 MB, then rotates to `sync.1.log` … `sync.4.log`, so all of them together stay at
about 10 MB. The folder is under `.obsidian`, so the log itself never syncs. *Show sync
log* (or Settings → Maintenance → Sync log) shows the newest 200 entries.

## Moving from Remotely Save

Both use the same bucket layout, so nothing moves.

1. On the Mac: run a last Remotely Save sync, then turn Remotely Save **off** (disable
   the plugin; don't let both run).
2. Install and set up this plugin, then *Sync now*. The first run compares each local
   file's MD5 with the server's etag: identical files are recorded with no transfer;
   different ones are merged with conflict markers so nothing is lost.
3. Repeat on the iPhone.
4. Check the case that used to lose edits: edit one note on the phone offline, edit
   another line of it on the Mac, ask Claude to append to it, then sync both. All three
   edits should be in the note.
5. Uninstall Remotely Save everywhere. Delete `_remotely-save-metadata-on-remote.json`
   and `.bin` from the bucket if you like (the Worker ignores them).

To go back: disable this plugin and enable Remotely Save; the bucket is unchanged.

## Limits

- Syncs only while Obsidian is open (iOS doesn't run plugins in the background).
- `.obsidian/` (settings, plugins, themes) and other dot folders are not synced.
- Empty folders are not synced.
- Paths differing only in letter case are different files on R2 but the same file on a
  Mac; avoid them.
- R2 free tier: one manifest request per run (one R2 list per 1,000 files), plus one
  request per changed file.

## Development

```sh
npm install
npm test          # node --test on the engine and merge, with in-memory device and server
npm run build     # typecheck + bundle to main.js
npm run dev       # rebuild on change
```

| File | What |
|---|---|
| `src/engine.ts` | One sync run: decisions, conditional writes, retries, safety stop |
| `src/moves.ts` | Pairs gone and new paths with the same contents into moves |
| `src/merge.ts` | Line-based 3-way merge (node-diff3) with conflict markers |
| `src/remote.ts` | Client for the Worker's `/sync/*` API through Access |
| `src/obsidian-fs.ts` | Vault access (careful writes that never clobber typing) and the state store |
| `src/main.ts` | Plugin, settings, schedule, notices, report |
| `src/sync-log.ts` | The on-device sync log with 10 MB rotation |
| `src/types.ts` | Interfaces between the engine and its device, server and store |

CI runs `npm test` and `npm run build` on every pull request. Releases are automatic: every push to `main` (a merged pull request or a direct push) publishes the next patch
version (`0.1.4` → `0.1.5`). The Release workflow sets the version in `manifest.json`,
`package.json` and `versions.json`, commits that to `main`, tags it, and attaches
`main.js` and `manifest.json` to the GitHub release, which BRAT installs. The workflow's
own version commit doesn't release again. The Release workflow runs the tests and build
first, so a push that fails them publishes nothing. For a new minor or major version, push a tag such as
`0.2.0` by hand; the next push to `main` then releases `0.2.1`.
