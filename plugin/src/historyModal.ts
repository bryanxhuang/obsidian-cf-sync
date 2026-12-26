import { Modal, Notice, type App } from "obsidian";
import { decryptFileMeta, type PlainFileMeta, type RevisionRecord } from "@obsidian-cf-sync/shared";
import type { SyncApiClient } from "./client.ts";
import type { CfSyncEngine } from "./syncEngine.ts";

/**
 * Built-in Version History & Deleted-File Recovery modal.
 * Decrypts revision metadata client-side and restores any prior blob on click.
 */
export class VersionHistoryModal extends Modal {
  constructor(
    app: App,
    private readonly client: SyncApiClient,
    private readonly engine: CfSyncEngine,
    private readonly mode: { type: "file"; fileId: string; path: string } | { type: "deleted" },
  ) {
    super(app);
  }

  override async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();

    const title =
      this.mode.type === "file"
        ? `Version history: ${this.mode.path}`
        : "Deleted files recovery";
    contentEl.createEl("h2", { text: title });

    const keys = this.engine.getKeys();
    if (!keys) {
      contentEl.createEl("p", { text: "Vault is locked. Configure Keychain secrets first." });
      return;
    }

    const listEl = contentEl.createDiv();
    listEl.createEl("p", { text: "Loading encrypted revisions..." });

    try {
      const revisions: RevisionRecord[] =
        this.mode.type === "file"
          ? (await this.client.getHistory(this.mode.fileId)).revisions
          : (await this.client.getDeletedFiles()).files;

      listEl.empty();
      if (revisions.length === 0) {
        listEl.createEl("p", { text: "No revisions found." });
        return;
      }

      for (const rev of revisions) {
        let meta: PlainFileMeta;
        try {
          meta = await decryptFileMeta(keys, rev.encMetaB64, {
            fileId: rev.fileId,
            revId: rev.revId,
            baseSeq: rev.baseSeq,
            deleted: rev.deleted,
            blobId: rev.blobId,
          });
        } catch {
          continue;
        }

        const row = listEl.createDiv({ cls: "ocs-history-row" });
        const info = row.createDiv({ cls: "ocs-history-meta" });
        info.createEl("strong", {
          text: `${meta.path} (seq #${rev.seq}${meta.deleted ? " · deleted" : ""})`,
        });
        info.createEl("span", {
          cls: "ocs-history-sub",
          text: `${new Date(rev.committedAt).toLocaleString()} · ${meta.size} bytes`,
        });

        if (!meta.deleted && meta.blobId) {
          const btn = row.createEl("button", { text: "Restore" });
          btn.addEventListener("click", () => {
            btn.disabled = true;
            btn.textContent = "Restoring...";
            void this.engine
              .restoreRevision(rev)
              .then((restoredPath) => {
                new Notice(`Restored ${restoredPath} to seq #${rev.seq}`);
                this.close();
              })
              .catch((err) => {
                new Notice(`Restore failed: ${err instanceof Error ? err.message : String(err)}`);
                btn.disabled = false;
                btn.textContent = "Restore";
              });
          });
        } else if (this.mode.type === "deleted") {
          const btn = row.createEl("button", { text: "View versions" });
          btn.addEventListener("click", () => {
            this.close();
            new VersionHistoryModal(this.app, this.client, this.engine, {
              type: "file",
              fileId: rev.fileId,
              path: meta.path,
            }).open();
          });
        }
      }
    } catch (err) {
      listEl.empty();
      listEl.createEl("p", {
        text: `Failed to load history: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  override onClose(): void {
    this.contentEl.empty();
  }
}
