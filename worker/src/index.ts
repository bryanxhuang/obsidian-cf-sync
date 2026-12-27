import {
  isValidOpaqueId,
  PROTOCOL_VERSION,
  type CommitRequest,
  type VaultCryptoMeta,
} from "@obsidian-cf-sync/shared";
import { verifyBearerAuth } from "./auth.ts";
export { VaultSyncDO } from "./VaultSyncDO.ts";

const MAX_BLOB_BYTES = 200 * 1024 * 1024; // 200 MiB (matches Obsidian Sync Plus)
const MAX_ENC_META_B64_LEN = 16_384; // 16 KiB cap on encrypted file metadata
const MAX_VERIFIER_B64_LEN = 512;

const DEFAULT_ALLOWED_ORIGINS = new Set([
  "app://obsidian.md",
  "capacitor://localhost",
  "http://localhost",
  "https://localhost",
]);

function corsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("Origin");
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, PUT, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "3600",
    Vary: "Origin",
  };
  if (origin && DEFAULT_ALLOWED_ORIGINS.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResponse(
  request: Request,
  body: unknown,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...corsHeaders(request),
    },
  });
}

function blobR2Key(vaultId: string, blobId: string): string {
  return `ocs-v1/${vaultId}/blobs/${blobId}`;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    const url = new URL(request.url);
    const pathname = url.pathname;

    try {
      // Unauthenticated liveness probe
      if (request.method === "GET" && pathname === "/v1/health") {
        return jsonResponse(request, { ok: true, version: PROTOCOL_VERSION });
      }

      // WebSocket upgrade uses single-use ticket verified inside the VaultSyncDO
      // (so the long-lived Bearer token never appears in URL query parameters).
      const wsMatch = /^\/v1\/vault\/([^/]+)\/ws$/.exec(pathname);
      if (request.method === "GET" && wsMatch && wsMatch[1]) {
        const vaultId = wsMatch[1];
        if (!isValidOpaqueId(vaultId)) {
          return jsonResponse(request, { error: "Invalid vaultId" }, 400);
        }
        const stub = env.VAULT_SYNC.getByName(vaultId);
        return await stub.fetch(request);
      }

      // All other endpoints require constant-time Bearer token verification
      if (!(await verifyBearerAuth(request, env.SYNC_AUTH_TOKEN))) {
        return jsonResponse(request, { error: "Unauthorized" }, 401);
      }

      // Issue short-lived single-use WebSocket ticket
      const ticketMatch = /^\/v1\/vault\/([^/]+)\/ws-ticket$/.exec(pathname);
      if (request.method === "POST" && ticketMatch && ticketMatch[1]) {
        const vaultId = ticketMatch[1];
        if (!isValidOpaqueId(vaultId)) {
          return jsonResponse(request, { error: "Invalid vaultId" }, 400);
        }
        const stub = env.VAULT_SYNC.getByName(vaultId);
        const ticket = await stub.issueWsTicket();
        return jsonResponse(request, ticket, 200);
      }

      // Vault crypto metadata (salt + verifier)
      const metaMatch = /^\/v1\/vault\/([^/]+)\/meta$/.exec(pathname);
      if (metaMatch && metaMatch[1]) {
        const vaultId = metaMatch[1];
        if (!isValidOpaqueId(vaultId)) {
          return jsonResponse(request, { error: "Invalid vaultId" }, 400);
        }
        const stub = env.VAULT_SYNC.getByName(vaultId);

        if (request.method === "GET") {
          const meta = await stub.getVaultMeta();
          if (!meta) return jsonResponse(request, { error: "Vault not initialized" }, 404);
          return jsonResponse(request, meta, 200);
        }

        if (request.method === "PUT") {
          const body = (await request.json()) as Partial<VaultCryptoMeta>;
          if (
            body.version !== PROTOCOL_VERSION ||
            body.vaultId !== vaultId ||
            typeof body.saltB64 !== "string" ||
            body.saltB64.length === 0 ||
            body.saltB64.length > 64 ||
            typeof body.verifierB64 !== "string" ||
            body.verifierB64.length === 0 ||
            body.verifierB64.length > MAX_VERIFIER_B64_LEN ||
            typeof body.iterations !== "number" ||
            body.iterations < 600_000
          ) {
            return jsonResponse(request, { error: "Invalid vault crypto metadata" }, 400);
          }
          const result = await stub.initVaultMeta(body as VaultCryptoMeta);
          if (!result.ok) {
            return jsonResponse(
              request,
              { error: "Vault already initialized", existing: result.existing },
              409,
            );
          }
          return jsonResponse(request, result.meta, 201);
        }
      }

      // Streaming encrypted blob upload / download (R2 data plane)
      const blobMatch = /^\/v1\/vault\/([^/]+)\/blobs\/([^/]+)$/.exec(pathname);
      if (blobMatch && blobMatch[1] && blobMatch[2]) {
        const vaultId = blobMatch[1];
        const blobId = blobMatch[2];
        if (!isValidOpaqueId(vaultId) || !isValidOpaqueId(blobId)) {
          return jsonResponse(request, { error: "Invalid vaultId or blobId" }, 400);
        }

        const key = blobR2Key(vaultId, blobId);

        if (request.method === "PUT") {
          const contentLengthHeader = request.headers.get("Content-Length");
          if (contentLengthHeader !== null) {
            const len = Number(contentLengthHeader);
            if (!Number.isFinite(len) || len <= 0 || len > MAX_BLOB_BYTES) {
              return jsonResponse(request, { error: "Invalid or oversized blob" }, 413);
            }
          }
          if (!request.body) {
            return jsonResponse(request, { error: "Empty blob body" }, 400);
          }
          // Stream directly into R2 without buffering in Worker memory.
          // Immutable blobs: do not overwrite an existing blobId.
          const existing = await env.BUCKET.head(key);
          if (existing) {
            return jsonResponse(request, { ok: true, blobId, existed: true }, 200);
          }
          await env.BUCKET.put(key, request.body, {
            httpMetadata: { contentType: "application/octet-stream" },
          });
          return jsonResponse(request, { ok: true, blobId }, 201);
        }

        if (request.method === "GET") {
          const obj = await env.BUCKET.get(key);
          if (!obj) {
            return jsonResponse(request, { error: "Blob not found" }, 404);
          }
          return new Response(obj.body, {
            status: 200,
            headers: {
              "Content-Type": "application/octet-stream",
              "Cache-Control": "private, max-age=31536000, immutable",
              "X-Content-Type-Options": "nosniff",
              ...corsHeaders(request),
            },
          });
        }
      }

      // Atomic revision commit (Durable Object control plane)
      const commitMatch = /^\/v1\/vault\/([^/]+)\/commit$/.exec(pathname);
      if (request.method === "POST" && commitMatch && commitMatch[1]) {
        const vaultId = commitMatch[1];
        if (!isValidOpaqueId(vaultId)) {
          return jsonResponse(request, { error: "Invalid vaultId" }, 400);
        }
        const body = (await request.json()) as Partial<CommitRequest>;
        if (
          !body.fileId ||
          !isValidOpaqueId(body.fileId) ||
          !body.revId ||
          !isValidOpaqueId(body.revId) ||
          !body.deviceId ||
          !isValidOpaqueId(body.deviceId) ||
          typeof body.baseSeq !== "number" ||
          !Number.isInteger(body.baseSeq) ||
          body.baseSeq < 0 ||
          typeof body.deleted !== "boolean" ||
          typeof body.encMetaB64 !== "string" ||
          body.encMetaB64.length === 0 ||
          body.encMetaB64.length > MAX_ENC_META_B64_LEN
        ) {
          return jsonResponse(request, { error: "Invalid commit payload" }, 400);
        }

        if (!body.deleted) {
          if (!body.blobId || !isValidOpaqueId(body.blobId)) {
            return jsonResponse(request, { error: "Non-deleted commit requires valid blobId" }, 400);
          }
          const blobHead = await env.BUCKET.head(blobR2Key(vaultId, body.blobId));
          if (!blobHead) {
            return jsonResponse(request, { error: "Referenced blob does not exist in R2" }, 400);
          }
        } else if (body.blobId !== null) {
          return jsonResponse(request, { error: "Deleted commit must have null blobId" }, 400);
        }

        const stub = env.VAULT_SYNC.getByName(vaultId);
        const result = await stub.commit(body as CommitRequest);
        if (!result.ok) {
          const status = (result.error as string) === "invalid_base_seq" ? 400 : 409;
          return jsonResponse(request, result, status);
        }
        return jsonResponse(request, result, 200);
      }

      // Cursor-based changes feed
      const changesMatch = /^\/v1\/vault\/([^/]+)\/changes$/.exec(pathname);
      if (request.method === "GET" && changesMatch && changesMatch[1]) {
        const vaultId = changesMatch[1];
        if (!isValidOpaqueId(vaultId)) {
          return jsonResponse(request, { error: "Invalid vaultId" }, 400);
        }
        const since = Number(url.searchParams.get("since") ?? "0");
        const limit = Number(url.searchParams.get("limit") ?? "200");
        const stub = env.VAULT_SYNC.getByName(vaultId);
        const changes = await stub.getChanges(since, limit);
        return jsonResponse(request, changes, 200);
      }

      // File version history
      const historyMatch = /^\/v1\/vault\/([^/]+)\/history\/([^/]+)$/.exec(pathname);
      if (request.method === "GET" && historyMatch && historyMatch[1] && historyMatch[2]) {
        const vaultId = historyMatch[1];
        const fileId = historyMatch[2];
        if (!isValidOpaqueId(vaultId) || !isValidOpaqueId(fileId)) {
          return jsonResponse(request, { error: "Invalid vaultId or fileId" }, 400);
        }
        const limit = Number(url.searchParams.get("limit") ?? "50");
        const stub = env.VAULT_SYNC.getByName(vaultId);
        const history = await stub.getHistory(fileId, limit);
        return jsonResponse(request, history, 200);
      }

      // Deleted files listing for recovery
      const deletedMatch = /^\/v1\/vault\/([^/]+)\/deleted$/.exec(pathname);
      if (request.method === "GET" && deletedMatch && deletedMatch[1]) {
        const vaultId = deletedMatch[1];
        if (!isValidOpaqueId(vaultId)) {
          return jsonResponse(request, { error: "Invalid vaultId" }, 400);
        }
        const stub = env.VAULT_SYNC.getByName(vaultId);
        const deleted = await stub.getDeletedFiles();
        return jsonResponse(request, deleted, 200);
      }

      return jsonResponse(request, { error: "Not found" }, 404);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      console.error(JSON.stringify({ message: "unhandled_worker_error", path: pathname, error: message }));
      return jsonResponse(request, { error: "Internal server error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
