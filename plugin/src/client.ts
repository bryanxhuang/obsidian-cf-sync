import { requestUrl } from "obsidian";
import type {
  ChangesResponse,
  CommitConflictResponse,
  CommitRequest,
  CommitSuccessResponse,
  DeletedFilesResponse,
  HistoryResponse,
  ServerWsMessage,
  VaultCryptoMeta,
  WsTicketResponse,
} from "@obsidian-cf-sync/shared";

/**
 * HTTPS + WebSocket transport for the Cloudflare Worker sync backend.
 *
 * Security notes:
 * - Enforces HTTPS (plain HTTP allowed ONLY for localhost/127.0.0.1 local testing).
 * - Uses Obsidian's `requestUrl` for HTTP requests (bypasses WKWebView/Electron CORS quirks).
 * - Uses short-lived single-use tickets (`POST /ws-ticket`) for WebSocket upgrades so
 *   the long-lived Bearer token never appears in any URL query string.
 */
export class SyncApiClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private pongWatchdogTimer: number | null = null;
  private reconnectAttempt = 0;
  private closedByUser = false;
  private lastOnMessage: ((msg: ServerWsMessage) => void) | null = null;
  private lastOnStateChange: ((connected: boolean) => void) | null = null;

  constructor(
    private getBaseUrl: () => string,
    private getVaultId: () => string,
    private getAuthToken: () => string,
  ) {}

  private normalizeBaseUrl(): string {
    const raw = this.getBaseUrl().trim().replace(/\/+$/, "");
    if (!raw) throw new Error("Worker URL is not configured");
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error("Invalid Worker URL");
    }
    const isLocal =
      parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
      throw new Error("Worker URL must use HTTPS");
    }
    return raw;
  }

  private authHeaders(): Record<string, string> {
    const token = this.getAuthToken();
    if (!token) throw new Error("Worker Auth Token missing in Obsidian Keychain");
    return { Authorization: `Bearer ${token}` };
  }

  async checkHealth(): Promise<boolean> {
    const base = this.normalizeBaseUrl();
    const res = await requestUrl({
      url: `${base}/v1/health`,
      method: "GET",
      throw: false,
    });
    return res.status === 200;
  }

  async getVaultMeta(): Promise<VaultCryptoMeta | null> {
    const base = this.normalizeBaseUrl();
    const vaultId = encodeURIComponent(this.getVaultId());
    const res = await requestUrl({
      url: `${base}/v1/vault/${vaultId}/meta`,
      method: "GET",
      headers: this.authHeaders(),
      throw: false,
    });
    if (res.status === 404) return null;
    if (res.status !== 200) {
      throw new Error(`Failed to fetch vault metadata (HTTP ${res.status})`);
    }
    return res.json as VaultCryptoMeta;
  }

  async initVaultMeta(meta: VaultCryptoMeta): Promise<VaultCryptoMeta> {
    const base = this.normalizeBaseUrl();
    const vaultId = encodeURIComponent(this.getVaultId());
    const res = await requestUrl({
      url: `${base}/v1/vault/${vaultId}/meta`,
      method: "PUT",
      headers: {
        ...this.authHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(meta),
      throw: false,
    });
    if (res.status === 201) return res.json as VaultCryptoMeta;
    if (res.status === 409) {
      const body = res.json as { existing: VaultCryptoMeta };
      return body.existing;
    }
    throw new Error(`Failed to initialize vault metadata (HTTP ${res.status})`);
  }

  async uploadBlob(blobId: string, encryptedBytes: Uint8Array<ArrayBuffer>): Promise<void> {
    const base = this.normalizeBaseUrl();
    const vaultId = encodeURIComponent(this.getVaultId());
    const body = encryptedBytes.buffer.slice(
      encryptedBytes.byteOffset,
      encryptedBytes.byteOffset + encryptedBytes.byteLength,
    );
    const res = await requestUrl({
      url: `${base}/v1/vault/${vaultId}/blobs/${encodeURIComponent(blobId)}`,
      method: "PUT",
      headers: {
        ...this.authHeaders(),
        "Content-Type": "application/octet-stream",
      },
      body,
      throw: false,
    });
    if (res.status !== 200 && res.status !== 201) {
      throw new Error(`Blob upload failed (HTTP ${res.status})`);
    }
  }

  async downloadBlob(blobId: string): Promise<Uint8Array<ArrayBuffer>> {
    const base = this.normalizeBaseUrl();
    const vaultId = encodeURIComponent(this.getVaultId());
    const res = await requestUrl({
      url: `${base}/v1/vault/${vaultId}/blobs/${encodeURIComponent(blobId)}`,
      method: "GET",
      headers: this.authHeaders(),
      throw: false,
    });
    if (res.status !== 200) {
      throw new Error(`Blob download failed (HTTP ${res.status})`);
    }
    return new Uint8Array(res.arrayBuffer);
  }

  async commit(req: CommitRequest): Promise<CommitSuccessResponse | CommitConflictResponse> {
    const base = this.normalizeBaseUrl();
    const vaultId = encodeURIComponent(this.getVaultId());
    const res = await requestUrl({
      url: `${base}/v1/vault/${vaultId}/commit`,
      method: "POST",
      headers: {
        ...this.authHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(req),
      throw: false,
    });
    if (res.status === 200) return res.json as CommitSuccessResponse;
    if (res.status === 409) return res.json as CommitConflictResponse;
    throw new Error(`Commit failed (HTTP ${res.status})`);
  }

  async getChanges(since: number, limit = 200): Promise<ChangesResponse> {
    const base = this.normalizeBaseUrl();
    const vaultId = encodeURIComponent(this.getVaultId());
    const res = await requestUrl({
      url: `${base}/v1/vault/${vaultId}/changes?since=${since}&limit=${limit}`,
      method: "GET",
      headers: this.authHeaders(),
      throw: false,
    });
    if (res.status !== 200) {
      throw new Error(`Changes fetch failed (HTTP ${res.status})`);
    }
    return res.json as ChangesResponse;
  }

  async getHistory(fileId: string, limit = 50): Promise<HistoryResponse> {
    const base = this.normalizeBaseUrl();
    const vaultId = encodeURIComponent(this.getVaultId());
    const res = await requestUrl({
      url: `${base}/v1/vault/${vaultId}/history/${encodeURIComponent(fileId)}?limit=${limit}`,
      method: "GET",
      headers: this.authHeaders(),
      throw: false,
    });
    if (res.status !== 200) {
      throw new Error(`History fetch failed (HTTP ${res.status})`);
    }
    return res.json as HistoryResponse;
  }

  async getDeletedFiles(): Promise<DeletedFilesResponse> {
    const base = this.normalizeBaseUrl();
    const vaultId = encodeURIComponent(this.getVaultId());
    const res = await requestUrl({
      url: `${base}/v1/vault/${vaultId}/deleted`,
      method: "GET",
      headers: this.authHeaders(),
      throw: false,
    });
    if (res.status !== 200) {
      throw new Error(`Deleted files fetch failed (HTTP ${res.status})`);
    }
    return res.json as DeletedFilesResponse;
  }

  private async issueWsTicket(): Promise<WsTicketResponse> {
    const base = this.normalizeBaseUrl();
    const vaultId = encodeURIComponent(this.getVaultId());
    const res = await requestUrl({
      url: `${base}/v1/vault/${vaultId}/ws-ticket`,
      method: "POST",
      headers: this.authHeaders(),
      throw: false,
    });
    if (res.status !== 200) {
      throw new Error(`WebSocket ticket request failed (HTTP ${res.status})`);
    }
    return res.json as WsTicketResponse;
  }

  /**
   * Open a real-time WebSocket connection using a single-use 30s ticket.
   * Automatically reconnects with exponential backoff on transient disconnects.
   */
  connectWebSocket(
    onMessage: (msg: ServerWsMessage) => void,
    onStateChange: (connected: boolean) => void,
  ): void {
    this.closedByUser = false;
    this.lastOnMessage = onMessage;
    this.lastOnStateChange = onStateChange;
    void this.openSocket(onMessage, onStateChange);
  }

  /**
   * Detect zombie sockets after iOS/macOS sleep or network switches:
   * sends a ping and forces a clean reconnect if no pong arrives within 3s.
   */
  ensureSocketAlive(): void {
    if (this.closedByUser || !this.lastOnMessage || !this.lastOnStateChange) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      if (this.reconnectTimer !== null) {
        window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.reconnectAttempt = 0;
      void this.openSocket(this.lastOnMessage, this.lastOnStateChange);
      return;
    }
    this.sendPingWithWatchdog(this.ws);
  }

  disconnectWebSocket(): void {
    this.closedByUser = true;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, "Client disconnect");
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongWatchdogTimer !== null) {
      window.clearTimeout(this.pongWatchdogTimer);
      this.pongWatchdogTimer = null;
    }
  }

  private sendPingWithWatchdog(ws: WebSocket): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ type: "ping", ts: Date.now() }));
    } catch {
      try {
        ws.close();
      } catch {
        // Ignore
      }
      return;
    }
    if (this.pongWatchdogTimer !== null) {
      window.clearTimeout(this.pongWatchdogTimer);
    }
    this.pongWatchdogTimer = window.setTimeout(() => {
      this.pongWatchdogTimer = null;
      if (this.ws === ws) {
        try {
          ws.close(4000, "Pong timeout");
        } catch {
          // Ignore
        }
      }
    }, 3_500);
  }

  private async openSocket(
    onMessage: (msg: ServerWsMessage) => void,
    onStateChange: (connected: boolean) => void,
  ): Promise<void> {
    if (this.closedByUser) return;
    try {
      const base = this.normalizeBaseUrl();
      const wsBase = base.replace(/^http/, "ws");
      const vaultId = encodeURIComponent(this.getVaultId());
      const { ticket } = await this.issueWsTicket();
      if (this.closedByUser) return;

      const ws = new WebSocket(
        `${wsBase}/v1/vault/${vaultId}/ws?ticket=${encodeURIComponent(ticket)}`,
      );
      this.ws = ws;

      ws.addEventListener("open", () => {
        this.reconnectAttempt = 0;
        onStateChange(true);
        if (this.pingTimer !== null) window.clearInterval(this.pingTimer);
        this.pingTimer = window.setInterval(() => {
          this.sendPingWithWatchdog(ws);
        }, 45_000);
      });

      ws.addEventListener("message", (event) => {
        if (typeof event.data !== "string") return;
        try {
          const parsed = JSON.parse(event.data) as ServerWsMessage;
          if (parsed.type === "pong") {
            if (this.pongWatchdogTimer !== null) {
              window.clearTimeout(this.pongWatchdogTimer);
              this.pongWatchdogTimer = null;
            }
            return;
          }
          onMessage(parsed);
        } catch {
          // Ignore malformed server frames
        }
      });

      ws.addEventListener("close", () => {
        if (this.pingTimer !== null) {
          window.clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        if (this.pongWatchdogTimer !== null) {
          window.clearTimeout(this.pongWatchdogTimer);
          this.pongWatchdogTimer = null;
        }
        this.ws = null;
        onStateChange(false);
        this.scheduleReconnect(onMessage, onStateChange);
      });

      ws.addEventListener("error", () => {
        try {
          ws.close();
        } catch {
          // Handled in close
        }
      });
    } catch {
      onStateChange(false);
      this.scheduleReconnect(onMessage, onStateChange);
    }
  }

  private scheduleReconnect(
    onMessage: (msg: ServerWsMessage) => void,
    onStateChange: (connected: boolean) => void,
  ): void {
    if (this.closedByUser) return;
    const delayMs = Math.min(30_000, 1_000 * Math.pow(2, this.reconnectAttempt));
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 6);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      void this.openSocket(onMessage, onStateChange);
    }, delayMs);
  }
}
