import { describe, expect, it } from "vitest";
import { probeFolioStatus } from "../server/probe.js";
import {
  decideFolioReviewBrief,
  executeOrdinaryTaskAction,
  loadFolioReviewBriefDetail,
  loadFolioReviewBriefList,
  updateFolioReviewBriefAnnotationStatus,
} from "../server/review-briefs.js";
import { parseFolioTaskDetail } from "../server/task-agents.js";
import { buildTaskDetailViewModel } from "../server/task-detail.js";
import { parseTaskBoard } from "../server/tasks.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeBriefDetailPayload(overrides: Record<string, unknown> = {}) {
  return {
    id: "brf_01",
    taskId: "tsk_1",
    taskStageId: "stg_1",
    stageName: "界面设计与确认",
    stagePosition: 1,
    kind: "decision",
    latestRev: 2,
    rev: 2,
    status: "pending_review",
    activeRunId: "run_1",
    approvalEffect: "complete_stage",
    title: "设计定稿",
    bottomLine: "采用双栏原地审阅与单帧预览",
    decisionCount: 1,
    openAnnotationCount: 1,
    totalAnnotationCount: 2,
    attachmentCount: 2,
    createdAt: "2026-12-24T10:00:00.000Z",
    updatedAt: "2026-12-24T10:10:00.000Z",
    revision: {
      briefId: "brf_01",
      rev: 2,
      stageRunId: "run_1",
      approvalEffect: "complete_stage",
      title: "设计定稿",
      bottomLine: "采用双栏原地审阅与单帧预览",
      sections: [{ id: "s1", heading: "视觉架构", body: "正文内容", summary: "要点" }],
      decisions: [
        {
          id: "d1",
          prompt: "选择呈现方式",
          options: [
            { id: "o1", label: "方案 A", recommended: true, pros: ["零跳转"], cons: ["较长"] },
            { id: "o2", label: "方案 B", pros: ["简洁"], cons: ["多点击"] },
          ],
        },
      ],
      attachmentIds: ["att_html1", "att_deleted"],
      attachments: [
        {
          id: "att_html1",
          filename: "proto.html",
          mimeType: "text/html",
          sizeBytes: 4096,
          createdAt: "2026-12-24T10:00:00.000Z",
        },
      ],
      changeSummary: "补齐窄屏 44px 热区",
      addressedAnnotationIds: ["a1"],
      outcome: null,
      outcomeBy: null,
      outcomeAt: null,
      outcomeNote: "",
      outcomeCommentId: null,
      actorType: "agent",
      actorName: "designer",
      createdAt: "2026-12-24T10:10:00.000Z",
      choices: [],
    },
    revisions: [
      {
        rev: 1,
        stageRunId: "run_1",
        approvalEffect: "complete_stage",
        changeSummary: "初稿",
        outcome: "revision_requested",
        outcomeBy: "owner",
        outcomeAt: "2026-12-24T10:05:00.000Z",
        actorType: "agent",
        actorName: "designer",
        createdAt: "2026-12-24T10:00:00.000Z",
      },
      {
        rev: 2,
        stageRunId: "run_1",
        approvalEffect: "complete_stage",
        changeSummary: "补齐窄屏 44px 热区",
        outcome: null,
        outcomeBy: null,
        outcomeAt: null,
        actorType: "agent",
        actorName: "designer",
        createdAt: "2026-12-24T10:10:00.000Z",
      },
    ],
    annotations: [
      {
        id: "bann_2",
        briefId: "brf_01",
        taskId: "tsk_1",
        shortId: "a2",
        rev: 1,
        anchorType: "excerpt",
        sectionId: "s1",
        sectionHeading: "视觉架构",
        quote: "单帧预览",
        body: "确认全屏后暂停内联帧",
        status: "open",
        submittedMode: "reject",
        submittedCommentId: "cmt_2",
        addressedInRev: null,
        addressedAt: null,
        addressedBy: null,
        actorType: "agent",
        actorName: "owner",
        createdAt: "2026-12-24T10:05:00.000Z",
        updatedAt: "2026-12-24T10:05:00.000Z",
      },
    ],
    ...overrides,
  };
}

describe("capabilities probe and board/detail extensions", () => {
  it("parses optional /health capabilities and stays compatible with legacy Folio sites", async () => {
    const modern = await probeFolioStatus({
      savedUrl: "http://127.0.0.1:47321",
      savedHealthUrl: "",
      fetchImpl: async () =>
        jsonResponse({
          ok: true,
          demo: false,
          sdk: "0.22.1",
          capabilities: {
            reviewBriefs: 1,
            reviewBriefAttachments: 1,
            adminAccept: true,
            fineGrainedTokens: 1,
          },
        }),
    });
    expect(modern.state).toBe("online");
    expect(modern.capabilities).toEqual({
      reviewBriefs: 1,
      reviewBriefAttachments: 1,
      adminAccept: true,
      fineGrainedTokens: 1,
    });

    const legacy = await probeFolioStatus({
      savedUrl: "http://127.0.0.1:47321",
      savedHealthUrl: "",
      fetchImpl: async () => jsonResponse({ ok: true, demo: false, sdk: "0.19.1" }),
    });
    expect(legacy.state).toBe("online");
    expect(legacy.capabilities).toBeUndefined();
  });

  it("parses briefSummary and stage/run IDs from /api/agent/v1/inbox while preserving legacy items", () => {
    const parsed = parseTaskBoard(
      {
        tasks: [
          {
            id: "tsk_1",
            title: "Task 1",
            projectName: "paseo-plugin",
            status: "in_progress",
            workflowState: "waiting_human",
            nextAction: "",
            updatedAt: "2026-12-24T10:00:00.000Z",
          },
          {
            id: "tsk_2",
            title: "Legacy Task",
            projectName: "folio",
            status: "blocked",
            workflowState: "blocked",
            nextAction: "",
            updatedAt: "2026-12-24T09:00:00.000Z",
          },
        ],
      },
      {
        items: [
          {
            taskId: "tsk_1",
            reason: "awaiting_review",
            stageName: "界面设计与确认",
            stageKind: "agent",
            currentStageId: "stg_1",
            currentRunId: "run_1",
            briefSummary: makeBriefDetailPayload(),
          },
          {
            taskId: "tsk_2",
            reason: "paseo_unreachable",
            stageName: "安装验证",
            stageKind: "agent",
          },
        ],
      },
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.items[0]?.attention?.briefSummary?.latestRev).toBe(2);
    expect(parsed.items[0]?.attention?.currentRunId).toBe("run_1");
    expect(parsed.items[1]?.attention?.reason).toBe("paseo_unreachable");
    expect(parsed.items[1]?.attention?.briefSummary).toBeUndefined();
  });

  it("parses review brief, acceptanceAction, and attachments into task detail view model", () => {
    const parsed = parseFolioTaskDetail({
      task: {
        id: "tsk_1",
        title: "Task 1",
        projectId: "prj_1",
        projectName: "paseo-plugin",
        status: "awaiting_review",
        workflowState: "waiting_human",
        currentStageId: "stg_1",
        currentRunId: "run_1",
        nextAction: "Check brief",
        description: "Desc",
        updatedAt: "2026-12-24T10:00:00.000Z",
      },
      stages: [{ id: "stg_1", name: "设计", kind: "agent", status: "active", position: 0 }],
      runs: [],
      acceptanceAction: { kind: "accept_task", stageId: "stg_1", expectedRunId: "run_1" },
      stageStopReason: "等待人工验收",
      paseoPermissionPending: false,
      activeBrief: makeBriefDetailPayload(),
      briefs: [makeBriefDetailPayload()],
      attachments: [
        {
          id: "att_img1",
          filename: "shot.png",
          mimeType: "image/png",
          sizeBytes: 1024,
          createdAt: "2026-12-24T10:00:00.000Z",
        },
      ],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const vm = buildTaskDetailViewModel({
      taskId: "tsk_1",
      hostLabel: "Mac",
      folioUrl: "http://127.0.0.1:47321",
      folioState: "ready",
      folioMessage: "",
      capabilities: { reviewBriefs: 1, adminAccept: true },
      localAgents: [],
      folioDetail: parsed.detail,
    });
    expect(vm.task?.currentRunId).toBe("run_1");
    expect(vm.acceptanceAction?.kind).toBe("accept_task");
    expect(vm.activeBrief?.id).toBe("brf_01");
    expect(vm.briefs).toHaveLength(1);
    expect(vm.attachments?.[0]?.id).toBe("att_img1");
    expect(vm.capabilities?.reviewBriefs).toBe(1);
  });
});

describe("review brief RPC handlers", () => {
  const baseAccess = {
    savedUrl: "http://127.0.0.1:47321",
    savedHealthUrl: "",
    savedToken: "desk_secret_token_123",
  };

  it("loads brief list and historical revision with query parameters", async () => {
    const requestedUrls: string[] = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      requestedUrls.push(url);
      expect(init.redirect).toBe("manual");
      expect(init.credentials).toBe("omit");
      if (url.endsWith("/health")) {
        return jsonResponse({ ok: true, demo: false, sdk: "0.22.1", capabilities: { reviewBriefs: 1 } });
      }
      if (url.endsWith("/briefs")) {
        return jsonResponse({ briefs: [makeBriefDetailPayload()], activeBrief: makeBriefDetailPayload() });
      }
      if (url.includes("/briefs/brf_01?rev=1&annotationFilter=open")) {
        return jsonResponse({ brief: makeBriefDetailPayload({ rev: 1 }) });
      }
      return jsonResponse({}, 404);
    };

    const listRes = await loadFolioReviewBriefList({ ...baseAccess, taskId: "tsk_1", fetchImpl });
    expect(listRes.result.state).toBe("ready");
    if (listRes.result.state === "ready") {
      expect(listRes.result.activeBrief?.latestRev).toBe(2);
    }

    const revRes = await loadFolioReviewBriefDetail({
      ...baseAccess,
      taskId: "tsk_1",
      briefId: "brf_01",
      rev: 1,
      annotationFilter: "open",
      fetchImpl,
    });
    expect(revRes.result.state).toBe("ready");
    if (revRes.result.state === "ready") {
      expect(revRes.result.brief.rev).toBe(1);
    }
    expect(requestedUrls.some((u) => u.includes("rev=1&annotationFilter=open"))).toBe(true);
  });

  it("submits decide payload with optimistic locking and preserves 409 conflict without leaking token", async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const approveRes = await decideFolioReviewBrief({
      ...baseAccess,
      taskId: "tsk_1",
      briefId: "brf_01",
      action: "approve",
      expectedStageId: "stg_1",
      expectedRunId: "run_1",
      expectedRev: 2,
      expectedStatus: "pending_review",
      idempotencyKey: "idem_1",
      choices: [{ decisionId: "d1", optionId: "o1", note: "按方案 A" }],
      fetchImpl: async (url, init) => {
        if (url.endsWith("/health")) {
          return jsonResponse({ ok: true, demo: false, sdk: "0.22.1", capabilities: { reviewBriefs: 1 } });
        }
        capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse({
          brief: makeBriefDetailPayload({ status: "approved" }),
          task: { status: "in_progress", workflowState: "running" },
          commentId: "cmt_dec",
          createdAnnotations: [],
          continuation: { status: "dispatched" },
        });
      },
    });
    expect(approveRes.result.state).toBe("ok");
    if (approveRes.result.state === "ok") {
      expect(approveRes.result.continuation?.status).toBe("dispatched");
    }
    expect(capturedBody).toMatchObject({
      action: "approve",
      expectedRev: 2,
      expectedStatus: "pending_review",
      idempotencyKey: "idem_1",
    });

    const conflictRes = await decideFolioReviewBrief({
      ...baseAccess,
      taskId: "tsk_1",
      briefId: "brf_01",
      action: "reject",
      expectedStageId: "stg_1",
      expectedRunId: "run_1",
      expectedRev: 1,
      expectedStatus: "pending_review",
      idempotencyKey: "idem_2",
      note: "修改细节",
      fetchImpl: async (url) => {
        if (url.endsWith("/health")) {
          return jsonResponse({ ok: true, demo: false, sdk: "0.22.1" });
        }
        return jsonResponse(
          { error: { code: "review_brief_stale", message: "stale token desk_secret_token_123" } },
          409,
        );
      },
    });
    expect(conflictRes.result.state).toBe("conflict");
    if (conflictRes.result.state === "conflict") {
      expect(conflictRes.result.code).toBe("review_brief_stale");
      expect(conflictRes.result.message).not.toContain("desk_secret_token_123");
      expect(conflictRes.result.message).toContain("[已脱敏]");
    }
  });

  it("updates annotation status via PATCH and runs ordinary task approve/accept/reject/ask routes", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      if (url.endsWith("/health")) {
        return jsonResponse({ ok: true, demo: false, sdk: "0.22.1", capabilities: { adminAccept: true } });
      }
      calls.push({
        method: init.method ?? "GET",
        url,
        body: init.body ? JSON.parse(String(init.body)) : null,
      });
      if (init.method === "PATCH") {
        return jsonResponse({
          annotation: { ...makeBriefDetailPayload().annotations[0], status: "addressed" },
          brief: makeBriefDetailPayload(),
        });
      }
      return jsonResponse({ task: { id: "tsk_1", status: "done", workflowState: "completed" } });
    };

    const patchRes = await updateFolioReviewBriefAnnotationStatus({
      ...baseAccess,
      taskId: "tsk_1",
      briefId: "brf_01",
      annotationId: "bann_2",
      status: "addressed",
      fetchImpl,
    });
    expect(patchRes.result.state).toBe("ok");

    const acceptRes = await executeOrdinaryTaskAction({
      ...baseAccess,
      taskId: "tsk_1",
      action: "accept_task",
      expectedRunId: "run_1",
      fetchImpl,
    });
    expect(acceptRes.result.state).toBe("ok");

    const rejectUnstaged = await executeOrdinaryTaskAction({
      ...baseAccess,
      taskId: "tsk_1",
      action: "reject_unstaged",
      note: "请补充测试用例",
      fetchImpl,
    });
    expect(rejectUnstaged.result.state).toBe("ok");

    const approveStage = await executeOrdinaryTaskAction({
      ...baseAccess,
      taskId: "tsk_1",
      action: "approve_stage",
      stageId: "stg_1",
      expectedRunId: "run_1",
      fetchImpl,
    });
    expect(approveStage.result.state).toBe("ok");

    const emptyReject = await executeOrdinaryTaskAction({
      ...baseAccess,
      taskId: "tsk_1",
      action: "reject_stage",
      stageId: "stg_1",
      note: "   ",
      fetchImpl,
    });
    expect(emptyReject.result.state).toBe("invalid_input");

    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "PATCH /api/agent/v1/tasks/tsk_1/briefs/brf_01/annotations/bann_2",
      "POST /api/agent/v1/tasks/tsk_1/accept",
      "POST /api/agent/v1/tasks/tsk_1/reject-unstaged",
      "POST /api/agent/v1/tasks/tsk_1/stages/stg_1/approve",
    ]);
  });

  it("explicitly sends expectedRunId: null on approve_stage, reject_stage, and accept_task ([B1])", async () => {
    const rawBodies: Array<{ url: string; raw: string; parsed: Record<string, unknown> }> = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      if (url.endsWith("/health")) {
        return jsonResponse({ ok: true, demo: false, sdk: "0.22.1", capabilities: { adminAccept: true } });
      }
      const raw = String(init.body ?? "");
      rawBodies.push({ url, raw, parsed: JSON.parse(raw) as Record<string, unknown> });
      return jsonResponse({ task: { id: "tsk_1", status: "done", workflowState: "completed" } });
    };

    await executeOrdinaryTaskAction({
      ...baseAccess,
      taskId: "tsk_1",
      action: "accept_task",
      expectedRunId: null,
      fetchImpl,
    });
    await executeOrdinaryTaskAction({
      ...baseAccess,
      taskId: "tsk_1",
      action: "approve_stage",
      stageId: "stg_1",
      expectedRunId: null,
      fetchImpl,
    });
    await executeOrdinaryTaskAction({
      ...baseAccess,
      taskId: "tsk_1",
      action: "reject_stage",
      stageId: "stg_1",
      expectedRunId: null,
      note: "修改后重试",
      fetchImpl,
    });

    expect(rawBodies).toHaveLength(3);
    for (const entry of rawBodies) {
      expect(Object.prototype.hasOwnProperty.call(entry.parsed, "expectedRunId")).toBe(true);
      expect(entry.parsed.expectedRunId).toBeNull();
      expect(entry.raw).toContain('"expectedRunId":null');
    }
  });

  it("short-circuits loadFolioReviewBriefList on legacy Folio sites without reviewBriefs capability ([I4])", async () => {
    const requestedUrls: string[] = [];
    const res = await loadFolioReviewBriefList({
      ...baseAccess,
      taskId: "tsk_legacy",
      fetchImpl: async (url) => {
        requestedUrls.push(url);
        if (url.endsWith("/health")) {
          return jsonResponse({ ok: true, demo: false, sdk: "0.19.1" });
        }
        return jsonResponse({ error: { code: "not_found" } }, 404);
      },
    });
    expect(res.result).toEqual({ state: "ready", briefs: [], activeBrief: null });
    expect(requestedUrls).toEqual(["http://127.0.0.1:47321/health"]);
  });
});
