import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MIGRATION_STATE_DIRNAME,
  WAKE_WATCHES_FILENAME,
  atomicWriteProtectedJson,
  computeRecordKey,
  inspectLegacyWatches,
  preflightLegacyWatches,
  resolveEnvTokenForTarget,
  runLegacyWatchesFinal,
} from "../scripts/migrate-legacy-watches.mjs";

const tempDirs = [];
const NOW = () => new Date("2026-12-30T17:00:00.000Z");

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "folio-c28-mig-"));
  tempDirs.push(dir);
  return dir;
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeLegacyRecord(overrides = {}) {
  return {
    taskId: "tsk_1",
    title: "Private title",
    projectName: "P",
    sourceAgentId: "agt_user_1",
    hostId: "srv_mac_1",
    workspaceId: "/Users/private/ws",
    siteOrigin: "https://site-a.example",
    siteUrl: "https://site-a.example",
    status: "watching",
    createdAt: "2026-12-28T10:00:00.000Z",
    updatedAt: "2026-12-29T10:00:00.000Z",
    expiresAt: "2027-01-10T10:00:00.000Z",
    deliveryAttempts: 0,
    nextAttemptAt: null,
    lastError: "",
    terminalKind: null,
    finalStatus: "",
    finalWorkflowState: "",
    endedStageName: "",
    summary: "private summary",
    message: "private message",
    deliveredAt: null,
    deliveredVia: null,
    activeAttentionKey: null,
    lastNotifiedAttentionKey: null,
    attentionEpisode: 0,
    pendingAttention: null,
    ...overrides,
  };
}

async function writeWatches(dataDir, watches) {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    path.join(dataDir, WAKE_WATCHES_FILENAME),
    JSON.stringify({ version: 1, watches }, null, 2),
    "utf8",
  );
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("#C28 Blocker 1B: zero cross-site credential forwarding in migration script", () => {
  it("sends ZERO bearer requests to site B on apiUrl switch, rotated siteId at same apiUrl, or unpaired env token", async () => {
    const dir = await makeTempDir();
    await writeWatches(dir, { tsk_1: makeLegacyRecord() });

    const bearerCallsToB = [];
    const r1 = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      apiUrl: "https://api-a.example",
      token: "desk_token_A",
      serverId: "srv_mac_1",
      connectionId: "conn_a",
      cutoverId: "swco_cross_1",
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl: async (url) => {
        const p = new URL(url).pathname;
        if (p === "/health") return json(200, { ok: true, siteId: "site_A", capabilities: { sessionWatchHandoff: 1 } });
        if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_A", permissions: ["session_watches:write"], expiresAt: null });
        throw new TypeError("network drop");
      },
    });
    expect(r1.unknownCount).toBe(1);

    // Retry 1: same business siteUrl/cutoverId/token, but apiUrl switched to Site B -> rejected BEFORE any HTTP call!
    await expect(
      runLegacyWatchesFinal({
        dataDir: dir,
        siteUrl: "https://site-a.example",
        apiUrl: "https://api-b.example",
        token: "desk_token_A",
        serverId: "srv_mac_1",
        connectionId: "conn_a",
        cutoverId: "swco_cross_1",
        confirmOldSenderStopped: true,
        now: NOW,
        fetchImpl: async (url, init) => {
          const auth = new Headers(init.headers).get("authorization");
          if (auth) bearerCallsToB.push({ url, auth });
          return json(200, { ok: true, siteId: "site_B", capabilities: { sessionWatchHandoff: 1 } });
        },
      }),
    ).rejects.toMatchObject({ code: "site_mismatch" });
    expect(bearerCallsToB).toHaveLength(0);

    // Retry 2: same apiUrl, but server behind it rotated to site_B -> /health detects site_mismatch BEFORE /token!
    const rotatedBearerCalls = [];
    await expect(
      runLegacyWatchesFinal({
        dataDir: dir,
        siteUrl: "https://site-a.example",
        apiUrl: "https://api-a.example",
        token: "desk_token_A",
        serverId: "srv_mac_1",
        connectionId: "conn_a",
        cutoverId: "swco_cross_1",
        confirmOldSenderStopped: true,
        now: NOW,
        fetchImpl: async (url, init) => {
          const auth = new Headers(init.headers).get("authorization");
          if (auth) rotatedBearerCalls.push(url);
          return json(200, { ok: true, siteId: "site_B", capabilities: { sessionWatchHandoff: 1 } });
        },
      }),
    ).rejects.toMatchObject({ code: "site_mismatch" });
    expect(rotatedBearerCalls).toHaveLength(0);

    // CLI env pairing: stale FOLIO_TOKEN paired with site A MUST NOT be sent to site B!
    expect(() =>
      resolveEnvTokenForTarget(
        { FOLIO_BASE_URL: "https://site-a.example", FOLIO_TOKEN: "desk_token_A" },
        { siteUrl: "https://site-b.example", apiUrl: "https://site-b.example" },
      ),
    ).toThrowError(/未与目标站点/);

    expect(() =>
      resolveEnvTokenForTarget(
        { FOLIO_PLUGIN_TOKEN: "desk_token_unpaired" },
        { siteUrl: "https://site-b.example", apiUrl: "https://site-b.example" },
      ),
    ).toThrowError(/未与目标站点/);
  });
});

describe("#C28 Blocker 2: cross-process serialization prevents concurrent resurrection", () => {
  it("serializes two concurrent final migrations on the same dataDir so neither resurrects the other, and rechecks live file on retired re-run", async () => {
    const dir = await makeTempDir();
    await writeWatches(dir, {
      tsk_a: makeLegacyRecord({
        taskId: "tsk_a",
        siteOrigin: "https://site-a.example",
        siteUrl: "https://site-a.example",
      }),
      tsk_b: makeLegacyRecord({
        taskId: "tsk_b",
        siteOrigin: "https://site-b.example",
        siteUrl: "https://site-b.example",
      }),
    });

    const makeSiteFetch = (siteId, baseUrl) => async (url, init) => {
      const p = new URL(url).pathname;
      if (p === "/health") return json(200, { ok: true, siteId, capabilities: { sessionWatchHandoff: 1 } });
      if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: `tok_${siteId}`, permissions: ["session_watches:write"], expiresAt: null });
      if (p === "/api/agent/v1/session-watch-handoff/migrations") {
        const body = JSON.parse(String(init.body));
        const recordKey = computeRecordKey({
          siteId,
          serverId: "srv_mac_1",
          paseoAgentId: body.record.paseoAgentId,
          taskId: body.record.taskId,
          canonicalBusinessBaseUrl: baseUrl,
          legacyCreatedAt: body.record.legacyCreatedAt,
        });
        return json(201, {
          handoffId: body.handoffId,
          result: "accepted",
          reason: "migrated",
          recordKey,
          taskId: body.record.taskId,
        });
      }
      return json(404, {});
    };

    const [resA, resB] = await Promise.all([
      runLegacyWatchesFinal({
        dataDir: dir,
        siteUrl: "https://site-a.example",
        token: "desk_a",
        serverId: "srv_mac_1",
        connectionId: "conn_a",
        cutoverId: "swco_conc_a",
        confirmOldSenderStopped: true,
        now: NOW,
        fetchImpl: makeSiteFetch("site_A", "https://site-a.example"),
        atomicWriteImpl: async (baseDir, targetPath, payload) => {
          await new Promise((r) => setTimeout(r, 60));
          return atomicWriteProtectedJson(baseDir, targetPath, payload);
        },
      }),
      runLegacyWatchesFinal({
        dataDir: dir,
        siteUrl: "https://site-b.example",
        token: "desk_b",
        serverId: "srv_mac_1",
        connectionId: "conn_b",
        cutoverId: "swco_conc_b",
        confirmOldSenderStopped: true,
        now: NOW,
        fetchImpl: makeSiteFetch("site_B", "https://site-b.example"),
      }),
    ]);

    expect(resA.reconciled).toBe(true);
    expect(resB.reconciled).toBe(true);

    const disk = JSON.parse(await fs.readFile(path.join(dir, WAKE_WATCHES_FILENAME), "utf8"));
    expect(disk.watches.tsk_a.status).toBe("woken");
    expect(disk.watches.tsk_b.status).toBe("woken");

    // Nested contention inside A's write fails closed with migration_locked rather than racing!
    await writeWatches(dir, {
      tsk_c: makeLegacyRecord({ taskId: "tsk_c", siteOrigin: "https://site-a.example", siteUrl: "https://site-a.example" }),
    });
    let nestedErrorCode = "";
    const resC = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      token: "desk_a",
      serverId: "srv_mac_1",
      connectionId: "conn_a",
      cutoverId: "swco_conc_c",
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl: makeSiteFetch("site_A", "https://site-a.example"),
      atomicWriteImpl: async (baseDir, targetPath, payload) => {
        if (targetPath.endsWith(WAKE_WATCHES_FILENAME) && !nestedErrorCode) {
          try {
            await runLegacyWatchesFinal({
              dataDir: dir,
              siteUrl: "https://site-a.example",
              token: "desk_a",
              serverId: "srv_mac_1",
              connectionId: "conn_a",
              cutoverId: "swco_conc_nested",
              confirmOldSenderStopped: true,
              lockTimeoutMs: 60,
              now: NOW,
              fetchImpl: makeSiteFetch("site_A", "https://site-a.example"),
            });
          } catch (err) {
            nestedErrorCode = err?.code ?? "unknown";
          }
        }
        return atomicWriteProtectedJson(baseDir, targetPath, payload);
      },
    });
    expect(nestedErrorCode).toBe("migration_locked");
    expect(resC.reconciled).toBe(true);

    // If a previously retired record is externally reverted to active with a new round, re-running detects conflict!
    const reverted = JSON.parse(await fs.readFile(path.join(dir, WAKE_WATCHES_FILENAME), "utf8"));
    reverted.watches.tsk_c = makeLegacyRecord({
      taskId: "tsk_c",
      siteOrigin: "https://site-a.example",
      siteUrl: "https://site-a.example",
      status: "pending_delivery",
      attentionEpisode: 2,
    });
    await fs.writeFile(path.join(dir, WAKE_WATCHES_FILENAME), JSON.stringify(reverted, null, 2), "utf8");
    const recheck = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      token: "",
      serverId: "srv_mac_1",
      connectionId: "conn_a",
      cutoverId: "swco_conc_c",
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl: makeSiteFetch("site_A", "https://site-a.example"),
    });
    expect(recheck.reconciled).toBe(false);
    expect(recheck.conflictCount).toBe(1);
  });
});

describe("#C28 Blocker 3: damaged frozen state cannot skip confirmation and trailing ENOSPC cannot report success", () => {
  it("fails closed when frozen state has confirmed_awaiting_retire with receiptResult=null", async () => {
    const dir = await makeTempDir();
    await writeWatches(dir, { tsk_1: makeLegacyRecord() });

    await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      token: "desk_a",
      serverId: "srv_mac_1",
      connectionId: "conn_a",
      cutoverId: "swco_dmg_1",
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl: async (url) => {
        const p = new URL(url).pathname;
        if (p === "/health") return json(200, { ok: true, siteId: "site_A", capabilities: { sessionWatchHandoff: 1 } });
        if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_A", permissions: ["session_watches:write"], expiresAt: null });
        throw new TypeError("offline");
      },
    });

    const statePath = path.join(dir, MIGRATION_STATE_DIRNAME, "swco_dmg_1.json");
    const state = JSON.parse(await fs.readFile(statePath, "utf8"));
    state.entries[0].localState = "confirmed_awaiting_retire";
    state.entries[0].receiptResult = null;
    await fs.writeFile(statePath, JSON.stringify(state, null, 2), "utf8");

    await expect(
      runLegacyWatchesFinal({
        dataDir: dir,
        siteUrl: "https://site-a.example",
        token: "desk_a",
        serverId: "srv_mac_1",
        connectionId: "conn_a",
        cutoverId: "swco_dmg_1",
        confirmOldSenderStopped: true,
        now: NOW,
        fetchImpl: async () => json(500, {}),
      }),
    ).rejects.toMatchObject({ code: "invalid_schema" });

    const disk = JSON.parse(await fs.readFile(path.join(dir, WAKE_WATCHES_FILENAME), "utf8"));
    expect(disk.watches.tsk_1.status).toBe("watching");
    expect(disk.watches.tsk_1.message).toBe("private message");
  });

  it("reports writeErrorCount=1 and reconciled=false when final retired state persist fails with ENOSPC, then recovers with 0 POSTs", async () => {
    const dir = await makeTempDir();
    await writeWatches(dir, { tsk_1: makeLegacyRecord() });

    let migrationPosts = 0;
    const fetchImpl = async (url, init) => {
      const p = new URL(url).pathname;
      if (p === "/health") return json(200, { ok: true, siteId: "site_A", capabilities: { sessionWatchHandoff: 1 } });
      if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_A", permissions: ["session_watches:write"], expiresAt: null });
      if (p === "/api/agent/v1/session-watch-handoff/migrations") {
        migrationPosts += 1;
        const body = JSON.parse(String(init.body));
        const recordKey = computeRecordKey({
          siteId: "site_A",
          serverId: "srv_mac_1",
          paseoAgentId: body.record.paseoAgentId,
          taskId: body.record.taskId,
          canonicalBusinessBaseUrl: "https://site-a.example",
          legacyCreatedAt: body.record.legacyCreatedAt,
        });
        return json(201, { handoffId: body.handoffId, result: "accepted", reason: "migrated", recordKey, taskId: "tsk_1" });
      }
      return json(404, {});
    };

    let failFinalStateWrite = true;
    const r1 = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      token: "desk_a",
      serverId: "srv_mac_1",
      connectionId: "conn_a",
      cutoverId: "swco_enospc_1",
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl,
      atomicWriteImpl: async (baseDir, targetPath, payload) => {
        if (failFinalStateWrite && targetPath.endsWith("swco_enospc_1.json") && payload?.entries?.[0]?.localState === "retired") {
          const err = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
          throw err;
        }
        return atomicWriteProtectedJson(baseDir, targetPath, payload);
      },
    });

    expect(migrationPosts).toBe(1);
    expect(r1.writeErrorCount).toBe(1);
    expect(r1.reconciled).toBe(false);
    expect(r1.results[0].reason).toBe("disk_unwritable");

    failFinalStateWrite = false;
    const r2 = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      token: "",
      serverId: "srv_mac_1",
      connectionId: "conn_a",
      cutoverId: "swco_enospc_1",
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl,
    });
    expect(migrationPosts).toBe(1);
    expect(r2.reconciled).toBe(true);
    expect(r2.retiredCount).toBe(1);
  });
});

describe("#C28 Blocker 6 & Upgrade Entry Gap: strict ownership, redaction, mandatory connectionId, and 201-item full upgrade", () => {
  it("blocks subpath mismatch, wrong/missing hostId, and missing origin with 0 uploads, and strips private markers from corrupt status/taskId/reason", async () => {
    const dir = await makeTempDir();
    const MARKER = "SECRET_PRIVATE_MARKER_9988";
    await writeWatches(dir, {
      subpath_mismatch: makeLegacyRecord({
        taskId: "tsk_sub",
        siteOrigin: "https://folio.example",
        siteUrl: "https://folio.example/app-a",
        hostId: "srv_mac_1",
      }),
      host_mismatch: makeLegacyRecord({
        taskId: "tsk_host",
        siteOrigin: "https://folio.example",
        siteUrl: "https://folio.example/app-b",
        hostId: "srv_other_host",
      }),
      missing_host: makeLegacyRecord({
        taskId: "tsk_nohost",
        siteOrigin: "https://folio.example",
        siteUrl: "https://folio.example/app-b",
        hostId: "",
      }),
      missing_origin: makeLegacyRecord({
        taskId: "tsk_noorigin",
        siteOrigin: "",
        siteUrl: "",
        hostId: "srv_mac_1",
      }),
      corrupt_marker: makeLegacyRecord({
        taskId: `bad ${MARKER}`,
        status: `corrupt_${MARKER}`,
        siteOrigin: "https://folio.example",
        siteUrl: "https://folio.example/app-b",
      }),
    });

    const inspected = await inspectLegacyWatches({
      dataDir: dir,
      siteUrl: "https://folio.example/app-b",
      serverId: "srv_mac_1",
      now: NOW,
    });
    expect(inspected.eligibleCount).toBe(0);
    expect(inspected.skippedCounts).toEqual({
      ended: 0,
      expired: 0,
      otherSite: 1,
      otherHost: 1,
      invalid: 3,
    });
    expect(JSON.stringify(inspected)).not.toContain(MARKER);

    let migrationUploads = 0;
    const pre = await preflightLegacyWatches({
      dataDir: dir,
      siteUrl: "https://folio.example/app-b",
      token: "desk_tok",
      serverId: "srv_mac_1",
      connectionId: "conn_b",
      now: NOW,
      fetchImpl: async (url) => {
        const p = new URL(url).pathname;
        if (p.endsWith("/health")) return json(200, { ok: true, siteId: "site_B", capabilities: { sessionWatchHandoff: 1 } });
        if (p.endsWith("/api/agent/v1/token")) return json(200, { kind: "client", id: "tok_B", permissions: ["session_watches:write"], expiresAt: null });
        migrationUploads += 1;
        return json(200, {});
      },
    });
    expect(migrationUploads).toBe(0);
    expect(pre.eligibleCount).toBe(0);
    expect(pre.cutoverRequest).toBeNull();
    expect(JSON.stringify(pre)).not.toContain(MARKER);
  });

  it("requires connectionId, scopes preflight handoffId by connectionId, and migrates 201 records end-to-end via manifest with 0 active left", async () => {
    const dir = await makeTempDir();
    const watches = {};
    for (let i = 0; i < 201; i += 1) {
      const hh = String(Math.floor(i / 60)).padStart(2, "0");
      const mm = String(i % 60).padStart(2, "0");
      watches[`tsk_${i}`] = makeLegacyRecord({
        taskId: `tsk_${i}`,
        siteOrigin: "https://site-a.example",
        siteUrl: "https://site-a.example",
        hostId: "srv_mac_1",
        createdAt: `2026-12-28T${hh}:${mm}:00.000Z`,
      });
    }
    await writeWatches(dir, watches);

    let callsWithoutConn = 0;
    await expect(
      preflightLegacyWatches({
        dataDir: dir,
        siteUrl: "https://site-a.example",
        token: "desk_a",
        serverId: "srv_mac_1",
        now: NOW,
        fetchImpl: async () => {
          callsWithoutConn += 1;
          return json(200, {});
        },
      }),
    ).rejects.toMatchObject({ code: "invalid_connection_id" });
    expect(callsWithoutConn).toBe(0);

    const seenPreflightKeys = new Set();
    const makeFetch = () => async (url, init) => {
      const p = new URL(url).pathname;
      if (p === "/health") return json(200, { ok: true, siteId: "site_A", capabilities: { sessionWatchHandoff: 1 } });
      if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_A", permissions: ["session_watches:write"], expiresAt: null });
      if (p === "/api/agent/v1/session-watch-handoff/migrations") {
        const body = JSON.parse(String(init.body));
        const recordKey = computeRecordKey({
          siteId: "site_A",
          serverId: "srv_mac_1",
          paseoAgentId: body.record.paseoAgentId,
          taskId: body.record.taskId,
          canonicalBusinessBaseUrl: "https://site-a.example",
          legacyCreatedAt: body.record.legacyCreatedAt,
        });
        if (body.mode === "preflight") {
          seenPreflightKeys.add(body.handoffId);
          return json(200, { handoffId: body.handoffId, result: "pending", reason: "cutover_not_drained", recordKey, taskId: body.record.taskId });
        }
        return json(201, { handoffId: body.handoffId, result: "accepted", reason: "migrated", recordKey, taskId: body.record.taskId });
      }
      return json(404, {});
    };

    const pre1 = await preflightLegacyWatches({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      token: "desk_a",
      serverId: "srv_mac_1",
      connectionId: "conn_1",
      batch: 1,
      now: NOW,
      fetchImpl: makeFetch(),
    });
    const pre2 = await preflightLegacyWatches({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      token: "desk_a",
      serverId: "srv_mac_1",
      connectionId: "conn_1",
      batch: 2,
      now: NOW,
      fetchImpl: makeFetch(),
    });
    expect(pre1.cutoverRequest.items).toHaveLength(200);
    expect(pre1.cutoverRequest.connectionId).toBe("conn_1");
    expect(pre2.cutoverRequest.items).toHaveLength(1);
    expect(pre2.cutoverRequest.connectionId).toBe("conn_1");

    const pre2OtherConn = await preflightLegacyWatches({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      token: "desk_a",
      serverId: "srv_mac_1",
      connectionId: "conn_2",
      batch: 2,
      now: NOW,
      fetchImpl: makeFetch(),
    });
    expect(pre2OtherConn.eligibleCount).toBe(1);
    expect(seenPreflightKeys.size).toBe(202);

    const fin1 = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      token: "desk_a",
      serverId: "srv_mac_1",
      connectionId: "conn_1",
      cutoverId: "swco_201_b1",
      manifest: pre1,
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl: makeFetch(),
    });
    expect(fin1.reconciled).toBe(true);
    expect(fin1.retiredCount).toBe(200);

    const fin2 = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      token: "desk_a",
      serverId: "srv_mac_1",
      connectionId: "conn_1",
      cutoverId: "swco_201_b2",
      manifest: pre2,
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl: makeFetch(),
    });
    expect(fin2.reconciled).toBe(true);
    expect(fin2.retiredCount).toBe(1);

    const afterInspect = await inspectLegacyWatches({
      dataDir: dir,
      siteUrl: "https://site-a.example",
      serverId: "srv_mac_1",
      now: NOW,
    });
    expect(afterInspect.eligibleCount).toBe(0);
    expect(afterInspect.skippedCounts.ended).toBe(201);
  }, 30_000);
});
