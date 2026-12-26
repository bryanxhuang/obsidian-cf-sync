import type { App } from "obsidian";
import type { CfSyncSettings } from "./types.ts";

export interface ResolvedSecrets {
  authToken: string;
  passphrase: string;
}

/**
 * Wrapper around Obsidian's native Keychain (`app.secretStorage`, Obsidian v1.11.5+).
 * Secrets live strictly in OS/device secure storage and never touch `data.json`.
 */
export class KeychainSecrets {
  constructor(private readonly app: App) {}

  get(secretId: string): string {
    if (!secretId) return "";
    return this.app.secretStorage.getSecret(secretId) ?? "";
  }

  resolve(settings: Pick<CfSyncSettings, "authTokenSecretId" | "passphraseSecretId">): ResolvedSecrets {
    return {
      authToken: this.get(settings.authTokenSecretId).trim(),
      passphrase: this.get(settings.passphraseSecretId),
    };
  }
}

const DEVICE_ID_KEY = "obsidian-cf-sync-device-id";

export function getOrCreateDeviceId(app: App): string {
  const existing: unknown = app.loadLocalStorage(DEVICE_ID_KEY);
  if (typeof existing === "string" && /^[a-zA-Z0-9_-]{8,128}$/.test(existing)) {
    return existing;
  }
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const id =
    "dev_" + Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  app.saveLocalStorage(DEVICE_ID_KEY, id);
  return id;
}
