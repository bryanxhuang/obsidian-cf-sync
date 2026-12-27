import type {
  ChangesResponse,
  CommitConflictResponse,
  CommitRequest,
  CommitSuccessResponse,
  DeletedFilesResponse,
  HistoryResponse,
  RevisionRecord,
  ServerWsMessage,
  VaultCryptoMeta,
} from "@obsidian-cf-sync/shared";

interface StoredFileRow {
  fileId: string;
  latestSeq: number;
  latestRevId: string;
  deleted: boolean;
  blobId: string | null;
  encMetaB64: string;
  updatedAt: number;
}

type WsSubscriber = {
  deviceId: string;
  deliver: (msg: ServerWsMessage) => void;
};

/**
 * Faithful in-memory mirror of `worker/src/VaultSyncDO.ts` + R2 blob storage + WS hub.
 *
 * Includes adversarial fault hooks (wipe vault_meta, swap salt, inject rollback/tampered
 * revisions) and raw data inspection to prove zero-knowledge invariants across chaos runs.
 */
export class SimServer {
  private vaultMeta: VaultCryptoMeta | null = null;
  private seqCounter = 0;
  private files = new Map<string, StoredFileRow>();
  private revisions: RevisionRecord[] = [];
  private revById = new Map<string, RevisionRecord>();
  private blobs = new Map<string, Uint8Array>();
  private wsSubscribers = new Set<WsSubscriber>();

  getLatestSeq(): number {
    return this.seqCounter;
  }

  getVaultMeta(): VaultCryptoMeta | null {
    return this.vaultMeta ? { ...this.vaultMeta } : null;
  }

  initVaultMeta(meta: VaultCryptoMeta): VaultCryptoMeta {
    if (this.vaultMeta) {
      return { ...this.vaultMeta };
    }
    this.vaultMeta = { ...meta };
    return { ...this.vaultMeta };
  }

  uploadBlob(blobId: string, bytes: Uint8Array): void {
    this.blobs.set(blobId, new Uint8Array(bytes));
  }

  downloadBlob(blobId: string): Uint8Array {
    const found = this.blobs.get(blobId);
    if (!found) {
      throw new Error(`Blob not found: ${blobId} (HTTP 404)`);
    }
    return new Uint8Array(found);
  }

  commit(req: CommitRequest): CommitSuccessResponse | CommitConflictResponse {
    // Idempotent duplicate revId retry (mirrors VaultSyncDO)
    const dup = this.revById.get(req.revId);
    if (dup) {
      return { ok: true, revision: { ...dup } };
    }

    const current = this.files.get(req.fileId);
    const currentSeq = current ? current.latestSeq : 0;

    if (req.baseSeq !== currentSeq) {
      if (!current) {
        throw new Error("Commit failed (HTTP 400): invalid_base_seq");
      }
      const latestRev = this.revisions.find((r) => r.seq === currentSeq);
      if (!latestRev) {
        throw new Error("Inconsistent state: latest revision missing");
      }
      return {
        ok: false,
        error: "conflict",
        latest: { ...latestRev },
      };
    }

    const seq = ++this.seqCounter;
    const now = Date.now();
    const revision: RevisionRecord = {
      seq,
      fileId: req.fileId,
      revId: req.revId,
      baseSeq: req.baseSeq,
      deviceId: req.deviceId,
      deleted: req.deleted,
      blobId: req.blobId,
      encMetaB64: req.encMetaB64,
      committedAt: now,
    };

    this.revisions.push(revision);
    this.revById.set(revision.revId, revision);
    this.files.set(req.fileId, {
      fileId: req.fileId,
      latestSeq: seq,
      latestRevId: req.revId,
      deleted: req.deleted,
      blobId: req.blobId,
      encMetaB64: req.encMetaB64,
      updatedAt: now,
    });

    this.broadcast({ type: "change", revision: { ...revision } });
    return { ok: true, revision: { ...revision } };
  }

  getChanges(afterSeq: number, limit = 200): ChangesResponse {
    const filtered = this.revisions.filter((r) => r.seq > afterSeq);
    const hasMore = filtered.length > limit;
    const changes = filtered.slice(0, limit).map((r) => ({ ...r }));
    const latestSeq = changes.length > 0 ? changes[changes.length - 1]!.seq : afterSeq;
    return { changes, latestSeq, hasMore };
  }

  getHistory(fileId: string, limit = 50): HistoryResponse {
    const matches = this.revisions
      .filter((r) => r.fileId === fileId)
      .sort((a, b) => b.seq - a.seq)
      .slice(0, limit)
      .map((r) => ({ ...r }));
    return { fileId, revisions: matches };
  }

  getDeletedFiles(limit = 100): DeletedFilesResponse {
    const deleted = Array.from(this.files.values())
      .filter((f) => f.deleted)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((f) => ({
        fileId: f.fileId,
        latestSeq: f.latestSeq,
        latestRevId: f.latestRevId,
        deleted: true,
        blobId: f.blobId,
        encMetaB64: f.encMetaB64,
        updatedAt: f.updatedAt,
      }));
    return { files: deleted };
  }

  subscribeWs(sub: WsSubscriber): () => void {
    this.wsSubscribers.add(sub);
    return () => {
      this.wsSubscribers.delete(sub);
    };
  }

  private broadcast(msg: ServerWsMessage): void {
    for (const sub of [...this.wsSubscribers]) {
      sub.deliver(msg);
    }
  }

  // --- Adversarial / Fault-Injection Hooks ---

  /** Simulate an attacker or misconfiguration wiping vault_meta (returns 404). */
  adversarialWipeVaultMeta(): void {
    this.vaultMeta = null;
  }

  /** Simulate a compromised server replacing the vault salt. */
  adversarialSwapSalt(newSaltB64: string): void {
    if (!this.vaultMeta) throw new Error("No vaultMeta to swap");
    this.vaultMeta = { ...this.vaultMeta, saltB64: newSaltB64 };
  }

  /** Inject an arbitrary (possibly malicious or replayed) revision into the log & WS stream. */
  adversarialInjectRevision(rev: RevisionRecord): void {
    if (rev.seq > this.seqCounter) this.seqCounter = rev.seq;
    this.revisions.push(rev);
    this.broadcast({ type: "change", revision: { ...rev } });
  }

  /** Corrupt an encrypted R2 blob in place (bitflip). */
  adversarialCorruptBlob(blobId: string): void {
    const bytes = this.blobs.get(blobId);
    if (!bytes || bytes.length === 0) return;
    const corrupted = new Uint8Array(bytes);
    corrupted[corrupted.length - 1] = (corrupted[corrupted.length - 1] ?? 0) ^ 0xff;
    this.blobs.set(blobId, corrupted);
  }

  /**
   * Return all raw text/binary payloads persisted on the server so tests can verify
   * zero-knowledge blindness (no plaintext filenames, note snippets, or secrets).
   */
  inspectRawServerState(): {
    serializedMetaAndLog: string;
    blobKeys: string[];
    blobs: Uint8Array[];
    revisions: RevisionRecord[];
  } {
    const serializedMetaAndLog = JSON.stringify({
      vaultMeta: this.vaultMeta,
      files: Array.from(this.files.values()),
      revisions: this.revisions,
    });
    return {
      serializedMetaAndLog,
      blobKeys: Array.from(this.blobs.keys()),
      blobs: Array.from(this.blobs.values()),
      revisions: [...this.revisions],
    };
  }
}
