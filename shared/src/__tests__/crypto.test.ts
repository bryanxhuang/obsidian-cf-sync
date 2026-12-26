import { describe, expect, it } from "vitest";
import {
  createVaultCryptoMeta,
  decryptFileBlob,
  decryptFileMeta,
  encryptFileBlob,
  encryptFileMeta,
  PBKDF2_ITERATIONS,
  PROTOCOL_VERSION,
  unlockVaultWithMeta,
  type PlainFileMeta,
} from "../index.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function toBytes(text: string): Uint8Array<ArrayBuffer> {
  const b = enc.encode(text);
  const out = new Uint8Array(new ArrayBuffer(b.byteLength));
  out.set(b);
  return out;
}

describe("Strict E2EE Crypto & Adversarial Security Tests", () => {
  it("initializes vault, unlocks with right passphrase, and rejects wrong passphrase", async () => {
    const { meta, keys } = await createVaultCryptoMeta("vault-sec-1", "correct horse battery staple!");
    expect(meta.iterations).toBe(PBKDF2_ITERATIONS);

    const unlocked = await unlockVaultWithMeta(meta, "correct horse battery staple!", "vault-sec-1");
    expect(unlocked.vaultId).toBe(keys.vaultId);

    await expect(
      unlockVaultWithMeta(meta, "wrong passphrase here", "vault-sec-1"),
    ).rejects.toThrow(/Decryption failed/);

    // Reject vaultId swap on verifier
    await expect(
      unlockVaultWithMeta(meta, "correct horse battery staple!", "vault-other"),
    ).rejects.toThrow(/mismatch/);
  });

  it("refuses KDF iteration downgrade attacks (< 600,000 iterations)", async () => {
    const { meta } = await createVaultCryptoMeta("vault-kdf", "strong-passphrase-12345");
    const downgraded = { ...meta, iterations: 1000 };
    await expect(
      unlockVaultWithMeta(downgraded, "strong-passphrase-12345", "vault-kdf"),
    ).rejects.toThrow(/weak PBKDF2 iterations/);
  });

  it("encrypts metadata & blobs with zero plaintext leakage and unique IVs", async () => {
    const { keys } = await createVaultCryptoMeta("vault-zero-leak", "super-secret-passphrase-99");
    const secretPath = "Health/Private-Diagnosis-2026.md";
    const secretBody = "CONFIDENTIAL_MEDICAL_RECORD_ALPHA_9981";

    const meta: PlainFileMeta = {
      version: PROTOCOL_VERSION,
      fileId: "f_11111111",
      revId: "r_11111111",
      baseSeq: 0,
      path: secretPath,
      kind: "text",
      size: secretBody.length,
      mtime: 1735200000000,
      deleted: false,
      blobId: "b_11111111",
      parentRevId: null,
    };

    const encMeta = await encryptFileMeta(keys, meta);
    const encBlob1 = await encryptFileBlob(keys, meta.fileId, meta.blobId!, toBytes(secretBody));
    const encBlob2 = await encryptFileBlob(keys, meta.fileId, meta.blobId!, toBytes(secretBody));

    // Zero plaintext strings in ciphertext
    expect(encMeta).not.toContain("Health");
    expect(encMeta).not.toContain("Diagnosis");
    expect(dec.decode(encBlob1)).not.toContain("CONFIDENTIAL_MEDICAL");

    // Fresh random IV every time -> distinct ciphertexts
    expect(Buffer.from(encBlob1).equals(Buffer.from(encBlob2))).toBe(false);

    // Valid round-trip
    const decMeta = await decryptFileMeta(keys, encMeta, {
      fileId: meta.fileId,
      revId: meta.revId,
      baseSeq: meta.baseSeq,
      deleted: meta.deleted,
      blobId: meta.blobId,
    });
    expect(decMeta).toEqual(meta);

    const decBlob = await decryptFileBlob(keys, meta.fileId, meta.blobId!, encBlob1);
    expect(dec.decode(decBlob)).toBe(secretBody);
  });

  it("BLOCKS ciphertext swap across files and across blob revisions (AAD binding)", async () => {
    const { keys } = await createVaultCryptoMeta("vault-aad", "aad-test-passphrase-123");
    const encBlobA = await encryptFileBlob(keys, "f_fileA_1234", "b_blob1_1234", toBytes("Note A secret"));

    // Attack 1: Server substitutes Note A's ciphertext into Note B
    await expect(
      decryptFileBlob(keys, "f_fileB_5678", "b_blob1_1234", encBlobA),
    ).rejects.toThrow(/Decryption failed/);

    // Attack 2: Server replays blob1 ciphertext under blob2 ID
    await expect(
      decryptFileBlob(keys, "f_fileA_1234", "b_blob2_5678", encBlobA),
    ).rejects.toThrow(/Decryption failed/);
  });

  it("BLOCKS plaintext injection / downgrade and 1-bit ciphertext tampering", async () => {
    const { keys } = await createVaultCryptoMeta("vault-tamper", "tamper-test-passphrase-123");

    // Attack: Malicious server sends raw unencrypted Markdown bytes
    await expect(
      decryptFileBlob(keys, "f_fileA_1234", "b_blob1_1234", toBytes("# Injected evil note\n<script>alert(1)</script>")),
    ).rejects.toThrow(/missing OCS1 encrypted envelope header/);

    // Attack: Malicious server sends truncated garbage
    await expect(
      decryptFileBlob(keys, "f_fileA_1234", "b_blob1_1234", new Uint8Array(new ArrayBuffer(8))),
    ).rejects.toThrow(/too short/);

    // Attack: 1-bit flip in authenticated ciphertext
    const encBlob = await encryptFileBlob(keys, "f_fileA_1234", "b_blob1_1234", toBytes("Authentic note"));
    const tampered = new Uint8Array(encBlob.slice(0));
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0x01;
    await expect(
      decryptFileBlob(keys, "f_fileA_1234", "b_blob1_1234", tampered),
    ).rejects.toThrow(/Decryption failed/);
  });

  it("BLOCKS server spoofing wrapper fields around encrypted metadata", async () => {
    const { keys } = await createVaultCryptoMeta("vault-spoof", "spoof-test-passphrase-123");
    const meta: PlainFileMeta = {
      version: PROTOCOL_VERSION,
      fileId: "f_real_12345",
      revId: "r_real_12345",
      baseSeq: 5,
      path: "Notes/Real.md",
      kind: "text",
      size: 12,
      mtime: 1735200000000,
      deleted: false,
      blobId: "b_real_12345",
      parentRevId: "r_prev_12345",
    };

    const encMeta = await encryptFileMeta(keys, meta);

    // Server tries to claim baseSeq = 0 (rollback) or deleted = true
    await expect(
      decryptFileMeta(keys, encMeta, {
        fileId: meta.fileId,
        revId: meta.revId,
        baseSeq: 0,
        deleted: false,
        blobId: meta.blobId,
      }),
    ).rejects.toThrow(/mismatch/);

    await expect(
      decryptFileMeta(keys, encMeta, {
        fileId: meta.fileId,
        revId: meta.revId,
        baseSeq: 5,
        deleted: true,
        blobId: meta.blobId,
      }),
    ).rejects.toThrow(/mismatch/);
  });
});
