/**
 * Headless mock of the Obsidian runtime API (`obsidian` module) used by
 * the deterministic multi-device sync simulator.
 *
 * Faithfully reproduces real Obsidian desktop & iOS quirks:
 * - Mutable `TFile.stat.mtime` object reference (mutated in-place on writes)
 * - Vault event emission (`create`, `modify`, `delete`, `rename`)
 * - iOS quirk: deleting or renaming a folder can suppress child TFile events
 * - macOS quirk: optional NFD Unicode path decomposition & case-insensitive lookup
 */

export type RequestUrlParam = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
  throw?: boolean;
};

export type RequestUrlResponse = {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: unknown;
  arrayBuffer: ArrayBuffer;
};

type RequestUrlHandler = (req: RequestUrlParam) => Promise<RequestUrlResponse>;
let activeRequestUrlHandler: RequestUrlHandler | null = null;

export function setMockRequestUrlHandler(handler: RequestUrlHandler | null): void {
  activeRequestUrlHandler = handler;
}

export async function requestUrl(req: RequestUrlParam): Promise<RequestUrlResponse> {
  if (!activeRequestUrlHandler) {
    throw new Error(`requestUrl called without mock handler: ${req.method ?? "GET"} ${req.url}`);
  }
  return await activeRequestUrlHandler(req);
}

export class TAbstractFile {
  path: string;
  name: string;
  parent: TFolder | null = null;

  constructor(path: string) {
    this.path = path;
    const slash = path.lastIndexOf("/");
    this.name = slash >= 0 ? path.slice(slash + 1) : path;
  }
}

export class TFile extends TAbstractFile {
  basename: string;
  extension: string;
  stat: { ctime: number; mtime: number; size: number };

  constructor(path: string, size: number, mtime: number) {
    super(path);
    const dot = this.name.lastIndexOf(".");
    this.basename = dot >= 0 ? this.name.slice(0, dot) : this.name;
    this.extension = dot >= 0 ? this.name.slice(dot + 1) : "";
    this.stat = { ctime: mtime, mtime, size };
  }

  updatePath(newPath: string): void {
    this.path = newPath;
    const slash = newPath.lastIndexOf("/");
    this.name = slash >= 0 ? newPath.slice(slash + 1) : newPath;
    const dot = this.name.lastIndexOf(".");
    this.basename = dot >= 0 ? this.name.slice(0, dot) : this.name;
    this.extension = dot >= 0 ? this.name.slice(dot + 1) : "";
  }
}

export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];

  constructor(path: string) {
    super(path);
  }

  isRoot(): boolean {
    return this.path === "" || this.path === "/";
  }

  updatePath(newPath: string): void {
    this.path = newPath;
    const slash = newPath.lastIndexOf("/");
    this.name = slash >= 0 ? newPath.slice(slash + 1) : newPath;
  }
}

export type VaultEventName = "create" | "modify" | "delete" | "rename";
type VaultListener = (...args: unknown[]) => void;

export interface MockVaultOptions {
  platform?: "macos" | "ios" | "linux";
  /** iOS often omits child TFile delete events when a folder is deleted. */
  omitChildEventsOnFolderDelete?: boolean;
  /** Mobile can omit child TFile rename events when a folder is renamed. */
  omitChildEventsOnFolderRename?: boolean;
  /** macOS APFS is case-insensitive & NFD-normalizing on disk. */
  caseInsensitive?: boolean;
  configDir?: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

export class MockVault {
  readonly configDir: string;
  readonly platform: "macos" | "ios" | "linux";
  readonly omitChildEventsOnFolderDelete: boolean;
  readonly omitChildEventsOnFolderRename: boolean;
  readonly caseInsensitive: boolean;

  private files = new Map<string, { file: TFile; data: Uint8Array }>();
  private folders = new Map<string, TFolder>();
  private listeners = new Map<VaultEventName, Set<VaultListener>>();
  private mtimeClock = 1_700_000_000_000;

  constructor(opts: MockVaultOptions = {}) {
    this.platform = opts.platform ?? "macos";
    this.omitChildEventsOnFolderDelete =
      opts.omitChildEventsOnFolderDelete ?? this.platform === "ios";
    this.omitChildEventsOnFolderRename =
      opts.omitChildEventsOnFolderRename ?? false;
    this.caseInsensitive = opts.caseInsensitive ?? this.platform !== "linux";
    this.configDir = opts.configDir ?? ".obsidian";
    this.folders.set("", new TFolder(""));
  }

  private nextMtime(): number {
    this.mtimeClock += 10;
    return this.mtimeClock;
  }

  private lookupKey(rawPath: string): string {
    const clean = rawPath.replace(/^\/+|\/+$/g, "");
    return this.caseInsensitive ? clean.normalize("NFC").toLowerCase() : clean.normalize("NFC");
  }

  on(event: VaultEventName, cb: VaultListener): { event: VaultEventName; cb: VaultListener } {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(cb);
    return { event, cb };
  }

  off(event: VaultEventName, cb: VaultListener): void {
    this.listeners.get(event)?.delete(cb);
  }

  private emit(event: VaultEventName, ...args: unknown[]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const cb of [...set]) {
      cb(...args);
    }
  }

  private linkChild(parentPath: string, child: TAbstractFile): void {
    const parent = this.folders.get(this.lookupKey(parentPath));
    if (!parent) return;
    if (!parent.children.includes(child)) {
      parent.children.push(child);
    }
    child.parent = parent;
  }

  private unlinkChild(child: TAbstractFile): void {
    if (child.parent) {
      const idx = child.parent.children.indexOf(child);
      if (idx >= 0) child.parent.children.splice(idx, 1);
      child.parent = null;
    }
  }

  private parentOf(path: string): string {
    const slash = path.lastIndexOf("/");
    return slash >= 0 ? path.slice(0, slash) : "";
  }

  private ensureParentFoldersSync(filePath: string): void {
    const parts = filePath.split("/");
    parts.pop();
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      const key = this.lookupKey(cur);
      if (!this.folders.has(key)) {
        const folder = new TFolder(cur);
        this.folders.set(key, folder);
        this.linkChild(this.parentOf(cur), folder);
      }
    }
  }

  getAbstractFileByPath(path: string): TAbstractFile | null {
    const key = this.lookupKey(path);
    const f = this.files.get(key);
    if (f) return f.file;
    const d = this.folders.get(key);
    if (d) return d;
    return null;
  }

  getFiles(): TFile[] {
    return Array.from(this.files.values(), (entry) => entry.file);
  }

  getAllFolders(): TFolder[] {
    return Array.from(this.folders.values()).filter((f) => f.path !== "");
  }

  async createFolder(path: string): Promise<TFolder> {
    const clean = path.replace(/^\/+|\/+$/g, "");
    const key = this.lookupKey(clean);
    if (this.folders.has(key) || this.files.has(key)) {
      throw new Error(`Folder already exists: ${clean}`);
    }
    this.ensureParentFoldersSync(clean);
    const folder = new TFolder(clean);
    this.folders.set(key, folder);
    this.linkChild(this.parentOf(clean), folder);
    return folder;
  }

  async create(path: string, content: string): Promise<TFile> {
    const bytes = textEncoder.encode(content);
    return await this.createBinary(path, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  }

  async createBinary(path: string, data: ArrayBuffer): Promise<TFile> {
    const clean = path.replace(/^\/+|\/+$/g, "");
    const key = this.lookupKey(clean);
    if (this.files.has(key)) {
      throw new Error(`File already exists: ${clean}`);
    }
    this.ensureParentFoldersSync(clean);
    const copy = new Uint8Array(data.slice(0));
    const file = new TFile(clean, copy.byteLength, this.nextMtime());
    this.files.set(key, { file, data: copy });
    this.linkChild(this.parentOf(clean), file);
    this.emit("create", file);
    return file;
  }

  async modify(file: TFile, content: string): Promise<void> {
    const bytes = textEncoder.encode(content);
    await this.modifyBinary(file, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  }

  async modifyBinary(file: TFile, data: ArrayBuffer): Promise<void> {
    const key = this.lookupKey(file.path);
    const entry = this.files.get(key);
    if (!entry) {
      throw new Error(`File not found for modify: ${file.path}`);
    }
    const copy = new Uint8Array(data.slice(0));
    entry.data = copy;
    // Mutate stat in-place just like real Obsidian TFile!
    entry.file.stat.mtime = this.nextMtime();
    entry.file.stat.size = copy.byteLength;
    this.emit("modify", entry.file);
  }

  async read(file: TFile): Promise<string> {
    const entry = this.files.get(this.lookupKey(file.path));
    if (!entry) throw new Error(`File not found for read: ${file.path}`);
    return textDecoder.decode(entry.data);
  }

  async readBinary(file: TFile): Promise<ArrayBuffer> {
    const entry = this.files.get(this.lookupKey(file.path));
    if (!entry) throw new Error(`File not found for readBinary: ${file.path}`);
    return entry.data.buffer.slice(entry.data.byteOffset, entry.data.byteOffset + entry.data.byteLength) as ArrayBuffer;
  }

  /** Trash a file or folder (simulating Obsidian FileManager.trashFile). */
  async trash(target: TAbstractFile): Promise<void> {
    if (target instanceof TFile) {
      const key = this.lookupKey(target.path);
      if (!this.files.has(key)) return;
      this.files.delete(key);
      this.unlinkChild(target);
      this.emit("delete", target);
      return;
    }

    if (target instanceof TFolder) {
      const folderKey = this.lookupKey(target.path);
      if (!this.folders.has(folderKey)) return;

      const prefix = `${target.path}/`;
      const childFiles = Array.from(this.files.values())
        .map((e) => e.file)
        .filter((f) => f.path.startsWith(prefix));
      const childFolders = Array.from(this.folders.values()).filter(
        (d) => d.path !== "" && d.path.startsWith(prefix),
      );

      for (const cf of childFiles) {
        this.files.delete(this.lookupKey(cf.path));
        this.unlinkChild(cf);
      }
      for (const cd of childFolders) {
        this.folders.delete(this.lookupKey(cd.path));
        this.unlinkChild(cd);
      }
      this.folders.delete(folderKey);
      this.unlinkChild(target);

      if (!this.omitChildEventsOnFolderDelete) {
        for (const cf of childFiles) {
          this.emit("delete", cf);
        }
      }
      this.emit("delete", target);
    }
  }

  /** Rename a file or folder (simulating Obsidian FileManager.renameFile). */
  async rename(target: TAbstractFile, newPath: string): Promise<void> {
    const cleanNew = newPath.replace(/^\/+|\/+$/g, "");
    const oldPath = target.path;
    if (oldPath === cleanNew) return;

    if (target instanceof TFile) {
      const oldKey = this.lookupKey(oldPath);
      const newKey = this.lookupKey(cleanNew);
      const entry = this.files.get(oldKey);
      if (!entry) throw new Error(`File not found for rename: ${oldPath}`);
      if (oldKey !== newKey && this.files.has(newKey)) {
        throw new Error(`Destination already exists: ${cleanNew}`);
      }
      this.ensureParentFoldersSync(cleanNew);
      this.files.delete(oldKey);
      this.unlinkChild(entry.file);
      entry.file.updatePath(cleanNew);
      entry.file.stat.mtime = this.nextMtime();
      this.files.set(newKey, entry);
      this.linkChild(this.parentOf(cleanNew), entry.file);
      this.emit("rename", entry.file, oldPath);
      return;
    }

    if (target instanceof TFolder) {
      const oldKey = this.lookupKey(oldPath);
      const newKey = this.lookupKey(cleanNew);
      if (!this.folders.has(oldKey)) throw new Error(`Folder not found: ${oldPath}`);
      if (oldKey !== newKey && this.folders.has(newKey)) {
        throw new Error(`Destination folder exists: ${cleanNew}`);
      }

      const oldPrefix = `${oldPath}/`;
      const newPrefix = `${cleanNew}/`;

      const childFiles = Array.from(this.files.values())
        .map((e) => e.file)
        .filter((f) => f.path.startsWith(oldPrefix));
      const childFolders = Array.from(this.folders.values()).filter(
        (d) => d.path !== "" && d.path.startsWith(oldPrefix),
      );

      this.ensureParentFoldersSync(cleanNew);
      this.folders.delete(oldKey);
      this.unlinkChild(target);
      target.updatePath(cleanNew);
      this.folders.set(newKey, target);
      this.linkChild(this.parentOf(cleanNew), target);

      const movedFolders: Array<{ folder: TFolder; prev: string }> = [];
      for (const cf of childFolders) {
        const prev = cf.path;
        const next = `${newPrefix}${prev.slice(oldPrefix.length)}`;
        this.folders.delete(this.lookupKey(prev));
        this.unlinkChild(cf);
        cf.updatePath(next);
        this.folders.set(this.lookupKey(next), cf);
        movedFolders.push({ folder: cf, prev });
      }
      for (const { folder } of movedFolders) {
        this.linkChild(this.parentOf(folder.path), folder);
      }

      const movedFiles: Array<{ file: TFile; prev: string }> = [];
      for (const f of childFiles) {
        const prev = f.path;
        const next = `${newPrefix}${prev.slice(oldPrefix.length)}`;
        const entry = this.files.get(this.lookupKey(prev))!;
        this.files.delete(this.lookupKey(prev));
        this.unlinkChild(f);
        f.updatePath(next);
        this.files.set(this.lookupKey(next), entry);
        this.linkChild(this.parentOf(next), f);
        movedFiles.push({ file: f, prev });
      }

      if (!this.omitChildEventsOnFolderRename) {
        for (const { file, prev } of movedFiles) {
          this.emit("rename", file, prev);
        }
      }
      this.emit("rename", target, oldPath);
    }
  }

  /** Snapshot normalized NFC paths -> raw bytes for invariant checks. */
  snapshotBytes(): Map<string, Uint8Array> {
    const out = new Map<string, Uint8Array>();
    for (const entry of this.files.values()) {
      out.set(entry.file.path.normalize("NFC"), new Uint8Array(entry.data));
    }
    return out;
  }

  /** Return all empty non-root folders currently in the vault. */
  getEmptyFolders(): string[] {
    return this.getAllFolders()
      .filter((f) => f.children.length === 0)
      .map((f) => f.path);
  }
}

export class MockFileManager {
  constructor(private readonly vault: MockVault) {}

  async trashFile(file: TAbstractFile): Promise<void> {
    await this.vault.trash(file);
  }

  async renameFile(file: TAbstractFile, newPath: string): Promise<void> {
    await this.vault.rename(file, newPath);
  }
}

export class MockSecretStorage {
  private secrets = new Map<string, string>();

  setSecret(id: string, value: string): void {
    this.secrets.set(id, value);
  }

  getSecret(id: string): string | null {
    return this.secrets.get(id) ?? null;
  }
}

export class MockObsidianApp {
  readonly vault: MockVault;
  readonly fileManager: MockFileManager;
  readonly secretStorage: MockSecretStorage;
  private localStorageMap = new Map<string, unknown>();

  constructor(opts: MockVaultOptions = {}) {
    this.vault = new MockVault(opts);
    this.fileManager = new MockFileManager(this.vault);
    this.secretStorage = new MockSecretStorage();
  }

  loadLocalStorage(key: string): unknown {
    return this.localStorageMap.get(key);
  }

  saveLocalStorage(key: string, value: unknown): void {
    this.localStorageMap.set(key, value);
  }
}

export class Notice {
  constructor(public message: string) {}
}

export class Plugin {}
export class PluginSettingTab {}
export class Modal {}
export class Setting {}
export class SecretComponent {}
