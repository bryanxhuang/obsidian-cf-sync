import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  createVaultCryptoMeta,
  decryptFileBlob,
  decryptFileMeta,
  encryptFileBlob,
  encryptFileMeta,
  PROTOCOL_VERSION,
  type ChangesResponse,
  type CommitConflictResponse,
  type CommitSuccessResponse,
  type DeletedFilesResponse,
  type HistoryResponse,
  type PlainFileMeta,
  type ServerWsMessage,
  type WsTicketResponse,
} from "@obsidian-cf-sync/shared";

const AUTH_TOKEN = "test-super-secret-bearer-token-32bytes-min";
const AUTH_HEADERS = { Authorization: `Bearer ${AUTH_TOKEN}` };
const enc = new TextEncoder();
const dec = new TextDecoder();

function toBytes(text: string): Uint8Array<ArrayBuffer> {
  const b = enc.encode(text);
  const out = new Uint8Array(new ArrayBuffer(b.byteLength));
  out.set(b);
  return out;
}

describe("Cloudflare Worker + SQLite Durable Object + R2 Runtime Integration", () => {
  it("enforces constant-time Bearer auth and exposes unauthenticated health check", async () => {
    const health = await SELF.fetch("https://sync.example/v1/health");
    expect(health.status).toBe(200);
    expect(health.headers.get("X-Content-Type-Options")).toBe("nosniff");

    const noAuth = await SELF.fetch("https://sync.example/v1/vault/vault_auth_1/changes");
    expect(noAuth.status).toBe(401);

    const badAuth = await SELF.fetch("https://sync.example/v1/vault/vault_auth_1/changes", {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(badAuth.status).toBe(401);

    // Reject oversized encrypted metadata payload (> 16 KiB)
    const oversizedCommit = await SELF.fetch("https://sync.example/v1/vault/vault_auth_1/commit", {
      method: "POST",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({
        fileId: "f_size_test_1",
        revId: "r_size_test_1",
        baseSeq: 0,
        deviceId: "dev_size_test",
        deleted: true,
        blobId: null,
        encMetaB64: "A".repeat(20_000),
      }),
    });
    expect(oversizedCommit.status).toBe(400);

    // Reject non-zero baseSeq for non-existent fileId with 400 (not 500)
    const badBaseSeq = await SELF.fetch("https://sync.example/v1/vault/vault_auth_1/commit", {
      method: "POST",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({
        fileId: "f_nonexistent_1",
        revId: "r_nonexistent_1",
        baseSeq: 99,
        deviceId: "dev_size_test",
        deleted: true,
        blobId: null,
        encMetaB64: "AAAA",
      }),
    });
    expect(badBaseSeq.status).toBe(400);
  });

  it("initializes vault crypto metadata once and blocks overwrite with 409", async () => {
    const vaultId = "vault_meta_test_1";
    const { meta } = await createVaultCryptoMeta(vaultId, "vault-passphrase-12345");

    const missing = await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/meta`, {
      headers: AUTH_HEADERS,
    });
    expect(missing.status).toBe(404);

    const initRes = await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/meta`, {
      method: "PUT",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify(meta),
    });
    expect(initRes.status).toBe(201);

    // Attacker tries to overwrite salt with a second PUT -> must get 409
    const { meta: evilMeta } = await createVaultCryptoMeta(vaultId, "attacker-passphrase-999");
    const overwrite = await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/meta`, {
      method: "PUT",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify(evilMeta),
    });
    expect(overwrite.status).toBe(409);

    const fetched = await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/meta`, {
      headers: AUTH_HEADERS,
    });
    expect(fetched.status).toBe(200);
    expect(await fetched.json()).toEqual(meta);
  });

  it("streams encrypted blobs to R2, commits atomically, enforces 409 OCC, and proves zero plaintext in R2", async () => {
    const vaultId = "vault_e2e_sync_1";
    const { meta: cryptoMeta, keys } = await createVaultCryptoMeta(vaultId, "e2ee-passphrase-abc123");

    await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/meta`, {
      method: "PUT",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify(cryptoMeta),
    });

    const fileId = "f_note_00001";
    const rev1 = "r_rev_000001";
    const blob1 = "b_blob_00001";
    const secretText = "TOP_SECRET_JOURNAL_ENTRY_42";
    const secretPath = "Private/Diary-2026.md";

    const encBlob1 = await encryptFileBlob(keys, fileId, blob1, toBytes(secretText));
    const putBlob = await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/blobs/${blob1}`, {
      method: "PUT",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/octet-stream" },
      body: encBlob1,
    });
    expect(putBlob.status).toBe(201);

    // Inspect raw R2 bucket directly: ZERO plaintext body or filename allowed!
    const r2List = await env.BUCKET.list({ prefix: `ocs-v1/${vaultId}/` });
    expect(r2List.objects.length).toBe(1);
    expect(r2List.objects[0]!.key).not.toContain("Diary");
    expect(r2List.objects[0]!.key).not.toContain("Private");
    const rawR2Obj = await env.BUCKET.get(r2List.objects[0]!.key);
    const rawR2Text = dec.decode(new Uint8Array(await rawR2Obj!.arrayBuffer()));
    expect(rawR2Text).not.toContain("TOP_SECRET_JOURNAL_ENTRY");

    const plainMeta1: PlainFileMeta = {
      version: PROTOCOL_VERSION,
      fileId,
      revId: rev1,
      baseSeq: 0,
      path: secretPath,
      kind: "text",
      size: secretText.length,
      mtime: 1735200000000,
      deleted: false,
      blobId: blob1,
      parentRevId: null,
    };
    const encMeta1 = await encryptFileMeta(keys, plainMeta1);

    const commit1 = await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/commit`, {
      method: "POST",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({
        fileId,
        revId: rev1,
        baseSeq: 0,
        deviceId: "dev_desktop_1",
        deleted: false,
        blobId: blob1,
        encMetaB64: encMeta1,
      }),
    });
    expect(commit1.status).toBe(200);
    const body1 = (await commit1.json()) as CommitSuccessResponse;
    expect(body1.ok).toBe(true);
    expect(body1.revision.seq).toBe(1);

    // Concurrent client tries to commit with stale baseSeq = 0 -> must receive 409 Conflict!
    const revConflict = "r_rev_conflict1";
    const blob2 = "b_blob_00002";
    const encBlob2 = await encryptFileBlob(keys, fileId, blob2, toBytes("Mobile concurrent edit"));
    await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/blobs/${blob2}`, {
      method: "PUT",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/octet-stream" },
      body: encBlob2,
    });
    const encMetaConflict = await encryptFileMeta(keys, {
      ...plainMeta1,
      revId: revConflict,
      baseSeq: 0,
      blobId: blob2,
    });
    const conflictRes = await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/commit`, {
      method: "POST",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({
        fileId,
        revId: revConflict,
        baseSeq: 0,
        deviceId: "dev_mobile_1",
        deleted: false,
        blobId: blob2,
        encMetaB64: encMetaConflict,
      }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as CommitConflictResponse;
    expect(conflictBody.ok).toBe(false);
    expect(conflictBody.latest.seq).toBe(1);

    // Cursor catch-up + Version history + Delete recovery
    const changesRes = await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/changes?since=0`, {
      headers: AUTH_HEADERS,
    });
    expect(changesRes.status).toBe(200);
    const changesBody = (await changesRes.json()) as ChangesResponse;
    expect(changesBody.changes.length).toBe(1);

    // Download & decrypt blob through Worker streaming endpoint
    const dlRes = await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/blobs/${blob1}`, {
      headers: AUTH_HEADERS,
    });
    expect(dlRes.status).toBe(200);
    const dlPlain = await decryptFileBlob(keys, fileId, blob1, new Uint8Array(await dlRes.arrayBuffer()));
    expect(dec.decode(dlPlain)).toBe(secretText);

    // Commit deletion tombstone (seq 2)
    const revDel = "r_rev_delete01";
    const encMetaDel = await encryptFileMeta(keys, {
      ...plainMeta1,
      revId: revDel,
      baseSeq: 1,
      deleted: true,
      blobId: null,
      size: 0,
      parentRevId: rev1,
    });
    const delCommit = await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/commit`, {
      method: "POST",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({
        fileId,
        revId: revDel,
        baseSeq: 1,
        deviceId: "dev_desktop_1",
        deleted: true,
        blobId: null,
        encMetaB64: encMetaDel,
      }),
    });
    expect(delCommit.status).toBe(200);

    const historyRes = await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/history/${fileId}`, {
      headers: AUTH_HEADERS,
    });
    const historyBody = (await historyRes.json()) as HistoryResponse;
    expect(historyBody.revisions.length).toBe(2);

    const deletedRes = await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/deleted`, {
      headers: AUTH_HEADERS,
    });
    const deletedBody = (await deletedRes.json()) as DeletedFilesResponse;
    expect(deletedBody.files.length).toBe(1);
    const decDeletedMeta = await decryptFileMeta(keys, deletedBody.files[0]!.encMetaB64, {
      fileId,
      revId: revDel,
      baseSeq: 1,
      deleted: true,
      blobId: null,
    });
    expect(decDeletedMeta.path).toBe(secretPath);
    expect(decDeletedMeta.deleted).toBe(true);
  });

  it("enforces single-use WebSocket tickets and pushes real-time change events to connected clients", async () => {
    const vaultId = "vault_ws_live_1";
    const { keys } = await createVaultCryptoMeta(vaultId, "ws-live-passphrase-123");

    // Mint single-use ticket
    const ticketRes = await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/ws-ticket`, {
      method: "POST",
      headers: AUTH_HEADERS,
    });
    expect(ticketRes.status).toBe(200);
    const { ticket } = (await ticketRes.json()) as WsTicketResponse;

    // Connect WebSocket client B using the ticket
    const wsRes = await SELF.fetch(
      `https://sync.example/v1/vault/${vaultId}/ws?ticket=${encodeURIComponent(ticket)}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(wsRes.status).toBe(101);
    const clientWs = wsRes.webSocket!;
    clientWs.accept();

    // Ticket replay attempt MUST be rejected with 401!
    const replayRes = await SELF.fetch(
      `https://sync.example/v1/vault/${vaultId}/ws?ticket=${encodeURIComponent(ticket)}`,
      { headers: { Upgrade: "websocket" } },
    );
    expect(replayRes.status).toBe(401);

    const receivedPromise = new Promise<ServerWsMessage>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for WS push")), 3000);
      clientWs.addEventListener("message", (ev: MessageEvent) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(ev.data)) as ServerWsMessage);
      });
    });

    // Client A uploads encrypted blob & commits
    const fileId = "f_live_00001";
    const revId = "r_live_00001";
    const blobId = "b_live_00001";
    const encBlob = await encryptFileBlob(keys, fileId, blobId, toBytes("Hello instant sync!"));
    await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/blobs/${blobId}`, {
      method: "PUT",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/octet-stream" },
      body: encBlob,
    });

    const encMeta = await encryptFileMeta(keys, {
      version: PROTOCOL_VERSION,
      fileId,
      revId,
      baseSeq: 0,
      path: "Live.md",
      kind: "text",
      size: 19,
      mtime: Date.now(),
      deleted: false,
      blobId,
      parentRevId: null,
    });

    const commitRes = await SELF.fetch(`https://sync.example/v1/vault/${vaultId}/commit`, {
      method: "POST",
      headers: { ...AUTH_HEADERS, "Content-Type": "application/json" },
      body: JSON.stringify({
        fileId,
        revId,
        baseSeq: 0,
        deviceId: "dev_mobile_live",
        deleted: false,
        blobId,
        encMetaB64: encMeta,
      }),
    });
    expect(commitRes.status).toBe(200);

    // Verify Client B received the real-time WebSocket push!
    const msg = await receivedPromise;
    expect(msg.type).toBe("change");
    if (msg.type === "change") {
      expect(msg.revision.fileId).toBe(fileId);
      expect(msg.revision.seq).toBe(1);
    }

    clientWs.close();
  });
});
