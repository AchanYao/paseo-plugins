import { describe, expect, it } from "vitest";
import {
  buildTaskEditPatch,
  commentPreviewText,
  editDraftFromDetail,
  isTaskClosable,
  normalizePriorityValue,
  recentTaskComments,
  validateCloseDraft,
  validateCommentDraft,
} from "../client/task-actions-logic.js";
import { buildFolioTools } from "../server/agent-tools.js";
import type { FetchLike } from "../server/probe.js";
import {
  addFolioTaskComment,
  closeFolioTask,
  loadFolioTaskDetail,
  updateFolioTask,
} from "../server/task-actions.js";

const TOKEN = "secret-admin-token-for-test";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function health(): Response {
  return json(200, { ok: true, demo: false, sdk: "0.22.1" });
}

function baseAccess(fetchImpl: FetchLike, timeoutMs = 1_000) {
  return {
    savedUrl: "https://folio.example",
    savedHealthUrl: "",
    savedToken: TOKEN,
    env: {},
    timeoutMs,
    fetchImpl,
  };
}

describe("task-actions server handlers", () => {
  it("loads task detail with resolved stage name, workflow flag, comments, and no token leak", async () => {
    const fetchImpl: FetchLike = async (url, init) => {
      if (url.endsWith("/health")) return health();
      expect(init.redirect).toBe("manual");
      expect(init.credentials).toBe("omit");
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
      return json(200, {
        task: {
          id: "tsk_1",
          title: "测试任务",
          projectId: "prj_1",
          projectName: "paseo-plugin",
          description: "背景描述",
          acceptanceCriteria: "验收标准",
          nextAction: "下一步",
          priority: "high",
          status: "in_progress",
          workflowState: "running",
          currentStageId: "stg_2",
          currentRunId: "run_9",
          updatedAt: "2026-12-24T01:00:00.000Z",
        },
        stages: [
          { id: "stg_1", name: "立项", position: 0 },
          { id: "stg_2", name: "实现与自测", position: 1 },
        ],
        comments: [
          {
            id: "cmt_1",
            seq: 1,
            actorType: "human",
            actorName: "Achan",
            kind: "note",
            body: "先做最小可用版本",
            summary: "最小可用",
            createdAt: "2026-12-24T00:10:00.000Z",
          },
        ],
      });
    };

    const res = await loadFolioTaskDetail({ ...baseAccess(fetchImpl), taskId: "tsk_1" });
    expect(res.result.state).toBe("ready");
    if (res.result.state === "ready") {
      expect(res.result.detail).toEqual({
        id: "tsk_1",
        title: "测试任务",
        projectId: "prj_1",
        projectName: "paseo-plugin",
        description: "背景描述",
        acceptanceCriteria: "验收标准",
        nextAction: "下一步",
        priority: "high",
        status: "in_progress",
        workflowState: "running",
        currentStageId: "stg_2",
        currentStageName: "实现与自测",
        currentRunId: "run_9",
        hasWorkflow: true,
        updatedAt: "2026-12-24T01:00:00.000Z",
        comments: [
          {
            id: "cmt_1",
            seq: 1,
            actorType: "human",
            actorName: "Achan",
            kind: "note",
            body: "先做最小可用版本",
            summary: "最小可用",
            createdAt: "2026-12-24T00:10:00.000Z",
          },
        ],
      });
    }
    expect(JSON.stringify(res)).not.toContain(TOKEN);
  });

  it("posts comments, patches basic fields, and validates inputs before calling network", async () => {
    const calls: Array<{ method: string; path: string; body: unknown }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      if (url.endsWith("/health")) return health();
      calls.push({
        method: init.method ?? "GET",
        path: new URL(url).pathname,
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      if (init.method === "POST" && url.endsWith("/comments")) {
        return json(201, { comment: { id: "cmt_new", createdAt: "2026-12-24T02:00:00.000Z" } });
      }
      if (init.method === "PATCH") {
        return json(200, { task: { id: "tsk_1", title: "新标题", updatedAt: "2026-12-24T02:05:00.000Z" } });
      }
      return json(404, {});
    };

    const badComment = await addFolioTaskComment({ ...baseAccess(fetchImpl), taskId: "tsk_1", body: "   " });
    expect(badComment.result).toEqual({ state: "invalid_input", message: "评论内容不能为空。" });
    expect(calls).toHaveLength(0);

    const badTaskId = await addFolioTaskComment({ ...baseAccess(fetchImpl), taskId: "../evil", body: "hi" });
    expect(badTaskId.result).toEqual({ state: "invalid_input", message: "任务 ID 格式无效。" });
    expect(calls).toHaveLength(0);

    const okComment = await addFolioTaskComment({
      ...baseAccess(fetchImpl),
      taskId: "tsk_1",
      body: "  跟进一下  ",
      kind: "question",
    });
    expect(okComment.result).toEqual({ state: "ok", commentId: "cmt_new", createdAt: "2026-12-24T02:00:00.000Z" });

    const emptyPatch = await updateFolioTask({ ...baseAccess(fetchImpl), taskId: "tsk_1" });
    expect(emptyPatch.result).toEqual({ state: "invalid_input", message: "没有需要保存的修改。" });

    const okPatch = await updateFolioTask({
      ...baseAccess(fetchImpl),
      taskId: "tsk_1",
      title: " 新标题 ",
      priority: "",
      nextAction: " 联系审查人 ",
    });
    expect(okPatch.result).toEqual({
      state: "ok",
      taskId: "tsk_1",
      title: "新标题",
      updatedAt: "2026-12-24T02:05:00.000Z",
    });

    expect(calls).toEqual([
      { method: "POST", path: "/api/agent/v1/tasks/tsk_1/comments", body: { body: "跟进一下", kind: "question" } },
      {
        method: "PATCH",
        path: "/api/agent/v1/tasks/tsk_1",
        body: { title: "新标题", nextAction: "联系审查人", priority: "none" },
      },
    ]);
  });

  it("closes tasks with explicit expectedRunId or fetches currentRunId automatically for workflow tasks", async () => {
    const closeBodies: Array<Record<string, unknown>> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      if (url.endsWith("/health")) return health();
      if (init.method === "GET" && url.endsWith("/api/agent/v1/tasks/tsk_wf")) {
        return json(200, {
          task: { id: "tsk_wf", title: "流程任务", status: "in_progress", currentRunId: "run_42", currentStageId: "stg_1" },
          stages: [{ id: "stg_1", name: "实现" }],
          comments: [],
        });
      }
      if (init.method === "POST" && url.endsWith("/close")) {
        closeBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return json(200, { task: { id: "tsk_wf", status: "closed", closedAt: "2026-12-24T03:00:00.000Z" } });
      }
      return json(404, {});
    };

    const badReason = await closeFolioTask({ ...baseAccess(fetchImpl), taskId: "tsk_wf", reason: "  " });
    expect(badReason.result).toEqual({ state: "invalid_input", message: "请填写关闭原因。" });

    // Omitted expectedRunId -> fetches detail first and passes currentRunId
    const auto = await closeFolioTask({ ...baseAccess(fetchImpl), taskId: "tsk_wf", reason: " 需求取消 " });
    expect(auto.result).toEqual({
      state: "ok",
      taskId: "tsk_wf",
      status: "closed",
      closedAt: "2026-12-24T03:00:00.000Z",
    });

    // Explicit expectedRunId -> posts directly
    await closeFolioTask({
      ...baseAccess(fetchImpl),
      taskId: "tsk_wf",
      reason: "重复建单",
      expectedRunId: "run_explicit",
    });

    expect(closeBodies).toEqual([
      { reason: "需求取消", expectedRunId: "run_42" },
      { reason: "重复建单", expectedRunId: "run_explicit" },
    ]);

    // Workflow task with no active run (currentRunId: null) must explicitly send expectedRunId: null
    const nullRunBodies: Array<Record<string, unknown>> = [];
    const nullRunFetch: FetchLike = async (url, init) => {
      if (url.endsWith("/health")) return health();
      if (init.method === "GET") {
        return json(200, {
          task: { id: "tsk_idle_wf", title: "等待中流程任务", status: "backlog", currentRunId: null, currentStageId: "stg_1" },
          stages: [{ id: "stg_1", name: "立项" }],
          comments: [],
        });
      }
      nullRunBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return json(200, { task: { id: "tsk_idle_wf", status: "closed", closedAt: "2026-12-24T04:00:00.000Z" } });
    };
    const nullRunRes = await closeFolioTask({ ...baseAccess(nullRunFetch), taskId: "tsk_idle_wf", reason: "取消未运行任务" });
    expect(nullRunRes.result.state).toBe("ok");
    expect(nullRunBodies).toEqual([{ reason: "取消未运行任务", expectedRunId: null }]);
  });

  it("maps 401, 403 admin_required/loopback_only, 404, 409, redirect, network, and timeout to Chinese errors", async () => {
    const cases: Array<{ name: string; handler: FetchLike; expectedState: string; text?: string }> = [
      {
        name: "401",
        handler: async (url) => (url.endsWith("/health") ? health() : json(401, { error: { message: "bad" } })),
        expectedState: "unauthorized",
        text: "令牌无效",
      },
      {
        name: "403 admin_required",
        handler: async (url) =>
          url.endsWith("/health") ? health() : json(403, { error: { code: "admin_required", message: "x" } }),
        expectedState: "forbidden",
        text: "admin",
      },
      {
        name: "403 loopback_only",
        handler: async (url) =>
          url.endsWith("/health") ? health() : json(403, { error: { code: "loopback_only", message: "x" } }),
        expectedState: "forbidden",
        text: "loopback_only",
      },
      {
        name: "404",
        handler: async (url) => (url.endsWith("/health") ? health() : json(404, { error: { message: "不存在" } })),
        expectedState: "not_found",
      },
      {
        name: "409",
        handler: async (url) =>
          url.endsWith("/health") ? health() : json(409, { error: { code: "stale_run", message: "运行状态已变更" } }),
        expectedState: "conflict",
        text: "运行状态已变更",
      },
      {
        name: "redirect",
        handler: async (url) =>
          url.endsWith("/health")
            ? health()
            : new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
        expectedState: "unexpected",
        text: "重定向",
      },
      {
        name: "network",
        handler: async (url) => {
          if (url.endsWith("/health")) return health();
          throw new TypeError("ECONNREFUSED");
        },
        expectedState: "unavailable",
        text: "连不上",
      },
      {
        name: "timeout",
        handler: async (url, init) => {
          if (url.endsWith("/health")) return health();
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
              once: true,
            });
          });
        },
        expectedState: "unavailable",
        text: "超时",
      },
    ];

    for (const tc of cases) {
      const res = await addFolioTaskComment({
        ...baseAccess(tc.handler, 20),
        taskId: "tsk_1",
        body: "测试评论",
      });
      expect(res.result.state, tc.name).toBe(tc.expectedState);
      if (tc.text && "message" in res.result) {
        expect(res.result.message, tc.name).toContain(tc.text);
      }
    }
  });
});

describe("task-actions client logic & tool boundary", () => {
  it("validates comment, edit diff, and close drafts cleanly", () => {
    expect(validateCommentDraft("  ")).toEqual({ ok: false, message: "请输入评论内容。" });
    expect(validateCommentDraft("  ok  ")).toEqual({ ok: true, body: "ok" });

    expect(validateCloseDraft("")).toEqual({ ok: false, message: "请填写关闭原因。" });
    expect(validateCloseDraft("  不再需要 ")).toEqual({ ok: true, reason: "不再需要" });

    const initial = editDraftFromDetail({
      title: "原标题",
      description: "原描述",
      acceptanceCriteria: "原验收",
      nextAction: "原下一步",
      priority: "",
    });
    expect(initial.priority).toBe("none");
    expect(buildTaskEditPatch(initial, initial)).toEqual({ ok: false, message: "没有需要保存的修改。" });
    expect(
      buildTaskEditPatch(
        { ...initial, title: " 新标题 ", priority: "urgent" },
        initial,
      ),
    ).toEqual({ ok: true, patch: { title: "新标题", priority: "urgent" } });

    expect(isTaskClosable("in_progress")).toBe(true);
    expect(isTaskClosable("closed")).toBe(false);
    expect(normalizePriorityValue("HIGH")).toBe("high");
    expect(normalizePriorityValue("invalid")).toBe("none");
  });

  it("sorts and caps recent comments and truncates long previews", () => {
    const items = Array.from({ length: 7 }, (_, i) => ({
      id: `cmt_${i}`,
      seq: i + 1,
      actorType: "human",
      actorName: "Achan",
      kind: "note",
      body: `comment ${i + 1}`,
      summary: "",
      createdAt: `2026-12-24T00:0${i}:00.000Z`,
    }));
    const recent = recentTaskComments(items, 5);
    expect(recent.map((c) => c.seq)).toEqual([7, 6, 5, 4, 3]);
    expect(commentPreviewText({ body: "长".repeat(200), summary: "" }, 10).length).toBe(10);
  });

  it("never exposes comment, update, close, or detail actions as conversation agent tools", () => {
    const names = buildFolioTools({
      loadMeta: async () => {
        throw new Error("unused");
      },
      createTask: async () => {
        throw new Error("unused");
      },
    }).map((tool) => tool.name);

    expect(names).toEqual(["folio_list_projects", "folio_create_task"]);
    for (const forbidden of ["comment", "update", "close", "detail", "edit", "delete"]) {
      expect(names.some((name) => name.includes(forbidden))).toBe(false);
    }
  });
});
