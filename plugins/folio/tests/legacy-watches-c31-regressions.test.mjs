import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeRecordKey,
  inspectLegacyWatches,
  MIGRATION_LOCK_FILENAME,
  MIGRATION_STATE_DIRNAME,
  preflightLegacyWatches,
  runCli,
  runLegacyWatchesFinal,
  WAKE_WATCHES_FILENAME,
} from "../scripts/migrate-legacy-watches.mjs";

const NOW = () => new Date("2026-12-30T17:30:00.000Z");
const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../scripts/migrate-legacy-watches.mjs",
);

const tempDirs = [];
async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "folio-mig-c31-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeLegacyRecord(overrides = {}) {
  return {
    taskId: "tsk_1",
    sourceAgentId: "ag_source_1",
    hostId: "srv_mac_1",
    siteOrigin: "https://site-a.example",
    siteUrl: "https://site-a.example",
    status: "watching",
    createdAt: "2026-12-28T10:00:00.000Z",
    expiresAt: "2027-01-05T10:00:00.000Z",
    ...overrides,
  };
}

async function writeWatches(dir, watches) {
  const filePath = path.join(dir, WAKE_WATCHES_FILENAME);
  await fs.writeFile(filePath, JSON.stringify({ version: 1, watches }, null, 2), "utf8");
  return filePath;
}

async function startLocalServer(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    let body = null;
    try {
      body = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      body = null;
    }
    try {
      await handler(req, res, body);
    } catch {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { code: "internal", message: "test server error" } }));
      }
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe("#C31 regressions for migrate-legacy-watches.mjs", () => {
  it("#C31-1C: runCli preflight with --site-id A refuses site B after unauthenticated /health with 0 bearer calls and 0 uploads", async () => {
    const dir = await makeTempDir();
    await writeWatches(dir, {
      tsk_1: makeLegacyRecord({
        taskId: "tsk_1",
        siteOrigin: "https://site-b.example",
        siteUrl: "https://site-b.example",
      }),
    });

    const bearerCalls = [];
    let migrationPosts = 0;
    await expect(
      runCli(
        [
          "preflight",
          "--data-dir", dir,
          "--site-url", "https://site-b.example",
          "--site-id", "site_A",
          "--server-id", "srv_mac_1",
          "--connection-id", "conn_1",
        ],
        { FOLIO_MIGRATION_TOKEN: "desk_token_A" },
        {
          now: NOW,
          fetchImpl: async (url, init) => {
            const auth = new Headers(init?.headers).get("authorization") ?? "";
            if (auth) bearerCalls.push({ url, auth });
            const p = new URL(url).pathname;
            if (p === "/health") {
              return json(200, { ok: true, siteId: "site_B", capabilities: { sessionWatchHandoff: 1 } });
            }
            if (p === "/api/agent/v1/session-watch-handoff/migrations") {
              migrationPosts += 1;
            }
            return json(200, {});
          },
        },
      ),
    ).rejects.toMatchObject({ code: "site_mismatch" });

    expect(bearerCalls).toHaveLength(0);
    expect(migrationPosts).toBe(0);
  });

  it("#C31-3: rejects valid watching records whose taskId or sourceAgentId contains path markers with 0 uploads and 0 leaks", async () => {
    const dir = await makeTempDir();
    const MARKER = "SECRET_PATH_MARKER_C31";
    const filePath = await writeWatches(dir, {
      bad_task: makeLegacyRecord({
        taskId: `/Users/private/${MARKER}/tsk_1`,
        sourceAgentId: "ag_ok_1",
      }),
      bad_agent: makeLegacyRecord({
        taskId: "tsk_ok_2",
        sourceAgentId: `../${MARKER}/ag_2`,
      }),
      bad_attention_key: makeLegacyRecord({
        taskId: "tsk_ok_3",
        sourceAgentId: "ag_ok_3",
        activeAttentionKey: `/Users/${MARKER}/key`,
      }),
    });
    const beforeRaw = await fs.readFile(filePath, "utf8");

    const inspected = await inspectLegacyWatches({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      serverId: "srv_mac_1",
      now: NOW,
    });
    expect(inspected.eligibleCount).toBe(0);
    expect(inspected.skippedCounts.invalid).toBe(3);
    expect(JSON.stringify(inspected)).not.toContain(MARKER);

    const postedBodies = [];
    const pre = await preflightLegacyWatches({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      token: "desk_tok_a",
      serverId: "srv_mac_1",
      connectionId: "conn_1",
      now: NOW,
      fetchImpl: async (url, init) => {
        const p = new URL(url).pathname;
        if (p === "/health") return json(200, { ok: true, siteId: "site_A", capabilities: { sessionWatchHandoff: 1 } });
        if (p === "/api/agent/v1/token") {
          return json(200, { kind: "client", id: "tok_A", permissions: ["session_watches:write"], expiresAt: null });
        }
        postedBodies.push(String(init?.body ?? ""));
        return json(200, {});
      },
    });
    expect(postedBodies).toHaveLength(0);
    expect(pre.eligibleCount).toBe(0);
    expect(pre.skippedCounts.invalid).toBe(3);
    expect(pre.cutoverRequest).toBeNull();
    expect(JSON.stringify(pre)).not.toContain(MARKER);
    expect(await fs.readFile(filePath, "utf8")).toBe(beforeRaw);
  });

  it("#C31-4: recovers cleanly when final returns pending/delivery_unverified, second attempt disconnects, and third attempt succeeds", async () => {
    const dir = await makeTempDir();
    const filePath = await writeWatches(dir, {
      tsk_1: makeLegacyRecord({ taskId: "tsk_1" }),
    });

    const seenHandoffIds = [];
    let attempt = 0;
    const makeFetch = () => async (url, init) => {
      const p = new URL(url).pathname;
      if (p === "/health") return json(200, { ok: true, siteId: "site_A", capabilities: { sessionWatchHandoff: 1 } });
      if (p === "/api/agent/v1/token") {
        return json(200, { kind: "client", id: "tok_A", permissions: ["session_watches:write"], expiresAt: null });
      }
      if (p === "/api/agent/v1/session-watch-handoff/migrations") {
        attempt += 1;
        const body = JSON.parse(String(init.body));
        seenHandoffIds.push(body.handoffId);
        const recordKey = computeRecordKey({
          siteId: "site_A",
          serverId: "srv_mac_1",
          paseoAgentId: body.record.paseoAgentId,
          taskId: body.record.taskId,
          canonicalBusinessBaseUrl: "https://site-a.example",
          legacyCreatedAt: body.record.legacyCreatedAt,
        });
        if (attempt === 1) {
          return json(200, {
            handoffId: body.handoffId,
            result: "pending",
            reason: "delivery_unverified",
            recordKey,
            taskId: "tsk_1",
          });
        }
        if (attempt === 2) {
          throw new TypeError("fetch failed");
        }
        return json(201, {
          handoffId: body.handoffId,
          result: "accepted",
          reason: "migrated",
          recordKey,
          taskId: "tsk_1",
        });
      }
      return json(404, {});
    };

    // Attempt 1: pending / delivery_unverified -> original record kept watching.
    const r1 = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      token: "desk_tok_a",
      serverId: "srv_mac_1",
      connectionId: "conn_1",
      cutoverId: "swco_pending_disconnect",
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl: makeFetch(),
    });
    expect(r1.reconciled).toBe(false);
    expect(r1.pendingUnverifiedCount).toBe(1);
    expect(JSON.parse(await fs.readFile(filePath, "utf8")).watches.tsk_1.status).toBe("watching");

    // Attempt 2: disconnects mid-flight -> disk state becomes valid submitted_unknown with null receiptResult.
    const r2 = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      token: "desk_tok_a",
      serverId: "srv_mac_1",
      connectionId: "conn_1",
      cutoverId: "swco_pending_disconnect",
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl: makeFetch(),
    });
    expect(r2.reconciled).toBe(false);
    expect(r2.unknownCount).toBe(1);
    const midState = JSON.parse(
      await fs.readFile(path.join(dir, MIGRATION_STATE_DIRNAME, "swco_pending_disconnect.json"), "utf8"),
    );
    expect(midState.entries[0].localState).toBe("submitted_unknown");
    expect(midState.entries[0].receiptResult).toBeNull();
    expect(JSON.parse(await fs.readFile(filePath, "utf8")).watches.tsk_1.status).toBe("watching");

    // Attempt 3: reconnects -> reads frozen state cleanly (NO invalid_schema!), replays same handoffId, retires once.
    const r3 = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      token: "desk_tok_a",
      serverId: "srv_mac_1",
      connectionId: "conn_1",
      cutoverId: "swco_pending_disconnect",
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl: makeFetch(),
    });
    expect(r3.reconciled).toBe(true);
    expect(r3.retiredCount).toBe(1);
    expect(seenHandoffIds).toHaveLength(3);
    expect(new Set(seenHandoffIds).size).toBe(1);
    expect(JSON.parse(await fs.readFile(filePath, "utf8")).watches.tsk_1.status).toBe("woken");
  });

  it("#C31-5: recovers abandoned lock after real child process crash while never stealing a live child process lock", async () => {
    const dir = await makeTempDir();
    let releaseLivePost;
    let livePostEntered;
    const livePostReady = new Promise((resolve) => {
      livePostEntered = resolve;
    });
    let crashPostEntered;
    const crashPostReady = new Promise((resolve) => {
      crashPostEntered = resolve;
    });
    let mode = "crash";
    let finalPosts = 0;

    const srv = await startLocalServer(async (req, res, body) => {
      const p = new URL(req.url, "http://127.0.0.1").pathname;
      if (p === "/health") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, siteId: "site_A", capabilities: { sessionWatchHandoff: 1 } }));
        return;
      }
      if (p === "/api/agent/v1/token") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ kind: "client", id: "tok_A", permissions: ["session_watches:write"], expiresAt: null }));
        return;
      }
      if (p === "/api/agent/v1/session-watch-handoff/migrations") {
        finalPosts += 1;
        const recordKey = computeRecordKey({
          siteId: "site_A",
          serverId: "srv_mac_1",
          paseoAgentId: body.record.paseoAgentId,
          taskId: body.record.taskId,
          canonicalBusinessBaseUrl: srv.baseUrl,
          legacyCreatedAt: body.record.legacyCreatedAt,
        });
        if (mode === "crash") {
          crashPostEntered();
          // Hold response open until parent kills child mid-POST.
          await new Promise((resolve) => setTimeout(resolve, 10_000));
          return;
        }
        if (mode === "live_hold") {
          livePostEntered();
          await new Promise((resolve) => {
            releaseLivePost = resolve;
          });
        }
        res.statusCode = 201;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({
          handoffId: body.handoffId,
          result: "accepted",
          reason: "migrated",
          recordKey,
          taskId: body.record.taskId,
        }));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });

    try {
      const filePath = await writeWatches(dir, {
        tsk_crash: makeLegacyRecord({
          taskId: "tsk_crash",
          siteOrigin: srv.baseUrl,
          siteUrl: srv.baseUrl,
        }),
      });

      // Part A: Child crashes mid-POST -> lockfile stays on disk with dead PID -> parent safely reclaims & completes.
      const crashChild = spawn(
        process.execPath,
        [
          SCRIPT_PATH,
          "final",
          "--data-dir", dir,
          "--site-url", srv.baseUrl,
          "--server-id", "srv_mac_1",
          "--connection-id", "conn_1",
          "--cutover-id", "swco_crash_rec",
          "--confirm-old-sender-stopped",
        ],
        { env: { ...process.env, FOLIO_MIGRATION_TOKEN: "desk_tok_a" }, stdio: "ignore" },
      );
      await crashPostReady;
      crashChild.kill("SIGKILL");
      await new Promise((resolve) => crashChild.once("exit", resolve));

      const lockPath = path.join(dir, MIGRATION_LOCK_FILENAME);
      const staleLock = JSON.parse(await fs.readFile(lockPath, "utf8"));
      expect(staleLock.pid).toBe(crashChild.pid);
      const frozenAfterCrash = JSON.parse(
        await fs.readFile(path.join(dir, MIGRATION_STATE_DIRNAME, "swco_crash_rec.json"), "utf8"),
      );
      expect(frozenAfterCrash.entries[0].localState).toBe("submitted_unknown");

      // Parent re-runs with short lockTimeoutMs -> reclaims dead PID lock and completes cleanly!
      mode = "normal";
      const recovered = await runLegacyWatchesFinal({
        dataDir: dir,
        siteUrl: srv.baseUrl,
        token: "desk_tok_a",
        serverId: "srv_mac_1",
        connectionId: "conn_1",
        cutoverId: "swco_crash_rec",
        confirmOldSenderStopped: true,
        lockTimeoutMs: 500,
        now: NOW,
      });
      expect(recovered.reconciled).toBe(true);
      expect(recovered.retiredCount).toBe(1);
      expect(JSON.parse(await fs.readFile(filePath, "utf8")).watches.tsk_crash.status).toBe("woken");
      await expect(fs.access(lockPath)).rejects.toThrow();

      // Part B: LIVE child holds lock -> parent MUST NOT steal live lock and fails cleanly with migration_locked.
      await writeWatches(dir, {
        tsk_live: makeLegacyRecord({
          taskId: "tsk_live",
          siteOrigin: srv.baseUrl,
          siteUrl: srv.baseUrl,
        }),
      });
      mode = "live_hold";
      const liveChild = spawn(
        process.execPath,
        [
          SCRIPT_PATH,
          "final",
          "--data-dir", dir,
          "--site-url", srv.baseUrl,
          "--server-id", "srv_mac_1",
          "--connection-id", "conn_1",
          "--cutover-id", "swco_live_lock",
          "--confirm-old-sender-stopped",
        ],
        { env: { ...process.env, FOLIO_MIGRATION_TOKEN: "desk_tok_a" }, stdio: "ignore" },
      );
      await livePostReady;

      await expect(
        runLegacyWatchesFinal({
          dataDir: dir,
          siteUrl: srv.baseUrl,
          token: "desk_tok_a",
          serverId: "srv_mac_1",
          connectionId: "conn_1",
          cutoverId: "swco_live_lock",
          confirmOldSenderStopped: true,
          lockTimeoutMs: 150,
          now: NOW,
        }),
      ).rejects.toMatchObject({ code: "migration_locked" });

      // Lock must still belong to the live child!
      const liveLock = JSON.parse(await fs.readFile(lockPath, "utf8"));
      expect(liveLock.pid).toBe(liveChild.pid);

      releaseLivePost();
      const liveExitCode = await new Promise((resolve) => liveChild.once("exit", resolve));
      expect(liveExitCode).toBe(0);
      expect(JSON.parse(await fs.readFile(filePath, "utf8")).watches.tsk_live.status).toBe("woken");
      expect(finalPosts).toBe(3);
    } finally {
      await srv.close();
    }
  }, 20_000);
});
