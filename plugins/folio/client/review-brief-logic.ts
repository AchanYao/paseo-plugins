import type { QueryClient } from "@tanstack/react-query";
import type { FolioBoardTask, FolioCapabilities } from "../shared/contract.js";
import {
  MAX_HTML_PREVIEW_BYTES,
  type FolioReviewBriefAction,
  type FolioReviewBriefAnnotation,
  type FolioReviewBriefAttachment,
  type FolioReviewBriefDeliveryReceipt,
  type FolioReviewBriefDetail,
} from "../shared/review-brief.js";
import type { FolioTaskDetailOutput, FolioTaskDetailStage } from "../shared/task-detail.js";
import { ALLOWED_RASTER_MIMES } from "../shared/timeline-cards.js";
import { attentionReasonTone, attentionText } from "./tasks.js";

export type ReviewBriefAnnotationFilter = "open" | "all" | "addressed";

export type ReviewBriefBadgeTone = "warning" | "success" | "danger" | "muted" | "accent";

export interface DraftReviewAnnotation {
  id: string;
  anchorType: "section" | "excerpt";
  sectionId: string | null;
  sectionHeading: string;
  quote: string;
  body: string;
}

export interface DraftDecisionSelection {
  optionId: string;
  note: string;
}

export interface ReviewDecisionReceipt {
  tone: "success" | "warning";
  message: string;
  secondary: string;
}

export interface UnsavedDraftSummary {
  hasDraft: boolean;
  annotationsCount: number;
  choicesCount: number;
  hasNote: boolean;
  hasComposerDraft?: boolean;
  summaryText: string;
}

export interface PartitionedBriefAttachments {
  htmlItems: FolioReviewBriefAttachment[];
  oversizedHtmlItems: FolioReviewBriefAttachment[];
  imageItems: FolioReviewBriefAttachment[];
  svgItems: FolioReviewBriefAttachment[];
  otherItems: FolioReviewBriefAttachment[];
  deletedIds: string[];
  goneItems: FolioReviewBriefAttachment[];
}

export interface OrdinaryTaskActionPlan {
  showCard: boolean;
  approveKind: "accept_task" | "approve_stage" | null;
  approveLabel: string;
  approveStageId: string;
  expectedRunId: string | null;
  canReject: boolean;
  rejectKind: "stage" | "unstaged";
  canAsk: boolean;
  reasonLabel: string;
  reasonTone: "warning" | "danger";
  detailHint: string;
  rejectStageTargets: Array<{ id: string; name: string }>;
}

const RASTER_MIME_SET = new Set<string>(ALLOWED_RASTER_MIMES);

export function supportsReviewBriefs(capabilities: FolioCapabilities | undefined): boolean {
  return Boolean(
    capabilities && typeof capabilities.reviewBriefs === "number" && capabilities.reviewBriefs >= 1,
  );
}

export function supportsReviewBriefAttachments(capabilities: FolioCapabilities | undefined): boolean {
  return Boolean(
    capabilities &&
      typeof capabilities.reviewBriefAttachments === "number" &&
      capabilities.reviewBriefAttachments >= 1,
  );
}

export function supportsAdminAccept(capabilities: FolioCapabilities | undefined): boolean {
  return capabilities?.adminAccept === true;
}

function normalizedMime(mimeType: string): string {
  return mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
}

export function isSvgAttachmentMeta(att: Pick<FolioReviewBriefAttachment, "mimeType" | "filename">): boolean {
  const mime = normalizedMime(att.mimeType);
  if (mime === "image/svg+xml" || mime.includes("svg")) return true;
  return /\.svg$/i.test(att.filename.trim());
}

export function isHtmlAttachmentMeta(att: Pick<FolioReviewBriefAttachment, "mimeType" | "filename">): boolean {
  const mime = normalizedMime(att.mimeType);
  if (mime === "image/svg+xml" || mime === "application/xhtml+xml") return false;
  if (mime === "text/html") return true;
  if (!mime && /\.html?$/i.test(att.filename.trim())) return true;
  return false;
}

export function isRasterImageAttachmentMeta(
  att: Pick<FolioReviewBriefAttachment, "mimeType" | "filename">,
): boolean {
  if (isSvgAttachmentMeta(att)) return false;
  const mime = normalizedMime(att.mimeType);
  if (RASTER_MIME_SET.has(mime)) return true;
  if (!mime && /\.(png|jpe?g|webp|gif|avif)$/i.test(att.filename.trim())) return true;
  return false;
}

/** Partitions brief/task attachments into previewable HTML, oversized HTML, raster images, SVG, other files, gone, and deleted IDs. */
export function partitionBriefAttachments(input: {
  attachmentIds: readonly string[];
  attachments: readonly FolioReviewBriefAttachment[];
  goneIds?: ReadonlySet<string>;
}): PartitionedBriefAttachments {
  const byId = new Map<string, FolioReviewBriefAttachment>();
  for (const att of input.attachments) {
    byId.set(att.id, att);
  }
  const orderedIds =
    input.attachmentIds.length > 0
      ? input.attachmentIds
      : input.attachments.map((att) => att.id);

  const seen = new Set<string>();
  const htmlItems: FolioReviewBriefAttachment[] = [];
  const oversizedHtmlItems: FolioReviewBriefAttachment[] = [];
  const imageItems: FolioReviewBriefAttachment[] = [];
  const svgItems: FolioReviewBriefAttachment[] = [];
  const otherItems: FolioReviewBriefAttachment[] = [];
  const deletedIds: string[] = [];
  const goneItems: FolioReviewBriefAttachment[] = [];

  for (const rawId of orderedIds) {
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const meta = byId.get(id);
    if (!meta) {
      deletedIds.push(id);
      continue;
    }
    if (input.goneIds?.has(id)) {
      goneItems.push(meta);
      continue;
    }
    if (isSvgAttachmentMeta(meta)) {
      svgItems.push(meta);
    } else if (isHtmlAttachmentMeta(meta)) {
      if (meta.sizeBytes > MAX_HTML_PREVIEW_BYTES) {
        oversizedHtmlItems.push(meta);
      } else {
        htmlItems.push(meta);
      }
    } else if (isRasterImageAttachmentMeta(meta)) {
      imageItems.push(meta);
    } else {
      otherItems.push(meta);
    }
  }

  return {
    htmlItems,
    oversizedHtmlItems,
    imageItems,
    svgItems,
    otherItems,
    deletedIds,
    goneItems,
  };
}

export function briefStatusBadgeMeta(status: string): { label: string; tone: ReviewBriefBadgeTone } {
  switch (status) {
    case "pending_review":
      return { label: "待你拍板", tone: "warning" };
    case "approved":
      return { label: "已通过", tone: "success" };
    case "revision_requested":
      return { label: "待修订", tone: "danger" };
    case "informational":
      return { label: "信息简报", tone: "muted" };
    case "superseded":
      return { label: "已替代", tone: "muted" };
    default:
      return { label: status || "审阅简报", tone: "muted" };
  }
}

export function approveButtonLabel(approvalEffect: string | null | undefined): string {
  if (approvalEffect === "continue_stage") return "按此拍板并继续本阶段";
  return "按此拍板通过并推进";
}

export function approveEffectHint(approvalEffect: string | null | undefined): string {
  if (approvalEffect === "continue_stage") return "拍板后通知本阶段继续";
  return "拍板后推进下一阶段";
}

export function filterBriefAnnotations(
  annotations: readonly FolioReviewBriefAnnotation[],
  filter: ReviewBriefAnnotationFilter,
): FolioReviewBriefAnnotation[] {
  if (filter === "open") return annotations.filter((ann) => ann.status === "open");
  if (filter === "addressed") return annotations.filter((ann) => ann.status !== "open");
  return [...annotations];
}

export function countBriefAnnotations(annotations: readonly FolioReviewBriefAnnotation[]): {
  open: number;
  addressed: number;
  total: number;
} {
  let open = 0;
  let addressed = 0;
  for (const ann of annotations) {
    if (ann.status === "open") open += 1;
    else addressed += 1;
  }
  return { open, addressed, total: annotations.length };
}

export function summarizeUnsavedDraft(input: {
  draftAnnotations: readonly DraftReviewAnnotation[];
  draftChoices: Readonly<Record<string, DraftDecisionSelection>>;
  note: string;
  composerBody?: string;
  composerQuote?: string;
}): UnsavedDraftSummary {
  const annotationsCount = input.draftAnnotations.length;
  const choicesCount = Object.values(input.draftChoices).filter((c) => Boolean(c.optionId.trim())).length;
  const hasNote = input.note.trim().length > 0;
  const hasComposerDraft = Boolean(
    (input.composerBody ?? "").trim().length > 0 || (input.composerQuote ?? "").trim().length > 0,
  );
  const hasDraft = annotationsCount > 0 || choicesCount > 0 || hasNote || hasComposerDraft;

  const parts: string[] = [];
  if (annotationsCount > 0) parts.push(`${annotationsCount} 条批注草稿`);
  if (hasComposerDraft) parts.push("1 条编辑中的批注");
  if (choicesCount > 0) parts.push(`${choicesCount} 项待拍板选择`);
  if (hasNote && parts.length === 0) parts.push("未发送的补充说明");
  const summaryText = hasDraft
    ? `当前任务仍有 ${parts.join(" 与 ")} 尚未提交至 Folio。切换任务或返回列表将放弃这些本地草稿。`
    : "";

  return { hasDraft, annotationsCount, choicesCount, hasNote, hasComposerDraft, summaryText };
}

/** True when local drafts/choices were authored on an older revision than the latest revision. */
export function hasCrossRevisionDraftMismatch(input: {
  hasDraft: boolean;
  draftBaseRev: number;
  latestRev: number;
}): boolean {
  return input.hasDraft && input.latestRev > input.draftBaseRev;
}

/** Partitions draft annotations into still-anchored vs orphaned (whose section was removed in target revision). */
export function partitionDraftAnnotationsBySections(
  annotations: readonly DraftReviewAnnotation[],
  sections: FolioReviewBriefDetail["revision"]["sections"],
): { valid: DraftReviewAnnotation[]; orphaned: DraftReviewAnnotation[] } {
  const validIds = new Set(sections.map((s) => s.id));
  const valid: DraftReviewAnnotation[] = [];
  const orphaned: DraftReviewAnnotation[] = [];
  for (const ann of annotations) {
    if (!ann.sectionId || validIds.has(ann.sectionId)) {
      valid.push(ann);
    } else {
      orphaned.push(ann);
    }
  }
  return { valid, orphaned };
}

/** Converts orphaned section-anchored annotations into unanchored general drafts so nothing is silently lost or hidden. */
export function detachOrphanedAnnotations(
  annotations: readonly DraftReviewAnnotation[],
  sections: FolioReviewBriefDetail["revision"]["sections"],
): DraftReviewAnnotation[] {
  const validIds = new Set(sections.map((s) => s.id));
  return annotations.map((ann) =>
    ann.sectionId && !validIds.has(ann.sectionId)
      ? {
          ...ann,
          sectionId: null,
          sectionHeading: ann.sectionHeading ? `${ann.sectionHeading}（原分节已删除）` : "原分节已删除",
        }
      : ann,
  );
}
/** Keeps only decision choices whose decisionId and optionId still exist in the target revision. */
export function pruneChoicesForDecisions(
  choices: Readonly<Record<string, DraftDecisionSelection>>,
  decisions: FolioReviewBriefDetail["revision"]["decisions"],
): Record<string, DraftDecisionSelection> {
  const validByDecision = new Map<string, Set<string>>();
  for (const dec of decisions) {
    validByDecision.set(dec.id, new Set(dec.options.map((opt) => opt.id)));
  }
  const next: Record<string, DraftDecisionSelection> = {};
  for (const [decId, selection] of Object.entries(choices)) {
    const allowed = validByDecision.get(decId);
    if (!allowed) continue;
    if (!selection.optionId.trim() || allowed.has(selection.optionId)) {
      next[decId] = selection;
    }
  }
  return next;
}

export function validateReviewDecisionSubmit(input: {
  action: FolioReviewBriefAction;
  brief: FolioReviewBriefDetail;
  draftAnnotations: readonly DraftReviewAnnotation[];
  draftChoices: Readonly<Record<string, DraftDecisionSelection>>;
  note: string;
}): { ok: true } | { ok: false; message: string; missingDecisionIds?: string[] } {
  if (input.action === "approve") {
    const decisions = input.brief.revision.decisions;
    if (decisions.length > 0) {
      const missing: string[] = [];
      for (const dec of decisions) {
        const picked = input.draftChoices[dec.id]?.optionId?.trim() ?? "";
        const valid = picked && dec.options.some((opt) => opt.id === picked);
        if (!valid) missing.push(dec.id);
      }
      if (missing.length > 0) {
        return {
          ok: false,
          message: `还有 ${missing.length} 项待拍板未选择方案，请完成全部单选后再拍板通过。`,
          missingDecisionIds: missing,
        };
      }
    }
    return { ok: true };
  }

  const hasAnn = input.draftAnnotations.length > 0;
  const hasNote = input.note.trim().length > 0;
  const hasChoiceNote = Object.values(input.draftChoices).some(
    (item) => item.optionId.trim().length > 0 || item.note.trim().length > 0,
  );

  if (input.action === "reject") {
    if (!hasAnn && !hasNote && !hasChoiceNote) {
      return {
        ok: false,
        message: "请至少添加一条批注草稿或填写打回修改说明后再提交。",
      };
    }
    return { ok: true };
  }

  if (!hasAnn && !hasNote) {
    return {
      ok: false,
      message: "请至少添加一条批注草稿或填写追问内容后再发送。",
    };
  }
  return { ok: true };
}

function translateDeliveryReason(reason: string | undefined): string {
  const raw = (reason ?? "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  if (lower.includes("offline") || lower.includes("unreachable")) return "目标主机或会话离线";
  if (lower.includes("archived")) return "对应阶段会话已归档";
  if (lower.includes("permission")) return "会话存在待处理权限请求";
  if (lower.includes("no_bound") || lower.includes("no active") || lower.includes("missing")) {
    return "当前未绑定活跃阶段会话";
  }
  if (lower.includes("disabled") || lower.includes("notify_false")) return "已跳过自动通知";
  return raw;
}

/** Formats an honest Chinese receipt without leaking raw English protocol enum names. */
export function formatReviewDecisionReceipt(input: {
  action: FolioReviewBriefAction;
  approvalEffect: string | null | undefined;
  taskStatus: string;
  continuation?: FolioReviewBriefDeliveryReceipt;
  notification?: FolioReviewBriefDeliveryReceipt;
}): ReviewDecisionReceipt {
  if (input.action === "approve") {
    if (input.approvalEffect === "continue_stage") {
      const c = input.continuation;
      if (!c || c.status === "dispatched") {
        return {
          tone: "success",
          message: "已按选项拍板并通知当前阶段继续执行",
          secondary: "Folio 页与对话流已同步",
        };
      }
      const reason = translateDeliveryReason(c.reason);
      return {
        tone: "warning",
        message: `已按选项拍板并保存，但未能自动续跑当前阶段会话${reason ? `（${reason}）` : ""}，请手动确认会话状态`,
        secondary: "决策已落库 · 需手动确认续跑",
      };
    }
    const done = input.taskStatus === "done";
    return {
      tone: "success",
      message: done ? "已按选项拍板通过并完成最终验收" : "已按选项拍板通过并推进流程",
      secondary: "Folio 页与对话流已同步",
    };
  }

  if (input.action === "reject") {
    return {
      tone: "success",
      message: "已带批注打回修订，等待阶段重新提交",
      secondary: "Folio 页与对话流已同步",
    };
  }

  const n = input.notification;
  if (!n || n.status === "dispatched") {
    return {
      tone: "success",
      message: "已发送追问并通知当前阶段会话",
      secondary: "不改变当前阶段状态",
    };
  }
  const reason = translateDeliveryReason(n.reason);
  return {
    tone: "warning",
    message: `追问已保存，但未能自动通知当前阶段会话${reason ? `（${reason}）` : ""}`,
    secondary: "已记录在简报批注中",
  };
}

export function createReviewIdempotencyKey(prefix = "paseo"): string {
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

/** Builds a deterministic payload signature so timeout retries reuse the same idempotencyKey. */
export function buildDecisionIdempotencySignature(input: {
  taskId: string;
  briefId: string;
  action: FolioReviewBriefAction;
  expectedStageId: string | null;
  expectedRunId: string | null;
  expectedRev: number;
  expectedStatus: string;
  choices: ReadonlyArray<{ decisionId: string; optionId: string; note?: string }>;
  annotations: ReadonlyArray<{
    anchorType: "section" | "excerpt";
    sectionId: string | null;
    quote?: string;
    body: string;
  }>;
  note: string;
  targetStageId: string;
}): string {
  return JSON.stringify({
    t: input.taskId,
    b: input.briefId,
    a: input.action,
    es: input.expectedStageId,
    er: input.expectedRunId,
    rv: input.expectedRev,
    st: input.expectedStatus,
    c: input.choices,
    an: input.annotations,
    n: input.note.trim(),
    tg: input.targetStageId,
  });
}

export function collectRejectStageTargets(
  stages: readonly FolioTaskDetailStage[],
  currentStageId: string,
): Array<{ id: string; name: string }> {
  const activeStages = stages.filter((stage) => !stage.archived);
  const current = activeStages.find((stage) => stage.id === currentStageId || stage.isCurrent);
  const currentPos = current?.position ?? Number.MAX_SAFE_INTEGER;
  const targets: Array<{ id: string; name: string }> = [];
  for (const stage of activeStages) {
    if (stage.id === current?.id) {
      targets.push({ id: stage.id, name: `本阶段（${stage.name}）` });
    } else if (stage.position !== null && stage.position < currentPos) {
      targets.push({ id: stage.id, name: `退回：${stage.name}` });
    }
  }
  return targets;
}

/**
 * Selects task-level attachments to display in the standalone neutral "任务附件" section.
 * Deduplicates against attachments already shown in an active pending review brief (checking
 * both `revision.attachmentIds` and `revision.attachments`) or, when requested, inside an
 * ordinary task action card, and removes duplicate IDs within `detail.attachments`.
 */
export function selectStandaloneTaskAttachments(input: {
  detail: FolioTaskDetailOutput | undefined;
  activePendingBrief: FolioReviewBriefDetail | null | undefined;
  ordinaryCardShowsAttachments: boolean;
}): FolioReviewBriefAttachment[] {
  const rawAttachments = input.detail?.attachments ?? [];
  if (rawAttachments.length === 0) return [];
  if (!input.activePendingBrief && input.ordinaryCardShowsAttachments) {
    return [];
  }

  const excludedIds = new Set<string>();
  if (input.activePendingBrief) {
    for (const rawId of input.activePendingBrief.revision.attachmentIds) {
      const id = rawId.trim();
      if (id) excludedIds.add(id);
    }
    for (const att of input.activePendingBrief.revision.attachments) {
      const id = att.id.trim();
      if (id) excludedIds.add(id);
    }
  }

  const seen = new Set<string>();
  const result: FolioReviewBriefAttachment[] = [];
  for (const att of rawAttachments) {
    const id = att.id.trim();
    if (!id || seen.has(id) || excludedIds.has(id)) continue;
    seen.add(id);
    result.push(att);
  }
  return result;
}

/** Resolves direct approval/final-accept/reject/ask actions for ordinary non-brief tasks. */
export function resolveOrdinaryTaskActions(input: {
  detail: FolioTaskDetailOutput | undefined;
  boardTask: FolioBoardTask | null;
  capabilities: FolioCapabilities | undefined;
}): OrdinaryTaskActionPlan {
  const { detail, boardTask, capabilities } = input;
  const attention = boardTask?.attention ?? null;
  const task = detail?.task ?? null;
  const status = task?.status || boardTask?.status || "";
  const isClosed = status === "done" || status === "closed";
  const hasStages = (detail?.stages ?? []).some((s) => !s.archived);
  const acceptanceAction = detail?.acceptanceAction ?? null;

  let approveKind: "accept_task" | "approve_stage" | null = null;
  let approveLabel = "";
  let approveStageId = task?.currentStageId ?? "";
  let expectedRunId: string | null = task?.currentRunId ?? attention?.currentRunId ?? null;
  let detailHint = "";

  if (!isClosed) {
    if (acceptanceAction?.kind === "accept_task") {
      if (supportsAdminAccept(capabilities) || capabilities === undefined) {
        approveKind = "accept_task";
        approveLabel = "最终验收通过";
        approveStageId = acceptanceAction.stageId ?? "";
        expectedRunId = acceptanceAction.expectedRunId ?? expectedRunId;
        detailHint = hasStages ? "末段已交付，可直接执行最终验收结单" : "无流程待验收任务，可直接验收结单或退回修改";
      }
    } else if (acceptanceAction?.kind === "approve_final_stage") {
      approveKind = "approve_stage";
      approveLabel = "最终验收通过";
      approveStageId = acceptanceAction.stageId ?? approveStageId;
      expectedRunId = acceptanceAction.expectedRunId ?? expectedRunId;
      detailHint = "末段待人工审批，批准后直接验收结单";
    } else if (
      attention &&
      (attention.reason === "awaiting_review" || attention.reason === "needs_check") &&
      hasStages &&
      approveStageId
    ) {
      const currentStage = (detail?.stages ?? []).find(
        (s) => !s.archived && (s.id === approveStageId || s.isCurrent),
      );
      const isDeliveredFinalStage = Boolean(currentStage && currentStage.status === "delivered");
      // When a modern Folio server explicitly returns acceptanceAction: null for a delivered final stage
      // (e.g. token lacks tasks:accept), never fall back to /stages/:stageId/approve.
      if (!(detail?.acceptanceAction === null && isDeliveredFinalStage)) {
        approveKind = "approve_stage";
        approveLabel = "批准通过";
        detailHint = "批准当前阶段后自动推进流程";
      }
    }
  }

  const canReject =
    !isClosed &&
    Boolean(
      (hasStages && approveStageId && (attention || acceptanceAction)) ||
        (!hasStages && status === "awaiting_review" && supportsAdminAccept(capabilities)),
    );
  const rejectKind: "stage" | "unstaged" = hasStages ? "stage" : "unstaged";
  const canAsk = !isClosed && Boolean(attention || acceptanceAction || detail?.stageStopReason);

  const reasonLabel = attention
    ? attentionText(attention)
    : acceptanceAction
      ? "待最终验收"
      : detail?.stageStopReason
        ? detail.stageStopReason
        : "";
  const reasonTone: "warning" | "danger" =
    attention && attentionReasonTone(attention.reason) === "danger" ? "danger" : "warning";

  const showCard = Boolean(
    !isClosed && (approveKind !== null || canReject || Boolean(attention)),
  );

  const rejectStageTargets = hasStages
    ? collectRejectStageTargets(detail?.stages ?? [], approveStageId)
    : [];

  return {
    showCard,
    approveKind,
    approveLabel,
    approveStageId,
    expectedRunId,
    canReject,
    rejectKind,
    canAsk,
    reasonLabel,
    reasonTone,
    detailHint,
    rejectStageTargets,
  };
}

export async function invalidateFolioReviewQueries(
  queryClient: QueryClient,
  taskId: string,
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ["folio", "board"] }),
    queryClient.invalidateQueries({ queryKey: ["folio", "task-workbench", taskId] }),
    queryClient.invalidateQueries({ queryKey: ["folio", "review-brief", taskId] }),
    queryClient.invalidateQueries({ queryKey: ["folio", "task-detail", taskId] }),
  ]);
}
