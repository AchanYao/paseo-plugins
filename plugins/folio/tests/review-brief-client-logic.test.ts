import { describe, expect, it } from "vitest";
import {
  approveButtonLabel,
  buildDecisionIdempotencySignature,
  formatReviewDecisionReceipt,
  partitionBriefAttachments,
  resolveOrdinaryTaskActions,
  summarizeUnsavedDraft,
  validateReviewDecisionSubmit,
} from "../client/review-brief-logic.js";
import {
  resolveSelectedTaskId,
  stageTone,
  taskDotTone,
  taskMetaSummary,
  wouldFilterHideSelectedTask,
} from "../client/screen-logic.js";
import { attentionReasonTone, attentionText, formatAttentionBadge } from "../client/tasks.js";
import type { FolioReviewBriefDetail } from "../shared/review-brief.js";

function makeBrief(overrides: Partial<FolioReviewBriefDetail> = {}): FolioReviewBriefDetail {
  return {
    id: "brf_1",
    taskId: "tsk_1",
    taskStageId: "stg_1",
    stageName: "界面设计",
    stagePosition: 1,
    kind: "decision",
    latestRev: 2,
    rev: 2,
    status: "pending_review",
    activeRunId: "run_1",
    approvalEffect: "complete_stage",
    title: "设计评审",
    bottomLine: "核心结论",
    decisionCount: 1,
    openAnnotationCount: 1,
    totalAnnotationCount: 1,
    createdAt: "",
    updatedAt: "",
    revision: {
      briefId: "brf_1",
      rev: 2,
      stageRunId: "run_1",
      approvalEffect: "complete_stage",
      title: "设计评审",
      bottomLine: "核心结论",
      sections: [{ id: "s1", heading: "方案", body: "正文" }],
      decisions: [
        {
          id: "d1",
          prompt: "选择布局",
          options: [
            { id: "o1", label: "A", recommended: true, pros: ["快"], cons: [] },
            { id: "o2", label: "B", pros: [], cons: ["慢"] },
          ],
        },
      ],
      attachmentIds: [],
      attachments: [],
      changeSummary: "",
      addressedAnnotationIds: [],
      outcome: null,
      outcomeBy: null,
      outcomeAt: null,
      outcomeNote: "",
      outcomeCommentId: null,
      actorType: "agent",
      actorName: "designer",
      createdAt: "",
      choices: [],
    },
    revisions: [],
    annotations: [],
    ...overrides,
  };
}

describe("inbox attention reasons, tones, and sidebar badge", () => {
  it("maps all 6 newly added inbox attention reasons to Chinese labels and tones", () => {
    const cases = [
      ["paseo_unreachable", "主机离线", "danger"],
      ["upstream_closed", "前置已关闭", "warning"],
      ["stage_wait_blocked", "等待条件阻塞", "warning"],
      ["stage_timeout", "阶段超时", "danger"],
      ["execution_error", "执行异常", "danger"],
      ["runtime_interrupted", "运行中断", "danger"],
    ] as const;

    for (const [reason, label, tone] of cases) {
      expect(attentionText({ reason, stageKind: "agent" })).toBe(label);
      expect(attentionReasonTone(reason)).toBe(tone);
      const task = {
        id: "tsk_x",
        title: "Test",
        projectName: "proj",
        status: "in_progress",
        workflowState: "blocked",
        nextAction: "",
        updatedAt: "",
        attention: { reason, stageName: "执行", stageKind: "agent" },
      };
      expect(taskDotTone(task)).toBe(tone);
      expect(taskMetaSummary(task).highlight).toBe(label);
    }
  });

  it("formats sidebar attention count badge with 0 hidden and >99 capped at 99+", () => {
    expect(formatAttentionBadge(0)).toBeNull();
    expect(formatAttentionBadge(-2)).toBeNull();
    expect(formatAttentionBadge(3)).toBe("3");
    expect(formatAttentionBadge(99)).toBe("99");
    expect(formatAttentionBadge(100)).toBe("99+");
    expect(formatAttentionBadge(240)).toBe("99+");
  });
});

describe("review brief attachment partitioning and validation", () => {
  it("partitions HTML, oversized HTML, raster images, SVG, files, 410 gone, and deleted IDs cleanly", () => {
    const res = partitionBriefAttachments({
      attachmentIds: [
        "att_html",
        "att_big_html",
        "att_img",
        "att_svg",
        "att_pdf",
        "att_gone",
        "att_deleted",
      ],
      attachments: [
        { id: "att_html", filename: "a.html", mimeType: "text/html", sizeBytes: 12000, createdAt: "" },
        {
          id: "att_big_html",
          filename: "huge.html",
          mimeType: "text/html",
          sizeBytes: 3 * 1024 * 1024,
          createdAt: "",
        },
        { id: "att_img", filename: "shot.png", mimeType: "image/png", sizeBytes: 50000, createdAt: "" },
        { id: "att_svg", filename: "arch.svg", mimeType: "image/svg+xml", sizeBytes: 4000, createdAt: "" },
        { id: "att_pdf", filename: "spec.pdf", mimeType: "application/pdf", sizeBytes: 90000, createdAt: "" },
        { id: "att_gone", filename: "old.html", mimeType: "text/html", sizeBytes: 2000, createdAt: "" },
      ],
      goneIds: new Set(["att_gone"]),
    });

    expect(res.htmlItems.map((i) => i.id)).toEqual(["att_html"]);
    expect(res.oversizedHtmlItems.map((i) => i.id)).toEqual(["att_big_html"]);
    expect(res.imageItems.map((i) => i.id)).toEqual(["att_img"]);
    expect(res.svgItems.map((i) => i.id)).toEqual(["att_svg"]);
    expect(res.otherItems.map((i) => i.id)).toEqual(["att_pdf"]);
    expect(res.goneItems.map((i) => i.id)).toEqual(["att_gone"]);
    expect(res.deletedIds).toEqual(["att_deleted"]);
  });

  it("validates decision completeness, draft summary, approve labels, and honest Chinese receipts", () => {
    const brief = makeBrief();
    const missing = validateReviewDecisionSubmit({
      action: "approve",
      brief,
      draftAnnotations: [],
      draftChoices: {},
      note: "",
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.missingDecisionIds).toEqual(["d1"]);

    const okApprove = validateReviewDecisionSubmit({
      action: "approve",
      brief,
      draftAnnotations: [],
      draftChoices: { d1: { optionId: "o1", note: "OK" } },
      note: "",
    });
    expect(okApprove.ok).toBe(true);

    const emptyReject = validateReviewDecisionSubmit({
      action: "reject",
      brief,
      draftAnnotations: [],
      draftChoices: {},
      note: "  ",
    });
    expect(emptyReject.ok).toBe(false);

    const draftSummary = summarizeUnsavedDraft({
      draftAnnotations: [
        {
          id: "dr1",
          anchorType: "section",
          sectionId: "s1",
          sectionHeading: "方案",
          quote: "",
          body: "改一下间距",
        },
      ],
      draftChoices: { d1: { optionId: "o1", note: "" } },
      note: "",
    });
    expect(draftSummary.hasDraft).toBe(true);
    expect(draftSummary.summaryText).toContain("1 条批注草稿");
    expect(draftSummary.summaryText).toContain("1 项待拍板选择");

    expect(approveButtonLabel("complete_stage")).toBe("按此拍板通过并推进");
    expect(approveButtonLabel("continue_stage")).toBe("按此拍板并继续本阶段");

    const continueDispatched = formatReviewDecisionReceipt({
      action: "approve",
      approvalEffect: "continue_stage",
      taskStatus: "in_progress",
      continuation: { status: "dispatched" },
    });
    expect(continueDispatched.tone).toBe("success");
    expect(continueDispatched.message).toContain("继续执行");
    expect(continueDispatched.message).not.toMatch(/dispatched|skipped|failed/i);

    const continueFailed = formatReviewDecisionReceipt({
      action: "approve",
      approvalEffect: "continue_stage",
      taskStatus: "in_progress",
      continuation: { status: "failed", reason: "paseo_unreachable" },
    });
    expect(continueFailed.tone).toBe("warning");
    expect(continueFailed.message).toContain("未能自动续跑");
    expect(continueFailed.message).not.toMatch(/dispatched|skipped|failed/i);
  });

  it("resolves ordinary non-brief task actions for final acceptance, stage approve, and unstaged tasks", () => {
    const finalAcceptPlan = resolveOrdinaryTaskActions({
      detail: {
        taskId: "tsk_ord",
        folioState: "ready",
        folioMessage: "",
        folioUrl: "http://127.0.0.1:47321",
        hostLabel: "Mac",
        task: {
          id: "tsk_ord",
          title: "普通任务",
          projectId: "prj_1",
          projectName: "proj",
          status: "awaiting_review",
          workflowState: "waiting_human",
          priority: "medium",
          currentStageId: "stg_last",
          currentStageName: "终验",
          currentStageKind: "human_only",
          currentRunId: "run_9",
          nextAction: "",
          descriptionSummary: "",
          updatedAt: "",
          externalUrl: "",
        },
        stages: [
          {
            id: "stg_last",
            position: 0,
            name: "终验",
            kind: "human_only",
            status: "active",
            roleName: "",
            archived: false,
            isCurrent: true,
            runs: [],
          },
        ],
        sourceAgent: null,
        relatedAgents: [],
        counts: { stagesTotal: 1, sessionsTotal: 0, local: 0, running: 0, attention: 0, error: 0, archived: 0, remote: 0 },
        acceptanceAction: { kind: "accept_task", stageId: "stg_last", expectedRunId: "run_9" },
      },
      boardTask: null,
      capabilities: { adminAccept: true },
    });

    expect(finalAcceptPlan.showCard).toBe(true);
    expect(finalAcceptPlan.approveKind).toBe("accept_task");
    expect(finalAcceptPlan.approveLabel).toBe("最终验收通过");
    expect(finalAcceptPlan.canReject).toBe(true);
    expect(finalAcceptPlan.rejectKind).toBe("stage");

    // Modern Folio explicitly returns acceptanceAction: null on delivered final stage when token lacks tasks:accept ([I4])
    const noAcceptPermPlan = resolveOrdinaryTaskActions({
      detail: {
        taskId: "tsk_ord2",
        folioState: "ready",
        folioMessage: "",
        folioUrl: "http://127.0.0.1:47321",
        hostLabel: "Mac",
        task: {
          id: "tsk_ord2",
          title: "已交付末段",
          projectId: "prj_1",
          projectName: "proj",
          status: "awaiting_review",
          workflowState: "waiting_human",
          priority: "medium",
          currentStageId: "stg_last",
          currentStageName: "终验",
          currentStageKind: "agent",
          currentRunId: null,
          nextAction: "",
          descriptionSummary: "",
          updatedAt: "",
          externalUrl: "",
        },
        stages: [
          {
            id: "stg_last",
            position: 0,
            name: "终验",
            kind: "agent",
            status: "delivered",
            roleName: "",
            archived: false,
            isCurrent: true,
            runs: [],
          },
        ],
        sourceAgent: null,
        relatedAgents: [],
        counts: { stagesTotal: 1, sessionsTotal: 0, local: 0, running: 0, attention: 0, error: 0, archived: 0, remote: 0 },
        acceptanceAction: null,
      },
      boardTask: {
        id: "tsk_ord2",
        title: "已交付末段",
        projectName: "proj",
        status: "awaiting_review",
        workflowState: "waiting_human",
        nextAction: "",
        updatedAt: "",
        attention: { reason: "awaiting_review", stageName: "终验", stageKind: "agent" },
      },
      capabilities: { reviewBriefs: 1, adminAccept: true },
    });
    expect(noAcceptPermPlan.approveKind).toBeNull();
  });

  it("handles lockSelectedTaskId, filter hide checks ([B6]), idempotency signatures ([I2]), and stageTone ([Minor])", () => {
    const taskA = {
      id: "tsk_a",
      title: "Alpha",
      projectId: "p1",
      projectName: "Proj 1",
      status: "in_progress",
      workflowState: "running",
      nextAction: "",
      updatedAt: "",
      attention: null,
    };
    const taskB = {
      id: "tsk_b",
      title: "Beta",
      projectId: "p2",
      projectName: "Proj 2",
      status: "in_progress",
      workflowState: "waiting_human",
      nextAction: "",
      updatedAt: "",
      attention: { reason: "paseo_unreachable", stageName: "验证", stageKind: "agent" },
    };

    expect(
      resolveSelectedTaskId({
        tasks: [taskB],
        selectedTaskId: "tsk_a",
        compact: false,
        lockSelectedTaskId: true,
      }),
    ).toBe("tsk_a");
    expect(
      wouldFilterHideSelectedTask({
        allItems: [taskA, taskB],
        currentTaskId: "tsk_a",
        nextView: "attention",
        nextProjectKey: "",
        nextQuery: "",
      }),
    ).toBe(true);
    expect(
      wouldFilterHideSelectedTask({
        allItems: [taskA, taskB],
        currentTaskId: "tsk_b",
        nextView: "attention",
        nextProjectKey: "",
        nextQuery: "",
      }),
    ).toBe(false);

    const sig1 = buildDecisionIdempotencySignature({
      taskId: "tsk_1",
      briefId: "brf_1",
      action: "ask",
      expectedStageId: "stg_1",
      expectedRunId: "run_1",
      expectedRev: 2,
      expectedStatus: "pending_review",
      choices: [],
      annotations: [],
      note: "  hello ",
      targetStageId: "",
    });
    const sig2 = buildDecisionIdempotencySignature({
      taskId: "tsk_1",
      briefId: "brf_1",
      action: "ask",
      expectedStageId: "stg_1",
      expectedRunId: "run_1",
      expectedRev: 2,
      expectedStatus: "pending_review",
      choices: [],
      annotations: [],
      note: "hello",
      targetStageId: "",
    });
    expect(sig1).toBe(sig2);

    const baseStage = {
      id: "stg_1",
      position: 0,
      name: "安装验证",
      kind: "agent",
      status: "active",
      roleName: "",
      archived: false,
      isCurrent: true,
      runs: [],
    };
    expect(stageTone(baseStage, { reason: "paseo_unreachable", stageName: "安装验证", stageKind: "agent" })).toBe("failed");
    expect(stageTone(baseStage, { reason: "stage_timeout", stageName: "安装验证", stageKind: "agent" })).toBe("failed");
    expect(stageTone(baseStage, { reason: "upstream_closed", stageName: "安装验证", stageKind: "agent" })).toBe("attention");
  });
});
