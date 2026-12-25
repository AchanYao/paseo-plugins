import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WAKE_MESSAGE_MAX_CHARS,
  buildHumanAttentionKey,
  classifyFolioTaskHumanAttention,
  formatHumanWakeMessage,
  humanWakeMessageId,
} from "../shared/wake.js";
import { parseWakeInbox } from "../server/wake-api.js";
import { createWakeService, type PaseoWakeApiLike } from "../server/wake-service.js";
import { createWakeStore } from "../server/wake-store.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "folio-wake-human-"));
  tempDirs.push(dir);
  return dir;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeFakePaseo(
  agents: Record<string, { archivedAt?: string | null; background?: boolean; labels?: Record<string, string> }>,
): {
  paseo: PaseoWakeApiLike;
  sends: Array<{ agentId: string; text: string; options: { activeTurnBehavior?: string; messageId?: string } }>;
} {
  const sends: Array<{ agentId: string; text: string; options: { activeTurnBehavior?: string; messageId?: string } }> = [];
  const paseo: PaseoWakeApiLike = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          const item = agents[id];
          if (!item) return null;
          return {
            agent: {
              id,
              archivedAt: item.archivedAt ?? null,
              background: item.background ?? false,
              labels: item.labels ?? {},
            },
          };
        },
        send: async (text, options) => {
          sends.push({ agentId: id, text, options: options ?? {} });
        },
      }),
    },
  };
  return { paseo, sends };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("human attention classification and formatting", () => {
  it("classifies waiting_human, awaiting_review, needs_check, awaiting_delivery, and permission", () => {
    expect(classifyFolioTaskHumanAttention({ status: "awaiting_review", workflowState: "waiting_human" })).toBe(
      "waiting_human",
    );
    expect(classifyFolioTaskHumanAttention({ status: "in_progress", workflowState: "awaiting_review" })).toBe(
      "awaiting_review",
    );
    expect(classifyFolioTaskHumanAttention({ status: "in_progress", workflowState: "needs_check" })).toBe(
      "needs_check",
    );
    expect(classifyFolioTaskHumanAttention({ status: "in_progress", workflowState: "awaiting_delivery" })).toBe(
      "awaiting_delivery",
    );
    expect(classifyFolioTaskHumanAttention({ status: "awaiting_review", workflowState: "running" })).toBe(
      "awaiting_review",
    );
    expect(
      classifyFolioTaskHumanAttention(
        { status: "in_progress", workflowState: "running" },
        { reason: "needs_check" },
      ),
    ).toBe("needs_check");
    expect(
      classifyFolioTaskHumanAttention(
        { status: "in_progress", workflowState: "running" },
        { reason: "permission" },
      ),
    ).toBe("permission");
  });

  it("lets terminal states and terminal inbox reasons win over human attention", () => {
    expect(
      classifyFolioTaskHumanAttention(
        { status: "done", workflowState: "completed" },
        { reason: "awaiting_review" },
      ),
    ).toBeNull();
    expect(
      classifyFolioTaskHumanAttention(
        { status: "blocked", workflowState: "failed" },
        { reason: "workflow_failed" },
      ),
    ).toBeNull();
    expect(
      classifyFolioTaskHumanAttention(
        { status: "in_progress", workflowState: "running" },
        { reason: "workflow_failed" },
      ),
    ).toBeNull();
    expect(
      classifyFolioTaskHumanAttention(
        { status: "in_progress", workflowState: "running" },
        { reason: "blocked" },
      ),
    ).toBeNull();
    expect(classifyFolioTaskHumanAttention({ status: "in_progress", workflowState: "running" })).toBeNull();
  });

  it("formats a readable message with task link, stage, reason, summary, guard notice, and max length cap", () => {
    const msg = formatHumanWakeMessage({
      kind: "awaiting_review",
      reason: "awaiting_review",
      taskId: "tsk_human1",
      title: "方案拍板",
      projectName: "paseo-plugin",
      stageName: "立项与需求定稿",
      status: "awaiting_review",
      workflowState: "waiting_human",
      summary: "请确认方案 A 或 B。",
      siteUrl: "https://folio.example",
    });
    expect(msg).toContain("[Folio 任务等待人工] 方案拍板 (tsk_human1)");
    expect(msg).toContain("项目：paseo-plugin");
    expect(msg).toContain("当前阶段：立项与需求定稿");
    expect(msg).toContain("关注原因：等待审查/拍板");
    expect(msg).toContain("摘要：请确认方案 A 或 B。");
    expect(msg).toContain("任务链接：https://folio.example/tasks/tsk_human1");
    expect(msg).toContain("切勿替用户审批、拍板或越权推进");

    const longMsg = formatHumanWakeMessage({
      kind: "needs_check",
      taskId: "tsk_long",
      title: "长摘要",
      summary: "摘".repeat(3000),
      siteUrl: "javascript:alert(1)",
    });
    expect(longMsg.length).toBeLessThanOrEqual(WAKE_MESSAGE_MAX_CHARS);
    expect(longMsg).not.toContain("javascript:");
  });

  it("generates distinct deterministic messageIds per episode/key and parses inbox items", () => {
    const k1 = buildHumanAttentionKey({
      stageId: "stg_1",
      stageName: "立项",
      runId: "run_1",
      kind: "awaiting_review",
      reason: "awaiting_review",
    });
    const k2 = buildHumanAttentionKey({
      stageId: "stg_2",
      stageName: "验收",
      runId: "run_2",
      kind: "waiting_human",
      reason: "awaiting_review",
    });
    expect(humanWakeMessageId("tsk_1", "agt_1", 1, k1)).toBe(humanWakeMessageId("tsk_1", "agt_1", 1, k1));
    expect(humanWakeMessageId("tsk_1", "agt_1", 2, k1)).not.toBe(humanWakeMessageId("tsk_1", "agt_1", 1, k1));
    expect(humanWakeMessageId("tsk_1", "agt_1", 1, k2)).not.toBe(humanWakeMessageId("tsk_1", "agt_1", 1, k1));

    const parsed = parseWakeInbox({
      items: [
        {
          taskId: "tsk_1",
          reason: "needs_check",
          status: "in_progress",
          workflowState: "running",
          stageName: "核查阶段",
          stageKind: "agent",
          currentStageId: "stg_1",
          currentRunId: "run_1",
          detail: "请检查结果",
          briefSummary: "需要人工核查输出",
        },
      ],
    });
    expect(parsed).toEqual([
      {
        taskId: "tsk_1",
        reason: "needs_check",
        status: "in_progress",
        workflowState: "running",
        stageName: "核查阶段",
        stageKind: "agent",
        currentStageId: "stg_1",
        currentRunId: "run_1",
        detail: "请检查结果",
        briefSummary: "需要人工核查输出",
      },
    ]);
  });
});

describe("wake-service human attention lifecycle", () => {
  it("deduplicates repeated polls, re-wakes after leaving and re-entering, supports multiple stages, and preserves terminal wake", async () => {
    const dir = await makeTempDir();
    const store = createWakeStore({ dataDir: dir });
    const { paseo, sends } = makeFakePaseo({ "agt-free": {} });

    let state: {
      taskStatus: string;
      workflowState: string;
      stageId: string;
      stageName: string;
      runId: string;
      inbox: Array<Record<string, unknown>>;
      summary: string;
    } = {
      taskStatus: "in_progress",
      workflowState: "running",
      stageId: "stg_1",
      stageName: "立项",
      runId: "run_1",
      inbox: [],
      summary: "",
    };

    const fetchImpl = vi.fn(async (url: string) => {
      if (new URL(url).pathname === "/api/agent/v1/tasks") {
        return jsonResponse({
          tasks: [
            {
              id: "tsk_multi",
              title: "多轮人工节点测试",
              projectName: "paseo-plugin",
              status: state.taskStatus,
              workflowState: state.workflowState,
              currentStageId: state.stageId,
              currentStageName: state.stageName,
              currentRunId: state.runId,
              nextAction: state.summary,
            },
          ],
        });
      }
      if (url.endsWith("/api/agent/v1/inbox")) {
        return jsonResponse({ items: state.inbox });
      }
      if (url.endsWith("/api/agent/v1/tasks/tsk_multi")) {
        return jsonResponse({
          task: {
            id: "tsk_multi",
            title: "多轮人工节点测试",
            projectName: "paseo-plugin",
            status: state.taskStatus,
            workflowState: state.workflowState,
            currentStageId: state.stageId,
            currentRunId: state.runId,
            nextAction: state.summary,
          },
          stages: [{ id: state.stageId, name: state.stageName, position: 0, status: "active" }],
          runs: [
            {
              id: state.runId,
              taskStageId: state.stageId,
              attempt: 1,
              startedAt: "2026-12-24T01:00:00.000Z",
              deliverySummary: state.summary,
            },
          ],
          comments: [],
        });
      }
      return jsonResponse({ error: { message: "not found" } }, 404);
    });

    const service = createWakeService({
      store,
      resolveAccess: async () => ({
        ok: true,
        siteUrl: "https://folio.example",
        healthUrl: "https://folio.example",
        token: "tok",
      }),
      fetchImpl,
      pollIntervalMs: 60_000,
    });

    await service.registerWatch({
      taskId: "tsk_multi",
      title: "多轮人工节点测试",
      projectName: "paseo-plugin",
      sourceAgentId: "agt-free",
      siteUrl: "https://folio.example",
      healthUrl: "https://folio.example",
      paseo,
    });

    // Running -> no wake
    await service.pollOnce();
    expect(sends).toHaveLength(0);

    // Round 1: waiting_human via inbox
    state = {
      taskStatus: "awaiting_review",
      workflowState: "waiting_human",
      stageId: "stg_1",
      stageName: "立项与需求定稿",
      runId: "run_1",
      inbox: [
        {
          taskId: "tsk_multi",
          reason: "awaiting_review",
          status: "awaiting_review",
          workflowState: "waiting_human",
          stageName: "立项与需求定稿",
          stageKind: "agent",
          currentStageId: "stg_1",
          currentRunId: "run_1",
          briefSummary: "请拍板方案 A/B",
        },
      ],
      summary: "等待方案拍板",
    };
    await service.pollOnce();
    expect(sends).toHaveLength(1);
    expect(sends[0]!.text).toContain("[Folio 任务等待人工]");
    expect(sends[0]!.text).toContain("立项与需求定稿");
    expect(sends[0]!.text).toContain("请拍板方案 A/B");
    expect(sends[0]!.text).toContain("https://folio.example/tasks/tsk_multi");
    expect(sends[0]!.options.activeTurnBehavior).toBe("queue");
    expect(sends[0]!.options.messageId).toMatch(/^folio-wake-human:tsk_multi:agt-free:e1-/);

    // Watch must still be watching!
    let record = (await store.read()).tsk_multi!;
    expect(record.status).toBe("watching");

    // Repeated poll in same human node -> must NOT duplicate
    await service.pollOnce();
    expect(sends).toHaveLength(1);

    // Reload service from disk in same human node -> must NOT duplicate
    service.stop();
    const reloaded = createWakeService({
      store: createWakeStore({ dataDir: dir }),
      resolveAccess: async () => ({
        ok: true,
        siteUrl: "https://folio.example",
        healthUrl: "https://folio.example",
        token: "tok",
      }),
      fetchImpl,
      pollIntervalMs: 60_000,
    });
    reloaded.capturePaseo(paseo);
    await reloaded.pollOnce();
    expect(sends).toHaveLength(1);

    // Leave human node back to running -> clears activeAttentionKey
    state = {
      taskStatus: "in_progress",
      workflowState: "running",
      stageId: "stg_1",
      stageName: "立项与需求定稿",
      runId: "run_1",
      inbox: [],
      summary: "",
    };
    await reloaded.pollOnce();
    expect(sends).toHaveLength(1);
    record = (await store.read()).tsk_multi!;
    expect(record.activeAttentionKey).toBeNull();

    // Round 2: re-enter EVEN THE SAME stage/run/kind -> MUST trigger episode 2!
    state = {
      taskStatus: "awaiting_review",
      workflowState: "waiting_human",
      stageId: "stg_1",
      stageName: "立项与需求定稿",
      runId: "run_1",
      inbox: [
        {
          taskId: "tsk_multi",
          reason: "awaiting_review",
          status: "awaiting_review",
          workflowState: "waiting_human",
          stageName: "立项与需求定稿",
          stageKind: "agent",
          currentStageId: "stg_1",
          currentRunId: "run_1",
          briefSummary: "第二轮修订待确认",
        },
      ],
      summary: "等待二次确认",
    };
    await reloaded.pollOnce();
    expect(sends).toHaveLength(2);
    expect(sends[1]!.text).toContain("第二轮修订待确认");
    expect(sends[1]!.options.messageId).toMatch(/^folio-wake-human:tsk_multi:agt-free:e2-/);

    // Round 3: move directly to a different human node (needs_check in inbox while task looks running)
    state = {
      taskStatus: "in_progress",
      workflowState: "running",
      stageId: "stg_2",
      stageName: "验收核查",
      runId: "run_2",
      inbox: [
        {
          taskId: "tsk_multi",
          reason: "needs_check",
          status: "in_progress",
          workflowState: "running",
          stageName: "验收核查",
          stageKind: "agent",
          currentStageId: "stg_2",
          currentRunId: "run_2",
          detail: "检测到待核查项",
        },
      ],
      summary: "等待核查",
    };
    await reloaded.pollOnce();
    expect(sends).toHaveLength(3);
    expect(sends[2]!.text).toContain("验收核查");
    expect(sends[2]!.text).toContain("检测到待核查项");
    expect(sends[2]!.options.messageId).toMatch(/^folio-wake-human:tsk_multi:agt-free:e3-/);

    // Finally reach terminal done -> MUST wake once with terminal messageId and end watch
    state = {
      taskStatus: "done",
      workflowState: "completed",
      stageId: "stg_3",
      stageName: "归档",
      runId: "run_3",
      inbox: [],
      summary: "任务全部完成",
    };
    await reloaded.pollOnce();
    expect(sends).toHaveLength(4);
    expect(sends[3]!.options.messageId).toBe("folio-wake:tsk_multi:agt-free");
    expect(sends[3]!.text).toContain("[Folio 任务已完成]");

    record = (await store.read()).tsk_multi!;
    expect(record.status).toBe("woken");
    reloaded.stop();
  });

  it("degrades gracefully when inbox endpoint fails, loads legacy v1 watch records, and supports CLI fallback", async () => {
    const dir = await makeTempDir();
    // Write a legacy v1 watch record WITHOUT new human-attention fields
    await fs.writeFile(
      path.join(dir, "wake-watches.json"),
      JSON.stringify({
        version: 1,
        watches: {
          tsk_legacy: {
            taskId: "tsk_legacy",
            title: "旧记录任务",
            projectName: "paseo-plugin",
            sourceAgentId: "agt-cli",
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
          },
        },
      }),
      "utf8",
    );

    const store = createWakeStore({ dataDir: dir });
    const loaded = await store.read();
    expect(loaded.tsk_legacy?.activeAttentionKey).toBeNull();
    expect(loaded.tsk_legacy?.attentionEpisode).toBe(0);
    expect(loaded.tsk_legacy?.pendingAttention).toBeNull();

    const cliMessages: string[] = [];
    const service = createWakeService({
      store,
      resolveAccess: async () => ({
        ok: true,
        siteUrl: "https://folio.example",
        healthUrl: "https://folio.example",
        token: "tok",
      }),
      cliFallback: async ({ message }) => {
        cliMessages.push(message);
        return { status: "sent" };
      },
      fetchImpl: async (url: string) => {
        if (url.endsWith("/api/agent/v1/inbox")) {
          // Simulate older Folio / transient inbox failure
          return jsonResponse({ error: { message: "inbox unavailable" } }, 503);
        }
        if (new URL(url).pathname === "/api/agent/v1/tasks") {
          return jsonResponse({
            tasks: [
              {
                id: "tsk_legacy",
                title: "旧记录任务",
                projectName: "paseo-plugin",
                status: "awaiting_review",
                workflowState: "waiting_human",
                currentStageId: "stg_h",
                currentStageName: "人工确认",
                currentRunId: "run_h",
                nextAction: "请确认结果",
              },
            ],
          });
        }
        if (url.endsWith("/api/agent/v1/tasks/tsk_legacy")) {
          return jsonResponse({
            task: {
              id: "tsk_legacy",
              title: "旧记录任务",
              projectName: "paseo-plugin",
              status: "awaiting_review",
              workflowState: "waiting_human",
              currentStageId: "stg_h",
              currentRunId: "run_h",
              nextAction: "请确认结果",
            },
            stages: [{ id: "stg_h", name: "人工确认", position: 0, status: "active" }],
            runs: [],
            comments: [],
          });
        }
        return jsonResponse({}, 404);
      },
    });

    await service.pollOnce();
    expect(cliMessages).toHaveLength(1);
    expect(cliMessages[0]).toContain("[Folio 任务等待人工]");
    expect(cliMessages[0]).toContain("人工确认");
    expect((await store.read()).tsk_legacy?.status).toBe("watching");
    service.stop();
  });

  it("CASE_A: does not clear activeAttentionKey or duplicate-wake across inbox 200 -> 503 -> 200 jitter", async () => {
    const dir = await makeTempDir();
    const store = createWakeStore({ dataDir: dir });
    const { paseo, sends } = makeFakePaseo({ "agt-a": {} });

    let inboxStatus = 200;
    let reason: "needs_check" | "permission" = "needs_check";
    const fetchImpl = vi.fn(async (url: string) => {
      if (new URL(url).pathname === "/api/agent/v1/tasks") {
        return jsonResponse({
          tasks: [
            {
              id: "tsk_a",
              title: "收件箱抖动测试",
              projectName: "paseo-plugin",
              status: "in_progress",
              workflowState: "running",
              currentStageId: "stg_1",
              currentStageName: "核查",
              currentRunId: "run_1",
            },
          ],
        });
      }
      if (url.endsWith("/api/agent/v1/inbox")) {
        if (inboxStatus !== 200) return jsonResponse({ error: { message: "down" } }, inboxStatus);
        return jsonResponse({
          items: [
            {
              taskId: "tsk_a",
              reason,
              status: "in_progress",
              workflowState: "running",
              stageName: "核查",
              stageKind: "agent",
              currentStageId: "stg_1",
              currentRunId: "run_1",
              detail: reason === "permission" ? "等待权限批准" : "等待人工核查",
            },
          ],
        });
      }
      if (url.endsWith("/api/agent/v1/tasks/tsk_a")) {
        return jsonResponse({
          task: {
            id: "tsk_a",
            title: "收件箱抖动测试",
            projectName: "paseo-plugin",
            status: "in_progress",
            workflowState: "running",
            currentStageId: "stg_1",
            currentRunId: "run_1",
          },
          stages: [{ id: "stg_1", name: "核查", position: 0, status: "active" }],
          runs: [],
          comments: [],
        });
      }
      return jsonResponse({}, 404);
    });

    const service = createWakeService({
      store,
      resolveAccess: async () => ({
        ok: true,
        siteUrl: "https://folio.example",
        healthUrl: "https://folio.example",
        token: "tok",
      }),
      fetchImpl,
      pollIntervalMs: 60_000,
    });
    await service.registerWatch({
      taskId: "tsk_a",
      title: "收件箱抖动测试",
      projectName: "paseo-plugin",
      sourceAgentId: "agt-a",
      siteUrl: "https://folio.example",
      healthUrl: "https://folio.example",
      paseo,
    });

    await service.pollOnce();
    expect(sends).toHaveLength(1);
    const savedKey = (await store.read()).tsk_a?.activeAttentionKey;
    expect(savedKey).toBe("stg_1|run_1|needs_check|needs_check");

    // Transient inbox outage must preserve activeAttentionKey
    inboxStatus = 503;
    await service.pollOnce();
    expect((await store.read()).tsk_a?.activeAttentionKey).toBe(savedKey);
    expect(sends).toHaveLength(1);

    // Inbox recovers on same stage/run/reason -> MUST NOT duplicate wake
    inboxStatus = 200;
    await service.pollOnce();
    expect(sends).toHaveLength(1);

    // Real semantic change on same stage/run (`needs_check` -> `permission`) SHOULD still notify
    reason = "permission";
    await service.pollOnce();
    expect(sends).toHaveLength(2);
    expect(sends[1]!.text).toContain("权限阻塞");
    service.stop();
  });

  it("CASE_B: deduplicates waiting_human fallback <-> inbox awaiting_review across inbox 503 -> 200 -> 503", async () => {
    const dir = await makeTempDir();
    const store = createWakeStore({ dataDir: dir });
    const { paseo, sends } = makeFakePaseo({ "agt-b": {} });

    let inboxStatus = 503;
    const fetchImpl = vi.fn(async (url: string) => {
      if (new URL(url).pathname === "/api/agent/v1/tasks") {
        return jsonResponse({
          tasks: [
            {
              id: "tsk_b",
              title: "降级恢复去重测试",
              projectName: "paseo-plugin",
              status: "awaiting_review",
              workflowState: "waiting_human",
              currentStageId: "stg_1",
              currentStageName: "人工验收",
              currentRunId: "run_1",
            },
          ],
        });
      }
      if (url.endsWith("/api/agent/v1/inbox")) {
        if (inboxStatus !== 200) return jsonResponse({ error: { message: "down" } }, inboxStatus);
        return jsonResponse({
          items: [
            {
              taskId: "tsk_b",
              reason: "awaiting_review",
              status: "awaiting_review",
              workflowState: "waiting_human",
              stageName: "人工验收",
              stageKind: "human_only",
              currentStageId: "stg_1",
              currentRunId: "run_1",
              briefSummary: "请审批",
            },
          ],
        });
      }
      if (url.endsWith("/api/agent/v1/tasks/tsk_b")) {
        return jsonResponse({
          task: {
            id: "tsk_b",
            title: "降级恢复去重测试",
            projectName: "paseo-plugin",
            status: "awaiting_review",
            workflowState: "waiting_human",
            currentStageId: "stg_1",
            currentRunId: "run_1",
          },
          stages: [{ id: "stg_1", name: "人工验收", position: 0, status: "active" }],
          runs: [],
          comments: [],
        });
      }
      return jsonResponse({}, 404);
    });

    const service = createWakeService({
      store,
      resolveAccess: async () => ({
        ok: true,
        siteUrl: "https://folio.example",
        healthUrl: "https://folio.example",
        token: "tok",
      }),
      fetchImpl,
      pollIntervalMs: 60_000,
    });
    await service.registerWatch({
      taskId: "tsk_b",
      title: "降级恢复去重测试",
      projectName: "paseo-plugin",
      sourceAgentId: "agt-b",
      siteUrl: "https://folio.example",
      healthUrl: "https://folio.example",
      paseo,
    });

    // Poll 1: inbox down -> sends fallback waiting_human wake
    await service.pollOnce();
    expect(sends).toHaveLength(1);

    // Poll 2: inbox recovers with awaiting_review on same stg_1/run_1 -> MUST NOT duplicate
    inboxStatus = 200;
    await service.pollOnce();
    expect(sends).toHaveLength(1);

    // Poll 3: inbox fails again -> MUST NOT duplicate
    inboxStatus = 503;
    await service.pollOnce();
    expect(sends).toHaveLength(1);
    service.stop();
  });

  it("CASE_C: uses canonical detail stage/run key when list omits stage/run so adjacent human stages both wake", async () => {
    const dir = await makeTempDir();
    const store = createWakeStore({ dataDir: dir });
    const { paseo, sends } = makeFakePaseo({ "agt-c": {} });

    let stageId = "stg_1";
    let stageName = "阶段一";
    let runId = "run_1";

    const fetchImpl = vi.fn(async (url: string) => {
      if (new URL(url).pathname === "/api/agent/v1/tasks") {
        // Deliberately omit currentStageId / currentStageName / currentRunId
        return jsonResponse({
          tasks: [
            {
              id: "tsk_c",
              title: "列表缺字段测试",
              projectName: "paseo-plugin",
              status: "awaiting_review",
              workflowState: "waiting_human",
            },
          ],
        });
      }
      if (url.endsWith("/api/agent/v1/inbox")) {
        return jsonResponse({ items: [] });
      }
      if (url.endsWith("/api/agent/v1/tasks/tsk_c")) {
        return jsonResponse({
          task: {
            id: "tsk_c",
            title: "列表缺字段测试",
            projectName: "paseo-plugin",
            status: "awaiting_review",
            workflowState: "waiting_human",
            currentStageId: stageId,
            currentRunId: runId,
          },
          stages: [{ id: stageId, name: stageName, position: 0, status: "active" }],
          runs: [],
          comments: [],
        });
      }
      return jsonResponse({}, 404);
    });

    const service = createWakeService({
      store,
      resolveAccess: async () => ({
        ok: true,
        siteUrl: "https://folio.example",
        healthUrl: "https://folio.example",
        token: "tok",
      }),
      fetchImpl,
      pollIntervalMs: 60_000,
    });
    await service.registerWatch({
      taskId: "tsk_c",
      title: "列表缺字段测试",
      projectName: "paseo-plugin",
      sourceAgentId: "agt-c",
      siteUrl: "https://folio.example",
      healthUrl: "https://folio.example",
      paseo,
    });

    await service.pollOnce();
    expect(sends).toHaveLength(1);
    expect((await store.read()).tsk_c?.activeAttentionKey).toBe("stg_1|run_1|waiting_human|waiting_human");

    // Repeated poll in stg_1/run_1 -> no duplicate
    await service.pollOnce();
    expect(sends).toHaveLength(1);

    // Direct switch to stg_2/run_2 without passing through running -> MUST wake again!
    stageId = "stg_2";
    stageName = "阶段二";
    runId = "run_2";
    await service.pollOnce();
    expect(sends).toHaveLength(2);
    expect(sends[1]!.text).toContain("阶段二");
    expect((await store.read()).tsk_c?.activeAttentionKey).toBe("stg_2|run_2|waiting_human|waiting_human");
    service.stop();
  });

  it("drops pendingAttention after max retry attempts without killing terminal wake, and skips archived/missing agents", async () => {
    const dir = await makeTempDir();
    const store = createWakeStore({ dataDir: dir });
    let currentNow = new Date("2026-12-24T00:00:00.000Z");
    let failSend = true;
    let phase: "human" | "done" = "human";

    const sends: string[] = [];
    const paseo: PaseoWakeApiLike = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => {
            if (id === "agt-arch") return { agent: { id, archivedAt: "2026-12-24T00:00:00.000Z", background: false, labels: {} } };
            if (id === "agt-miss") return null;
            return { agent: { id, archivedAt: null, background: false, labels: {} } };
          },
          send: async (text) => {
            if (failSend) throw new Error("transient send failure");
            sends.push(text);
          },
        }),
      },
    };

    const service = createWakeService({
      store,
      now: () => currentNow,
      resolveAccess: async () => ({
        ok: true,
        siteUrl: "https://folio.example",
        healthUrl: "https://folio.example",
        token: "tok",
      }),
      fetchImpl: async (url: string) => {
        if (url.endsWith("/api/agent/v1/inbox")) return jsonResponse({ items: [] });
        if (new URL(url).pathname === "/api/agent/v1/tasks") {
          return jsonResponse({
            tasks: [
              {
                id: "tsk_retry",
                title: "重试耗尽测试",
                projectName: "p",
                status: phase === "done" ? "done" : "awaiting_review",
                workflowState: phase === "done" ? "completed" : "waiting_human",
                currentStageId: "stg_1",
                currentRunId: "run_1",
              },
            ],
          });
        }
        return jsonResponse({
          task: {
            id: "tsk_retry",
            title: "重试耗尽测试",
            projectName: "p",
            status: phase === "done" ? "done" : "awaiting_review",
            workflowState: phase === "done" ? "completed" : "waiting_human",
            currentStageId: "stg_1",
            currentRunId: "run_1",
          },
          stages: [{ id: "stg_1", name: "审批", position: 0, status: "active" }],
          runs: [],
          comments: [],
        });
      },
      pollIntervalMs: 60_000,
    });

    await service.registerWatch({
      taskId: "tsk_retry",
      title: "重试耗尽测试",
      projectName: "p",
      sourceAgentId: "agt-ok",
      siteUrl: "https://folio.example",
      healthUrl: "https://folio.example",
      paseo,
    });

    for (let i = 0; i < 12; i += 1) {
      currentNow = new Date(currentNow.getTime() + 180_000);
      await service.pollOnce();
    }
    const mid = (await store.read()).tsk_retry!;
    expect(mid.status).toBe("watching");
    expect(mid.pendingAttention).toBeNull();
    expect(sends).toHaveLength(0);

    // Terminal wake still fires once sending recovers
    failSend = false;
    phase = "done";
    currentNow = new Date(currentNow.getTime() + 180_000);
    await service.pollOnce();
    expect(sends).toHaveLength(1);
    expect(sends[0]).toContain("[Folio 任务已完成]");
    expect((await store.read()).tsk_retry?.status).toBe("woken");

    // Seed pendingAttention for archived and missing source agents
    await store.update((map) => {
      const base = {
        projectName: "p",
        hostId: "",
        workspaceId: "",
        siteOrigin: "https://folio.example",
        siteUrl: "https://folio.example",
        status: "watching" as const,
        createdAt: currentNow.toISOString(),
        updatedAt: currentNow.toISOString(),
        expiresAt: new Date(currentNow.getTime() + 86_400_000).toISOString(),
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
        activeAttentionKey: "stg_1|run_1|waiting_human|waiting_human",
        lastNotifiedAttentionKey: null,
        attentionEpisode: 1,
        pendingAttention: {
          key: "stg_1|run_1|waiting_human|waiting_human",
          episode: 1,
          kind: "waiting_human" as const,
          reason: "waiting_human",
          stageName: "审批",
          message: "hi",
          attempts: 0,
          nextAttemptAt: null,
          lastError: "",
        },
      };
      map.tsk_arch_h = { ...base, taskId: "tsk_arch_h", title: "已归档", sourceAgentId: "agt-arch" };
      map.tsk_miss_h = { ...base, taskId: "tsk_miss_h", title: "已缺失", sourceAgentId: "agt-miss" };
      return { changed: true, result: undefined };
    });

    await service.flushPending({ bypassBackoff: true });
    const after = await store.read();
    expect(after.tsk_arch_h?.status).toBe("skipped_archived");
    expect(after.tsk_arch_h?.pendingAttention).toBeNull();
    expect(after.tsk_miss_h?.status).toBe("skipped_missing");
    expect(after.tsk_miss_h?.pendingAttention).toBeNull();
    service.stop();
  });
});
