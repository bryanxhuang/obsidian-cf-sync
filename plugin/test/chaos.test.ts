import { describe, it } from "vitest";
import { SimCluster, sleep, type SimDevice } from "./sim/simCluster.ts";

/** Simple deterministic 32-bit PRNG (Mulberry32) so any failing seed replays identically. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, arr: readonly T[]): T {
  return arr[Math.floor(rng() * arr.length)]!;
}

const FOLDERS = ["Notes", "Projects/Alpha", "Projects/Beta", "Daily", "Cafe\u0301"] as const;
const TEXT_NAMES = ["Plan.md", "Ideas.md", "Log.md", "Re\u0301sume\u0301.md", "Todo.md"] as const;
const BIN_NAMES = ["diagram.png", "scan.pdf"] as const;

async function runChaosSeed(seed: number, opsCount: number): Promise<void> {
  const rng = mulberry32(seed);
  const cluster = new SimCluster();
  const trace: string[] = [];

  try {
    const mac = cluster.createDevice("Mac", {
      platform: "macos",
      settings: { pushDebounceMs: 15 },
    });
    const iphone = cluster.createDevice("iPhone", {
      platform: "ios",
      omitChildEventsOnFolderDelete: true,
      omitChildEventsOnFolderRename: rng() < 0.5,
      settings: { pushDebounceMs: 15 },
    });
    const ipad = cluster.createDevice("iPad", {
      platform: "ios",
      omitChildEventsOnFolderDelete: true,
      settings: { pushDebounceMs: 15 },
    });

    await mac.start();
    await iphone.start();
    await ipad.start();

    const devices: SimDevice[] = [mac, iphone, ipad];
    const secretMarkers = [`SECRET_MARKER_SEED_${seed}`, "correct-horse-battery-staple-e2ee!"];

    for (let step = 0; step < opsCount; step++) {
      const dev = pick(rng, devices);
      const roll = rng();

      if (roll < 0.30) {
        // Create or modify text note
        const folder = pick(rng, FOLDERS);
        const name = pick(rng, TEXT_NAMES);
        const path = rng() < 0.25 ? name : `${folder}/${name}`;
        const existing = (await dev.readText(path)) ?? "";
        const line = `step-${step}-${dev.name}-emoji🚀-${secretMarkers[0]}`;
        const nextText = existing ? `${existing}\n${line}` : `# Title ${step}\n${line}`;
        trace.push(`[${step}] ${dev.name}: writeText(${path})`);
        await dev.userWriteText(path, nextText);
      } else if (roll < 0.42) {
        // Create or modify binary file
        const folder = pick(rng, FOLDERS);
        const name = pick(rng, BIN_NAMES);
        const path = `${folder}/${name}`;
        const len = 8 + Math.floor(rng() * 32);
        const bytes = new Uint8Array(len);
        for (let i = 0; i < len; i++) bytes[i] = Math.floor(rng() * 256);
        trace.push(`[${step}] ${dev.name}: writeBinary(${path}, ${len}B)`);
        await dev.userWriteBinary(path, bytes);
      } else if (roll < 0.52) {
        // Delete random existing file
        const files = dev.app.vault.getFiles();
        if (files.length > 0) {
          const target = pick(rng, files);
          trace.push(`[${step}] ${dev.name}: deleteFile(${target.path})`);
          await dev.userDeleteFile(target.path);
        }
      } else if (roll < 0.60) {
        // Delete random folder (iOS omits child TFile delete events!)
        const folders = dev.app.vault.getAllFolders();
        if (folders.length > 0) {
          const target = pick(rng, folders);
          trace.push(`[${step}] ${dev.name}: deleteFolder(${target.path})`);
          await dev.userDeleteFolder(target.path);
        }
      } else if (roll < 0.68) {
        // Rename random file
        const files = dev.app.vault.getFiles();
        if (files.length > 0) {
          const target = pick(rng, files);
          const ext = target.extension || "md";
          const newPath = `${pick(rng, FOLDERS)}/renamed_${step}.${ext}`;
          if (!dev.app.vault.getAbstractFileByPath(newPath)) {
            trace.push(`[${step}] ${dev.name}: renameFile(${target.path} -> ${newPath})`);
            await dev.userRenameFile(target.path, newPath);
          }
        }
      } else if (roll < 0.74) {
        // Rename random top-level folder
        const folders = dev.app.vault
          .getAllFolders()
          .filter((f) => !f.path.includes("/"));
        if (folders.length > 0) {
          const target = pick(rng, folders);
          const newPath = `Moved_${step}`;
          if (!dev.app.vault.getAbstractFileByPath(newPath)) {
            trace.push(`[${step}] ${dev.name}: renameFolder(${target.path} -> ${newPath})`);
            await dev.userRenameFolder(target.path, newPath);
          }
        }
      } else if (roll < 0.82) {
        // Toggle offline partition
        const nextOffline = !dev.client.offline;
        trace.push(`[${step}] ${dev.name}: setOffline(${nextOffline})`);
        dev.client.setOffline(nextOffline);
      } else if (roll < 0.88) {
        // Drop next 1-2 WS frames or toggle WS pause
        if (rng() < 0.5) {
          const n = 1 + Math.floor(rng() * 2);
          trace.push(`[${step}] ${dev.name}: dropNextWsFrames(${n})`);
          dev.client.dropNextWsFrames(n);
        } else {
          const paused = !dev.client.wsPaused;
          trace.push(`[${step}] ${dev.name}: setWsPaused(${paused})`);
          dev.client.setWsPaused(paused);
        }
      } else if (roll < 0.93) {
        // Mid-upload edit race
        const files = dev.app.vault.getFiles().filter((f) => f.extension === "md");
        if (files.length > 0 && !dev.client.offline) {
          const target = pick(rng, files);
          let fired = false;
          dev.client.onBeforeUploadBlob = async () => {
            if (fired) return;
            fired = true;
            if (dev.app.vault.getAbstractFileByPath(target.path)) {
              await dev.userWriteText(target.path, `mid-upload-edit-${step}-${dev.name}`);
            }
          };
          trace.push(`[${step}] ${dev.name}: midUploadRace(${target.path})`);
          await dev.userWriteText(target.path, `pre-upload-${step}-${dev.name}`);
        }
      } else if (roll < 0.97) {
        // Cold reboot an online device
        if (!dev.client.offline) {
          trace.push(`[${step}] ${dev.name}: reboot()`);
          await dev.reboot();
        }
      } else {
        // Advance time briefly to let some debouncers fire concurrently with subsequent ops
        trace.push(`[${step}] sleep(30ms)`);
        await sleep(30);
      }

      // Occasionally tick a short pause so ops interleave across debounce boundaries
      if (rng() < 0.35) {
        await sleep(20);
      }
    }

    // Heal all network faults & clear temporary hooks
    for (const dev of devices) {
      dev.client.onBeforeUploadBlob = null;
      dev.client.onBeforeCommit = null;
      dev.client.setWsPaused(false);
      dev.client.setOffline(false);
    }

    await cluster.quiesce({ syncAllAfter: true, rounds: 3 });

    // Assert ALL universal convergence, journal, and zero-knowledge invariants!
    await cluster.assertInvariants({
      secretStrings: secretMarkers,
      checkEmptyFolders: false,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Chaos seed ${seed} FAILED! Repro: SEED=${seed} npm run test:sim\n` +
        `Error: ${msg}\n` +
        `Action trace (${trace.length} ops):\n${trace.join("\n")}`,
    );
  } finally {
    cluster.shutdown();
  }
}

describe("Deterministic Multi-Device Chaos Fuzzer", () => {
  const singleSeedEnv = process.env.SEED;
  const seedCount = Number(process.env.FUZZ_SEEDS ?? 20);
  const opsPerSeed = Number(process.env.FUZZ_OPS ?? 40);

  const seeds: number[] = singleSeedEnv
    ? [Number(singleSeedEnv)]
    : Array.from({ length: seedCount }, (_, i) => 1001 + i);

  for (const seed of seeds) {
    it(`converges and holds all invariants for chaos seed ${seed} (${opsPerSeed} ops across 3 devices)`, async () => {
      await runChaosSeed(seed, opsPerSeed);
    });
  }
});
