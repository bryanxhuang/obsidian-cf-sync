/**
 * Persisted plugin settings (stored in `.obsidian/plugins/obsidian-cf-sync/data.json`).
 *
 * Security invariant: Raw secrets (Worker Bearer auth token and E2EE passphrase)
 * are NEVER stored in this object. Only Obsidian Keychain (`SecretStorage`)
 * secret IDs are persisted here.
 */
export interface CfSyncSettings {
  /** Base HTTPS URL of your deployed Cloudflare Worker (e.g. https://obsidian-cf-sync.<subd>.workers.dev). */
  workerUrl: string;
  /** Opaque vault identifier (e.g. "vault-main"). Shared across devices syncing the same vault. */
  vaultId: string;
  /** Obsidian Keychain secret ID holding the Worker SYNC_AUTH_TOKEN. */
  authTokenSecretId: string;
  /** Obsidian Keychain secret ID holding the vault E2EE passphrase. */
  passphraseSecretId: string;
  /** Enable real-time WebSocket push while Obsidian is active. */
  liveWebSocket: boolean;
  /** Sync images and binary attachments. */
  syncImages: boolean;
  /** Sync PDFs and other large binary attachments. */
  syncPdfsAndOther: boolean;
  /** Max file size to sync in MB (0 = up to 200 MB server limit). */
  maxFileSizeMb: number;
  /** Debounce delay in ms after editing a note before pushing to Cloudflare. */
  pushDebounceMs: number;
  /** Excluded folder prefixes (e.g. "Templates/Private"). */
  excludedFolders: string[];
}

export const DEFAULT_SETTINGS: CfSyncSettings = {
  workerUrl: "",
  vaultId: "vault-main",
  authTokenSecretId: "cf-sync-auth-token",
  passphraseSecretId: "cf-sync-e2ee-passphrase",
  liveWebSocket: true,
  syncImages: true,
  syncPdfsAndOther: true,
  maxFileSizeMb: 50,
  pushDebounceMs: 600,
  excludedFolders: [],
};
