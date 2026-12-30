import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_CUTOVER_BATCH_SIZE,
  MIGRATION_STATE_DIRNAME,
  WAKE_WATCHES_FILENAME,
  atomicWriteProtectedJson,
  canonicalJson,
  computeCoreDigest,
  computeRecordKey,
  inspectLegacyWatches,
  normalizeBusinessBaseUrl,
  preflightLegacyWatches,
  projectLegacyRecord,
  runCli,
  runLegacyWatchesFinal,
} from "../scripts/migrate-legacy-watches.mjs";

const tempDirs = [];
const SITE_URL = "https://folio.example";
const SITE_ID = "site_legacy_1";
const SERVER_ID = "srv_mac_host";
const TOKEN = "desk_secret_migration_token_999";
const NOW = () => new Date("2026-12-30T16:00:00.000Z");

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "folio-legacy-mig-"));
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
    taskId: "tsk_101",
    title: "敏感任务标题不应上传",
    projectName: "敏感项目",
    sourceAgentId: "agt_user_1",
    hostId: SERVER_ID,
    workspaceId: "/Users/private/secret-workspace",
    siteOrigin: SITE_URL,
    siteUrl: SITE_URL,
    status: "watching",
    createdAt: "2026-12-28T10:00:00.000Z",
    updatedAt: "2026-12-29T10:00:00.000Z",
    expiresAt: "2027-01-10T10:00:00.000Z",
    deliveryAttempts: 0,
    nextAttemptAt: null,
    lastError: "旧错误正文不应外泄",
    terminalKind: null,
    finalStatus: "",
    finalWorkflowState: "",
    endedStageName: "",
    summary: "敏感旧摘要正文",
    message: "敏感旧唤醒正文",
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

describe("canonical projection parity and strict whitelist", () => {
  it("normalizes business base URL, maps waiting_human -> awaiting_review, and strips all private/message fields", () => {
    expect(normalizeBusinessBaseUrl("HTTPS://Folio.Example:443/sub///")).toBe("https://folio.example/sub");
    expect(normalizeBusinessBaseUrl("https://user:pass@folio.example")).toBeNull();
    expect(normalizeBusinessBaseUrl("https://folio.example?a=1")).toBeNull();

    const projected = projectLegacyRecord(
      makeLegacyRecord({
        status: "pending_delivery",
        activeAttentionKey: "stg_1|run_1|waiting_human|waiting_human",
        lastNotifiedAttentionKey: "stg_0|run_0|awaiting_review|awaiting_review",
        attentionEpisode: 2,
        pendingAttention: {
          key: "stg_1|run_1|waiting_human|waiting_human",
          episode: 2,
          kind: "waiting_human",
          reason: "私密原因正文",
          stageName: "人工审查",
          message: "私密待发消息正文",
          attempts: 3,
          nextAttemptAt: "2026-12-30T15:59:00.000Z",
          lastError: "private /Users/alice/secret error",
        },
      }),
      {
        siteId: SITE_ID,
        serverId: SERVER_ID,
        connectionId: "conn_1",
        canonicalBusinessBaseUrl: SITE_URL,
      },
    );

    expect(projected.ok).toBe(true);
    expect(projected.record.pendingAttention).toEqual({
      key: "stg_1|run_1|waiting_human|waiting_human",
      episode: 2,
      kind: "awaiting_review",
    });
    const serialized = JSON.stringify(projected.record);
    expect(serialized).not.toContain("敏感");
    expect(serialized).not.toContain("私密");
    expect(serialized).not.toContain("/Users/");
    // coreDigest must exclude connectionId (matches Folio computeCoreDigest)
    const withoutConn = projectLegacyRecord(
      makeLegacyRecord({
        status: "pending_delivery",
        activeAttentionKey: "stg_1|run_1|waiting_human|waiting_human",
        lastNotifiedAttentionKey: "stg_0|run_0|awaiting_review|awaiting_review",
        attentionEpisode: 2,
        pendingAttention: {
          key: "stg_1|run_1|waiting_human|waiting_human",
          episode: 2,
          kind: "waiting_human",
          message: "x",
        },
      }),
      {
        siteId: SITE_ID,
        serverId: SERVER_ID,
        canonicalBusinessBaseUrl: SITE_URL,
      },
    );
    expect(projected.coreDigest).toBe(withoutConn.coreDigest);
    expect(projected.recordKey).toBe(
      computeRecordKey({
        siteId: SITE_ID,
        serverId: SERVER_ID,
        paseoAgentId: "agt_user_1",
        taskId: "tsk_101",
        canonicalBusinessBaseUrl: SITE_URL,
        legacyCreatedAt: "2026-12-28T10:00:00.000Z",
      }),
    );
    expect(canonicalJson({ b: 1, a: undefined, c: [2, { y: 1, x: 2 }] })).toBe('{"b":1,"c":[2,{"x":2,"y":1}]}');
    expect(computeCoreDigest(projected.normalized)).toBe(projected.coreDigest);
  });
});

describe("inspect, preflight, and batching (max 200)", () => {
  it("batches >200 active records into <=200 chunks and skips ended/expired/other-site/invalid records without modifying disk", async () => {
    const dir = await makeTempDir();
    const watches = {};
    for (let i = 0; i < 205; i += 1) {
      watches[`tsk_a_${i}`] = makeLegacyRecord({
        taskId: `tsk_a_${i}`,
        createdAt: `2026-12-28T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`,
      });
    }
    watches.tsk_ended = makeLegacyRecord({ taskId: "tsk_ended", status: "woken" });
    watches.tsk_expired_status = makeLegacyRecord({ taskId: "tsk_expired_status", status: "expired" });
    watches.tsk_expired_time = makeLegacyRecord({ taskId: "tsk_expired_time", expiresAt: "2026-12-29T00:00:00.000Z" });
    watches.tsk_other_site = makeLegacyRecord({ taskId: "tsk_other_site", siteOrigin: "https://other.example", siteUrl: "https://other.example" });
    watches.tsk_bad = { taskId: "tsk_bad", status: "unknown_status" };
    await writeWatches(dir, watches);

    const inspected = await inspectLegacyWatches({
      dataDir: dir,
      siteUrl: SITE_URL,
      siteId: SITE_ID,
      serverId: SERVER_ID,
      now: NOW,
    });
    expect(inspected.eligibleCount).toBe(205);
    expect(inspected.batchCount).toBe(2);
    expect(inspected.batches[0].count).toBe(MAX_CUTOVER_BATCH_SIZE);
    expect(inspected.batches[1].count).toBe(5);
    expect(inspected.skippedCounts).toEqual({
      ended: 1,
      expired: 2,
      otherSite: 1,
      otherHost: 0,
      invalid: 1,
    });
    const outText = JSON.stringify(inspected);
    expect(outText).not.toContain(dir);
    expect(outText).not.toContain("敏感");
  });

  it("preflight does zero local writes and outputs cutoverRequest for human signing", async () => {
    const dir = await makeTempDir();
    await writeWatches(dir, {
      tsk_101: makeLegacyRecord({ taskId: "tsk_101", status: "watching" }),
      tsk_102: makeLegacyRecord({ taskId: "tsk_102", status: "woken" }),
    });
    const beforeRaw = await fs.readFile(path.join(dir, WAKE_WATCHES_FILENAME), "utf8");

    const pre = await preflightLegacyWatches({
      dataDir: dir,
      siteUrl: SITE_URL,
      token: TOKEN,
      serverId: SERVER_ID,
      connectionId: "conn_1",
      now: NOW,
      fetchImpl: async (url, init) => {
        const p = new URL(url).pathname;
        if (p === "/health") return json(200, { ok: true, siteId: SITE_ID, capabilities: { sessionWatchHandoff: 1 } });
        if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_1", permissions: ["session_watches:write"], expiresAt: null });
        if (p === "/api/agent/v1/session-watch-handoff/migrations") {
          const body = JSON.parse(String(init.body));
          expect(body.mode).toBe("preflight");
          expect(body.cutoverId).toBeUndefined();
          const recordKey = computeRecordKey({
            siteId: SITE_ID,
            serverId: SERVER_ID,
            paseoAgentId: body.record.paseoAgentId,
            taskId: body.record.taskId,
            canonicalBusinessBaseUrl: SITE_URL,
            legacyCreatedAt: body.record.legacyCreatedAt,
          });
          return json(200, {
            handoffId: body.handoffId,
            result: "pending",
            reason: "cutover_not_drained",
            recordKey,
            taskId: body.record.taskId,
          });
        }
        return json(404, {});
      },
    });

    expect(pre.eligibleCount).toBe(1);
    expect(pre.cutoverRequest.tokenId).toBe("tok_1");
    expect(pre.cutoverRequest.items).toHaveLength(1);
    expect(await fs.readFile(path.join(dir, WAKE_WATCHES_FILENAME), "utf8")).toBe(beforeRaw);
    expect(JSON.stringify(pre)).not.toContain(TOKEN);
    expect(JSON.stringify(pre)).not.toContain(dir);
  });
});

describe("AC 6 & #C18 B5/B6 regressions: final handoff, lost confirmation, same-key new round, corrupt file, write failure, redaction", () => {
  it("requires --confirm-old-sender-stopped and rejects token passed via CLI argv", async () => {
    const dir = await makeTempDir();
    await expect(
      runLegacyWatchesFinal({
        dataDir: dir,
        siteUrl: SITE_URL,
        token: TOKEN,
        serverId: SERVER_ID,
        connectionId: "conn_1",
        cutoverId: "swco_1234",
        confirmOldSenderStopped: false,
      }),
    ).rejects.toMatchObject({ code: "old_sender_not_stopped" });

    await expect(runCli(["preflight", "--token", "desk_leaked"], {})).rejects.toMatchObject({
      code: "token_in_argv_forbidden",
    });
  });

  it("B5: lost confirmation + same recordKey gaining a new round MUST NOT retire local record or overwrite frozen digest", async () => {
    const dir = await makeTempDir();
    await writeWatches(dir, {
      tsk_b5: makeLegacyRecord({
        taskId: "tsk_b5",
        status: "watching",
        attentionEpisode: 1,
        lastNotifiedAttentionKey: "stg_1|run_1|awaiting_review|awaiting_review",
      }),
    });

    let finalPostCount = 0;
    const baseFetch = (dropResponse) => async (url, init) => {
      const p = new URL(url).pathname;
      if (p === "/health") return json(200, { ok: true, siteId: SITE_ID, capabilities: { sessionWatchHandoff: 1 } });
      if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_1", permissions: ["session_watches:write"], expiresAt: null });
      if (p === "/api/agent/v1/session-watch-handoff/migrations") {
        finalPostCount += 1;
        const body = JSON.parse(String(init.body));
        if (dropResponse) throw new TypeError("connection dropped after server commit");
        const recordKey = computeRecordKey({
          siteId: SITE_ID,
          serverId: SERVER_ID,
          paseoAgentId: body.record.paseoAgentId,
          taskId: body.record.taskId,
          canonicalBusinessBaseUrl: SITE_URL,
          legacyCreatedAt: body.record.legacyCreatedAt,
        });
        return json(200, {
          handoffId: body.handoffId,
          result: "accepted",
          reason: "migrated",
          recordKey,
          taskId: body.record.taskId,
        });
      }
      return json(404, {});
    };

    // Attempt 1: freezes coreDigest_v1, sends final POST, response lost.
    const r1 = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: SITE_URL,
      token: TOKEN,
      serverId: SERVER_ID,
      connectionId: "conn_1",
      cutoverId: "swco_b5_test",
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl: baseFetch(true),
    });
    expect(r1.reconciled).toBe(false);
    expect(r1.unknownCount).toBe(1);
    expect(finalPostCount).toBe(1);

    const frozenBefore = JSON.parse(
      await fs.readFile(path.join(dir, MIGRATION_STATE_DIRNAME, "swco_b5_test.json"), "utf8"),
    );
    const frozenDigestV1 = frozenBefore.entries[0].coreDigest;

    // Now the local record with the SAME recordKey gains a 2nd pendingAttention round!
    await writeWatches(dir, {
      tsk_b5: makeLegacyRecord({
        taskId: "tsk_b5",
        status: "pending_delivery",
        attentionEpisode: 2,
        activeAttentionKey: "stg_2|run_2|awaiting_review|awaiting_review",
        lastNotifiedAttentionKey: "stg_1|run_1|awaiting_review|awaiting_review",
        pendingAttention: {
          key: "stg_2|run_2|awaiting_review|awaiting_review",
          episode: 2,
          kind: "awaiting_review",
          message: "第二轮待审",
        },
      }),
    });

    // Attempt 2 & Attempt 3 with same cutoverId: MUST detect coreDigest mismatch, keep original pendingAttention, and keep frozenDigestV1!
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const rNext = await runLegacyWatchesFinal({
        dataDir: dir,
        siteUrl: SITE_URL,
        token: TOKEN,
        serverId: SERVER_ID,
        connectionId: "conn_1",
        cutoverId: "swco_b5_test",
        confirmOldSenderStopped: true,
        now: NOW,
        fetchImpl: baseFetch(false),
      });
      expect(rNext.reconciled).toBe(false);
      expect(rNext.conflictCount).toBe(1);
      expect(rNext.retiredCount).toBe(0);
      expect(rNext.results[0].reason).toBe("local_record_changed_after_freeze");
    }

    // No extra final POST was sent after conflict detection!
    expect(finalPostCount).toBe(1);

    // Local pendingAttention round 2 is 100% preserved!
    const liveAfter = JSON.parse(await fs.readFile(path.join(dir, WAKE_WATCHES_FILENAME), "utf8"));
    expect(liveAfter.watches.tsk_b5.status).toBe("pending_delivery");
    expect(liveAfter.watches.tsk_b5.pendingAttention.episode).toBe(2);

    // Frozen evidence still holds the original coreDigest_v1!
    const frozenAfter = JSON.parse(
      await fs.readFile(path.join(dir, MIGRATION_STATE_DIRNAME, "swco_b5_test.json"), "utf8"),
    );
    expect(frozenAfter.entries[0].coreDigest).toBe(frozenDigestV1);
  });

  it("replays exact frozen final after lost confirmation when record is unchanged, retires cleanly, and rollback cannot revive it", async () => {
    const dir = await makeTempDir();
    await writeWatches(dir, {
      tsk_ok: makeLegacyRecord({ taskId: "tsk_ok", status: "watching" }),
      tsk_pending: makeLegacyRecord({ taskId: "tsk_pending", status: "watching", createdAt: "2026-12-28T11:00:00.000Z" }),
    });

    const sentPayloads = [];
    let dropFirst = true;
    const fetchImpl = async (url, init) => {
      const p = new URL(url).pathname;
      if (p === "/health") return json(200, { ok: true, siteId: SITE_ID, capabilities: { sessionWatchHandoff: 1 } });
      if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_1", permissions: ["session_watches:write"], expiresAt: null });
      if (p === "/api/agent/v1/session-watch-handoff/migrations") {
        const body = JSON.parse(String(init.body));
        sentPayloads.push(body);
        if (dropFirst && body.record.taskId === "tsk_ok") {
          dropFirst = false;
          throw new TypeError("network drop");
        }
        const recordKey = computeRecordKey({
          siteId: SITE_ID,
          serverId: SERVER_ID,
          paseoAgentId: body.record.paseoAgentId,
          taskId: body.record.taskId,
          canonicalBusinessBaseUrl: SITE_URL,
          legacyCreatedAt: body.record.legacyCreatedAt,
        });
        if (body.record.taskId === "tsk_pending") {
          return json(200, {
            handoffId: body.handoffId,
            result: "pending",
            reason: "delivery_unverified",
            recordKey,
            taskId: body.record.taskId,
          });
        }
        return json(200, {
          handoffId: body.handoffId,
          result: "accepted",
          reason: "migrated",
          recordKey,
          taskId: body.record.taskId,
        });
      }
      return json(404, {});
    };

    const r1 = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: SITE_URL,
      token: TOKEN,
      serverId: SERVER_ID,
      connectionId: "conn_1",
      cutoverId: "swco_replay_1",
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl,
    });
    expect(r1.unknownCount).toBe(1);
    expect(r1.pendingUnverifiedCount).toBe(1);
    expect(r1.retiredCount).toBe(0);

    // Retry same cutoverId: tsk_ok replays identical handoffId/projection -> accepted & retired; tsk_pending stays preserved!
    const r2 = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: SITE_URL,
      token: TOKEN,
      serverId: SERVER_ID,
      connectionId: "conn_1",
      cutoverId: "swco_replay_1",
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl,
    });
    expect(r2.retiredCount).toBe(1);
    expect(r2.pendingUnverifiedCount).toBe(1);
    expect(r2.reconciled).toBe(false);

    // Replay sent identical handoffId and record payload for tsk_ok!
    const okPosts = sentPayloads.filter((p) => p.record.taskId === "tsk_ok");
    expect(okPosts).toHaveLength(2);
    expect(okPosts[0]).toEqual(okPosts[1]);

    // Retired record in wake-watches.json is terminal (`woken`, pendingAttention=null) so rollback to old plugin will NOT revive it!
    const disk = JSON.parse(await fs.readFile(path.join(dir, WAKE_WATCHES_FILENAME), "utf8"));
    expect(disk.watches.tsk_ok.status).toBe("woken");
    expect(disk.watches.tsk_ok.pendingAttention).toBeNull();
    expect(disk.watches.tsk_ok.message).toBe("");
    // Unverified record remains intact!
    expect(disk.watches.tsk_pending.status).toBe("watching");
  });

  it("B6: local write failure preserves original, redacts raw paths, and retries local retirement WITHOUT re-POSTing to Folio", async () => {
    const dir = await makeTempDir();
    await writeWatches(dir, {
      tsk_werr: makeLegacyRecord({ taskId: "tsk_werr", status: "watching" }),
    });

    let migrationPosts = 0;
    const fetchImpl = async (url, init) => {
      const p = new URL(url).pathname;
      if (p === "/health") return json(200, { ok: true, siteId: SITE_ID, capabilities: { sessionWatchHandoff: 1 } });
      if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_1", permissions: ["session_watches:write"], expiresAt: null });
      if (p === "/api/agent/v1/session-watch-handoff/migrations") {
        migrationPosts += 1;
        const body = JSON.parse(String(init.body));
        const recordKey = computeRecordKey({
          siteId: SITE_ID,
          serverId: SERVER_ID,
          paseoAgentId: body.record.paseoAgentId,
          taskId: body.record.taskId,
          canonicalBusinessBaseUrl: SITE_URL,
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

    let failWatchesWrite = true;
    const flakyWrite = async (baseDir, targetPath, payload) => {
      if (failWatchesWrite && targetPath.endsWith(WAKE_WATCHES_FILENAME)) {
        const err = new Error(`ENOTDIR: not a directory, open '/Users/secret_home/${dir}/wake-watches.json'`);
        err.code = "ENOTDIR";
        throw err;
      }
      return atomicWriteProtectedJson(baseDir, targetPath, payload);
    };

    const r1 = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: SITE_URL,
      token: TOKEN,
      serverId: SERVER_ID,
      connectionId: "conn_1",
      cutoverId: "swco_b6_write_err",
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl,
      atomicWriteImpl: flakyWrite,
    });
    expect(migrationPosts).toBe(1);
    expect(r1.writeErrorCount).toBe(1);
    expect(r1.retiredCount).toBe(0);
    expect(r1.reconciled).toBe(false);
    expect(r1.results[0].reason).toBe("not_a_directory");
    // Must NEVER leak raw filesystem paths, private dir names, tokens, or old messages!
    const serializedR1 = JSON.stringify(r1);
    expect(serializedR1).not.toContain("secret_home");
    expect(serializedR1).not.toContain(dir);
    expect(serializedR1).not.toContain(TOKEN);
    expect(serializedR1).not.toContain("敏感");

    // Disk wake-watches.json still has original untouched record.
    const diskMid = JSON.parse(await fs.readFile(path.join(dir, WAKE_WATCHES_FILENAME), "utf8"));
    expect(diskMid.watches.tsk_werr.status).toBe("watching");

    // Now disk recovers: rerun same cutoverId -> retires locally WITHOUT sending any new POST to Folio!
    failWatchesWrite = false;
    const r2 = await runLegacyWatchesFinal({
      dataDir: dir,
      siteUrl: SITE_URL,
      token: "", // Not even required when all remaining items are already confirmed_awaiting_retire!
      serverId: SERVER_ID,
      connectionId: "conn_1",
      cutoverId: "swco_b6_write_err",
      confirmOldSenderStopped: true,
      now: NOW,
      fetchImpl,
      atomicWriteImpl: flakyWrite,
    });
    expect(migrationPosts).toBe(1); // ZERO re-POST!
    expect(r2.reconciled).toBe(true);
    expect(r2.retiredCount).toBe(1);
    const diskEnd = JSON.parse(await fs.readFile(path.join(dir, WAKE_WATCHES_FILENAME), "utf8"));
    expect(diskEnd.watches.tsk_werr.status).toBe("woken");
  });

  it("refuses corrupt JSON and symlinked wake-watches.json without overwriting or leaking paths", async () => {
    const dir = await makeTempDir();
    const filePath = path.join(dir, WAKE_WATCHES_FILENAME);
    await fs.writeFile(filePath, "{corrupt json!!!", "utf8");

    await expect(inspectLegacyWatches({ dataDir: dir, now: NOW })).rejects.toMatchObject({
      code: "corrupt_json",
    });
    // Corrupt file must remain untouched!
    expect(await fs.readFile(filePath, "utf8")).toBe("{corrupt json!!!");

    // Symlink interception
    const outside = path.join(await makeTempDir(), "outside.json");
    await fs.writeFile(outside, JSON.stringify({ version: 1, watches: {} }), "utf8");
    await fs.rm(filePath);
    await fs.symlink(outside, filePath);
    await expect(inspectLegacyWatches({ dataDir: dir, now: NOW })).rejects.toMatchObject({
      code: "symlink_blocked",
    });
  });
});
