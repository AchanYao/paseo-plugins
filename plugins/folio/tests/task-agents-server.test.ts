import { describe, expect, it, vi } from "vitest";
import {
  collectLocalTaskAgents,
  fetchFolioTaskDetail,
  loadFolioTaskAgents,
  mergeTaskAgents,
  parseFolioTaskDetail,
  parseSourceAgentId,
  type LocalAgentSnapshot,
} from "../server/task-agents.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeLocal(overrides: Partial<LocalAgentSnapshot> & { id: string }): LocalAgentSnapshot {
  return {
    provider: "antigravity",
    model: "gemini-4-neon",
    title: "Agent title",
    status: "idle",
    workspaceId: "wks-1",
    labels: { "folio.task_id": "tsk_1" },
    requiresAttention: false,
    attentionReason: null,
    backgroundWorkCount: 0,
    archivedAt: null,
    lastActivityAt: "2026-12-22T06:00:00.000Z",
    ...overrides,
  };
}

describe("parseSourceAgentId", () => {
  it("extracts AgentId from Paseo 来源会话 block", () => {
    const desc = [
      "需求说明",
      "",
      "Paseo 来源会话",
      "AgentId：agt-source-001",
      "会话标题：讨论胶囊方案",
      "主机：Mac 本机（srv_mac）",
    ].join("\n");
    expect(parseSourceAgentId(desc)).toBe("agt-source-001");
  });

  it("supports ASCII colon and ignores AgentId outside the source block", () => {
    expect(parseSourceAgentId("AgentId: fake-id\n正文内容")).toBeNull();
    expect(parseSourceAgentId("Paseo 来源会话\nAgentId: agt-ascii-2")).toBe("agt-ascii-2");
    expect(parseSourceAgentId("Paseo 来源会话\nAgentId：  \n")).toBeNull();
  });

  it("stops scanning when another blank-line section starts", () => {
    const desc = [
      "Paseo 来源会话",
      "主机：Mac 本机",
      "",
      "其他段落",
      "AgentId：not-source",
    ].join("\n");
    expect(parseSourceAgentId(desc)).toBeNull();
  });
});

describe("parseFolioTaskDetail", () => {
  it("parses task metadata, active stages, archived stages, and agent runs", () => {
    const parsed = parseFolioTaskDetail({
      task: {
        id: "tsk_1",
        title: "任务标题",
        description: "正文\n\nPaseo 来源会话\nAgentId：agt-src",
      },
      stages: [
        { id: "stg_0", name: "立项", position: 0, status: "delivered", kind: "agent" },
        { id: "stg_1", name: "实现", position: 1, status: "active", kind: "agent" },
      ],
      archivedStages: [
        { id: "stg_old", name: "旧设计阶段", position: 0, status: "delivered", kind: "agent" },
      ],
      runs: [
        {
          id: "run_1",
          taskStageId: "stg_0",
          attempt: 1,
          kind: "agent",
          status: "delivered",
          connectionId: "con_mac",
          paseoAgentId: "agt-1",
          paseoAgentTitle: "立项会话",
          provider: "antigravity/gemini-4-neon",
          startedAt: "2026-12-22T05:00:00.000Z",
          finishedAt: "2026-12-22T05:10:00.000Z",
        },
        {
          id: "run_delay",
          taskStageId: "stg_delay",
          attempt: 1,
          kind: "delay",
          status: "waiting_timer",
          paseoAgentId: null,
        },
      ],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.detail.taskId).toBe("tsk_1");
    expect(parsed.detail.taskTitle).toBe("任务标题");
    expect(parsed.detail.sourceAgentId).toBe("agt-src");
    expect(parsed.detail.stages).toHaveLength(3);
    expect(parsed.detail.stages.find((s) => s.id === "stg_old")?.archived).toBe(true);
    expect(parsed.detail.runs).toHaveLength(1);
    expect(parsed.detail.runs[0]?.paseoAgentId).toBe("agt-1");
  });

  it("rejects malformed task payloads", () => {
    expect(parseFolioTaskDetail(null).ok).toBe(false);
    expect(parseFolioTaskDetail({ task: { id: "tsk_1" }, runs: "bad" }).ok).toBe(false);
  });
});

describe("collectLocalTaskAgents", () => {
  it("paginates through results and defensively filters by folio.task_id", async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce({
        entries: [
          {
            agent: {
              id: "agt-1",
              provider: "antigravity",
              model: "m1",
              title: "First",
              status: "running",
              workspaceId: "wks-1",
              labels: { "folio.task_id": "tsk_1" },
              updatedAt: "2026-12-22T06:00:00.000Z",
              backgroundWork: { count: 2 },
            },
          },
          {
            agent: {
              id: "agt-wrong",
              provider: "codex",
              model: null,
              title: "Wrong task",
              status: "idle",
              workspaceId: "wks-2",
              labels: { "folio.task_id": "tsk_other" },
              updatedAt: "2026-12-22T06:00:00.000Z",
            },
          },
        ],
        pageInfo: { hasMore: true, nextCursor: "cur-2", prevCursor: null },
      })
      .mockResolvedValueOnce({
        entries: [
          {
            agent: {
              id: "agt-2",
              provider: "codex",
              model: "gpt-5",
              title: "Second",
              status: "idle",
              workspaceId: "wks-2",
              labels: { "folio.task_id": "tsk_1" },
              archivedAt: "2026-12-22T06:05:00.000Z",
              updatedAt: "2026-12-22T06:05:00.000Z",
            },
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
      });

    const agents = await collectLocalTaskAgents({
      paseo: { agents: { list } },
      taskId: "tsk_1",
    });

    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        includeBackground: false,
        filter: { labels: { "folio.task_id": "tsk_1" }, includeArchived: true },
        page: { limit: 100 },
      }),
    );
    expect(list).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        page: { limit: 100, cursor: "cur-2" },
      }),
    );
    expect(agents.map((a) => a.id)).toEqual(["agt-1", "agt-2"]);
    expect(agents[0]?.backgroundWorkCount).toBe(2);
    expect(agents[1]?.archivedAt).toBe("2026-12-22T06:05:00.000Z");
  });

  it("stops if cursor repeats to avoid infinite pagination loops", async () => {
    const list = vi.fn().mockResolvedValue({
      entries: [],
      pageInfo: { hasMore: true, nextCursor: "same", prevCursor: null },
    });
    await collectLocalTaskAgents({ paseo: { agents: { list } }, taskId: "tsk_1" });
    expect(list).toHaveBeenCalledTimes(2);
  });
});

describe("mergeTaskAgents", () => {
  it("dedupes, orders source -> stage/attempt -> related, and classifies local vs remote vs unavailable", () => {
    const output = mergeTaskAgents({
      taskId: "tsk_1",
      currentAgentId: "agt-stage2",
      hostLabel: "Mac 本机",
      folioUrl: "https://folio.example",
      folioState: "ready",
      folioMessage: "",
      localAgents: [
        makeLocal({
          id: "agt-stage1",
          title: "立项",
          status: "idle",
          archivedAt: "2026-12-22T05:20:00.000Z",
          lastActivityAt: "2026-12-22T05:20:00.000Z",
        }),
        makeLocal({
          id: "agt-stage2",
          title: "实现",
          status: "running",
          workspaceId: "wks-2",
          lastActivityAt: "2026-12-22T06:10:00.000Z",
        }),
        makeLocal({
          id: "agt-extra",
          title: "手工关联会话",
          status: "idle",
          requiresAttention: true,
          attentionReason: "permission",
          lastActivityAt: "2026-12-22T06:15:00.000Z",
        }),
      ],
      extraLocalSnapshots: new Map([
        [
          "agt-src",
          makeLocal({
            id: "agt-src",
            title: "来源讨论",
            status: "idle",
            labels: {},
            lastActivityAt: "2026-12-22T04:00:00.000Z",
          }),
        ],
      ]),
      folioDetail: {
        taskId: "tsk_1",
        taskTitle: "胶囊任务",
        sourceAgentId: "agt-src",
        stages: [
          { id: "stg_0", name: "立项与定稿", position: 0, archived: false },
          { id: "stg_1", name: "实现与自测", position: 1, archived: false },
          { id: "stg_2", name: "Windows 验证", position: 2, archived: false },
        ],
        runs: [
          {
            id: "run_win",
            taskStageId: "stg_2",
            attempt: 1,
            status: "running",
            connectionId: "con_win",
            paseoAgentId: "agt-win",
            paseoAgentTitle: "Win 会话",
            provider: "codex/gpt-5",
            startedAt: "2026-12-22T06:12:00.000Z",
            finishedAt: "",
          },
          {
            id: "run_missing_local",
            taskStageId: "stg_1",
            attempt: 1,
            status: "failed",
            connectionId: "con_mac",
            paseoAgentId: "agt-deleted",
            paseoAgentTitle: "已删轮次",
            provider: "antigravity/gemini-4-neon",
            startedAt: "2026-12-22T05:30:00.000Z",
            finishedAt: "2026-12-22T05:35:00.000Z",
          },
          {
            id: "run_2",
            taskStageId: "stg_1",
            attempt: 2,
            status: "running",
            connectionId: "con_mac",
            paseoAgentId: "agt-stage2",
            paseoAgentTitle: "实现第2轮",
            provider: "antigravity/gemini-helium",
            startedAt: "2026-12-22T06:00:00.000Z",
            finishedAt: "",
          },
          {
            id: "run_1",
            taskStageId: "stg_0",
            attempt: 1,
            status: "delivered",
            connectionId: "con_mac",
            paseoAgentId: "agt-stage1",
            paseoAgentTitle: "立项第1轮",
            provider: "antigravity/gemini-4-neon",
            startedAt: "2026-12-22T05:00:00.000Z",
            finishedAt: "2026-12-22T05:10:00.000Z",
          },
        ],
      },
    });

    expect(output.items.map((i) => i.agentId)).toEqual([
      "agt-src",
      "agt-stage1",
      "agt-deleted",
      "agt-stage2",
      "agt-win",
      "agt-extra",
    ]);
    expect(output.items[0]?.kind).toBe("source");
    expect(output.items[0]?.availability).toBe("local");
    expect(output.items[2]?.availability).toBe("unavailable");
    expect(output.items[2]?.unavailableReason).toContain("未找到");
    expect(output.items[3]?.isCurrent).toBe(true);
    expect(output.items[3]?.stageName).toBe("实现与自测");
    expect(output.items[3]?.attempt).toBe(2);
    expect(output.items[4]?.availability).toBe("remote");
    expect(output.items[4]?.unavailableReason).toContain("其他主机");
    expect(output.items[5]?.kind).toBe("related");
    expect(output.counts).toEqual({
      total: 6,
      local: 4,
      running: 1,
      attention: 1,
      error: 0,
      archived: 1,
      remote: 1,
    });
  });
});

describe("fetchFolioTaskDetail & loadFolioTaskAgents", () => {
  it("uses manual redirects, omits credentials, and never leaks token in errors", async () => {
    const secret = "tok_super_secret_value";
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://folio.example/api/agent/v1/tasks/tsk_1");
      expect(init.redirect).toBe("manual");
      expect(init.credentials).toBe("omit");
      expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${secret}`);
      return jsonResponse({ error: { code: "admin_required" } }, 403);
    });
    const res = await fetchFolioTaskDetail({
      healthUrl: "https://folio.example",
      token: secret,
      taskId: "tsk_1",
      fetchImpl,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.message).not.toContain(secret);
    expect(res.message).toContain("admin");
  });

  it("degrades gracefully when Folio has no token and still returns local Paseo agents", async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/health")) {
        return jsonResponse({ ok: true, demo: false, sdk: "0.17.1" });
      }
      return jsonResponse({}, 404);
    });
    const result = await loadFolioTaskAgents({
      taskId: "tsk_1",
      currentAgentId: "agt-1",
      savedUrl: "https://folio.example",
      savedHealthUrl: "",
      savedToken: "",
      env: {},
      fetchImpl,
      readFile: async () => {
        const err = new Error("ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
      paseo: {
        hosts: { list: async () => ({ self: { serverId: "srv_1", label: "Mac 本机" } }) },
        agents: {
          list: async () => ({
            entries: [
              {
                agent: {
                  id: "agt-1",
                  provider: "antigravity",
                  model: "gemini-helium",
                  title: "本地任务会话",
                  status: "running",
                  workspaceId: "wks-1",
                  labels: { "folio.task_id": "tsk_1" },
                  updatedAt: "2026-12-22T06:00:00.000Z",
                },
              },
            ],
            pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
          }),
        },
      },
    });
    expect(result.folioState).toBe("degraded");
    expect(result.folioMessage).toContain("令牌");
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.agentId).toBe("agt-1");
    expect(result.items[0]?.isCurrent).toBe(true);
    expect(result.hostLabel).toBe("Mac 本机");
  });

  it("enriches source session from paseo.agents.ref().refresh() when it lacks task label", async () => {
    const secret = "tok_ok";
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/health")) {
        return jsonResponse({ ok: true, demo: false, sdk: "0.17.1" });
      }
      if (url.endsWith("/api/agent/v1/tasks/tsk_1")) {
        return jsonResponse({
          task: {
            id: "tsk_1",
            title: "联动任务",
            description: "背景\n\nPaseo 来源会话\nAgentId：agt-source",
          },
          stages: [{ id: "stg_1", name: "开发", position: 0, status: "active" }],
          archivedStages: [],
          runs: [
            {
              id: "run_1",
              taskStageId: "stg_1",
              attempt: 1,
              kind: "agent",
              status: "running",
              connectionId: "con_1",
              paseoAgentId: "agt-1",
              paseoAgentTitle: "开发会话",
              provider: "antigravity",
              startedAt: "2026-12-22T06:00:00.000Z",
              finishedAt: null,
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    });
    const refresh = vi.fn(async () => ({
      agent: {
        id: "agt-source",
        provider: "claude",
        model: "sonnet",
        title: "原始需求讨论",
        status: "idle",
        workspaceId: "wks-origin",
        labels: {},
        updatedAt: "2026-12-22T04:00:00.000Z",
      },
      project: null,
    }));
    const result = await loadFolioTaskAgents({
      taskId: "tsk_1",
      currentAgentId: "agt-1",
      savedUrl: "https://folio.example",
      savedHealthUrl: "",
      savedToken: secret,
      env: {},
      fetchImpl,
      paseo: {
        hosts: { list: async () => ({ self: { serverId: "srv_1", label: "Mac 本机" } }) },
        agents: {
          list: async () => ({
            entries: [
              {
                agent: {
                  id: "agt-1",
                  provider: "antigravity",
                  model: "gemini-helium",
                  title: "开发会话",
                  status: "running",
                  workspaceId: "wks-1",
                  labels: { "folio.task_id": "tsk_1" },
                  updatedAt: "2026-12-22T06:00:00.000Z",
                },
              },
            ],
            pageInfo: { hasMore: false, nextCursor: null, prevCursor: null },
          }),
          ref: () => ({ refresh }),
        },
      },
    });
    expect(result.folioState).toBe("ready");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(result.items.map((i) => i.agentId)).toEqual(["agt-source", "agt-1"]);
    expect(result.items[0]?.kind).toBe("source");
    expect(result.items[0]?.availability).toBe("local");
    expect(result.items[0]?.title).toBe("原始需求讨论");
  });
});
