import { Notice, Plugin, TFile, TFolder } from "obsidian";
import { DEFAULT_SETTINGS, type CfSyncSettings } from "./types.ts";
import { getOrCreateDeviceId, KeychainSecrets } from "./secrets.ts";
import { LocalSyncJournal } from "./journal.ts";
import { SyncApiClient } from "./client.ts";
import { CfSyncEngine, type SyncStatusLabel } from "./syncEngine.ts";
import { CfSyncSettingTab } from "./settings.ts";
import { VersionHistoryModal } from "./historyModal.ts";

export default class CfSyncPlugin extends Plugin {
  settings: CfSyncSettings = { ...DEFAULT_SETTINGS };
  private secrets!: KeychainSecrets;
  private journal!: LocalSyncJournal;
  private client!: SyncApiClient;
  private engine!: CfSyncEngine;
  private statusEl: HTMLElement | null = null;

  override async onload(): Promise<void> {
    await this.loadSettings();

    this.secrets = new KeychainSecrets(this.app);
    this.journal = new LocalSyncJournal(this.app.vault.getName());
    await this.journal.init();

    const deviceId = getOrCreateDeviceId(this.app);
    this.client = new SyncApiClient(
      () => this.settings.workerUrl,
      () => this.settings.vaultId,
      () => this.secrets.resolve(this.settings).authToken,
    );

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("ocs-status-bar");
    this.statusEl.addEventListener("click", () => {
      void this.engine.syncAll().catch((err) => {
        new Notice(`Sync error: ${err instanceof Error ? err.message : String(err)}`);
      });
    });

    this.engine = new CfSyncEngine(
      this.app,
      this.client,
      this.journal,
      this.secrets,
      () => this.settings,
      deviceId,
      (status, detail) => this.updateStatus(status, detail),
      (path) => new Notice(`Sync conflict preserved in ${path} — review conflict markers/copy.`, 10000),
    );

    this.addSettingTab(new CfSyncSettingTab(this.app, this));

    this.addCommand({
      id: "sync-now",
      name: "Sync now",
      callback: () => {
        void this.engine.syncAll().then(
          () => new Notice("Cloudflare Sync completed"),
          (err) => new Notice(`Sync failed: ${err instanceof Error ? err.message : String(err)}`),
        );
      },
    });

    this.addCommand({
      id: "version-history-active-file",
      name: "View version history for active file",
      callback: async () => {
        const active = this.app.workspace.getActiveFile();
        if (!active) {
          new Notice("Open a note first to view its version history");
          return;
        }
        const state = await this.journal.getActiveFileByPath(active.path);
        if (!state) {
          new Notice("This file has not been synced yet");
          return;
        }
        new VersionHistoryModal(this.app, this.client, this.engine, {
          type: "file",
          fileId: state.fileId,
          path: active.path,
        }).open();
      },
    });

    this.addCommand({
      id: "recover-deleted-files",
      name: "Recover deleted files",
      callback: () => {
        new VersionHistoryModal(this.app, this.client, this.engine, {
          type: "deleted",
        }).open();
      },
    });

    // Vault file events -> debounced live push
    this.registerEvent(
      this.app.vault.on("create", (af) => {
        if (af instanceof TFile) this.engine.scheduleLocalPush(af.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on("modify", (af) => {
        if (af instanceof TFile) this.engine.scheduleLocalPush(af.path);
      }),
    );
    this.registerEvent(
      this.app.vault.on("delete", (af) => {
        if (af instanceof TFile) {
          this.engine.scheduleLocalDelete(af.path);
        } else if (af instanceof TFolder) {
          this.engine.scheduleLocalFolderDelete(af.path);
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on("rename", (af, oldPath) => {
        if (af instanceof TFile) {
          this.engine.scheduleLocalRename(af, oldPath);
        } else if (af instanceof TFolder) {
          this.engine.scheduleLocalFolderRename(af, oldPath);
        }
      }),
    );

    // Mobile/desktop foreground & network-online catch-up + zombie WebSocket check
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible" && this.engine.isUnlocked()) {
        if (this.settings.liveWebSocket) this.client.ensureSocketAlive();
        void this.engine.syncAll().catch(() => {});
      }
    });
    this.registerDomEvent(window, "online", () => {
      if (this.engine.isUnlocked()) {
        if (this.settings.liveWebSocket) this.client.ensureSocketAlive();
        void this.engine.syncAll().catch(() => {});
      }
    });

    this.app.workspace.onLayoutReady(() => {
      void this.engine.start().catch((err) => {
        this.updateStatus("error", err instanceof Error ? err.message : String(err));
      });
    });
  }

  override onunload(): void {
    this.engine?.stop();
    this.journal?.close();
  }

  async restartSync(): Promise<void> {
    this.engine.stop();
    await this.engine.start();
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign(
      {},
      DEFAULT_SETTINGS,
      (await this.loadData()) as Partial<CfSyncSettings> | null,
    );
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  private updateStatus(status: SyncStatusLabel, detail?: string): void {
    if (!this.statusEl) return;
    const labels: Record<SyncStatusLabel, string> = {
      live: "CF Sync: Live",
      syncing: "CF Sync: Syncing...",
      idle: "CF Sync: Ready",
      offline: "CF Sync: Offline",
      error: "CF Sync: Error",
    };
    this.statusEl.setText(labels[status]);
    this.statusEl.setAttribute("aria-label", detail ? `${labels[status]} — ${detail}` : labels[status]);
  }
}
