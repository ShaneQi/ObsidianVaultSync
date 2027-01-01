import { Modal, Notice, Platform, Plugin, PluginSettingTab, Setting, requestUrl, type App, type TAbstractFile } from "obsidian";
import { SafetyError, SyncEngine, type SyncReport } from "./engine.ts";
import { AdapterLogFiles, AdapterStore, ObsidianFs, isHidden } from "./obsidian-fs.ts";
import { WorkerRemote, type Http } from "./remote.ts";
import { SyncLog, formatRun, summarize as summary } from "./sync-log.ts";

interface Settings {
  serverUrl: string;
  clientId: string;
  clientSecret: string;
  deviceName: string;
  /** Same choices as Remotely Save: -1 (off), 1, 5, 10 or 30 minutes. */
  autoRunEveryMilliseconds: number;
  /** -1 (off), 1, 10 or 30 seconds after Obsidian starts. */
  initRunAfterMilliseconds: number;
  /** Sync a few seconds after a file changes. */
  syncOnSave: boolean;
}

const DEFAULTS: Settings = {
  serverUrl: "",
  clientId: "",
  clientSecret: "",
  deviceName: Platform.isIosApp ? "iPhone" : Platform.isMacOS ? "Mac" : Platform.isMobile ? "Mobile" : "Desktop",
  autoRunEveryMilliseconds: 60_000,
  initRunAfterMilliseconds: 1_000,
  syncOnSave: true,
};

const SYNC_ON_SAVE_DELAY_MS = 5_000;

const http: Http = async (req) => {
  const res = await requestUrl({ url: req.url, method: req.method, headers: req.headers, body: req.body, throw: false });
  return { status: res.status, headers: res.headers, body: res.arrayBuffer };
};

export default class VaultSyncPlugin extends Plugin {
  declare settings: Settings;
  private running = false;
  private rerun = false;
  /** What started the queued rerun, if any. */
  private rerunTrigger = "on save";
  private saveTimer: number | null = null;
  private autoTimer: number | null = null;
  private statusBar: HTMLElement | null = null;
  lastReport: SyncReport | null = null;
  lastError: string | null = null;
  lastRun: Date | null = null;
  store!: AdapterStore;
  log!: SyncLog;

  async onload() {
    this.settings = { ...DEFAULTS, ...(await this.loadData()) };
    const pluginDir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    this.store = new AdapterStore(this.app, pluginDir);
    // Under the config folder, which starts with a dot, so the sync never picks it up.
    this.log = new SyncLog(new AdapterLogFiles(this.app), `${pluginDir}/logs`);
    this.addSettingTab(new SettingsTab(this.app, this));
    this.statusBar = this.addStatusBarItem();
    this.setStatus("idle");

    this.addRibbonIcon("refresh-cw", "Sync vault now", () => this.sync());
    this.addCommand({ id: "sync-now", name: "Sync now", icon: "refresh-cw", callback: () => this.sync() });
    this.addCommand({ id: "sync-now-force", name: "Sync now (allow mass deletion)", icon: "shield-alert", callback: () => this.sync({ force: true, trigger: "manual, mass deletion allowed" }) });
    this.addCommand({ id: "show-report", name: "Show last sync report", icon: "file-text", callback: () => new ReportModal(this.app, this).open() });
    this.addCommand({ id: "show-log", name: "Show sync log", icon: "scroll-text", callback: () => new LogModal(this.app, this).open() });
    this.addCommand({ id: "rebuild-search-index", name: "Rebuild server search index", icon: "database", callback: () => this.rebuildIndex() });

    const changed = (f: TAbstractFile) => {
      if (this.settings.syncOnSave && !isHidden(f.path)) this.scheduleSoon();
    };
    this.app.workspace.onLayoutReady(() => {
      // Registered after the vault has loaded, so startup doesn't count as edits.
      this.registerEvent(this.app.vault.on("modify", changed));
      this.registerEvent(this.app.vault.on("create", changed));
      this.registerEvent(this.app.vault.on("delete", changed));
      this.registerEvent(this.app.vault.on("rename", changed));
      if (this.settings.initRunAfterMilliseconds > 0) {
        window.setTimeout(() => this.sync({ quiet: true, trigger: "startup" }), this.settings.initRunAfterMilliseconds);
      }
    });
    this.applySchedule();
  }

  onunload() {
    if (this.saveTimer) window.clearTimeout(this.saveTimer);
  }

  applySchedule() {
    if (this.autoTimer) window.clearInterval(this.autoTimer);
    this.autoTimer = null;
    if (this.settings.autoRunEveryMilliseconds > 0) {
      this.autoTimer = window.setInterval(() => this.sync({ quiet: true, trigger: "timer" }), this.settings.autoRunEveryMilliseconds);
      this.registerInterval(this.autoTimer);
    }
  }

  private scheduleSoon(trigger = "on save") {
    if (this.running) {
      this.rerun = true;
      this.rerunTrigger = trigger;
      return;
    }
    if (this.saveTimer) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      this.sync({ quiet: true, trigger });
    }, SYNC_ON_SAVE_DELAY_MS);
  }

  private setStatus(text: string) {
    this.statusBar?.setText(`Sync: ${text}`);
  }

  private configured() {
    const s = this.settings;
    return s.serverUrl.trim() && s.clientId.trim() && s.clientSecret.trim();
  }

  private reindexing = false;

  /** Rebuilds the server's search index in batches, with progress in a notice. */
  async rebuildIndex() {
    if (this.reindexing) return;
    this.reindexing = true;
    const notice = new Notice("Vault Sync: rebuilding the server's search index…", 0);
    try {
      const updated = await new WorkerRemote(http, this.settings).reindex((pending) =>
        notice.setMessage(`Vault Sync: rebuilding the server's search index… ${pending} files left`),
      );
      notice.hide();
      new Notice(`Vault Sync: search index is up to date (${updated} files updated).`);
    } catch (e) {
      notice.hide();
      new Notice(`Vault Sync: ${e instanceof Error ? e.message : e}`, 10_000);
    } finally {
      this.reindexing = false;
    }
  }

  async sync({ quiet = false, force = false, trigger = "manual" } = {}) {
    if (!this.configured()) {
      if (!quiet) new Notice("Vault Sync: set the server URL and service token in the plugin settings first.");
      return;
    }
    if (this.running) {
      this.rerun = true;
      this.rerunTrigger = "requested during a sync";
      return;
    }
    this.running = true;
    this.setStatus("syncing…");
    const device = this.settings.deviceName.trim() || DEFAULTS.deviceName;
    const engine = new SyncEngine(new ObsidianFs(this.app), new WorkerRemote(http, this.settings), this.store, { deviceName: device });
    const started = new Date();
    try {
      const r = await engine.run({ force });
      this.lastReport = r;
      this.lastError = null;
      this.lastRun = new Date();
      void this.log.write(formatRun({ device, trigger, started, finished: this.lastRun }, { report: r }));
      this.setStatus(r.errors.length ? `${r.errors.length} errors` : r.conflicts.length ? `${r.conflicts.length} conflicts` : "synced");
      if (r.conflicts.length) {
        const list = r.conflicts.map((c) => (c.copy ? `${c.path} (kept your copy as ${c.copy})` : `${c.path} (search for <<<<<<<)`)).join("\n");
        new Notice(`Vault Sync: both sides changed the same lines.\n${list}`, 15_000);
      }
      if (r.renamed.length) {
        const list = r.renamed.map((x) => `${x.from} → ${x.to}`).join("\n");
        new Notice(`Vault Sync: renamed ${r.renamed.length} files whose names other devices can't use (\\ : * ? " < > |).\n${list}`, 15_000);
      }
      if (r.badNames.length) {
        new Notice(`Vault Sync: ${r.badNames.length} files on the server have names this device can't use (\\ : * ? " < > |). Rename them on the server or on the device that made them.\n${r.badNames.join("\n")}`, 15_000);
      }
      if (r.errors.length) new Notice(`Vault Sync: ${r.errors.length} files failed and will be retried.\n${r.errors[0].path}: ${r.errors[0].message}`, 10_000);
      if (!quiet) new Notice(`Vault Sync: ${summary(r)}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.lastError = message;
      this.lastRun = new Date();
      void this.log.write(formatRun({ device, trigger, started, finished: this.lastRun }, { error: message, stopped: e instanceof SafetyError }));
      this.setStatus(e instanceof SafetyError ? "stopped" : "failed");
      if (!quiet || e instanceof SafetyError) new Notice(`Vault Sync: ${message}`, e instanceof SafetyError ? 0 : 8_000);
      console.warn("Vault Sync failed:", e);
    } finally {
      this.running = false;
      if (this.rerun) {
        this.rerun = false;
        this.scheduleSoon(this.rerunTrigger);
        this.rerunTrigger = "on save";
      }
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

class ReportModal extends Modal {
  private plugin: VaultSyncPlugin;
  constructor(app: App, plugin: VaultSyncPlugin) {
    super(app);
    this.plugin = plugin;
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Last sync" });
    const p = this.plugin;
    if (!p.lastRun) {
      contentEl.createEl("p", { text: "No sync has run since Obsidian started." });
      return;
    }
    contentEl.createEl("p", { text: `At ${p.lastRun.toLocaleString()}` });
    if (p.lastError) contentEl.createEl("p", { text: `Failed: ${p.lastError}` });
    const r = p.lastReport;
    if (!r || p.lastError) return;
    contentEl.createEl("p", { text: summary(r) });
    const section = (title: string, items: string[]) => {
      if (!items.length) return;
      contentEl.createEl("h4", { text: title });
      const ul = contentEl.createEl("ul");
      for (const i of items) ul.createEl("li", { text: i });
    };
    section("Conflicts", r.conflicts.map((c) => (c.copy ? `${c.path}: your version kept as ${c.copy}` : `${c.path}: ${c.count} conflict(s) marked in the note`)));
    section("Merged", r.merged);
    section("Uploaded", r.uploaded);
    section("Downloaded", r.downloaded);
    section("Moved on this device (moved elsewhere)", r.movedLocal.map((x) => `${x.from} → ${x.to}`));
    section("Moved on the server (moved here)", r.movedRemote.map((x) => `${x.from} → ${x.to}`));
    section("Deleted on this device (moved to trash)", r.deletedLocal);
    section("Deleted on the server (old version kept in .history/)", r.deletedRemote);
    section("Renamed for other devices", r.renamed.map((x) => `${x.from} → ${x.to}`));
    section("Not downloaded: name this device can't use", r.badNames);
    section("Left for the next run", r.skipped.map((s) => `${s.path}: ${s.reason}`));
    section("Errors", r.errors.map((e) => `${e.path}: ${e.message}`));
  }
  onClose() {
    this.contentEl.empty();
  }
}

class LogModal extends Modal {
  private plugin: VaultSyncPlugin;
  constructor(app: App, plugin: VaultSyncPlugin) {
    super(app);
    this.plugin = plugin;
  }
  async onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: "Sync log" });
    contentEl.createEl("p", { text: `Newest first. Kept on this device only, in ${this.plugin.log.path()} (about 10 MB at most).` });
    const pre = contentEl.createEl("pre", { text: "Loading…" });
    pre.style.whiteSpace = "pre-wrap";
    pre.style.userSelect = "text";
    pre.style.fontSize = "var(--font-smallest)";
    const entries = await this.plugin.log.recent(200).catch((e) => [`Couldn't read the log: ${e instanceof Error ? e.message : e}`]);
    pre.setText(entries.length ? entries.join("\n") : "No sync has been logged yet.");
  }
  onClose() {
    this.contentEl.empty();
  }
}

class SettingsTab extends PluginSettingTab {
  private plugin: VaultSyncPlugin;
  constructor(app: App, plugin: VaultSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;
    const save = () => this.plugin.saveSettings();

    new Setting(containerEl).setHeading().setName("Server");
    new Setting(containerEl)
      .setName("Server URL")
      .setDesc("The obsidian-vault-mcp Worker, for example https://obsidian-vault-mcp.example.com")
      .addText((t) => t.setValue(s.serverUrl).onChange(async (v) => ((s.serverUrl = v), await save())));
    new Setting(containerEl)
      .setName("Access client ID")
      .setDesc("From Zero Trust > Access > Service credentials. One token per device.")
      .addText((t) => t.setValue(s.clientId).onChange(async (v) => ((s.clientId = v), await save())));
    new Setting(containerEl)
      .setName("Access client secret")
      .addText((t) => {
        t.inputEl.type = "password";
        t.setValue(s.clientSecret).onChange(async (v) => ((s.clientSecret = v), await save()));
      });
    new Setting(containerEl)
      .setName("Device name")
      .setDesc("Labels this device's side in conflict markers and conflict copies.")
      .addText((t) => t.setValue(s.deviceName).onChange(async (v) => ((s.deviceName = v), await save())));

    new Setting(containerEl).setHeading().setName("When to sync");
    new Setting(containerEl)
      .setName("Schedule for auto run")
      .setDesc("Sync on a timer while Obsidian is open.")
      .addDropdown((d) =>
        d
          .addOptions({ "-1": "(not set)", "60000": "every 1 minute", "300000": "every 5 minutes", "600000": "every 10 minutes", "1800000": "every 30 minutes" })
          .setValue(String(s.autoRunEveryMilliseconds))
          .onChange(async (v) => {
            s.autoRunEveryMilliseconds = Number(v);
            await save();
            this.plugin.applySchedule();
          }),
      );
    new Setting(containerEl)
      .setName("Run once on start up automatically")
      .setDesc("Takes effect on the next start of Obsidian.")
      .addDropdown((d) =>
        d
          .addOptions({ "-1": "(not set)", "1000": "sync once after 1 second of start up", "10000": "sync once after 10 seconds of start up", "30000": "sync once after 30 seconds of start up" })
          .setValue(String(s.initRunAfterMilliseconds))
          .onChange(async (v) => ((s.initRunAfterMilliseconds = Number(v)), await save())),
      );
    new Setting(containerEl)
      .setName("Sync on save")
      .setDesc(`Sync ${SYNC_ON_SAVE_DELAY_MS / 1000} seconds after you stop changing files.`)
      .addToggle((t) => t.setValue(s.syncOnSave).onChange(async (v) => ((s.syncOnSave = v), await save())));

    new Setting(containerEl).setHeading().setName("Maintenance");
    new Setting(containerEl)
      .setName("Test connection")
      .setDesc("Lists the server's files without changing anything.")
      .addButton((b) =>
        b.setButtonText("Test").onClick(async () => {
          try {
            const files = await new WorkerRemote(http, s).manifest();
            new Notice(`Vault Sync: connected. The server has ${files.length} files.`);
          } catch (e) {
            new Notice(`Vault Sync: ${e instanceof Error ? e.message : e}`, 10_000);
          }
        }),
      );
    new Setting(containerEl)
      .setName("Rebuild server search index")
      .setDesc("Re-reads changed files into the server's search index (used by Claude's search_notes and the web editor), 200 files per request until done.")
      .addButton((b) => b.setButtonText("Rebuild").onClick(() => this.plugin.rebuildIndex()));
    new Setting(containerEl)
      .setName("Sync log")
      .setDesc("Every sync run on this device, with the files it changed. Kept on this device only and capped at about 10 MB.")
      .addButton((b) => b.setButtonText("Show").onClick(() => new LogModal(this.app, this.plugin).open()));
    new Setting(containerEl)
      .setName("Reset sync state")
      .setDesc("Forgets what was last synced. The next run matches identical files again and merges different ones with conflict markers; nothing is deleted.")
      .addButton((b) =>
        b.setButtonText("Reset").setWarning().onClick(async () => {
          await this.plugin.store.reset();
          new Notice("Vault Sync: sync state reset.");
        }),
      );
  }
}
