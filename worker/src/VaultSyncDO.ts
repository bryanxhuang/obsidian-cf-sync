import { DurableObject } from "cloudflare:workers";
import type {
  ChangesResponse,
  ClientWsMessage,
  CommitConflictResponse,
  CommitRequest,
  CommitSuccessResponse,
  DeletedFilesResponse,
  HistoryResponse,
  RevisionRecord,
  ServerWsMessage,
  VaultCryptoMeta,
  WsTicketResponse,
} from "@obsidian-cf-sync/shared";
import { generateRandomHex, sha256Hex } from "./auth.ts";

const WS_TICKET_TTL_MS = 30_000;
const MAX_WS_PER_VAULT = 64;

interface RevisionRow {
  [key: string]: SqlStorageValue;
  seq: number;
  file_id: string;
  rev_id: string;
  base_seq: number;
  device_id: string;
  deleted: number;
  blob_id: string | null;
  enc_meta_b64: string;
  committed_at: number;
}

interface FileRow {
  [key: string]: SqlStorageValue;
  file_id: string;
  latest_seq: number;
  latest_rev_id: string;
  deleted: number;
  blob_id: string | null;
  enc_meta_b64: string;
  updated_at: number;
}

function rowToRevision(row: RevisionRow): RevisionRecord {
  return {
    seq: row.seq,
    fileId: row.file_id,
    revId: row.rev_id,
    baseSeq: row.base_seq,
    deviceId: row.device_id,
    deleted: row.deleted === 1,
    blobId: row.blob_id,
    encMetaB64: row.enc_meta_b64,
    committedAt: row.committed_at,
  };
}

/**
 * Per-vault SQLite Durable Object coordinating:
 * - Immutable vault crypto metadata (salt + encrypted verifier)
 * - Strictly monotonic sequence log + optimistic concurrency control (409 on stale baseSeq)
 * - Version history & deleted-file tracking (all metadata remains encrypted ciphertext)
 * - Hibernatable WebSockets for ~200ms push notifications with $0 idle cost
 * - Single-use 30s WebSocket auth tickets (so Bearer tokens never touch URL query strings)
 */
export class VaultSyncDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS vault_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          meta_json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS files (
          file_id TEXT PRIMARY KEY,
          latest_seq INTEGER NOT NULL,
          latest_rev_id TEXT NOT NULL,
          deleted INTEGER NOT NULL,
          blob_id TEXT,
          enc_meta_b64 TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS revisions (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          file_id TEXT NOT NULL,
          rev_id TEXT NOT NULL UNIQUE,
          base_seq INTEGER NOT NULL,
          device_id TEXT NOT NULL,
          deleted INTEGER NOT NULL,
          blob_id TEXT,
          enc_meta_b64 TEXT NOT NULL,
          committed_at INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_revisions_file_seq ON revisions (file_id, seq DESC);

        CREATE TABLE IF NOT EXISTS ws_tickets (
          ticket_hash TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        );
      `);
    });
  }

  /** Fetch vault crypto metadata (salt + verifier), or null if uninitialized. */
  async getVaultMeta(): Promise<VaultCryptoMeta | null> {
    const rows = this.ctx.storage.sql
      .exec<{ meta_json: string }>("SELECT meta_json FROM vault_meta WHERE id = 1")
      .toArray();
    const row = rows[0];
    if (!row) return null;
    return JSON.parse(row.meta_json) as VaultCryptoMeta;
  }

  /**
   * Initialize vault crypto metadata once. Rejects overwrites to prevent a
   * compromised client or race from replacing the vault's salt/verifier.
   */
  async initVaultMeta(
    meta: VaultCryptoMeta,
  ): Promise<{ ok: true; meta: VaultCryptoMeta } | { ok: false; existing: VaultCryptoMeta }> {
    const existing = await this.getVaultMeta();
    if (existing) {
      return { ok: false, existing };
    }
    this.ctx.storage.sql.exec(
      "INSERT INTO vault_meta (id, meta_json) VALUES (1, ?)",
      JSON.stringify(meta),
    );
    return { ok: true, meta };
  }

  /**
   * Atomically commit a new encrypted revision with optimistic concurrency control.
   *
   * - If `req.baseSeq` does not match the file's `latest_seq` (or 0 for new files),
   *   returns `{ ok: false, error: "conflict", latest }` without mutating state.
   * - Idempotent on duplicate `revId` retries.
   * - Broadcasts the committed revision over all hibernated WebSockets.
   */
  async commit(req: CommitRequest): Promise<CommitSuccessResponse | CommitConflictResponse> {
    // Check idempotent retry first
    const dupRows = this.ctx.storage.sql
      .exec<RevisionRow>("SELECT * FROM revisions WHERE rev_id = ?", req.revId)
      .toArray();
    if (dupRows[0]) {
      return { ok: true, revision: rowToRevision(dupRows[0]) };
    }

    const currentRows = this.ctx.storage.sql
      .exec<FileRow>("SELECT * FROM files WHERE file_id = ?", req.fileId)
      .toArray();
    const current = currentRows[0];
    const currentSeq = current ? current.latest_seq : 0;

    if (req.baseSeq !== currentSeq) {
      if (!current) {
        return {
          ok: false,
          error: "invalid_base_seq",
        } as unknown as CommitConflictResponse;
      }
      const latestRevRows = this.ctx.storage.sql
        .exec<RevisionRow>("SELECT * FROM revisions WHERE seq = ?", currentSeq)
        .toArray();
      if (latestRevRows[0]) {
        return {
          ok: false,
          error: "conflict",
          latest: rowToRevision(latestRevRows[0]),
        };
      }
      throw new Error("Inconsistent state: latest revision row missing");
    }

    const now = Date.now();
    const deletedInt = req.deleted ? 1 : 0;

    const inserted = this.ctx.storage.sql
      .exec<RevisionRow>(
        `INSERT INTO revisions (file_id, rev_id, base_seq, device_id, deleted, blob_id, enc_meta_b64, committed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING *`,
        req.fileId,
        req.revId,
        req.baseSeq,
        req.deviceId,
        deletedInt,
        req.blobId,
        req.encMetaB64,
        now,
      )
      .one();

    this.ctx.storage.sql.exec(
      `INSERT INTO files (file_id, latest_seq, latest_rev_id, deleted, blob_id, enc_meta_b64, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(file_id) DO UPDATE SET
         latest_seq = excluded.latest_seq,
         latest_rev_id = excluded.latest_rev_id,
         deleted = excluded.deleted,
         blob_id = excluded.blob_id,
         enc_meta_b64 = excluded.enc_meta_b64,
         updated_at = excluded.updated_at`,
      req.fileId,
      inserted.seq,
      req.revId,
      deletedInt,
      req.blobId,
      req.encMetaB64,
      now,
    );

    const revision = rowToRevision(inserted);
    this.broadcastChange(revision);
    return { ok: true, revision };
  }

  /** Fetch all encrypted revisions strictly after `since` (cursor-based delta catch-up). */
  async getChanges(since: number, limit = 200): Promise<ChangesResponse> {
    const safeSince = Number.isFinite(since) && since >= 0 ? Math.floor(since) : 0;
    const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 500);

    const rows = this.ctx.storage.sql
      .exec<RevisionRow>(
        "SELECT * FROM revisions WHERE seq > ? ORDER BY seq ASC LIMIT ?",
        safeSince,
        safeLimit + 1,
      )
      .toArray();

    const hasMore = rows.length > safeLimit;
    const slice = hasMore ? rows.slice(0, safeLimit) : rows;
    const changes = slice.map(rowToRevision);

    const maxRow = this.ctx.storage.sql
      .exec<{ max_seq: number | null }>("SELECT MAX(seq) AS max_seq FROM revisions")
      .one();

    return {
      changes,
      latestSeq: maxRow.max_seq ?? 0,
      hasMore,
    };
  }

  /** Fetch revision history for a single file (newest first). */
  async getHistory(fileId: string, limit = 50): Promise<HistoryResponse> {
    const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 200);
    const rows = this.ctx.storage.sql
      .exec<RevisionRow>(
        "SELECT * FROM revisions WHERE file_id = ? ORDER BY seq DESC LIMIT ?",
        fileId,
        safeLimit,
      )
      .toArray();

    return {
      fileId,
      revisions: rows.map(rowToRevision),
    };
  }

  /** List latest tombstone revisions for currently deleted files. */
  async getDeletedFiles(): Promise<DeletedFilesResponse> {
    const rows = this.ctx.storage.sql
      .exec<RevisionRow>(
        `SELECT r.*
         FROM files f
         JOIN revisions r ON r.seq = f.latest_seq
         WHERE f.deleted = 1
         ORDER BY f.updated_at DESC
         LIMIT 200`,
      )
      .toArray();

    return {
      files: rows.map(rowToRevision),
    };
  }

  /** Issue a 30-second single-use ticket for authenticating a WebSocket upgrade. */
  async issueWsTicket(): Promise<WsTicketResponse> {
    const now = Date.now();
    // Prune expired tickets
    this.ctx.storage.sql.exec("DELETE FROM ws_tickets WHERE expires_at <= ?", now);

    const ticket = generateRandomHex(32);
    const ticketHash = await sha256Hex(ticket);
    const expiresAt = now + WS_TICKET_TTL_MS;

    this.ctx.storage.sql.exec(
      "INSERT INTO ws_tickets (ticket_hash, expires_at) VALUES (?, ?)",
      ticketHash,
      expiresAt,
    );

    return { ticket, expiresAt };
  }

  /**
   * Handle WebSocket upgrade requests routed from the Worker entrypoint.
   * Validates and atomically consumes the single-use ticket before accepting.
   */
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const ticket = url.searchParams.get("ticket");
    if (!ticket) {
      return new Response("Missing WebSocket ticket", { status: 401 });
    }

    const ticketHash = await sha256Hex(ticket);
    const now = Date.now();
    const deletedRows = this.ctx.storage.sql
      .exec<{ ticket_hash: string }>(
        "DELETE FROM ws_tickets WHERE ticket_hash = ? AND expires_at > ? RETURNING ticket_hash",
        ticketHash,
        now,
      )
      .toArray();

    if (deletedRows.length === 0) {
      return new Response("Invalid or expired WebSocket ticket", { status: 401 });
    }

    if (this.ctx.getWebSockets().length >= MAX_WS_PER_VAULT) {
      return new Response("Too many active WebSocket connections for vault", { status: 429 });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server);

    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== "string") return;
    try {
      const parsed = JSON.parse(message) as Partial<ClientWsMessage>;
      if (parsed.type === "ping" && typeof parsed.ts === "number") {
        const reply: ServerWsMessage = { type: "pong", ts: parsed.ts };
        ws.send(JSON.stringify(reply));
      }
    } catch {
      // Ignore malformed client frames
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    try {
      ws.close();
    } catch {
      // Already closed
    }
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // Already closed
    }
  }

  private broadcastChange(revision: RevisionRecord): void {
    const payload = JSON.stringify({
      type: "change",
      revision,
    } satisfies ServerWsMessage);

    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(payload);
      } catch {
        // Stale socket; hibernation runtime will clean it up
      }
    }
  }
}
