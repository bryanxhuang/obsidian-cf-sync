import { TFile, TFolder, type App } from "obsidian";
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

function normalizePathKey(path: string): string {
  return path.normalize("NFC");
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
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
    private readonly onConflictNotice?: (path: string) => void,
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

    const pinnedSalt = await this.journal.getPinnedSalt();
    const remoteMeta = await this.client.getVaultMeta();
    if (!remoteMeta) {
      if (pinnedSalt) {
        throw new Error(
          "Server vault metadata disappeared unexpectedly (possible wipe/reset). Refusing to re-initialize automatically.",
        );
      }
      const { meta } = await createVaultCryptoMeta(settings.vaultId, passphrase);
      const persisted = await this.client.initVaultMeta(meta);
      // Re-unlock against server's canonical meta in case another device initialized simultaneously
      this.keys = await unlockVaultWithMeta(persisted, passphrase, settings.vaultId);
      await this.journal.setPinnedSalt(persisted.saltB64);
    } else {
      if (pinnedSalt && pinnedSalt !== remoteMeta.saltB64) {
        throw new Error(
          "Server vault salt changed unexpectedly (possible tampering or vault replacement). Refusing to sync.",
        );
      }
      this.keys = await unlockVaultWithMeta(remoteMeta, passphrase, settings.vaultId);
      if (!pinnedSalt) {
        await this.journal.setPinnedSalt(remoteMeta.saltB64);
      }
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
            this.enqueue(async () => {
              const cursor = await this.journal.getCursor();
              if (msg.revision.seq <= cursor) return;
              // If there is a sequence gap (missed WS frame), do a full cursor pull
              // so we NEVER advance past an unapplied revision!
              if (msg.revision.seq > cursor + 1) {
                await this.pullChanges();
                return;
              }
              if (msg.revision.deviceId !== this.deviceId) {
                await this.applyRemoteRevision(msg.revision);
              }
              await this.journal.setCursor(msg.revision.seq);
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
    const normPath = normalizePathKey(path);
    if (this.syncingPaths.has(normPath) || !this.shouldSyncPath(normPath)) return;
    const prev = this.pendingPushTimers.get(normPath);
    if (prev !== undefined) window.clearTimeout(prev);

    const delay = Math.max(150, this.getSettings().pushDebounceMs);
    const timer = window.setTimeout(() => {
      this.pendingPushTimers.delete(normPath);
      this.enqueue(async () => {
        if (!this.keys) return;
        const af = this.app.vault.getAbstractFileByPath(path) ?? this.app.vault.getAbstractFileByPath(normPath);
        if (af instanceof TFile) {
          await this.pushSingleFile(af);
        }
      });
    }, delay);
    this.pendingPushTimers.set(normPath, timer);
  }

  /** Handle local file deletion (cancels any pending push for that path). */
  scheduleLocalDelete(path: string): void {
    const normPath = normalizePathKey(path);
    const prev = this.pendingPushTimers.get(normPath);
    if (prev !== undefined) {
      window.clearTimeout(prev);
      this.pendingPushTimers.delete(normPath);
    }
    if (this.syncingPaths.has(normPath) || !this.shouldSyncPath(normPath)) return;
    this.enqueue(async () => {
      if (!this.keys) return;
      const existing = await this.journal.getActiveFileByPath(normPath);
      if (!existing) return;
      // Guard against rapid delete+recreate at the same path before queued task runs
      if (this.app.vault.getAbstractFileByPath(normPath)) return;
      await this.commitDeletion(existing);
    });
  }

  /**
   * Handle local folder deletion (crucial on iOS/mobile where deleting a folder
   * may not emit individual TFile delete events reliably).
   */
  scheduleLocalFolderDelete(folderPath: string): void {
    const prefix = `${normalizePathKey(folderPath).replace(/\/+$/, "")}/`;
    for (const [pendingPath, timer] of this.pendingPushTimers.entries()) {
      if (pendingPath.startsWith(prefix)) {
        window.clearTimeout(timer);
        this.pendingPushTimers.delete(pendingPath);
      }
    }
    this.enqueue(async () => {
      if (!this.keys) return;
      const tracked = await this.journal.getAllFiles();
      for (const state of tracked) {
        const statePath = normalizePathKey(state.path);
        if (
          !state.deleted &&
          statePath.startsWith(prefix) &&
          !this.syncingPaths.has(statePath) &&
          !this.app.vault.getAbstractFileByPath(statePath)
        ) {
          await this.commitDeletion(state);
        }
      }
    });
  }

  /** Handle local file rename: cancel stale push timers & update encrypted path under same fileId. */
  scheduleLocalRename(file: TFile, oldPath: string): void {
    const normOld = normalizePathKey(oldPath);
    const normNew = normalizePathKey(file.path);
    const prevOld = this.pendingPushTimers.get(normOld);
    if (prevOld !== undefined) {
      window.clearTimeout(prevOld);
      this.pendingPushTimers.delete(normOld);
    }
    const prevNew = this.pendingPushTimers.get(normNew);
    if (prevNew !== undefined) {
      window.clearTimeout(prevNew);
      this.pendingPushTimers.delete(normNew);
    }
    if (this.syncingPaths.has(normNew) || this.syncingPaths.has(normOld)) return;
    this.enqueue(async () => {
      if (!this.keys) return;
      const existing = await this.journal.getActiveFileByPath(normOld);
      const currentPath = normalizePathKey(file.path);
      const live = this.app.vault.getAbstractFileByPath(file.path) ?? this.app.vault.getAbstractFileByPath(currentPath);
      if (!(live instanceof TFile) || !this.shouldSyncPath(currentPath)) {
        if (existing && !this.app.vault.getAbstractFileByPath(normOld)) {
          await this.commitDeletion(existing);
        }
        return;
      }
      await this.pushSingleFile(live, existing);
    });
  }

  /** Handle local folder rename (safety net if child file rename events are missed on mobile). */
  scheduleLocalFolderRename(folder: TFolder, oldFolderPath: string): void {
    const oldPrefix = `${normalizePathKey(oldFolderPath).replace(/\/+$/, "")}/`;
    const newPrefix = `${normalizePathKey(folder.path).replace(/\/+$/, "")}/`;
    for (const [pendingPath, timer] of this.pendingPushTimers.entries()) {
      if (pendingPath.startsWith(oldPrefix)) {
        window.clearTimeout(timer);
        this.pendingPushTimers.delete(pendingPath);
      }
    }
    this.enqueue(async () => {
      if (!this.keys) return;
      const tracked = await this.journal.getAllFiles();
      for (const state of tracked) {
        const statePath = normalizePathKey(state.path);
        if (!state.deleted && statePath.startsWith(oldPrefix)) {
          const newPath = `${newPrefix}${statePath.slice(oldPrefix.length)}`;
          const af = this.app.vault.getAbstractFileByPath(newPath);
          if (af instanceof TFile && this.shouldSyncPath(newPath)) {
            await this.pushSingleFile(af, state);
          } else if (!this.app.vault.getAbstractFileByPath(statePath)) {
            await this.commitDeletion(state);
          }
        }
      }
    });
  }

  /** Restore a specific historical revision (serialized through the sync queue). */
  async restoreRevision(revision: RevisionRecord): Promise<string> {
    let restoredPath = "";
    await this.enqueue(async () => {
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

      // Ensure we commit on top of the true latest server seq for this fileId (even if deleted locally)
      let current = await this.journal.getFileById(meta.fileId);
      if (!current) {
        const hist = await this.client.getHistory(meta.fileId, 1);
        const latestRev = hist.revisions[0];
        if (latestRev) {
          current = {
            fileId: meta.fileId,
            path: safePath,
            latestSeq: latestRev.seq,
            latestRevId: latestRev.revId,
            blobId: latestRev.blobId,
            kind: meta.kind,
            mtime: 0,
            size: 0,
            deleted: latestRev.deleted,
          };
        }
      }

      await this.writeVaultBytes(safePath, meta.kind, plainBytes);
      const af = this.app.vault.getAbstractFileByPath(safePath);
      if (af instanceof TFile) {
        await this.pushSingleFile(af, current);
      }
      restoredPath = safePath;
    });
    return restoredPath;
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

    // Cancel any pending debounced local push for this path before applying remote state
    const pendingTimer = this.pendingPushTimers.get(safePath);
    if (pendingTimer !== undefined) {
      window.clearTimeout(pendingTimer);
      this.pendingPushTimers.delete(safePath);
    }

    // Handle duplicate fileId collision (both devices created the same path while offline)
    const duplicateByPath = !meta.deleted ? await this.journal.getActiveFileByPath(safePath) : undefined;
    const isDuplicateCollision = Boolean(duplicateByPath && duplicateByPath.fileId !== meta.fileId);
    if (isDuplicateCollision && duplicateByPath) {
      // Tombstone the older duplicate fileId so only one active fileId owns this path
      await this.commitDeletion(duplicateByPath);
    }

    // Handle rename on remote (remove old path ONLY if this fileId still owns oldPath)
    if (localState && !localState.deleted && localState.path !== safePath) {
      const ownerOfOldPath = await this.journal.getActiveFileByPath(localState.path);
      if (!ownerOfOldPath || ownerOfOldPath.fileId === meta.fileId) {
        const oldAf = this.app.vault.getAbstractFileByPath(localState.path);
        if (oldAf instanceof TFile) {
          this.syncingPaths.add(localState.path);
          try {
            await this.app.fileManager.trashFile(oldAf);
            await this.pruneEmptyParentFolders(localState.path);
          } finally {
            this.syncingPaths.delete(localState.path);
          }
        }
      }
    }

    if (meta.deleted) {
      // Only delete from disk if this fileId actually owns `safePath` (never clobber a
      // newer fileId that replaced `safePath` during offline creation or recreate!).
      const ownerAtPath = await this.journal.getActiveFileByPath(safePath);
      const ownsOnDisk =
        Boolean(localState && !localState.deleted) &&
        (!ownerAtPath || ownerAtPath.fileId === meta.fileId);
      if (ownsOnDisk) {
        const af = this.app.vault.getAbstractFileByPath(safePath);
        if (af instanceof TFile) {
          this.syncingPaths.add(safePath);
          try {
            await this.app.fileManager.trashFile(af);
            await this.pruneEmptyParentFolders(safePath);
          } finally {
            this.syncingPaths.delete(safePath);
          }
        } else {
          await this.pruneEmptyParentFolders(safePath);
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

    // Check if local file diverged offline (for clean 3-way merge on text, or conflict copy on binary!)
    const existingAf = this.app.vault.getAbstractFileByPath(safePath);
    if (existingAf instanceof TFile && meta.kind === "text") {
      const remoteText = decoder.decode(remoteBytes);
      const localText = await this.app.vault.read(existingAf);
      const baseText = localState?.baseText ?? duplicateByPath?.baseText ?? "";

      if (localText !== remoteText && localText !== baseText) {
        const { merged, hasConflicts } = threeWayMergeText(baseText, localText, remoteText);
        const encMerged = encoder.encode(merged);
        const mergedBytes = new Uint8Array(new ArrayBuffer(encMerged.byteLength));
        mergedBytes.set(encMerged);
        await this.writeVaultBytes(safePath, "text", mergedBytes);
        const mergedAf = this.app.vault.getAbstractFileByPath(safePath);
        await this.journal.putFile({
          fileId: meta.fileId,
          path: safePath,
          latestSeq: rev.seq,
          latestRevId: rev.revId,
          blobId: meta.blobId,
          kind: "text",
          mtime: mergedAf instanceof TFile ? mergedAf.stat.mtime : existingAf.stat.mtime,
          size: mergedBytes.byteLength,
          deleted: false,
          baseText: remoteText,
        });
        await this.journal.markRevSeen(rev.revId, rev.seq, rev.fileId);
        if (hasConflicts) this.onConflictNotice?.(safePath);
        // Push the merged resolution back up
        if (mergedAf instanceof TFile) {
          await this.pushSingleFile(mergedAf, await this.journal.getFileById(meta.fileId));
        }
        return;
      }
    } else if (existingAf instanceof TFile && meta.kind === "binary") {
      const localBin = new Uint8Array(await this.app.vault.readBinary(existingAf));
      const localModified =
        !localState ||
        isDuplicateCollision ||
        existingAf.stat.mtime !== localState.mtime ||
        existingAf.stat.size !== localState.size;
      if (localModified && !bytesEqual(localBin, remoteBytes)) {
        // Local binary changed while offline and remote also changed: preserve local copy & push it
        const slash = safePath.lastIndexOf("/");
        const dir = slash >= 0 ? safePath.slice(0, slash + 1) : "";
        const name = slash >= 0 ? safePath.slice(slash + 1) : safePath;
        const conflictPath = `${dir}CONFLICT_${Date.now()}_${name}`;
        await this.writeVaultBytes(conflictPath, "binary", localBin);
        this.onConflictNotice?.(safePath);
        const conflictAf = this.app.vault.getAbstractFileByPath(conflictPath);
        if (conflictAf instanceof TFile) {
          await this.pushSingleFile(conflictAf);
        }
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
      const normPath = normalizePathKey(file.path);
      if (!this.shouldSyncPath(normPath)) continue;
      seenPaths.add(normPath);

      const state = await this.journal.getActiveFileByPath(normPath);
      if (!state || file.stat.mtime !== state.mtime || file.stat.size !== state.size) {
        await this.pushSingleFile(file, state);
      }
    }

    // Detect files deleted locally while offline
    const tracked = await this.journal.getAllFiles();
    for (const state of tracked) {
      const statePath = normalizePathKey(state.path);
      if (!state.deleted && !seenPaths.has(statePath) && this.shouldSyncPath(statePath)) {
        if (!this.app.vault.getAbstractFileByPath(statePath)) {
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
    // Snapshot mtime BEFORE reading & uploading so edits typed while the upload is in flight
    // are never silently masked by a mutated `file.stat.mtime`.
    let snapMtime = file.stat.mtime;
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

    // Skip no-op mtime-only touch when text content is identical to baseText (and update stored mtime)
    if (state && !state.deleted && state.path === safePath && kind === "text" && textContent === state.baseText) {
      if (state.mtime !== snapMtime || state.size !== plainBytes.byteLength) {
        await this.journal.putFile({
          ...state,
          mtime: snapMtime,
          size: plainBytes.byteLength,
        });
      }
      return;
    }

    for (let attempt = 0; attempt < 6; attempt++) {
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
        mtime: snapMtime,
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
          mtime: snapMtime,
          size: plainBytes.byteLength,
          deleted: false,
          baseText: textContent,
        });
        await this.journal.markRevSeen(res.revision.revId, res.revision.seq, fileId);
        // Only advance cursor if contiguous! Never leapfrog past unseen remote seqs.
        const curCursor = await this.journal.getCursor();
        if (res.revision.seq === curCursor + 1) {
          await this.journal.setCursor(res.revision.seq);
        }
        // If user edited the file while our upload was in flight, immediately schedule another push
        if (file.stat.mtime !== snapMtime) {
          this.scheduleLocalPush(safePath);
        }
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
        const { merged, hasConflicts } = threeWayMergeText(state?.baseText ?? "", textContent, remoteText);

        textContent = merged;
        const enc = encoder.encode(merged);
        plainBytes = new Uint8Array(new ArrayBuffer(enc.byteLength));
        plainBytes.set(enc);
        await this.writeVaultBytes(safePath, "text", plainBytes);
        snapMtime = file.stat.mtime;
        if (hasConflicts) this.onConflictNotice?.(safePath);
      } else if (!remoteMeta.deleted && remoteMeta.blobId && kind === "binary") {
        // Binary conflict: preserve remote copy beside local file
        const remoteEnc = await this.client.downloadBlob(remoteMeta.blobId);
        const remotePlain = await decryptFileBlob(this.keys, fileId, remoteMeta.blobId, remoteEnc);
        if (!bytesEqual(remotePlain, plainBytes)) {
          const slash = safePath.lastIndexOf("/");
          const dir = slash >= 0 ? safePath.slice(0, slash + 1) : "";
          const name = slash >= 0 ? safePath.slice(slash + 1) : safePath;
          const conflictPath = `${dir}CONFLICT_${Date.now()}_${name}`;
          await this.writeVaultBytes(conflictPath, "binary", remotePlain);
          this.onConflictNotice?.(safePath);
          this.scheduleLocalPush(conflictPath);
        }
      }

      state = {
        fileId,
        path: safePath,
        latestSeq: latest.seq,
        latestRevId: latest.revId,
        blobId: latest.blobId,
        kind,
        mtime: snapMtime,
        size: plainBytes.byteLength,
        deleted: latest.deleted,
        baseText: textContent,
      };
      await this.journal.markRevSeen(latest.revId, latest.seq, fileId);
    }

    throw new Error(`Could not resolve concurrent conflict for ${safePath} after 6 attempts`);
  }

  private async commitDeletion(initialState: LocalFileState): Promise<void> {
    if (!this.keys) return;
    let state = initialState;

    for (let attempt = 0; attempt < 6; attempt++) {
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
        // Only advance cursor if contiguous! Never leapfrog past unseen remote seqs.
        const curCursor = await this.journal.getCursor();
        if (res.revision.seq === curCursor + 1) {
          await this.journal.setCursor(res.revision.seq);
        }
        return;
      }

      // 409 Conflict: if remote is already deleted, adopt it; otherwise retry against latest seq.
      const latest = res.latest;
      await this.journal.markRevSeen(latest.revId, latest.seq, state.fileId);
      if (latest.deleted) {
        await this.journal.putFile({
          ...state,
          latestSeq: latest.seq,
          latestRevId: latest.revId,
          blobId: null,
          deleted: true,
          baseText: undefined,
        });
        return;
      }
      state = {
        ...state,
        latestSeq: latest.seq,
        latestRevId: latest.revId,
        blobId: latest.blobId,
      };
    }
  }

  /**
   * Remove empty parent folders left behind after trashing a remotely deleted or moved file.
   * Stops at the vault root and never touches non-empty folders.
   */
  private async pruneEmptyParentFolders(filePath: string): Promise<void> {
    const parts = filePath.split("/");
    parts.pop(); // drop filename
    while (parts.length > 0) {
      const dirPath = parts.join("/");
      const folder = this.app.vault.getAbstractFileByPath(dirPath);
      if (!(folder instanceof TFolder) || folder.children.length > 0) {
        break;
      }
      this.syncingPaths.add(dirPath);
      try {
        await this.app.fileManager.trashFile(folder);
      } catch {
        break;
      } finally {
        this.syncingPaths.delete(dirPath);
      }
      parts.pop();
    }
  }

  private async writeVaultBytes(
    path: string,
    kind: "text" | "binary",
    bytes: Uint8Array,
  ): Promise<void> {
    const normPath = normalizePathKey(path);
    this.syncingPaths.add(normPath);
    try {
      const existing = this.app.vault.getAbstractFileByPath(normPath);
      if (existing instanceof TFile) {
        if (kind === "text") {
          await this.app.vault.modify(existing, decoder.decode(bytes));
        } else {
          await this.app.vault.modifyBinary(existing, toCompactArrayBuffer(bytes));
        }
        return;
      }

      // Ensure parent folders exist (tolerate mobile vault-index race on existing folders)
      const parts = normPath.split("/");
      parts.pop();
      let cur = "";
      for (const part of parts) {
        cur = cur ? `${cur}/${part}` : part;
        if (!this.app.vault.getAbstractFileByPath(cur)) {
          try {
            await this.app.vault.createFolder(cur);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (!msg.toLowerCase().includes("already exists")) throw err;
          }
        }
      }

      if (kind === "text") {
        await this.app.vault.create(normPath, decoder.decode(bytes));
      } else {
        await this.app.vault.createBinary(normPath, toCompactArrayBuffer(bytes));
      }
    } finally {
      this.syncingPaths.delete(normPath);
    }
  }

  shouldSyncPath(path: string): boolean {
    if (!isSafeVaultPath(path, { configDir: this.app.vault.configDir })) {
      return false;
    }
    const settings = this.getSettings();
    const lowerPath = path.toLowerCase();
    for (const folder of settings.excludedFolders) {
      const norm = folder.trim().replace(/^\/+|\/+$/g, "").toLowerCase();
      if (norm && (lowerPath === norm || lowerPath.startsWith(`${norm}/`))) {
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
