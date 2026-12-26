/**
 * Wire protocol types shared between the Cloudflare Worker/DO backend and the
 * Obsidian sync plugin.
 *
 * Security invariant: The server NEVER receives plaintext file contents,
 * plaintext file paths, plaintext sizes, or unsalted plaintext content hashes.
 * Only opaque UUIDs (`fileId`, `revId`, `blobId`) and authenticated AES-256-GCM
 * envelopes (`encMeta`, encrypted blob bytes) cross the network.
 */

export const PROTOCOL_VERSION = 1 as const;
export const ENVELOPE_MAGIC = new Uint8Array([0x4f, 0x43, 0x53, 0x31]); // "OCS1"
export const PBKDF2_ITERATIONS = 600_000;
export const SALT_BYTES = 32;
export const IV_BYTES = 12;
export const GCM_TAG_BYTES = 16;

export const VAULT_VERIFIER_PLAINTEXT = "OBSIDIAN_CF_SYNC_VAULT_VERIFIER_V1";

/** Stored once in the Durable Object per vault (immutable once created). */
export interface VaultCryptoMeta {
  version: typeof PROTOCOL_VERSION;
  vaultId: string;
  /** Base64-encoded 32-byte CSPRNG salt for PBKDF2-HMAC-SHA256. */
  saltB64: string;
  /** PBKDF2 iteration count used for key derivation (must be >= 600_000). */
  iterations: number;
  /** Base64-encoded OCS1 AES-256-GCM envelope encrypting VAULT_VERIFIER_PLAINTEXT. */
  verifierB64: string;
  createdAt: number;
}

export type FileKind = "text" | "binary";

/**
 * Plaintext metadata encrypted inside `encMetaB64` before leaving the device.
 * Never visible to Cloudflare Workers, Durable Objects, or R2.
 */
export interface PlainFileMeta {
  version: typeof PROTOCOL_VERSION;
  fileId: string;
  revId: string;
  /** Monotonic sequence of the parent revision this commit builds on (0 for create). */
  baseSeq: number;
  /** Vault-relative normalized forward-slash path (e.g. "Notes/Daily.md"). */
  path: string;
  kind: FileKind;
  /** Plaintext byte length (hidden from server). */
  size: number;
  /** Client mtime in epoch ms. */
  mtime: number;
  /** True when this revision represents a file deletion (tombstone). */
  deleted: boolean;
  /** Opaque R2 blob UUID holding the encrypted file bytes, or null when deleted. */
  blobId: string | null;
  /** Optional parent revId for causal auditing / history. */
  parentRevId: string | null;
}

/** Client -> Worker commit request body. */
export interface CommitRequest {
  fileId: string;
  revId: string;
  baseSeq: number;
  deviceId: string;
  deleted: boolean;
  blobId: string | null;
  /** Base64-encoded OCS1 AES-256-GCM encrypted JSON of PlainFileMeta. */
  encMetaB64: string;
}

/** Server-stored revision record returned in /changes, /history, /deleted, and /commit. */
export interface RevisionRecord {
  seq: number;
  fileId: string;
  revId: string;
  baseSeq: number;
  deviceId: string;
  deleted: boolean;
  blobId: string | null;
  encMetaB64: string;
  committedAt: number;
}

export interface CommitSuccessResponse {
  ok: true;
  revision: RevisionRecord;
}

export interface CommitConflictResponse {
  ok: false;
  error: "conflict";
  latest: RevisionRecord;
}

export interface ChangesResponse {
  changes: RevisionRecord[];
  latestSeq: number;
  hasMore: boolean;
}

export interface HistoryResponse {
  fileId: string;
  revisions: RevisionRecord[];
}

export interface DeletedFilesResponse {
  files: RevisionRecord[];
}

export interface WsTicketResponse {
  ticket: string;
  expiresAt: number;
}

/** Server -> Client real-time WebSocket push message (control plane only). */
export type ServerWsMessage =
  | {
      type: "change";
      revision: RevisionRecord;
    }
  | {
      type: "pong";
      ts: number;
    };

/** Client -> Server WebSocket message. */
export type ClientWsMessage = {
  type: "ping";
  ts: number;
};

/** Safe UUID / opaque ID pattern used for vaultId, fileId, revId, blobId. */
export const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{8,128}$/;

export function isValidOpaqueId(value: string): boolean {
  return SAFE_ID_REGEX.test(value);
}
