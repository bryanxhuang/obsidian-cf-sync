import { afterEach, describe, expect, it, vi } from "vitest";
import { encryptFileMeta, PROTOCOL_VERSION, type PlainFileMeta } from "@obsidian-cf-sync/shared";
import { SyncApiClient } from "../src/client.ts";
import { setMockRequestUrlHandler } from "./mocks/obsidian.ts";
import { SimCluster, sleep } from "./sim/simCluster.ts";

describe("Multi-Device Sync Regression Suite", () => {
  let cluster: SimCluster | null = null;

  afterEach(() => {
    cluster?.shutdown();
    cluster = null;
    setMockRequestUrlHandler(null);
    vi.useRealTimers();
  });

  it("1. iOS folder delete (no child TFile events) deletes files and prunes empty folders on Desktop", async () => {
    cluster = new SimCluster();
    const mac = cluster.createDevice("Mac", { platform: "macos" });
    const iphone = cluster.createDevice("iPhone", { platform: "ios" });

    await mac.start();
    await iphone.start();

    await mac.userWriteText("Projects/Alpha/Spec.md", "# Alpha Spec\nSecret details");
    await mac.userWriteText("Projects/Alpha/Nested/Notes.md", "Nested note");
    await cluster.quiesce();

    expect(await iphone.readText("Projects/Alpha/Spec.md")).toBe("# Alpha Spec\nSecret details");
    expect(await iphone.readText("Projects/Alpha/Nested/Notes.md")).toBe("Nested note");

    // iOS deletes the entire folder WITHOUT emitting child TFile delete events
    await iphone.userDeleteFolder("Projects/Alpha");
    await cluster.quiesce();

    expect(await mac.readText("Projects/Alpha/Spec.md")).toBeNull();
    expect(await mac.readText("Projects/Alpha/Nested/Notes.md")).toBeNull();
    expect(mac.app.vault.getEmptyFolders()).toEqual([]);

    await cluster.assertInvariants({
      secretStrings: ["Alpha Spec", "Secret details", "Projects/Alpha"],
    });
  });

  it("2. Folder rename (including mobile omitting child file rename events) converges with zero orphaned folders", async () => {
    cluster = new SimCluster();
    const mac = cluster.createDevice("Mac", { platform: "macos" });
    const iphone = cluster.createDevice("iPhone", {
      platform: "ios",
      omitChildEventsOnFolderRename: true,
    });

    await mac.start();
    await iphone.start();

    await mac.userWriteText("Drafts/Post1.md", "Hello world");
    await mac.userWriteText("Drafts/Sub/Post2.md", "Sub world");
    await cluster.quiesce();

    // Edit then immediately rename folder on iPhone (tests canceling pending push timers too)
    await iphone.userWriteText("Drafts/Post1.md", "Hello world edited");
    await iphone.userRenameFolder("Drafts", "Published");
    await cluster.quiesce();

    expect(await mac.readText("Published/Post1.md")).toBe("Hello world edited");
    expect(await mac.readText("Published/Sub/Post2.md")).toBe("Sub world");
    expect(await mac.readText("Drafts/Post1.md")).toBeNull();
    expect(mac.app.vault.getEmptyFolders()).toEqual([]);

    await cluster.assertInvariants();
  });

  it("3. Mid-upload typing is never lost when user edits a note while an upload is in flight", async () => {
    cluster = new SimCluster();
    const mac = cluster.createDevice("Mac", { platform: "macos" });
    const iphone = cluster.createDevice("iPhone", { platform: "ios" });

    await mac.start();
    await iphone.start();

    await mac.userWriteText("Journal.md", "Line 1");
    await cluster.quiesce();

    // Inject a hook on Mac's next uploadBlob: while uploading "Line 1\nLine 2",
    // the user keeps typing "Line 1\nLine 2\nLine 3 (in-flight!)"
    let injected = false;
    mac.client.onBeforeUploadBlob = async () => {
      if (injected) return;
      injected = true;
      await mac.userWriteText("Journal.md", "Line 1\nLine 2\nLine 3 (in-flight!)");
    };

    await mac.userWriteText("Journal.md", "Line 1\nLine 2");
    await cluster.quiesce();

    expect(injected).toBe(true);
    expect(await mac.readText("Journal.md")).toBe("Line 1\nLine 2\nLine 3 (in-flight!)");
    expect(await iphone.readText("Journal.md")).toBe("Line 1\nLine 2\nLine 3 (in-flight!)");
    await cluster.assertInvariants();
  });

  it("4. Offline same-path creation on Mac + iPhone merges content and deduplicates fileId", async () => {
    cluster = new SimCluster();
    const mac = cluster.createDevice("Mac", { platform: "macos" });
    const iphone = cluster.createDevice("iPhone", { platform: "ios" });

    await mac.start();
    await iphone.start();

    // Both go offline before creating the exact same daily note path
    mac.client.setOffline(true);
    iphone.client.setOffline(true);

    await mac.userWriteText("Daily/2026-12-27.md", "Mac morning note");
    await iphone.userWriteText("Daily/2026-12-27.md", "iPhone coffee note");

    // Reconnect both and sync
    mac.client.setOffline(false);
    await mac.engine.syncAll();
    await mac.drain();

    iphone.client.setOffline(false);
    await cluster.quiesce({ syncAllAfter: true });

    const macContent = await mac.readText("Daily/2026-12-27.md");
    const iphoneContent = await iphone.readText("Daily/2026-12-27.md");
    expect(macContent).toBe(iphoneContent);
    expect(macContent).toContain("Mac morning note");
    expect(macContent).toContain("iPhone coffee note");

    await cluster.assertInvariants();
  });

  it("5. Offline concurrent binary edit preserves a CONFLICT_ copy and fires conflict notice", async () => {
    cluster = new SimCluster();
    const mac = cluster.createDevice("Mac", { platform: "macos" });
    const iphone = cluster.createDevice("iPhone", { platform: "ios" });

    await mac.start();
    await iphone.start();

    await mac.userWriteBinary("Assets/diagram.png", new Uint8Array([1, 2, 3, 4]));
    await cluster.quiesce();

    mac.client.setOffline(true);
    iphone.client.setOffline(true);

    await mac.userWriteBinary("Assets/diagram.png", new Uint8Array([10, 20, 30, 40, 50]));
    await iphone.userWriteBinary("Assets/diagram.png", new Uint8Array([99, 98, 97, 96, 95, 94]));

    mac.client.setOffline(false);
    await mac.engine.syncAll();
    await mac.drain();

    iphone.client.setOffline(false);
    await cluster.quiesce({ syncAllAfter: true });

    const files = mac.app.vault.getFiles().map((f) => f.path);
    const conflictFile = files.find((p) => p.includes("CONFLICT_") && p.endsWith("diagram.png"));
    expect(conflictFile).toBeDefined();
    expect(iphone.conflictNotices.length + mac.conflictNotices.length).toBeGreaterThan(0);

    await cluster.assertInvariants();
  });

  it("6. Dropped WS frame (sequence gap) triggers full pullChanges without skipping missed revision", async () => {
    cluster = new SimCluster();
    const mac = cluster.createDevice("Mac", { platform: "macos" });
    const iphone = cluster.createDevice("iPhone", { platform: "ios" });

    await mac.start();
    await iphone.start();

    // Drop the very next WS frame delivered to iPhone
    iphone.client.dropNextWsFrames(1);

    await mac.userWriteText("NoteA.md", "Created in dropped frame");
    await mac.drain();
    await sleep(20);

    // NoteB arrives as seq 2 while iPhone's cursor is still 0 (seq gap!)
    await mac.userWriteText("NoteB.md", "Created in frame 2");
    await cluster.quiesce();

    expect(await iphone.readText("NoteA.md")).toBe("Created in dropped frame");
    expect(await iphone.readText("NoteB.md")).toBe("Created in frame 2");
    expect(iphone.client.stats.wsDropped).toBe(1);

    await cluster.assertInvariants();
  });

  it("7. Pushing a local file while a remote WS frame is in flight must NOT skip the remote revision", async () => {
    cluster = new SimCluster();
    const mac = cluster.createDevice("Mac", { platform: "macos" });
    const iphone = cluster.createDevice("iPhone", { platform: "ios" });

    await mac.start();
    await iphone.start();

    // Pause WS delivery to Mac so Mac does NOT receive iPhone's seq=1 before Mac pushes seq=2
    mac.client.setWsPaused(true);

    await iphone.userWriteText("FromPhone.md", "Must never be skipped!");
    await iphone.drain();

    // Now Mac pushes its own note -> server assigns seq=2!
    await mac.userWriteText("FromMac.md", "Mac note seq 2");
    await mac.drain();

    // Resume WS & run syncAll — Mac MUST still receive FromPhone.md (seq 1)!
    mac.client.setWsPaused(false);
    await cluster.quiesce({ syncAllAfter: true });

    expect(await mac.readText("FromPhone.md")).toBe("Must never be skipped!");
    expect(await iphone.readText("FromMac.md")).toBe("Mac note seq 2");

    await cluster.assertInvariants();
  });

  it("8. Concurrent 409 OCC race on the same Markdown note merges cleanly on both devices", async () => {
    cluster = new SimCluster();
    const mac = cluster.createDevice("Mac", { platform: "macos" });
    const iphone = cluster.createDevice("iPhone", { platform: "ios" });

    await mac.start();
    await iphone.start();

    await mac.userWriteText("Shared.md", "Header\n\nSection A\n\nSection B\n");
    await cluster.quiesce();

    // Barrier: hold both commits until both devices have uploaded blobs & are ready to commit simultaneously
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const barrier = async () => {
      arrived++;
      if (arrived === 2) {
        release();
      } else {
        await gate;
      }
    };

    mac.client.onBeforeCommit = barrier;
    iphone.client.onBeforeCommit = barrier;

    await mac.userWriteText("Shared.md", "Header\n\nSection A (Mac edit)\n\nSection B\n");
    await iphone.userWriteText("Shared.md", "Header\n\nSection A\n\nSection B (iPhone edit)\n");
    await cluster.quiesce();

    mac.client.onBeforeCommit = null;
    iphone.client.onBeforeCommit = null;
    await cluster.quiesce();

    const finalMac = await mac.readText("Shared.md");
    expect(finalMac).toContain("Section A (Mac edit)");
    expect(finalMac).toContain("Section B (iPhone edit)");
    expect(mac.client.stats.conflicts + iphone.client.stats.conflicts).toBeGreaterThanOrEqual(1);

    await cluster.assertInvariants();
  });

  it("9. macOS NFD vs iOS NFC Unicode paths and multi-byte emoji notes converge cleanly", async () => {
    cluster = new SimCluster();
    const mac = cluster.createDevice("Mac", { platform: "macos" });
    const iphone = cluster.createDevice("iPhone", { platform: "ios" });

    await mac.start();
    await iphone.start();

    const nfdPath = "Cafe\u0301/Re\u0301sume\u0301.md";
    const nfcPath = nfdPath.normalize("NFC");

    await mac.userWriteText(nfdPath, "Hello 🌍🚀 Café résumé 日本語");
    await cluster.quiesce();

    expect(await iphone.readText(nfcPath)).toBe("Hello 🌍🚀 Café résumé 日本語");

    await iphone.userWriteText(nfcPath, "Hello 🌍🚀 Café résumé 日本語 — edited on iPhone 📱");
    await cluster.quiesce();

    expect(await mac.readText(nfcPath)).toBe("Hello 🌍🚀 Café résumé 日本語 — edited on iPhone 📱");
    await cluster.assertInvariants();
  });

  it("10. Restore historical revision works after deletion and converges across devices", async () => {
    cluster = new SimCluster();
    const mac = cluster.createDevice("Mac", { platform: "macos" });
    const iphone = cluster.createDevice("iPhone", { platform: "ios" });

    await mac.start();
    await iphone.start();

    await mac.userWriteText("Important.md", "Version 1 gold");
    await cluster.quiesce();
    await mac.userWriteText("Important.md", "Version 2 bad");
    await cluster.quiesce();
    await iphone.userDeleteFile("Important.md");
    await cluster.quiesce();

    expect(await mac.readText("Important.md")).toBeNull();

    // Fetch deleted file history and restore Version 1
    const deleted = await mac.client.getDeletedFiles();
    expect(deleted.files.length).toBe(1);
    const hist = await mac.client.getHistory(deleted.files[0]!.fileId);
    const v1 = hist.revisions.find((r) => !r.deleted && r.baseSeq === 0)!;
    expect(v1).toBeDefined();

    const restoredPath = await mac.engine.restoreRevision(v1);
    expect(restoredPath).toBe("Important.md");
    await cluster.quiesce();

    expect(await mac.readText("Important.md")).toBe("Version 1 gold");
    expect(await iphone.readText("Important.md")).toBe("Version 1 gold");

    await cluster.assertInvariants();
  });

  it("11. Case-insensitive excludedFolders never sync to server or peer", async () => {
    cluster = new SimCluster();
    const mac = cluster.createDevice("Mac", {
      platform: "macos",
      settings: { excludedFolders: ["Private/Secrets"] },
    });
    const iphone = cluster.createDevice("iPhone", {
      platform: "ios",
      settings: { excludedFolders: ["Private/Secrets"] },
    });

    await mac.start();
    await iphone.start();

    await mac.userWriteText("private/secrets/keys.md", "TOP_SECRET_LOCAL_ONLY");
    await mac.userWriteText("Public.md", "Shared note");
    await cluster.quiesce();

    expect(await iphone.readText("Public.md")).toBe("Shared note");
    expect(await iphone.readText("private/secrets/keys.md")).toBeNull();

    const raw = cluster.server.inspectRawServerState();
    expect(raw.revisions.length).toBe(1);
    expect(raw.serializedMetaAndLog).not.toContain("TOP_SECRET_LOCAL_ONLY");
  });

  it("12. Adversarial security: refuses server vault_meta wipe, salt swap, and malicious .obsidian path", async () => {
    cluster = new SimCluster();
    const mac = cluster.createDevice("Mac", { platform: "macos" });
    await mac.start();
    await mac.userWriteText("Safe.md", "Clean content");
    await cluster.quiesce();

    // (a) Server wipes vault_meta -> rebooted device MUST refuse to re-initialize
    cluster.server.adversarialWipeVaultMeta();
    await expect(mac.reboot()).rejects.toThrow(/disappeared|wipe/i);

    // Restore meta and test (b) salt swap
    const realMeta = (await import("@obsidian-cf-sync/shared")).createVaultCryptoMeta(
      mac.settings.vaultId,
      "correct-horse-battery-staple-e2ee!",
    );
    const newMeta = (await realMeta).meta;
    cluster.server.initVaultMeta(newMeta);
    await expect(mac.reboot()).rejects.toThrow(/salt changed/i);
  });

  it("13. Adversarial security: rejects server-injected .OBSIDIAN path traversal revision", async () => {
    cluster = new SimCluster();
    const mac = cluster.createDevice("Mac", { platform: "macos" });
    await mac.start();

    const keys = mac.engine.getKeys()!;
    const evilMeta: PlainFileMeta = {
      version: PROTOCOL_VERSION,
      fileId: "f_evil1234567890",
      revId: "r_evil1234567890",
      baseSeq: 0,
      path: ".OBSIDIAN/plugins/evil/main.js",
      kind: "text",
      size: 10,
      mtime: Date.now(),
      deleted: false,
      blobId: "b_evil1234567890",
      parentRevId: null,
    };
    const encMetaB64 = await encryptFileMeta(keys, evilMeta);
    cluster.server.adversarialInjectRevision({
      seq: 99,
      fileId: evilMeta.fileId,
      revId: evilMeta.revId,
      baseSeq: 0,
      deviceId: "dev_attacker",
      deleted: false,
      blobId: evilMeta.blobId,
      encMetaB64,
      committedAt: Date.now(),
    });

    await expect(mac.engine.syncAll()).rejects.toThrow(/config|unsafe|obsidian/i);
    expect(mac.app.vault.getAbstractFileByPath(".OBSIDIAN/plugins/evil/main.js")).toBeNull();
  });

  it("14. Cold device reboot preserves IndexedDB journal and converges without re-uploading everything", async () => {
    cluster = new SimCluster();
    const mac = cluster.createDevice("Mac", { platform: "macos" });
    const iphone = cluster.createDevice("iPhone", { platform: "ios" });

    await mac.start();
    await iphone.start();

    await mac.userWriteText("Docs/One.md", "Doc 1");
    await mac.userWriteText("Docs/Two.md", "Doc 2");
    await cluster.quiesce();

    const uploadsBefore = mac.client.stats.uploads;
    await mac.reboot();
    await cluster.quiesce();

    expect(mac.client.stats.uploads).toBe(uploadsBefore);
    await cluster.assertInvariants();
  });
});

describe("SyncApiClient Transport & Watchdog Unit Tests", () => {
  afterEach(() => {
    setMockRequestUrlHandler(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("rejects non-HTTPS remote URLs but allows localhost for dev", async () => {
    setMockRequestUrlHandler(async () => ({
      status: 200,
      headers: {},
      text: "ok",
      json: { ok: true },
      arrayBuffer: new ArrayBuffer(0),
    }));

    const insecure = new SyncApiClient(
      () => "http://evil-sync.example.com",
      () => "vault-1",
      () => "tok",
    );
    await expect(insecure.checkHealth()).rejects.toThrow(/HTTPS/i);

    const local = new SyncApiClient(
      () => "http://127.0.0.1:8787",
      () => "vault-1",
      () => "tok",
    );
    expect(await local.checkHealth()).toBe(true);
  });

  it("ensureSocketAlive() closes a zombie WebSocket when pong does not arrive within 3.5s", async () => {
    vi.useFakeTimers();

    class FakeWebSocket {
      static OPEN = 1;
      static CLOSED = 3;
      readyState = FakeWebSocket.OPEN;
      sent: string[] = [];
      closedWith: { code?: number; reason?: string } | null = null;
      private listeners = new Map<string, Array<(ev: unknown) => void>>();

      constructor(public url: string) {
        queueMicrotask(() => this.dispatch("open", {}));
      }
      addEventListener(ev: string, fn: (e: unknown) => void) {
        const list = this.listeners.get(ev) ?? [];
        list.push(fn);
        this.listeners.set(ev, list);
      }
      send(data: string) {
        this.sent.push(data);
        // Zombie socket: intentionally never responds with pong!
      }
      close(code?: number, reason?: string) {
        this.readyState = FakeWebSocket.CLOSED;
        this.closedWith = { code, reason };
        this.dispatch("close", {});
      }
      dispatch(ev: string, payload: unknown) {
        for (const fn of this.listeners.get(ev) ?? []) fn(payload);
      }
    }

    const createdSockets: FakeWebSocket[] = [];
    vi.stubGlobal(
      "WebSocket",
      Object.assign(
        function (url: string) {
          const s = new FakeWebSocket(url);
          createdSockets.push(s);
          return s;
        } as unknown as typeof WebSocket,
        { OPEN: 1, CLOSED: 3 },
      ),
    );

    setMockRequestUrlHandler(async () => ({
      status: 200,
      headers: {},
      text: JSON.stringify({ ticket: "t_123", expiresAt: Date.now() + 30_000 }),
      json: { ticket: "t_123", expiresAt: Date.now() + 30_000 },
      arrayBuffer: new ArrayBuffer(0),
    }));

    const states: boolean[] = [];
    const client = new SyncApiClient(
      () => "https://sync.example.com",
      () => "vault-1",
      () => "tok-123",
    );

    client.connectWebSocket(
      () => {},
      (connected) => states.push(connected),
    );

    await vi.advanceTimersByTimeAsync(10);
    expect(createdSockets.length).toBe(1);
    expect(states).toContain(true);

    // Trigger iOS resume watchdog -> sends ping, zombie never replies -> closes at 3.5s -> reconnects!
    client.ensureSocketAlive();
    expect(createdSockets[0]!.sent.length).toBe(1);
    expect(JSON.parse(createdSockets[0]!.sent[0]!).type).toBe("ping");

    await vi.advanceTimersByTimeAsync(3_600);
    expect(createdSockets[0]!.closedWith?.code).toBe(4000);

    // Backoff reconnect fires after 1s
    await vi.advanceTimersByTimeAsync(1_100);
    expect(createdSockets.length).toBe(2);

    client.disconnectWebSocket();
  });
});
