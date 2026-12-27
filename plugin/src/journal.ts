import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { FileKind } from "@obsidian-cf-sync/shared";

export interface LocalFileState {
  fileId: string;
  path: string;
  latestSeq: number;
  latestRevId: string;
  blobId: string | null;
  kind: FileKind;
  mtime: number;
  size: number;
  deleted: boolean;
  /** Last synced plaintext copy for text files (enables clean 3-way merge). */
  baseText?: string;
}

interface SyncJournalSchema extends DBSchema {
  files: {
    key: string; // fileId
    value: LocalFileState;
    indexes: { "by-path": string };
  };
  seenRevs: {
    key: string; // revId
    value: { revId: string; seq: number; fileId: string };
  };
  meta: {
    key: string;
    value: string | number;
  };
}

/**
 * Vault-scoped IndexedDB state store:
 * - Tracks per-file sync state (`fileId` <-> `path`, `latestSeq`, `baseText`)
 * - Tracks `lastSeq` cursor for 1-request offline catch-up
 * - Tracks `seenRevs` to reject server rollback/replay of previously applied revisions
 */
export class LocalSyncJournal {
  private db: IDBPDatabase<SyncJournalSchema> | null = null;

  constructor(private readonly dbKey: string) {}

  async init(): Promise<void> {
    this.db = await openDB<SyncJournalSchema>(`obsidian-cf-sync-${this.dbKey}`, 1, {
      upgrade(db) {
        const files = db.createObjectStore("files", { keyPath: "fileId" });
        files.createIndex("by-path", "path", { unique: false });
        db.createObjectStore("seenRevs", { keyPath: "revId" });
        db.createObjectStore("meta");
      },
    });
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }

  private getDB(): IDBPDatabase<SyncJournalSchema> {
    if (!this.db) throw new Error("LocalSyncJournal not initialized");
    return this.db;
  }

  async getCursor(): Promise<number> {
    const val = await this.getDB().get("meta", "lastSeq");
    return typeof val === "number" ? val : 0;
  }

  async setCursor(seq: number): Promise<void> {
    await this.getDB().put("meta", seq, "lastSeq");
  }

  async getDestinationKey(): Promise<string | undefined> {
    const val = await this.getDB().get("meta", "destinationKey");
    return typeof val === "string" ? val : undefined;
  }

  async setDestinationKey(key: string): Promise<void> {
    await this.getDB().put("meta", key, "destinationKey");
  }

  async getPinnedSalt(): Promise<string | undefined> {
    const val = await this.getDB().get("meta", "pinnedSaltB64");
    return typeof val === "string" ? val : undefined;
  }

  async setPinnedSalt(saltB64: string): Promise<void> {
    await this.getDB().put("meta", saltB64, "pinnedSaltB64");
  }

  async getFileById(fileId: string): Promise<LocalFileState | undefined> {
    return await this.getDB().get("files", fileId);
  }

  async getActiveFileByPath(path: string): Promise<LocalFileState | undefined> {
    const matches = await this.getDB().getAllFromIndex("files", "by-path", path);
    return matches.find((m) => !m.deleted);
  }

  async getAllFiles(): Promise<LocalFileState[]> {
    return await this.getDB().getAll("files");
  }

  async putFile(state: LocalFileState): Promise<void> {
    await this.getDB().put("files", state);
  }

  async hasSeenRev(revId: string): Promise<boolean> {
    return (await this.getDB().get("seenRevs", revId)) !== undefined;
  }

  async markRevSeen(revId: string, seq: number, fileId: string): Promise<void> {
    await this.getDB().put("seenRevs", { revId, seq, fileId });
  }

  async clearAll(): Promise<void> {
    const tx = this.getDB().transaction(["files", "seenRevs", "meta"], "readwrite");
    await Promise.all([
      tx.objectStore("files").clear(),
      tx.objectStore("seenRevs").clear(),
      tx.objectStore("meta").clear(),
    ]);
    await tx.done;
  }
}
