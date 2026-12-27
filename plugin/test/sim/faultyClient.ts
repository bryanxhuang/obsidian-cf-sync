import type {
  ChangesResponse,
  CommitConflictResponse,
  CommitRequest,
  CommitSuccessResponse,
  DeletedFilesResponse,
  HistoryResponse,
  ServerWsMessage,
  VaultCryptoMeta,
} from "@obsidian-cf-sync/shared";
import type { SyncApiClient } from "../../src/client.ts";
import type { SimServer } from "./simServer.ts";

export interface TransportStats {
  uploads: number;
  downloads: number;
  commits: number;
  conflicts: number;
  changesFetches: number;
  wsDelivered: number;
  wsDropped: number;
}

/**
 * Controllable fault-injecting transport implementing the exact `SyncApiClient`
 * surface against a `SimServer`.
 */
export class FaultySyncClient {
  offline = false;
  wsPaused = false;
  dropNextWsCount = 0;

  onBeforeUploadBlob: ((blobId: string) => Promise<void>) | null = null;
  onBeforeCommit: ((req: CommitRequest) => Promise<void>) | null = null;
  onBeforeGetChanges: ((afterSeq: number) => Promise<void>) | null = null;

  readonly stats: TransportStats = {
    uploads: 0,
    downloads: 0,
    commits: 0,
    conflicts: 0,
    changesFetches: 0,
    wsDelivered: 0,
    wsDropped: 0,
  };

  private unsubWs: (() => void) | null = null;
  private onMessage: ((msg: ServerWsMessage) => void) | null = null;
  private onStateChange: ((connected: boolean) => void) | null = null;
  private queuedWs: ServerWsMessage[] = [];
  private wsActive = false;

  constructor(
    private readonly server: SimServer,
    private readonly deviceId: string,
  ) {}

  private assertOnline(): void {
    if (this.offline) {
      throw new Error(`Network offline (${this.deviceId})`);
    }
  }

  /** Simulate airplane mode / Wi-Fi drop & recovery. */
  setOffline(offline: boolean): void {
    if (this.offline === offline) return;
    this.offline = offline;
    if (offline) {
      this.queuedWs = [];
      if (this.wsActive) {
        this.wsActive = false;
        this.onStateChange?.(false);
      }
    } else if (this.onMessage && this.onStateChange && !this.wsActive) {
      this.wsActive = true;
      this.onStateChange(true);
    }
  }

  /** Drop the next N incoming WebSocket frames silently (tests sequence-gap recovery). */
  dropNextWsFrames(count: number): void {
    this.dropNextWsCount += count;
  }

  /** Hold WS frames without dropping them, then flush later (tests delayed/reordered WS delivery). */
  setWsPaused(paused: boolean): void {
    this.wsPaused = paused;
    if (!paused && !this.offline && this.wsActive) {
      const pending = this.queuedWs.splice(0);
      for (const msg of pending) {
        this.stats.wsDelivered++;
        this.onMessage?.(msg);
      }
    }
  }

  /** Simulate a socket disconnect + reconnect cycle (triggers `onStateChange(true)` catch-up). */
  simulateWsReconnect(): void {
    if (this.offline || !this.onStateChange) return;
    this.wsActive = false;
    this.onStateChange(false);
    this.wsActive = true;
    this.onStateChange(true);
  }

  // --- SyncApiClient methods ---

  async checkHealth(): Promise<boolean> {
    return !this.offline;
  }

  async getVaultMeta(): Promise<VaultCryptoMeta | null> {
    this.assertOnline();
    return this.server.getVaultMeta();
  }

  async initVaultMeta(meta: VaultCryptoMeta): Promise<VaultCryptoMeta> {
    this.assertOnline();
    return this.server.initVaultMeta(meta);
  }

  async uploadBlob(blobId: string, encryptedBytes: Uint8Array): Promise<void> {
    this.assertOnline();
    if (this.onBeforeUploadBlob) {
      await this.onBeforeUploadBlob(blobId);
      this.assertOnline();
    }
    this.stats.uploads++;
    this.server.uploadBlob(blobId, encryptedBytes);
  }

  async downloadBlob(blobId: string): Promise<Uint8Array> {
    this.assertOnline();
    this.stats.downloads++;
    return this.server.downloadBlob(blobId);
  }

  async commit(req: CommitRequest): Promise<CommitSuccessResponse | CommitConflictResponse> {
    this.assertOnline();
    if (this.onBeforeCommit) {
      await this.onBeforeCommit(req);
      this.assertOnline();
    }
    this.stats.commits++;
    const res = this.server.commit(req);
    if (!res.ok) this.stats.conflicts++;
    return res;
  }

  async getChanges(afterSeq: number, limit = 200): Promise<ChangesResponse> {
    this.assertOnline();
    if (this.onBeforeGetChanges) {
      await this.onBeforeGetChanges(afterSeq);
      this.assertOnline();
    }
    this.stats.changesFetches++;
    return this.server.getChanges(afterSeq, limit);
  }

  async getHistory(fileId: string, limit = 50): Promise<HistoryResponse> {
    this.assertOnline();
    return this.server.getHistory(fileId, limit);
  }

  async getDeletedFiles(limit = 100): Promise<DeletedFilesResponse> {
    this.assertOnline();
    return this.server.getDeletedFiles(limit);
  }

  connectWebSocket(
    onMessage: (msg: ServerWsMessage) => void,
    onStateChange: (connected: boolean) => void,
  ): void {
    this.disconnectWebSocket();
    this.onMessage = onMessage;
    this.onStateChange = onStateChange;

    this.unsubWs = this.server.subscribeWs({
      deviceId: this.deviceId,
      deliver: (msg) => {
        if (this.offline || !this.wsActive) return;
        if (this.dropNextWsCount > 0) {
          this.dropNextWsCount--;
          this.stats.wsDropped++;
          return;
        }
        if (this.wsPaused) {
          this.queuedWs.push(msg);
          return;
        }
        // Deliver asynchronously on next microtask/macrotask like real WS frames
        queueMicrotask(() => {
          if (this.offline || !this.wsActive) return;
          this.stats.wsDelivered++;
          this.onMessage?.(msg);
        });
      },
    });

    if (!this.offline) {
      this.wsActive = true;
      onStateChange(true);
    } else {
      this.wsActive = false;
      onStateChange(false);
    }
  }

  ensureSocketAlive(): void {
    if (!this.offline && !this.wsActive && this.onStateChange) {
      this.wsActive = true;
      this.onStateChange(true);
    }
  }

  disconnectWebSocket(): void {
    this.unsubWs?.();
    this.unsubWs = null;
    this.wsActive = false;
    this.queuedWs = [];
    this.onMessage = null;
    this.onStateChange = null;
  }

  asSyncApiClient(): SyncApiClient {
    return this as unknown as SyncApiClient;
  }
}
