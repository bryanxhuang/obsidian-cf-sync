import "fake-indexeddb/auto";
import type { App } from "obsidian";
import { CfSyncEngine, type SyncStatusLabel } from "../../src/syncEngine.ts";
import { LocalSyncJournal } from "../../src/journal.ts";
import { KeychainSecrets } from "../../src/secrets.ts";
import { DEFAULT_SETTINGS, type CfSyncSettings } from "../../src/types.ts";
import { MockObsidianApp, TFile, TFolder, type MockVaultOptions } from "../mocks/obsidian.ts";
import { FaultySyncClient } from "./faultyClient.ts";
import { SimServer } from "./simServer.ts";

// Ensure `window.setTimeout` / `window.clearTimeout` exist in Node Vitest runtime
if (typeof globalThis.window === "undefined") {
  (globalThis as unknown as { window: typeof globalThis }).window = globalThis;
}

export interface SimDeviceOptions extends MockVaultOptions {
  settings?: Partial<CfSyncSettings>;
  authToken?: string;
  passphrase?: string;
}

let journalNonce = 0;

/**
 * One simulated Obsidian device (Mac, iPhone, iPad, etc.) running the REAL
 * `CfSyncEngine`, `LocalSyncJournal` (IndexedDB), and `KeychainSecrets`.
 */
export class SimDevice {
  readonly app: MockObsidianApp;
  readonly client: FaultySyncClient;
  readonly secrets: KeychainSecrets;
  journal: LocalSyncJournal;
  engine: CfSyncEngine;
  settings: CfSyncSettings;
  readonly conflictNotices: string[] = [];
  readonly statusHistory: Array<{ status: SyncStatusLabel; detail?: string }> = [];
  readonly errors: string[] = [];

  private readonly journalKey: string;
  private unwireFns: Array<() => void> = [];

  constructor(
    readonly name: string,
    readonly deviceId: string,
    readonly server: SimServer,
    opts: SimDeviceOptions = {},
  ) {
    this.app = new MockObsidianApp(opts);
    this.settings = {
      ...DEFAULT_SETTINGS,
      workerUrl: "https://sim.obsidian-cf-sync.test",
      vaultId: "sim-vault-1",
      pushDebounceMs: 25,
      ...(opts.settings ?? {}),
    };

    const authToken = opts.authToken ?? "sim-auth-token-0123456789abcdef";
    const passphrase = opts.passphrase ?? "correct-horse-battery-staple-e2ee!";
    this.app.secretStorage.setSecret(this.settings.authTokenSecretId, authToken);
    this.app.secretStorage.setSecret(this.settings.passphraseSecretId, passphrase);

    this.secrets = new KeychainSecrets(this.app as unknown as App);
    this.client = new FaultySyncClient(server, deviceId);
    this.journalKey = `sim-${deviceId}-${++journalNonce}`;
    this.journal = new LocalSyncJournal(this.journalKey);
    this.engine = this.buildEngine();
  }

  private buildEngine(): CfSyncEngine {
    return new CfSyncEngine(
      this.app as unknown as App,
      this.client.asSyncApiClient(),
      this.journal,
      this.secrets,
      () => this.settings,
      this.deviceId,
      (status, detail) => {
        this.statusHistory.push({ status, detail });
        if (status === "error" && detail) this.errors.push(detail);
      },
      (path) => {
        this.conflictNotices.push(path);
      },
    );
  }

  /** Wire Obsidian vault events identically to `plugin/src/main.ts`. */
  private wireVaultEvents(): void {
    this.unwireVaultEvents();

    const onCreate = (af: unknown) => {
      if (af instanceof TFile) this.engine.scheduleLocalPush(af.path);
    };
    const onModify = (af: unknown) => {
      if (af instanceof TFile) this.engine.scheduleLocalPush(af.path);
    };
    const onDelete = (af: unknown) => {
      if (af instanceof TFile) {
        this.engine.scheduleLocalDelete(af.path);
      } else if (af instanceof TFolder) {
        this.engine.scheduleLocalFolderDelete(af.path);
      }
    };
    const onRename = (af: unknown, oldPath: unknown) => {
      if (typeof oldPath !== "string") return;
      if (af instanceof TFile) {
        this.engine.scheduleLocalRename(af, oldPath);
      } else if (af instanceof TFolder) {
        this.engine.scheduleLocalFolderRename(af, oldPath);
      }
    };

    const refs = [
      this.app.vault.on("create", onCreate),
      this.app.vault.on("modify", onModify),
      this.app.vault.on("delete", onDelete),
      this.app.vault.on("rename", onRename),
    ];
    this.unwireFns = refs.map((r) => () => this.app.vault.off(r.event, r.cb));
  }

  private unwireVaultEvents(): void {
    for (const fn of this.unwireFns) fn();
    this.unwireFns = [];
  }

  async init(): Promise<void> {
    await this.journal.init();
  }

  async start(): Promise<void> {
    await this.init();
    this.wireVaultEvents();
    await this.engine.start();
  }

  stop(): void {
    this.unwireVaultEvents();
    this.engine.stop();
    this.journal.close();
  }

  /**
   * Simulate killing and relaunching Obsidian on this device:
   * preserves disk Vault + IndexedDB journal, recreates CfSyncEngine from scratch.
   */
  async reboot(): Promise<void> {
    this.stop();
    this.journal = new LocalSyncJournal(this.journalKey);
    await this.journal.init();
    this.engine = this.buildEngine();
    this.wireVaultEvents();
    await this.engine.start();
  }

  // --- High-level simulated user actions ---

  async userWriteText(path: string, content: string): Promise<TFile> {
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      await this.app.vault.modify(existing, content);
      return existing;
    }
    return await this.app.vault.create(path, content);
  }

  async userWriteBinary(path: string, bytes: Uint8Array): Promise<TFile> {
    const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const existing = this.app.vault.getAbstractFileByPath(path);
    if (existing instanceof TFile) {
      await this.app.vault.modifyBinary(existing, buf);
      return existing;
    }
    return await this.app.vault.createBinary(path, buf);
  }

  async userDeleteFile(path: string): Promise<boolean> {
    const af = this.app.vault.getAbstractFileByPath(path);
    if (af instanceof TFile) {
      await this.app.fileManager.trashFile(af);
      return true;
    }
    return false;
  }

  async userDeleteFolder(folderPath: string): Promise<boolean> {
    const af = this.app.vault.getAbstractFileByPath(folderPath);
    if (af instanceof TFolder) {
      await this.app.fileManager.trashFile(af);
      return true;
    }
    return false;
  }

  async userRenameFile(oldPath: string, newPath: string): Promise<boolean> {
    const af = this.app.vault.getAbstractFileByPath(oldPath);
    if (af instanceof TFile) {
      await this.app.fileManager.renameFile(af, newPath);
      return true;
    }
    return false;
  }

  async userRenameFolder(oldFolderPath: string, newFolderPath: string): Promise<boolean> {
    const af = this.app.vault.getAbstractFileByPath(oldFolderPath);
    if (af instanceof TFolder) {
      await this.app.fileManager.renameFile(af, newFolderPath);
      return true;
    }
    return false;
  }

  async readText(path: string): Promise<string | null> {
    const af = this.app.vault.getAbstractFileByPath(path);
    if (!(af instanceof TFile)) return null;
    return await this.app.vault.read(af);
  }

  async readBinary(path: string): Promise<Uint8Array | null> {
    const af = this.app.vault.getAbstractFileByPath(path);
    if (!(af instanceof TFile)) return null;
    return new Uint8Array(await this.app.vault.readBinary(af));
  }

  /** Wait until all pending debounce timers & serialized tasks on this engine settle. */
  async drain(): Promise<void> {
    const engineAny = this.engine as unknown as {
      pendingPushTimers: Map<string, number>;
      serialQueue: Promise<void>;
    };
    for (let i = 0; i < 40; i++) {
      await engineAny.serialQueue;
      if (engineAny.pendingPushTimers.size === 0) {
        // Give one macrotask for queued microtask WS frames
        await sleep(5);
        await engineAny.serialQueue;
        if (engineAny.pendingPushTimers.size === 0) return;
      }
      await sleep(40);
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface InvariantCheckOptions {
  /** Strings that MUST NEVER appear in plaintext anywhere on the server. */
  secretStrings?: string[];
  /** Check that all devices have zero empty folders left over. */
  checkEmptyFolders?: boolean;
}

/**
 * Multi-device simulation cluster orchestrating N devices + 1 SimServer
 * with convergence & zero-knowledge invariant verification.
 */
export class SimCluster {
  readonly server = new SimServer();
  readonly devices: SimDevice[] = [];

  createDevice(name: string, opts: SimDeviceOptions = {}): SimDevice {
    const id = `dev_${name.toLowerCase().replace(/[^a-z0-9]/g, "_")}_${this.devices.length + 1}`;
    const device = new SimDevice(name, id, this.server, opts);
    this.devices.push(device);
    return device;
  }

  /**
   * Wait for all online devices to finish pending debounced pushes and WS deliveries.
   * When `syncAllAfter` is true, also runs `syncAll()` on every online device
   * (simulating post-offline reconnection reconciliation).
   */
  async quiesce(opts: { syncAllAfter?: boolean; rounds?: number } = {}): Promise<void> {
    const rounds = opts.rounds ?? 2;
    for (let r = 0; r < rounds; r++) {
      for (const dev of this.devices) {
        if (!dev.client.offline) {
          await dev.drain();
        }
      }
      if (opts.syncAllAfter) {
        for (const dev of this.devices) {
          if (!dev.client.offline) {
            await dev.engine.syncAll();
            await dev.drain();
          }
        }
      }
    }
    // Final drain for any WS broadcasts triggered by the last syncAll
    for (const dev of this.devices) {
      if (!dev.client.offline) {
        await dev.drain();
      }
    }
  }

  /** Stop all devices and close IndexedDB connections. */
  shutdown(): void {
    for (const dev of this.devices) {
      dev.stop();
    }
  }

  /**
   * Assert universal distributed-sync & security invariants across all online devices
   * and raw server storage.
   */
  async assertInvariants(opts: InvariantCheckOptions = {}): Promise<void> {
    const online = this.devices.filter((d) => !d.client.offline);
    if (online.length === 0) return;

    const snapshots = online.map((d) => ({
      device: d,
      files: d.app.vault.snapshotBytes(),
    }));

    // 1. Strong Eventual Convergence: exact same file set & exact byte-for-byte contents
    const ref = snapshots[0]!;
    const refPaths = Array.from(ref.files.keys()).sort();

    for (const snap of snapshots.slice(1)) {
      const paths = Array.from(snap.files.keys()).sort();
      if (JSON.stringify(paths) !== JSON.stringify(refPaths)) {
        throw new Error(
          `Convergence failure (path mismatch)!\n` +
            `  ${ref.device.name}: ${JSON.stringify(refPaths)}\n` +
            `  ${snap.device.name}: ${JSON.stringify(paths)}`,
        );
      }
      for (const p of refPaths) {
        const a = ref.files.get(p)!;
        const b = snap.files.get(p)!;
        if (!bytesEqual(a, b)) {
          throw new Error(
            `Convergence failure (content mismatch on "${p}")!\n` +
              `  ${ref.device.name} (${a.byteLength}B): ${previewBytes(a)}\n` +
              `  ${snap.device.name} (${b.byteLength}B): ${previewBytes(b)}`,
          );
        }
      }
    }

    // 2. Zero leftover empty folders (only when explicitly requested, since Obsidian
    // preserves empty parent folders on the device where the user manually deleted a child)
    if (opts.checkEmptyFolders === true) {
      for (const dev of online) {
        const empty = dev.app.vault.getEmptyFolders();
        if (empty.length > 0) {
          throw new Error(
            `Orphaned empty folders on ${dev.name}: ${JSON.stringify(empty)}`,
          );
        }
      }
    }

    // 3. Journal Integrity: <= 1 active fileId per normalized path, cursor == server.latestSeq
    const serverSeq = this.server.getLatestSeq();
    for (const dev of online) {
      const cursor = await dev.journal.getCursor();
      if (cursor !== serverSeq) {
        throw new Error(
          `Cursor mismatch on ${dev.name}: local cursor=${cursor}, server latestSeq=${serverSeq}`,
        );
      }

      const allTracked = await dev.journal.getAllFiles();
      const activeByPath = new Map<string, string[]>();
      for (const st of allTracked) {
        if (st.deleted) continue;
        const norm = st.path.normalize("NFC");
        const ids = activeByPath.get(norm) ?? [];
        ids.push(st.fileId);
        activeByPath.set(norm, ids);
      }

      for (const [p, ids] of activeByPath.entries()) {
        if (ids.length > 1) {
          throw new Error(
            `Duplicate active fileIds on ${dev.name} for "${p}": ${JSON.stringify(ids)}`,
          );
        }
        if (!dev.app.vault.getAbstractFileByPath(p)) {
          throw new Error(
            `Journal tracks active file "${p}" on ${dev.name}, but file is missing from vault`,
          );
        }
      }
    }

    // 4. Zero-Knowledge Server Blindness
    const raw = this.server.inspectRawServerState();
    const needles = new Set<string>(opts.secretStrings ?? []);
    // Also ensure every vault filename/basename (>= 5 chars to avoid random base64 noise) is absent from server!
    for (const p of refPaths) {
      if (p.length >= 5) needles.add(p);
      const base = p.split("/").pop() ?? "";
      if (base.length >= 6) needles.add(base);
    }

    const blobDecoder = new TextDecoder("latin1");
    for (const needle of needles) {
      if (!needle) continue;
      if (raw.serializedMetaAndLog.includes(needle)) {
        throw new Error(`Zero-knowledge violation: plaintext "${needle}" found in server metadata/log!`);
      }
      for (const key of raw.blobKeys) {
        if (key.includes(needle)) {
          throw new Error(`Zero-knowledge violation: plaintext "${needle}" found in R2 blob key "${key}"!`);
        }
      }
      for (const blob of raw.blobs) {
        if (blobDecoder.decode(blob).includes(needle)) {
          throw new Error(`Zero-knowledge violation: plaintext "${needle}" found in raw R2 blob!`);
        }
      }
    }
  }
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function previewBytes(b: Uint8Array): string {
  try {
    return JSON.stringify(new TextDecoder("utf-8", { fatal: true }).decode(b).slice(0, 120));
  } catch {
    return `<binary ${b.byteLength}B: ${Array.from(b.slice(0, 12)).join(",")}>`;
  }
}
