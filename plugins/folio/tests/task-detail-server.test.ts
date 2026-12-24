import { describe, expect, it } from "vitest";
import { parseTaskBoard } from "../server/tasks.js";
import { parseFolioTaskDetail, type LocalAgentSnapshot } from "../server/task-agents.js";
import { folioTaskWorkbenchRpc } from "../shared/task-detail.js";
import {
  buildTaskDetailViewModel,
  extractDescriptionSummary,
  loadFolioTaskDetail,
} from "../server/task-detail.js";

const NOW = () => new Date("2026-12-24T10:00:00.000Z");
const TOKEN = "folio-secret-detail-token";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function localSnap(overrides: Partial<LocalAgentSnapshot> & Pick<LocalAgentSnapshot, "id">): LocalAgentSnapshot {
  return {
    provider: "antigravity/gemini-4-neon",
    model: "gemini-4-neon",
    title: overrides.id,
    status: "idle",
    workspaceId: "wks-1",
    labels: { "folio.task_id": "tsk_1" },
    requiresAttention: false,
    attentionReason: null,
    backgroundWorkCount: 0,
    archivedAt: null,
    lastActivityAt: "2026-12-24T09:30:00.000Z",
    ...overrides,
  };
}

describe("extractDescriptionSummary", () => {
  it("strips the Paseo 来源会话 block and markdown headings", () => {
    const raw = [
      "## 目标",
      "- 重构 **Folio** 主页面为 `双栏` 工作台。",
      "",
      "Paseo 来源会话",
      "AgentId：agt-source-1",
      "工作区：paseo-plugins",
      "",
      "补充说明。",
    ].join("\n");
    expect(extractDescriptionSummary(raw)).toBe("目标 重构 Folio 主页面为 双栏 工作台。 补充说明。");
  });

  it("truncates long summaries with an ellipsis", () => {
    const long = "甲".repeat(300);
    const summary = extractDescriptionSummary(long, 60);
    expect(summary.length).toBeLessThanOrEqual(60);
    expect(summary.endsWith("…")).toBe(true);
  });
});

describe("buildTaskDetailViewModel", () => {
  it("preserves multiple runs per stage and repeated agents across stages", () => {
    const parsed = parseFolioTaskDetail({
      task: {
        id: "tsk_1",
        projectId: "prj_1",
        projectName: "paseo-plugin",
        title: "双栏重构",
        status: "in_progress",
        workflowState: "running",
        priority: "high",
        currentStageId: "stg_2",
        nextAction: "继续实现",
        description: "重构主页面\n\nPaseo 来源会话\nAgentId：agt-src",
        updatedAt: "2026-12-24T09:38:00.000Z",
      },
      stages: [
        { id: "stg_2", name: "实现与自测", position: 2, status: "active", kind: "agent" },
        { id: "stg_0", name: "任务分发", position: 0, status: "delivered", kind: "agent" },
        { id: "stg_1", name: "立项与定稿", position: 1, status: "delivered", kind: "agent", roleName: "架构师" },
        { id: "stg_3", name: "独立审查", position: 3, status: "pending", kind: "agent" },
        { id: "stg_4", name: "推送仓库", position: 4, status: "pending", kind: "agent" },
      ],
      archivedStages: [
        { id: "stg_empty_old", name: "空旧阶段", position: 0, status: "delivered", kind: "agent" },
        { id: "stg_old_with_run", name: "旧设计阶段", position: 1, status: "delivered", kind: "agent" },
      ],
      runs: [
        {
          id: "run_win",
          taskStageId: "stg_0",
          attempt: 1,
          kind: "agent",
          status: "delivered",
          connectionId: "con_win",
          paseoAgentId: "agt-win",
          paseoAgentTitle: "分发会话",
          provider: "dsh/deepseek",
          startedAt: "2026-12-24T08:00:00.000Z",
          finishedAt: "2026-12-24T08:02:00.000Z",
        },
        {
          id: "run_r1",
          taskStageId: "stg_1",
          attempt: 1,
          kind: "agent",
          status: "rejected",
          connectionId: "con_mac",
          paseoAgentId: "agt-shared",
          paseoAgentTitle: "立项第1轮",
          provider: "claude/4.6",
          startedAt: "2026-12-24T08:10:00.000Z",
          finishedAt: "2026-12-24T08:20:00.000Z",
        },
        {
          id: "run_r2",
          taskStageId: "stg_1",
          attempt: 2,
          kind: "agent",
          status: "delivered",
          connectionId: "con_mac",
          paseoAgentId: "agt-shared",
          paseoAgentTitle: "立项第2轮",
          provider: "claude/4.6",
          startedAt: "2026-12-24T08:25:00.000Z",
          finishedAt: "2026-12-24T08:35:00.000Z",
        },
        {
          id: "run_impl",
          taskStageId: "stg_2",
          attempt: 1,
          kind: "agent",
          status: "running",
          connectionId: "con_mac",
          paseoAgentId: "agt-shared",
          paseoAgentTitle: "实现会话",
          provider: "antigravity/gemini-helium",
          startedAt: "2026-12-24T09:00:00.000Z",
        },
        {
          id: "run_delay",
          taskStageId: "stg_2",
          attempt: 2,
          kind: "delay",
          status: "waiting_timer",
          paseoAgentId: null,
          startedAt: "2026-12-24T09:10:00.000Z",
        },
        {
          id: "run_old",
          taskStageId: "stg_old_with_run",
          attempt: 1,
          kind: "agent",
          status: "delivered",
          connectionId: "con_mac",
          paseoAgentId: "agt-missing-local",
          paseoAgentTitle: "旧会话",
          provider: "claude/4.6",
          startedAt: "2026-12-24T07:00:00.000Z",
        },
      ],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const vm = buildTaskDetailViewModel({
      taskId: "tsk_1",
      hostLabel: "Mac 本机",
      folioUrl: "http://127.0.0.1:47321",
      folioState: "ready",
      folioMessage: "",
      localAgents: [
        localSnap({ id: "agt-shared", status: "running", title: "共享会话" }),
        localSnap({ id: "agt-related", status: "idle", title: "额外关联会话" }),
      ],
      extraLocalSnapshots: new Map([
        ["agt-src", localSnap({ id: "agt-src", status: "idle", title: "原始讨论", labels: {} })],
      ]),
      folioDetail: parsed.detail,
    });

    expect(vm.task?.currentStageId).toBe("stg_2");
    expect(vm.task?.currentStageName).toBe("实现与自测");
    expect(vm.task?.descriptionSummary).toBe("重构主页面");
    // Empty archived stage omitted, archived stage with run kept at the end.
    expect(vm.stages.map((s) => s.id)).toEqual(["stg_0", "stg_1", "stg_2", "stg_3", "stg_4", "stg_old_with_run"]);
    // Repeated agent runs are NOT collapsed.
    expect(vm.stages[1]?.runs.map((r) => r.runId)).toEqual(["run_r1", "run_r2"]);
    // Non-agent delay run is preserved with agent: null.
    expect(vm.stages[2]?.runs.map((r) => r.runId)).toEqual(["run_impl", "run_delay"]);
    expect(vm.stages[2]?.runs[1]?.agent).toBeNull();
    // Remote vs unavailable classification matches localConnectionIds.
    expect(vm.stages[0]?.runs[0]?.agent?.availability).toBe("remote");
    expect(vm.stages[5]?.runs[0]?.agent?.availability).toBe("unavailable");
    // Source & related local sessions placed separately.
    expect(vm.sourceAgent?.agentId).toBe("agt-src");
    expect(vm.sourceAgent?.availability).toBe("local");
    expect(vm.relatedAgents.map((a) => a.agentId)).toEqual(["agt-related"]);
    // Counts deduplicate unique agents (agt-win, agt-shared, agt-missing-local, agt-src, agt-related = 5).
    expect(vm.counts.stagesTotal).toBe(5);
    expect(vm.counts.sessionsTotal).toBe(5);
    expect(vm.counts.local).toBe(3);
    expect(vm.counts.remote).toBe(1);
    expect(vm.counts.running).toBe(1);
  });

  it("keeps local matched agents when degraded without Folio detail", () => {
    const vm = buildTaskDetailViewModel({
      taskId: "tsk_1",
      hostLabel: "Mac 本机",
      folioUrl: "http://127.0.0.1:47321",
      folioState: "degraded",
      folioMessage: "连不上 Folio 任务详情接口。",
      localAgents: [localSnap({ id: "agt-local-1", status: "running", title: "本机会话" })],
      folioDetail: null,
    });
    expect(vm.folioState).toBe("degraded");
    expect(vm.task).toBeNull();
    expect(vm.stages).toEqual([]);
    expect(vm.relatedAgents.map((a) => a.agentId)).toEqual(["agt-local-1"]);
    expect(vm.counts.local).toBe(1);
    expect(vm.counts.running).toBe(1);
  });
});

describe("loadFolioTaskDetail", () => {
  it("fuses Folio task detail with local snapshots and never exposes the bearer token", async () => {
    const result = await loadFolioTaskDetail({
      taskId: "tsk_1",
      savedUrl: "http://127.0.0.1:47321",
      savedHealthUrl: "",
      savedToken: TOKEN,
      env: {},
      now: NOW,
      readFile: () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })),
      home: "/tmp/folio-detail-test-home",
      fetchImpl: async (url) => {
        if (url.endsWith("/health")) return json(200, { ok: true, demo: false, sdk: "0.22.0" });
        if (url.endsWith("/api/agent/v1/tasks/tsk_1")) {
          return json(200, {
            task: { id: "tsk_1", title: "测试任务", projectName: "demo", status: "in_progress", workflowState: "running" },
            stages: [{ id: "stg_0", name: "实现", position: 0, status: "active", kind: "agent" }],
            archivedStages: [],
            runs: [
              {
                id: "run_1",
                taskStageId: "stg_0",
                attempt: 1,
                kind: "agent",
                status: "running",
                connectionId: "con_1",
                paseoAgentId: "agt-1",
              },
            ],
          });
        }
        return json(404, { error: { code: "not_found" } });
      },
      paseo: {
        hosts: { list: async () => ({ self: { serverId: "srv_mac", label: "Mac" } }) },
        agents: {
          list: async () => ({
            entries: [{ agent: localSnap({ id: "agt-1", status: "running", title: "实现会话" }) }],
            pageInfo: { hasMore: false, nextCursor: null },
          }),
        },
      },
    });
    expect(result.folioState).toBe("ready");
    expect(result.task?.title).toBe("测试任务");
    expect(result.stages[0]?.runs[0]?.agent?.availability).toBe("local");
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });

  it("degrades gracefully with Chinese error when token is missing or rejected (401/403)", async () => {
    const missingToken = await loadFolioTaskDetail({
      taskId: "tsk_1",
      savedUrl: "http://127.0.0.1:47321",
      savedHealthUrl: "",
      savedToken: "",
      env: {},
      now: NOW,
      readFile: () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })),
      home: "/tmp/folio-detail-test-home",
      fetchImpl: async () => json(200, { ok: true, demo: false, sdk: "0.22.0" }),
      paseo: {
        agents: {
          list: async () => ({
            entries: [{ agent: localSnap({ id: "agt-fallback" }) }],
            pageInfo: { hasMore: false, nextCursor: null },
          }),
        },
      },
    });
    expect(missingToken.folioState).toBe("degraded");
    expect(missingToken.relatedAgents.map((a) => a.agentId)).toEqual(["agt-fallback"]);

    const forbidden = await loadFolioTaskDetail({
      taskId: "tsk_1",
      savedUrl: "http://127.0.0.1:47321",
      savedHealthUrl: "",
      savedToken: TOKEN,
      env: {},
      now: NOW,
      readFile: () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })),
      home: "/tmp/folio-detail-test-home",
      fetchImpl: async (url) => {
        if (url.endsWith("/health")) return json(200, { ok: true, demo: false, sdk: "0.22.0" });
        return json(403, { error: { code: "admin_required" } });
      },
      paseo: {
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
      },
    });
    expect(forbidden.folioState).toBe("degraded");
    expect(forbidden.folioMessage).toContain("admin");
    expect(JSON.stringify(forbidden)).not.toContain(TOKEN);
  });

  it("handles orphan runs, extra local lookups cap, agents.list errors, 401, and timeouts", async () => {
    const orphanParsed = parseFolioTaskDetail({
      task: { id: "tsk_1", title: "孤儿运行" },
      stages: [],
      archivedStages: [],
      runs: [
        {
          id: "run_orphan",
          taskStageId: "stg_gone",
          attempt: 1,
          kind: "agent",
          status: "delivered",
          connectionId: "con_1",
          paseoAgentId: "agt-orphan",
        },
      ],
    });
    expect(orphanParsed.ok).toBe(true);
    if (orphanParsed.ok) {
      const vm = buildTaskDetailViewModel({
        taskId: "tsk_1",
        hostLabel: "Mac",
        folioUrl: "http://127.0.0.1:47321",
        folioState: "ready",
        folioMessage: "",
        localAgents: [],
        extraLocalSnapshots: new Map([["agt-orphan", localSnap({ id: "agt-orphan", title: "找回会话" })]]),
        folioDetail: orphanParsed.detail,
      });
      expect(vm.stages.map((s) => s.id)).toEqual(["__unlinked__"]);
      expect(vm.stages[0]?.runs[0]?.agent?.availability).toBe("local");
    }

    const refreshed: string[] = [];
    const manyRuns = Array.from({ length: 25 }, (_, idx) => ({
      id: `run_${idx}`,
      taskStageId: "stg_0",
      attempt: idx + 1,
      kind: "agent",
      status: "delivered",
      connectionId: "con_1",
      paseoAgentId: `agt-${idx}`,
    }));
    const capped = await loadFolioTaskDetail({
      taskId: "tsk_1",
      savedUrl: "http://127.0.0.1:47321",
      savedHealthUrl: "",
      savedToken: TOKEN,
      env: {},
      now: NOW,
      readFile: () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })),
      home: "/tmp/folio-detail-test-home",
      fetchImpl: async (url) => {
        if (url.endsWith("/health")) return json(200, { ok: true, demo: false, sdk: "0.22.0" });
        return json(200, {
          task: { id: "tsk_1", title: "大任务" },
          stages: [{ id: "stg_0", name: "实现", position: 0, status: "active" }],
          archivedStages: [],
          runs: manyRuns,
        });
      },
      paseo: {
        agents: {
          list: async () => {
            throw new Error("list failed");
          },
          ref: (id) => ({
            refresh: async () => {
              refreshed.push(id);
              return { agent: localSnap({ id }) };
            },
          }),
        },
      },
    });
    expect(refreshed).toHaveLength(20);
    expect(capped.counts.local).toBe(20);

    const unauthorized = await loadFolioTaskDetail({
      taskId: "tsk_1",
      savedUrl: "http://127.0.0.1:47321",
      savedHealthUrl: "",
      savedToken: TOKEN,
      env: {},
      now: NOW,
      readFile: () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })),
      home: "/tmp/folio-detail-test-home",
      fetchImpl: async (url) => {
        if (url.endsWith("/health")) return json(200, { ok: true, demo: false, sdk: "0.22.0" });
        return json(401, { error: { code: "unauthorized" } });
      },
      paseo: {
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
      },
    });
    expect(unauthorized.folioState).toBe("degraded");
    expect(unauthorized.folioMessage).toContain("令牌");

    const timedOut = await loadFolioTaskDetail({
      taskId: "tsk_1",
      savedUrl: "http://127.0.0.1:47321",
      savedHealthUrl: "",
      savedToken: TOKEN,
      env: {},
      now: NOW,
      taskTimeoutMs: 10,
      readFile: () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })),
      home: "/tmp/folio-detail-test-home",
      fetchImpl: async (url, init) => {
        if (url.endsWith("/health")) return json(200, { ok: true, demo: false, sdk: "0.22.0" });
        return await new Promise<Response>((_, reject) => {
          init.signal?.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      },
      paseo: {
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
      },
    });
    expect(timedOut.folioState).toBe("degraded");
    expect(timedOut.folioMessage).toContain("超时");
  });

  it("parses optional projectId/priority in parseTaskBoard and validates taskId in folioTaskWorkbenchRpc input", () => {
    const parsed = parseTaskBoard(
      {
        tasks: [
          {
            id: "tsk_1",
            title: "测试",
            projectId: " prj_1 ",
            projectName: "paseo-plugin",
            priority: " high ",
            status: "in_progress",
            workflowState: "running",
            nextAction: "继续",
            updatedAt: "2026-12-24T09:00:00.000Z",
          },
        ],
      },
      { items: [] },
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.items[0]?.projectId).toBe("prj_1");
      expect(parsed.items[0]?.priority).toBe("high");
    }

    expect(folioTaskWorkbenchRpc.input.safeParse({ taskId: "tsk_abc-1" }).success).toBe(true);
    expect(folioTaskWorkbenchRpc.input.safeParse({ taskId: "   " }).success).toBe(false);
    expect(folioTaskWorkbenchRpc.input.safeParse({ taskId: "." }).success).toBe(false);
    expect(folioTaskWorkbenchRpc.input.safeParse({ taskId: ".." }).success).toBe(false);
    expect(folioTaskWorkbenchRpc.input.safeParse({ taskId: "tsk/1" }).success).toBe(false);
    expect(folioTaskWorkbenchRpc.input.safeParse({ taskId: "tsk 1" }).success).toBe(false);
  });
});
