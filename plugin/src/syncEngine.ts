import { TFile, type App } from "obsidian";
import {
  classifyFileKind,
  createVaultCryptoMeta,
  decryptFileBlob,
  decryptFileMeta,
  encryptFileBlob,
  encryptFileMeta,
  isSafeVaultPath,
  PROTOCOL_VERSION,
  threeWayMergeText,
  unlockVaultWithMeta,
  validateSafeVaultPath,
  type DerivedVaultKeys,
  type PlainFileMeta,
  type RevisionRecord,
} from "@obsidian-cf-sync/shared";
import type { CfSyncSettings } from "./types.ts";
import type { KeychainSecrets } from "./secrets.ts";
import type { LocalFileState, LocalSyncJournal } from "./journal.ts";
import type { SyncApiClient } from "./client.ts";

export type SyncStatusLabel = "idle" | "syncing" | "live" | "offline" | "error";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "heic", "avif"]);
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

function generateOpaqueId(prefix: string): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `${prefix}_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function toCompactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export class CfSyncEngine {
  private keys: DerivedVaultKeys | null = null;
  private syncingPaths = new Set<string>();
  private pendingPushTimers = new Map<string, number>();
  private serialQueue: Promise<void> = Promise.resolve();
  private wsConnected = false;

  constructor(
    private readonly app: App,
    private readonly client: SyncApiClient,
    private readonly journal: LocalSyncJournal,
    private readonly secrets: KeychainSecrets,
    private readonly getSettings: () => CfSyncSettings,
    private readonly deviceId: string,
    private readonly onStatus: (status: SyncStatusLabel, detail?: string) => void,
  ) {}

  isUnlocked(): boolean {
    return this.keys !== null;
  }

  getKeys(): DerivedVaultKeys | null {
    return this.keys;
  }

  /** Unlock existing vault (or initialize a new one if server has no meta yet). */
  async unlockOrInitialize(): Promise<void> {
    const settings = this.getSettings();
    const { authToken, passphrase } = this.secrets.resolve(settings);
    if (!settings.workerUrl || !settings.vaultId || !authToken || !passphrase) {
      this.keys = null;
      this.onStatus("offline", "Configure Worker URL & Keychain secrets");
      return;
    }

    const destKey = `${settings.workerUrl.trim()}::${settings.vaultId.trim()}`;
    const storedDest = await this.journal.getDestinationKey();
    if (storedDest && storedDest !== destKey) {
      await this.journal.clearAll();
    }
    await this.journal.setDestinationKey(destKey);

    const remoteMeta = await this.client.getVaultMeta();
    if (!remoteMeta) {
      const { meta, keys } = await createVaultCryptoMeta(settings.vaultId, passphrase);
      const persisted = await this.client.initVaultMeta(meta);
      // Re-unlock against server's canonical meta in case another device initialized simultaneously
      this.keys = await unlockVaultWithMeta(persisted, passphrase, settings.vaultId);
    } else {
      this.keys = await unlockVaultWithMeta(remoteMeta, passphrase, settings.vaultId);
    }
  }

  /** Start WebSocket live push + perform initial full catch-up & local reconciliation. */
  async start(): Promise<void> {
    await this.unlockOrInitialize();
    if (!this.keys) return;

    await this.syncAll();

    if (this.getSettings().liveWebSocket) {
      this.client.connectWebSocket(
        (msg) => {
          if (msg.type === "change") {
            if (msg.revision.deviceId === this.deviceId) return;
            this.enqueue(async () => {
              await this.applyRemoteRevision(msg.revision);
              await this.journal.setCursor(
                Math.max(await this.journal.getCursor(), msg.revision.seq),
              );
            });
          }
        },
        (connected) => {
          this.wsConnected = connected;
          this.onStatus(connected ? "live" : "offline");
          if (connected) {
            // Reconnected after sleep/offline: catch up any missed seqs in 1 request
            this.enqueue(() => this.pullChanges());
          }
        },
      );
    }
  }

  stop(): void {
    this.client.disconnectWebSocket();
    for (const timer of this.pendingPushTimers.values()) {
      window.clearTimeout(timer);
    }
    this.pendingPushTimers.clear();
    this.keys = null;
    this.wsConnected = false;
  }

  /** Full catch-up: pull remote deltas first, then push any unsynced local changes. */
  async syncAll(): Promise<void> {
    await this.enqueue(async () => {
      if (!this.keys) await this.unlockOrInitialize();
      if (!this.keys) return;
      this.onStatus("syncing");
      try {
        await this.pullChanges();
        await this.pushLocalChanges();
        this.onStatus(this.wsConnected ? "live" : "idle");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.onStatus("error", msg);
        throw err;
      }
    });
  }

  /** Schedule a debounced push when the user edits/creates a local file. */
  scheduleLocalPush(path: string): void {
    if (this.syncingPaths.has(path) || !this.shouldSyncPath(path)) return;
    const prev = this.pendingPushTimers.get(path);
    if (prev !== undefined) window.clearTimeout(prev);

    const delay = Math.max(150, this.getSettings().pushDebounceMs);
    const timer = window.setTimeout(() => {
      this.pendingPushTimers.delete(path);
      this.enqueue(async () => {
        if (!this.keys) return;
        const af = this.app.vault.getAbstractFileByPath(path);
        if (af instanceof TFile) {
          await this.pushSingleFile(af);
        }
      });
    }, delay);
    this.pendingPushTimers.set(path, timer);
  }

  /** Handle local file deletion. */
  scheduleLocalDelete(path: string): void {
    if (this.syncingPaths.has(path) || !this.shouldSyncPath(path)) return;
    this.enqueue(async () => {
      if (!this.keys) return;
      const existing = await this.journal.getActiveFileByPath(path);
      if (!existing) return;
      await this.commitDeletion(existing);
    });
  }

  /** Handle local file rename: update encrypted path metadata under the SAME fileId (preserves history!). */
  scheduleLocalRename(file: TFile, oldPath: string): void {
    if (this.syncingPaths.has(file.path) || this.syncingPaths.has(oldPath)) return;
    this.enqueue(async () => {
      if (!this.keys) return;
      const existing = await this.journal.getActiveFileByPath(oldPath);
      if (!this.shouldSyncPath(file.path)) {
        if (existing) await this.commitDeletion(existing);
        return;
      }
      await this.pushSingleFile(file, existing);
    });
  }

  /** Restore a specific historical revision (from Version History / Deleted Recovery modal). */
  async restoreRevision(revision: RevisionRecord): Promise<string> {
    if (!this.keys) throw new Error("Vault is locked");
    const meta = await decryptFileMeta(this.keys, revision.encMetaB64, {
      fileId: revision.fileId,
      revId: revision.revId,
      baseSeq: revision.baseSeq,
      deleted: revision.deleted,
      blobId: revision.blobId,
    });
    const safePath = validateSafeVaultPath(meta.path, {
      configDir: this.app.vault.configDir,
    });
    if (meta.deleted || !meta.blobId) {
      throw new Error("Cannot restore a tombstone revision; pick an earlier content revision");
    }
    const encBlob = await this.client.downloadBlob(meta.blobId);
    const plainBytes = await decryptFileBlob(this.keys, meta.fileId, meta.blobId, encBlob);

    await this.writeVaultBytes(safePath, meta.kind, plainBytes);
    const af = this.app.vault.getAbstractFileByPath(safePath);
    if (af instanceof TFile) {
      const current = await this.journal.getFileById(meta.fileId);
      await this.pushSingleFile(af, current);
    }
    return safePath;
  }

  /** Pull all remote revisions since our local cursor in paginated cursor batches. */
  private async pullChanges(): Promise<void> {
    if (!this.keys) return;
    let cursor = await this.journal.getCursor();
    let hasMore = true;

    while (hasMore) {
      const res = await this.client.getChanges(cursor, 200);
      for (const rev of res.changes) {
        await this.applyRemoteRevision(rev);
        if (rev.seq > cursor) {
          cursor = rev.seq;
          await this.journal.setCursor(cursor);
        }
      }
      hasMore = res.hasMore && res.changes.length > 0;
    }
  }

  /**
   * Decrypt, authenticate, validate path safety, enforce rollback/replay guards,
   * and apply one remote revision to the local vault.
   */
  private async applyRemoteRevision(rev: RevisionRecord): Promise<void> {
    if (!this.keys) return;

    // Replay / rollback defense: never re-apply a revId we already processed
    if (await this.journal.hasSeenRev(rev.revId)) {
      return;
    }

    const meta = await decryptFileMeta(this.keys, rev.encMetaB64, {
      fileId: rev.fileId,
      revId: rev.revId,
      baseSeq: rev.baseSeq,
      deleted: rev.deleted,
      blobId: rev.blobId,
    });

    // Strict path safety check (blocks .., \, and case-insensitive .obsidian)
    const safePath = validateSafeVaultPath(meta.path, {
      configDir: this.app.vault.configDir,
    });

    const localState = await this.journal.getFileById(meta.fileId);

    // Rollback guard: reject a revision whose authenticated baseSeq is behind our applied latestSeq
    if (localState && rev.seq <= localState.latestSeq) {
      return;
    }
    if (localState && meta.baseSeq < localState.latestSeq) {
      throw new Error(
        `Rejected potential rollback for ${safePath} (baseSeq ${meta.baseSeq} < local ${localState.latestSeq})`,
      );
    }

    // Respect per-device selective sync filters
    if (!this.shouldSyncPath(safePath)) {
      await this.journal.markRevSeen(rev.revId, rev.seq, rev.fileId);
      return;
    }

    // Handle rename on remote (remove old path if path changed for same fileId)
    if (localState && !localState.deleted && localState.path !== safePath) {
      const oldAf = this.app.vault.getAbstractFileByPath(localState.path);
      if (oldAf instanceof TFile) {
        this.syncingPaths.add(localState.path);
        try {
          await this.app.fileManager.trashFile(oldAf);
        } finally {
          this.syncingPaths.delete(localState.path);
        }
      }
    }

    if (meta.deleted) {
      const af = this.app.vault.getAbstractFileByPath(safePath);
      if (af instanceof TFile) {
        this.syncingPaths.add(safePath);
        try {
          await this.app.fileManager.trashFile(af);
        } finally {
          this.syncingPaths.delete(safePath);
        }
      }
      await this.journal.putFile({
        fileId: meta.fileId,
        path: safePath,
        latestSeq: rev.seq,
        latestRevId: rev.revId,
        blobId: null,
        kind: meta.kind,
        mtime: meta.mtime,
        size: 0,
        deleted: true,
      });
      await this.journal.markRevSeen(rev.revId, rev.seq, rev.fileId);
      return;
    }

    if (!meta.blobId) {
      throw new Error(`Invalid non-deleted revision without blobId: ${rev.revId}`);
    }

    const encBlob = await this.client.downloadBlob(meta.blobId);
    const remoteBytes = await decryptFileBlob(this.keys, meta.fileId, meta.blobId, encBlob);

    // Check if local file diverged offline (for clean 3-way merge!)
    const existingAf = this.app.vault.getAbstractFileByPath(safePath);
    if (existingAf instanceof TFile && meta.kind === "text") {
      const remoteText = decoder.decode(remoteBytes);
      const localText = await this.app.vault.read(existingAf);
      const baseText = localState?.baseText ?? "";

      if (localText !== remoteText && localText !== baseText) {
        const { merged } = threeWayMergeText(baseText, localText, remoteText);
        await this.writeVaultBytes(safePath, "text", encoder.encode(merged) as Uint8Array<ArrayBuffer>);
        await this.journal.putFile({
          fileId: meta.fileId,
          path: safePath,
          latestSeq: rev.seq,
          latestRevId: rev.revId,
          blobId: meta.blobId,
          kind: "text",
          mtime: existingAf.stat.mtime,
          size: merged.length,
          deleted: false,
          baseText: remoteText,
        });
        await this.journal.markRevSeen(rev.revId, rev.seq, rev.fileId);
        // Push the merged resolution back up
        const mergedAf = this.app.vault.getAbstractFileByPath(safePath);
        if (mergedAf instanceof TFile) {
          await this.pushSingleFile(mergedAf, await this.journal.getFileById(meta.fileId));
        }
        return;
      }
    }

    await this.writeVaultBytes(safePath, meta.kind, remoteBytes);
    const writtenAf = this.app.vault.getAbstractFileByPath(safePath);
    const baseText = meta.kind === "text" ? decoder.decode(remoteBytes) : undefined;

    await this.journal.putFile({
      fileId: meta.fileId,
      path: safePath,
      latestSeq: rev.seq,
      latestRevId: rev.revId,
      blobId: meta.blobId,
      kind: meta.kind,
      mtime: writtenAf instanceof TFile ? writtenAf.stat.mtime : meta.mtime,
      size: remoteBytes.byteLength,
      deleted: false,
      baseText,
    });
    await this.journal.markRevSeen(rev.revId, rev.seq, rev.fileId);
  }

  /** Scan local vault and push any new/modified/deleted files. */
  private async pushLocalChanges(): Promise<void> {
    if (!this.keys) return;

    const localFiles = this.app.vault.getFiles();
    const seenPaths = new Set<string>();

    for (const file of localFiles) {
      if (!this.shouldSyncPath(file.path)) continue;
      seenPaths.add(file.path);

      const state = await this.journal.getActiveFileByPath(file.path);
      if (!state || file.stat.mtime !== state.mtime || file.stat.size !== state.size) {
        await this.pushSingleFile(file, state);
      }
    }

    // Detect files deleted locally while offline
    const tracked = await this.journal.getAllFiles();
    for (const state of tracked) {
      if (!state.deleted && !seenPaths.has(state.path) && this.shouldSyncPath(state.path)) {
        if (!this.app.vault.getAbstractFileByPath(state.path)) {
          await this.commitDeletion(state);
        }
      }
    }
  }

  /** Encrypt and commit one local file; automatically resolves 409 conflicts via 3-way merge. */
  private async pushSingleFile(file: TFile, knownState?: LocalFileState): Promise<void> {
    if (!this.keys) return;
    const safePath = validateSafeVaultPath(file.path, {
      configDir: this.app.vault.configDir,
    });
    const maxBytes = this.getSettings().maxFileSizeMb * 1024 * 1024;
    if (maxBytes > 0 && file.stat.size > maxBytes) return;

    const kind = classifyFileKind(safePath);
    let plainBytes: Uint8Array<ArrayBuffer>;
    let textContent: string | undefined;

    if (kind === "text") {
      textContent = await this.app.vault.read(file);
      const enc = encoder.encode(textContent);
      plainBytes = new Uint8Array(new ArrayBuffer(enc.byteLength));
      plainBytes.set(enc);
    } else {
      plainBytes = new Uint8Array(await this.app.vault.readBinary(file));
    }

    let state = knownState ?? (await this.journal.getActiveFileByPath(safePath));

    // Skip no-op mtime-only touch when text content is identical to baseText
    if (state && !state.deleted && state.path === safePath && kind === "text" && textContent === state.baseText) {
      return;
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const fileId = state?.fileId ?? generateOpaqueId("f");
      const baseSeq = state?.latestSeq ?? 0;
      const revId = generateOpaqueId("r");
      const blobId = generateOpaqueId("b");

      const encBlob = await encryptFileBlob(this.keys, fileId, blobId, plainBytes);
      await this.client.uploadBlob(blobId, encBlob);

      const plainMeta: PlainFileMeta = {
        version: PROTOCOL_VERSION,
        fileId,
        revId,
        baseSeq,
        path: safePath,
        kind,
        size: plainBytes.byteLength,
        mtime: file.stat.mtime,
        deleted: false,
        blobId,
        parentRevId: state?.latestRevId ?? null,
      };
      const encMetaB64 = await encryptFileMeta(this.keys, plainMeta);

      const res = await this.client.commit({
        fileId,
        revId,
        baseSeq,
        deviceId: this.deviceId,
        deleted: false,
        blobId,
        encMetaB64,
      });

      if (res.ok) {
        await this.journal.putFile({
          fileId,
          path: safePath,
          latestSeq: res.revision.seq,
          latestRevId: res.revision.revId,
          blobId,
          kind,
          mtime: file.stat.mtime,
          size: plainBytes.byteLength,
          deleted: false,
          baseText: textContent,
        });
        await this.journal.markRevSeen(res.revision.revId, res.revision.seq, fileId);
        await this.journal.setCursor(Math.max(await this.journal.getCursor(), res.revision.seq));
        return;
      }

      // 409 Conflict: another device committed first — fetch latest, merge, and retry!
      const latest = res.latest;
      const remoteMeta = await decryptFileMeta(this.keys, latest.encMetaB64, {
        fileId: latest.fileId,
        revId: latest.revId,
        baseSeq: latest.baseSeq,
        deleted: latest.deleted,
        blobId: latest.blobId,
      });

      if (!remoteMeta.deleted && remoteMeta.blobId && kind === "text" && textContent !== undefined) {
        const remoteEnc = await this.client.downloadBlob(remoteMeta.blobId);
        const remotePlain = await decryptFileBlob(this.keys, fileId, remoteMeta.blobId, remoteEnc);
        const remoteText = decoder.decode(remotePlain);
        const { merged } = threeWayMergeText(state?.baseText ?? "", textContent, remoteText);

        textContent = merged;
        const enc = encoder.encode(merged);
        plainBytes = new Uint8Array(new ArrayBuffer(enc.byteLength));
        plainBytes.set(enc);
        await this.writeVaultBytes(safePath, "text", plainBytes);
      } else if (!remoteMeta.deleted && remoteMeta.blobId && kind === "binary") {
        // Binary conflict: preserve remote copy beside local file
        const remoteEnc = await this.client.downloadBlob(remoteMeta.blobId);
        const remotePlain = await decryptFileBlob(this.keys, fileId, remoteMeta.blobId, remoteEnc);
        const slash = safePath.lastIndexOf("/");
        const dir = slash >= 0 ? safePath.slice(0, slash + 1) : "";
        const name = slash >= 0 ? safePath.slice(slash + 1) : safePath;
        await this.writeVaultBytes(`${dir}CONFLICT_${Date.now()}_${name}`, "binary", remotePlain);
      }

      state = {
        fileId,
        path: safePath,
        latestSeq: latest.seq,
        latestRevId: latest.revId,
        blobId: latest.blobId,
        kind,
        mtime: file.stat.mtime,
        size: plainBytes.byteLength,
        deleted: latest.deleted,
        baseText: textContent,
      };
      await this.journal.markRevSeen(latest.revId, latest.seq, fileId);
    }

    throw new Error(`Could not resolve concurrent conflict for ${safePath} after 3 attempts`);
  }

  private async commitDeletion(state: LocalFileState): Promise<void> {
    if (!this.keys) return;
    const revId = generateOpaqueId("r");
    const plainMeta: PlainFileMeta = {
      version: PROTOCOL_VERSION,
      fileId: state.fileId,
      revId,
      baseSeq: state.latestSeq,
      path: state.path,
      kind: state.kind,
      size: 0,
      mtime: Date.now(),
      deleted: true,
      blobId: null,
      parentRevId: state.latestRevId,
    };
    const encMetaB64 = await encryptFileMeta(this.keys, plainMeta);
    const res = await this.client.commit({
      fileId: state.fileId,
      revId,
      baseSeq: state.latestSeq,
      deviceId: this.deviceId,
      deleted: true,
      blobId: null,
      encMetaB64,
    });
    if (res.ok) {
      await this.journal.putFile({
        ...state,
        latestSeq: res.revision.seq,
        latestRevId: res.revision.revId,
        blobId: null,
        deleted: true,
        baseText: undefined,
      });
      await this.journal.markRevSeen(res.revision.revId, res.revision.seq, state.fileId);
      await this.journal.setCursor(Math.max(await this.journal.getCursor(), res.revision.seq));
    }
  }

  private async writeVaultBytes(
    path: string,
    kind: "text" | "binary",
    bytes: Uint8Array,
  ): Promise<void> {
    this.syncingPaths.add(path);
    try {
      const existing = this.app.vault.getAbstractFileByPath(path);
      if (existing instanceof TFile) {
        if (kind === "text") {
          await this.app.vault.modify(existing, decoder.decode(bytes));
        } else {
          await this.app.vault.modifyBinary(existing, toCompactArrayBuffer(bytes));
        }
        return;
      }

      // Ensure parent folders exist
      const parts = path.split("/");
      parts.pop();
      let cur = "";
      for (const part of parts) {
        cur = cur ? `${cur}/${part}` : part;
        if (!this.app.vault.getAbstractFileByPath(cur)) {
          await this.app.vault.createFolder(cur);
        }
      }

      if (kind === "text") {
        await this.app.vault.create(path, decoder.decode(bytes));
      } else {
        await this.app.vault.createBinary(path, toCompactArrayBuffer(bytes));
      }
    } finally {
      this.syncingPaths.delete(path);
    }
  }

  shouldSyncPath(path: string): boolean {
    if (!isSafeVaultPath(path, { configDir: this.app.vault.configDir })) {
      return false;
    }
    const settings = this.getSettings();
    for (const folder of settings.excludedFolders) {
      const norm = folder.trim().replace(/^\/+|\/+$/g, "");
      if (norm && (path === norm || path.startsWith(`${norm}/`))) {
        return false;
      }
    }
    const kind = classifyFileKind(path);
    if (kind === "binary") {
      const dot = path.lastIndexOf(".");
      const ext = dot >= 0 ? path.slice(dot + 1).toLowerCase() : "";
      if (IMAGE_EXTS.has(ext)) return settings.syncImages;
      return settings.syncPdfsAndOther;
    }
    return true;
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.serialQueue.then(task);
    this.serialQueue = next.catch(() => {});
    return next;
  }
}
