import {
  ENVELOPE_MAGIC,
  GCM_TAG_BYTES,
  IV_BYTES,
  PBKDF2_ITERATIONS,
  PROTOCOL_VERSION,
  SALT_BYTES,
  VAULT_VERIFIER_PLAINTEXT,
  type PlainFileMeta,
  type VaultCryptoMeta,
} from "./protocol.ts";

/**
 * Strict zero-knowledge E2EE module using WebCrypto.
 *
 * Hierarchy:
 *   Passphrase + 32-byte salt
 *     -> PBKDF2-HMAC-SHA256 (600,000 iterations) -> 256-bit Master Key (HKDF)
 *       -> HKDF-SHA256("obsidian-cf-sync:v1:content") -> AES-256-GCM contentKey
 *       -> HKDF-SHA256("obsidian-cf-sync:v1:meta")    -> AES-256-GCM metaKey
 *       -> HKDF-SHA256("obsidian-cf-sync:v1:verify")  -> AES-256-GCM verifyKey
 *
 * Envelope format (binary):
 *   | "OCS1" (4 bytes) | IV (12 bytes) | AES-256-GCM ciphertext + 16-byte tag |
 *
 * Every encryption binds explicit Associated Authenticated Data (AAD) so
 * ciphertexts cannot be swapped across vaults, files, or revisions, and
 * unencrypted/tampered payloads are always hard-rejected.
 */

export interface DerivedVaultKeys {
  readonly vaultId: string;
  readonly contentKey: CryptoKey;
  readonly metaKey: CryptoKey;
  readonly verifyKey: CryptoKey;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(length));
  crypto.getRandomValues(out);
  return out;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function fromBase64(b64: string): Uint8Array<ArrayBuffer> {
  if (!b64 || typeof b64 !== "string") {
    throw new Error("Invalid base64 input");
  }
  const binary = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export function buildVerifyAad(vaultId: string): Uint8Array<ArrayBuffer> {
  return encodeUtf8(`verify:v1:${vaultId}`);
}

export function buildMetaAad(
  vaultId: string,
  fileId: string,
  revId: string,
): Uint8Array<ArrayBuffer> {
  return encodeUtf8(`meta:v1:${vaultId}:${fileId}:${revId}`);
}

export function buildBlobAad(
  vaultId: string,
  fileId: string,
  blobId: string,
): Uint8Array<ArrayBuffer> {
  return encodeUtf8(`blob:v1:${vaultId}:${fileId}:${blobId}`);
}

function encodeUtf8(value: string): Uint8Array<ArrayBuffer> {
  const encoded = encoder.encode(value);
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
  copy.set(encoded);
  return copy;
}

async function deriveSubkey(
  masterHkdfKey: CryptoKey,
  salt: Uint8Array<ArrayBuffer>,
  infoLabel: string,
): Promise<CryptoKey> {
  return await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt,
      info: encodeUtf8(infoLabel),
    },
    masterHkdfKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Derive non-extractable AES-256-GCM subkeys from the user passphrase and salt.
 * Enforces a minimum iteration floor to prevent KDF downgrade attacks.
 */
export async function deriveVaultKeys(
  passphrase: string,
  salt: Uint8Array<ArrayBuffer>,
  vaultId: string,
  iterations: number = PBKDF2_ITERATIONS,
): Promise<DerivedVaultKeys> {
  if (!passphrase || passphrase.length < 8) {
    throw new Error("Passphrase must be at least 8 characters");
  }
  if (salt.byteLength !== SALT_BYTES) {
    throw new Error(`Salt must be exactly ${SALT_BYTES} bytes`);
  }
  if (!Number.isInteger(iterations) || iterations < PBKDF2_ITERATIONS) {
    throw new Error(
      `Refusing weak PBKDF2 iterations (${iterations} < ${PBKDF2_ITERATIONS})`,
    );
  }

  const baseKey = await crypto.subtle.importKey(
    "raw",
    encodeUtf8(passphrase),
    "PBKDF2",
    false,
    ["deriveBits"],
  );

  const masterBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations,
    },
    baseKey,
    256,
  );

  const masterHkdfKey = await crypto.subtle.importKey(
    "raw",
    masterBits,
    "HKDF",
    false,
    ["deriveKey"],
  );

  // Zero out raw master key material in JS memory as soon as imported.
  new Uint8Array(masterBits).fill(0);

  const [contentKey, metaKey, verifyKey] = await Promise.all([
    deriveSubkey(masterHkdfKey, salt, `obsidian-cf-sync:v1:content:${vaultId}`),
    deriveSubkey(masterHkdfKey, salt, `obsidian-cf-sync:v1:meta:${vaultId}`),
    deriveSubkey(masterHkdfKey, salt, `obsidian-cf-sync:v1:verify:${vaultId}`),
  ]);

  return { vaultId, contentKey, metaKey, verifyKey };
}

/**
 * Encrypt arbitrary bytes into a strict OCS1 AES-256-GCM envelope with AAD.
 */
export async function encryptEnvelope(
  key: CryptoKey,
  plaintext: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const iv = randomBytes(IV_BYTES);
  const cipherBuf = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: aad,
      tagLength: GCM_TAG_BYTES * 8,
    },
    key,
    plaintext,
  );

  const cipherBytes = new Uint8Array(cipherBuf);
  const envelope = new Uint8Array(
    new ArrayBuffer(ENVELOPE_MAGIC.length + IV_BYTES + cipherBytes.byteLength),
  );
  envelope.set(ENVELOPE_MAGIC, 0);
  envelope.set(iv, ENVELOPE_MAGIC.length);
  envelope.set(cipherBytes, ENVELOPE_MAGIC.length + IV_BYTES);
  return envelope;
}

/**
 * Decrypt and authenticate a strict OCS1 AES-256-GCM envelope with AAD.
 * Hard-rejects unencrypted data, unknown headers, truncated envelopes,
 * wrong keys, tampered ciphertexts, or mismatched AAD.
 */
export async function decryptEnvelope(
  key: CryptoKey,
  envelope: Uint8Array<ArrayBuffer>,
  aad: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  const minLen = ENVELOPE_MAGIC.length + IV_BYTES + GCM_TAG_BYTES;
  if (envelope.byteLength < minLen) {
    throw new Error("Rejected payload: invalid or unencrypted envelope (too short)");
  }

  for (let i = 0; i < ENVELOPE_MAGIC.length; i++) {
    if (envelope[i] !== ENVELOPE_MAGIC[i]) {
      throw new Error("Rejected payload: missing OCS1 encrypted envelope header");
    }
  }

  const iv = envelope.slice(ENVELOPE_MAGIC.length, ENVELOPE_MAGIC.length + IV_BYTES);
  const ciphertext = envelope.slice(ENVELOPE_MAGIC.length + IV_BYTES);

  try {
    const plainBuf = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: aad,
        tagLength: GCM_TAG_BYTES * 8,
      },
      key,
      ciphertext,
    );
    return new Uint8Array(plainBuf);
  } catch {
    throw new Error(
      "Decryption failed: invalid passphrase, tampered ciphertext, or AAD mismatch",
    );
  }
}

/** Create new vault cryptographic metadata (salt + encrypted verifier). */
export async function createVaultCryptoMeta(
  vaultId: string,
  passphrase: string,
  iterations: number = PBKDF2_ITERATIONS,
): Promise<{ meta: VaultCryptoMeta; keys: DerivedVaultKeys }> {
  const salt = randomBytes(SALT_BYTES);
  const keys = await deriveVaultKeys(passphrase, salt, vaultId, iterations);
  const verifierEnv = await encryptEnvelope(
    keys.verifyKey,
    encodeUtf8(VAULT_VERIFIER_PLAINTEXT),
    buildVerifyAad(vaultId),
  );
  const meta: VaultCryptoMeta = {
    version: PROTOCOL_VERSION,
    vaultId,
    saltB64: toBase64(salt),
    iterations,
    verifierB64: toBase64(verifierEnv),
    createdAt: Date.now(),
  };
  return { meta, keys };
}

/** Verify passphrase against remote VaultCryptoMeta and derive keys. */
export async function unlockVaultWithMeta(
  meta: VaultCryptoMeta,
  passphrase: string,
  expectedVaultId: string,
): Promise<DerivedVaultKeys> {
  if (meta.version !== PROTOCOL_VERSION) {
    throw new Error(`Unsupported vault crypto version: ${String(meta.version)}`);
  }
  if (meta.vaultId !== expectedVaultId) {
    throw new Error("Vault metadata vaultId mismatch");
  }
  const salt = fromBase64(meta.saltB64);
  const keys = await deriveVaultKeys(passphrase, salt, expectedVaultId, meta.iterations);
  const verifierEnv = fromBase64(meta.verifierB64);
  const plain = await decryptEnvelope(
    keys.verifyKey,
    verifierEnv,
    buildVerifyAad(expectedVaultId),
  );
  if (decoder.decode(plain) !== VAULT_VERIFIER_PLAINTEXT) {
    throw new Error("Vault verifier mismatch");
  }
  return keys;
}

/** Encrypt PlainFileMeta bound to (vaultId, fileId, revId). */
export async function encryptFileMeta(
  keys: DerivedVaultKeys,
  meta: PlainFileMeta,
): Promise<string> {
  const aad = buildMetaAad(keys.vaultId, meta.fileId, meta.revId);
  const env = await encryptEnvelope(keys.metaKey, encodeUtf8(JSON.stringify(meta)), aad);
  return toBase64(env);
}

/**
 * Decrypt and validate PlainFileMeta, verifying AAD and internal field consistency
 * against the server-supplied envelope identifiers (`fileId`, `revId`, `baseSeq`,
 * `deleted`, `blobId`) so a compromised server cannot spoof metadata wrappers.
 */
export async function decryptFileMeta(
  keys: DerivedVaultKeys,
  encMetaB64: string,
  expected: {
    fileId: string;
    revId: string;
    baseSeq: number;
    deleted: boolean;
    blobId: string | null;
  },
): Promise<PlainFileMeta> {
  const env = fromBase64(encMetaB64);
  const aad = buildMetaAad(keys.vaultId, expected.fileId, expected.revId);
  const plain = await decryptEnvelope(keys.metaKey, env, aad);
  const parsed = JSON.parse(decoder.decode(plain)) as PlainFileMeta;

  if (parsed.version !== PROTOCOL_VERSION) {
    throw new Error("Unsupported PlainFileMeta version");
  }
  if (
    parsed.fileId !== expected.fileId ||
    parsed.revId !== expected.revId ||
    parsed.baseSeq !== expected.baseSeq ||
    parsed.deleted !== expected.deleted ||
    parsed.blobId !== expected.blobId
  ) {
    throw new Error("Authenticated metadata mismatch with server revision envelope");
  }
  return parsed;
}

/** Encrypt raw file bytes bound to (vaultId, fileId, blobId). */
export async function encryptFileBlob(
  keys: DerivedVaultKeys,
  fileId: string,
  blobId: string,
  plaintext: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  return await encryptEnvelope(
    keys.contentKey,
    plaintext,
    buildBlobAad(keys.vaultId, fileId, blobId),
  );
}

/** Decrypt raw file bytes verifying AAD (vaultId, fileId, blobId). */
export async function decryptFileBlob(
  keys: DerivedVaultKeys,
  fileId: string,
  blobId: string,
  encrypted: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  return await decryptEnvelope(
    keys.contentKey,
    encrypted,
    buildBlobAad(keys.vaultId, fileId, blobId),
  );
}
