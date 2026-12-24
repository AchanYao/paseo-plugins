import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWakeStore, pruneWakeWatches, resolveFolioDataDir, type WakeWatchRecord } from "../server/wake-store.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "folio-wake-store-"));
  tempDirs.push(dir);
  return dir;
}

function makeWatch(taskId: string, overrides: Partial<WakeWatchRecord> = {}): WakeWatchRecord {
  return {
    taskId,
    title: `Task ${taskId}`,
    projectName: "paseo-plugin",
    sourceAgentId: "agt-1",
    hostId: "host-1",
    workspaceId: "wks-1",
    siteOrigin: "https://folio.example",
    siteUrl: "https://folio.example",
    status: "watching",
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
    expiresAt: "2027-01-06T00:00:00.000Z",
    deliveryAttempts: 0,
    nextAttemptAt: null,
    lastError: "",
    terminalKind: null,
    finalStatus: "",
    finalWorkflowState: "",
    endedStageName: "",
    summary: "",
    message: "",
    deliveredAt: null,
    deliveredVia: null,
    activeAttentionKey: null,
    lastNotifiedAttentionKey: null,
    attentionEpisode: 0,
    pendingAttention: null,
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("wake-store", () => {
  it("writes atomically with private permissions on POSIX and reloads cleanly", async () => {
    const root = await makeTempDir();
    const dataDir = path.join(root, "folio-data");
    const store = createWakeStore({ dataDir });

    await store.update((watches) => {
      watches.tsk_1 = makeWatch("tsk_1");
      return { changed: true, result: undefined };
    });

    const reloaded = createWakeStore({ dataDir });
    const data = await reloaded.read();
    expect(Object.keys(data)).toEqual(["tsk_1"]);
    expect(data.tsk_1?.sourceAgentId).toBe("agt-1");

    if (process.platform !== "win32") {
      const dirStat = await fs.lstat(dataDir);
      const fileStat = await fs.lstat(store.filePath);
      expect(dirStat.mode & 0o777).toBe(0o700);
      expect(fileStat.mode & 0o777).toBe(0o600);
    }
  });

  it("rejects symlink base directory and symlink target file", async () => {
    const root = await makeTempDir();
    const realDir = path.join(root, "real");
    await fs.mkdir(realDir, { recursive: true });
    const linkDir = path.join(root, "link-data");
    await fs.symlink(realDir, linkDir);

    const symlinkDirStore = createWakeStore({ dataDir: linkDir });
    await expect(symlinkDirStore.read()).rejects.toThrow("符号链接");

    const dataDir = path.join(root, "safe-data");
    await fs.mkdir(dataDir, { recursive: true });
    const outsideFile = path.join(root, "outside.json");
    await fs.writeFile(outsideFile, '{"version":1,"watches":{}}', "utf8");
    await fs.symlink(outsideFile, path.join(dataDir, "wake-watches.json"));

    const symlinkFileStore = createWakeStore({ dataDir });
    await expect(symlinkFileStore.read()).rejects.toThrow("符号链接");
    await expect(
      symlinkFileStore.update((watches) => {
        watches.tsk_bad = makeWatch("tsk_bad");
        return { changed: true, result: undefined };
      }),
    ).rejects.toThrow("符号链接");
  });

  it("recovers gracefully from corrupt JSON without crashing", async () => {
    const root = await makeTempDir();
    const dataDir = path.join(root, "folio-data");
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, "wake-watches.json"), "{not-valid-json", "utf8");

    const logs: string[] = [];
    const store = createWakeStore({ dataDir, log: (msg) => logs.push(msg) });
    expect(await store.read()).toEqual({});
    expect(logs).toHaveLength(1);
  });

  it("recovers gracefully from valid JSON with invalid schema and resolves PASEO_HOME", async () => {
    const root = await makeTempDir();
    const dataDir = path.join(root, "folio-data");
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(path.join(dataDir, "wake-watches.json"), '{"version":99,"watches":"bad"}', "utf8");

    const logs: string[] = [];
    const store = createWakeStore({ dataDir, log: (msg) => logs.push(msg) });
    expect(await store.read()).toEqual({});
    expect(logs).toHaveLength(1);

    expect(resolveFolioDataDir({ env: { PASEO_HOME: "/custom/paseo" }, homedir: "/Users/test" })).toBe(
      path.join("/custom/paseo", "folio-data"),
    );
    expect(resolveFolioDataDir({ env: {}, homedir: "/Users/test" })).toBe(
      path.join("/Users/test", ".paseo", "folio-data"),
    );
  });

  it("serializes concurrent updates without losing records", async () => {
    const root = await makeTempDir();
    const store = createWakeStore({ dataDir: path.join(root, "folio-data") });

    await Promise.all(
      Array.from({ length: 12 }, (_, idx) =>
        store.update((watches) => {
          watches[`tsk_${idx}`] = makeWatch(`tsk_${idx}`);
          return { changed: true, result: undefined };
        }),
      ),
    );

    const all = await store.read();
    expect(Object.keys(all)).toHaveLength(12);
  });

  it("keeps all active watches and prunes terminal history to the latest 200 entries", () => {
    const map: Record<string, WakeWatchRecord> = {
      active_1: makeWatch("active_1", { status: "watching" }),
      active_2: makeWatch("active_2", { status: "pending_delivery" }),
    };
    for (let i = 0; i < 205; i += 1) {
      const id = `done_${String(i).padStart(3, "0")}`;
      const ts = new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString();
      map[id] = makeWatch(id, { status: "woken", updatedAt: ts });
    }
    const pruned = pruneWakeWatches(map, 200);
    expect(pruned.active_1).toBeDefined();
    expect(pruned.active_2).toBeDefined();
    expect(pruned.done_000).toBeUndefined();
    expect(pruned.done_004).toBeUndefined();
    expect(pruned.done_005).toBeDefined();
    expect(pruned.done_204).toBeDefined();
    expect(Object.keys(pruned)).toHaveLength(202);
  });
});
