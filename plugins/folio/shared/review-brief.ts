import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { folioStatusSchema, folioTaskActionProblemSchema } from "./contract.js";
import { normalizeFolioUrl } from "./url.js";

export const MAX_HTML_PREVIEW_BYTES = 2 * 1024 * 1024;
export const REVIEW_BRIEF_MAX_ANNOTATIONS_PER_OP = 30;

export const FOLIO_REVIEW_BRIEF_KINDS = ["decision", "plan", "review", "handoff", "retro"] as const;
export type FolioReviewBriefKind = (typeof FOLIO_REVIEW_BRIEF_KINDS)[number];

export const FOLIO_REVIEW_BRIEF_STATUSES = [
  "pending_review",
  "revision_requested",
  "approved",
  "informational",
  "superseded",
] as const;
export type FolioReviewBriefStatus = (typeof FOLIO_REVIEW_BRIEF_STATUSES)[number];

export const FOLIO_REVIEW_BRIEF_APPROVAL_EFFECTS = ["complete_stage", "continue_stage"] as const;
export type FolioReviewBriefApprovalEffect = (typeof FOLIO_REVIEW_BRIEF_APPROVAL_EFFECTS)[number];

export const FOLIO_REVIEW_BRIEF_ANNOTATION_STATUSES = ["open", "addressed", "dismissed"] as const;
export type FolioReviewBriefAnnotationStatus = (typeof FOLIO_REVIEW_BRIEF_ANNOTATION_STATUSES)[number];

export const FOLIO_REVIEW_BRIEF_ANNOTATION_ANCHORS = ["section", "excerpt"] as const;
export type FolioReviewBriefAnnotationAnchor = (typeof FOLIO_REVIEW_BRIEF_ANNOTATION_ANCHORS)[number];

export const FOLIO_REVIEW_BRIEF_ACTIONS = ["approve", "reject", "ask"] as const;
export type FolioReviewBriefAction = (typeof FOLIO_REVIEW_BRIEF_ACTIONS)[number];

export const folioReviewBriefAttachmentSchema = z.object({
  id: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().nonnegative(),
  createdAt: z.string(),
});
export type FolioReviewBriefAttachment = z.infer<typeof folioReviewBriefAttachmentSchema>;

export const folioReviewBriefSectionSchema = z.object({
  id: z.string(),
  heading: z.string(),
  body: z.string(),
  summary: z.string().optional(),
  collapsedByDefault: z.boolean().optional(),
});
export type FolioReviewBriefSection = z.infer<typeof folioReviewBriefSectionSchema>;

export const folioReviewBriefDecisionOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().optional(),
  recommended: z.boolean().optional(),
  pros: z.array(z.string()),
  cons: z.array(z.string()),
});
export type FolioReviewBriefDecisionOption = z.infer<typeof folioReviewBriefDecisionOptionSchema>;

export const folioReviewBriefDecisionSchema = z.object({
  id: z.string(),
  prompt: z.string(),
  context: z.string().optional(),
  options: z.array(folioReviewBriefDecisionOptionSchema),
});
export type FolioReviewBriefDecision = z.infer<typeof folioReviewBriefDecisionSchema>;

export const folioReviewBriefDecisionChoiceSchema = z.object({
  decisionId: z.string(),
  optionId: z.string(),
  note: z.string(),
  chosenBy: z.string(),
  actorType: z.string(),
  updatedAt: z.string(),
});
export type FolioReviewBriefDecisionChoice = z.infer<typeof folioReviewBriefDecisionChoiceSchema>;

export const folioReviewBriefAnnotationSchema = z.object({
  id: z.string(),
  briefId: z.string(),
  taskId: z.string(),
  shortId: z.string(),
  rev: z.number(),
  anchorType: z.enum(FOLIO_REVIEW_BRIEF_ANNOTATION_ANCHORS),
  sectionId: z.string().nullable(),
  sectionHeading: z.string(),
  quote: z.string(),
  body: z.string(),
  status: z.enum(FOLIO_REVIEW_BRIEF_ANNOTATION_STATUSES),
  submittedMode: z.string(),
  submittedCommentId: z.string().nullable(),
  addressedInRev: z.number().nullable(),
  addressedAt: z.string().nullable(),
  addressedBy: z.string().nullable(),
  actorType: z.string(),
  actorName: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type FolioReviewBriefAnnotation = z.infer<typeof folioReviewBriefAnnotationSchema>;

export const folioReviewBriefRevisionSummarySchema = z.object({
  rev: z.number(),
  stageRunId: z.string().nullable(),
  approvalEffect: z.string().nullable(),
  changeSummary: z.string(),
  outcome: z.string().nullable(),
  outcomeBy: z.string().nullable(),
  outcomeAt: z.string().nullable(),
  actorType: z.string(),
  actorName: z.string(),
  createdAt: z.string(),
  attachmentCount: z.number().optional(),
});
export type FolioReviewBriefRevisionSummary = z.infer<typeof folioReviewBriefRevisionSummarySchema>;

export const folioReviewBriefRevisionSchema = z.object({
  briefId: z.string(),
  rev: z.number(),
  stageRunId: z.string().nullable(),
  approvalEffect: z.string().nullable(),
  title: z.string(),
  bottomLine: z.string(),
  sections: z.array(folioReviewBriefSectionSchema),
  decisions: z.array(folioReviewBriefDecisionSchema),
  attachmentIds: z.array(z.string()),
  attachments: z.array(folioReviewBriefAttachmentSchema),
  changeSummary: z.string(),
  addressedAnnotationIds: z.array(z.string()),
  outcome: z.string().nullable(),
  outcomeBy: z.string().nullable(),
  outcomeAt: z.string().nullable(),
  outcomeNote: z.string(),
  outcomeCommentId: z.string().nullable(),
  actorType: z.string(),
  actorName: z.string(),
  createdAt: z.string(),
  choices: z.array(folioReviewBriefDecisionChoiceSchema),
});
export type FolioReviewBriefRevision = z.infer<typeof folioReviewBriefRevisionSchema>;

export const folioReviewBriefSummarySchema = z.object({
  id: z.string(),
  taskId: z.string(),
  taskStageId: z.string().nullable(),
  stageName: z.string().nullable(),
  stagePosition: z.number().nullable(),
  kind: z.string(),
  latestRev: z.number(),
  status: z.string(),
  activeRunId: z.string().nullable(),
  approvalEffect: z.string().nullable(),
  title: z.string(),
  bottomLine: z.string(),
  decisionCount: z.number(),
  openAnnotationCount: z.number(),
  totalAnnotationCount: z.number(),
  attachmentCount: z.number().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type FolioReviewBriefSummary = z.infer<typeof folioReviewBriefSummarySchema>;

export const folioReviewBriefDetailSchema = folioReviewBriefSummarySchema.extend({
  rev: z.number(),
  revision: folioReviewBriefRevisionSchema,
  revisions: z.array(folioReviewBriefRevisionSummarySchema),
  annotations: z.array(folioReviewBriefAnnotationSchema),
});
export type FolioReviewBriefDetail = z.infer<typeof folioReviewBriefDetailSchema>;

export const folioReviewBriefDeliveryReceiptSchema = z.object({
  status: z.enum(["dispatched", "skipped", "failed"]),
  reason: z.string().optional(),
  hostName: z.string().nullable().optional(),
});
export type FolioReviewBriefDeliveryReceipt = z.infer<typeof folioReviewBriefDeliveryReceiptSchema>;

export const folioAcceptanceActionSchema = z.object({
  kind: z.enum(["accept_task", "approve_final_stage"]),
  stageId: z.string().nullable(),
  expectedRunId: z.string().nullable(),
});
export type FolioAcceptanceAction = z.infer<typeof folioAcceptanceActionSchema>;

export const folioReviewBriefListRpc = defineRpc({
  name: "folio.review_brief_list",
  input: z.object({
    taskId: z.string().min(1).max(128),
  }),
  output: z.object({
    site: folioStatusSchema,
    result: z.union([
      z.object({
        state: z.literal("ready"),
        briefs: z.array(folioReviewBriefSummarySchema),
        activeBrief: folioReviewBriefDetailSchema.nullable(),
      }),
      folioTaskActionProblemSchema,
    ]),
  }),
});
export type FolioReviewBriefListOutput = z.infer<typeof folioReviewBriefListRpc.output>;

export const folioReviewBriefDetailRpc = defineRpc({
  name: "folio.review_brief_detail",
  input: z.object({
    taskId: z.string().min(1).max(128),
    briefId: z.string().min(1).max(128),
    rev: z.number().int().positive().optional(),
    annotationFilter: z.enum(["all", "open", "addressed"]).optional(),
  }),
  output: z.object({
    site: folioStatusSchema,
    result: z.union([
      z.object({
        state: z.literal("ready"),
        brief: folioReviewBriefDetailSchema,
      }),
      folioTaskActionProblemSchema,
    ]),
  }),
});
export type FolioReviewBriefDetailOutput = z.infer<typeof folioReviewBriefDetailRpc.output>;

export const folioReviewBriefDecideInputSchema = z.object({
  taskId: z.string().min(1).max(128),
  briefId: z.string().min(1).max(128),
  action: z.enum(FOLIO_REVIEW_BRIEF_ACTIONS),
  expectedStageId: z.string().nullable(),
  expectedRunId: z.string().nullable(),
  expectedRev: z.number().int().positive(),
  expectedStatus: z.string().min(1),
  idempotencyKey: z.string().min(1).max(120),
  choices: z
    .array(
      z.object({
        decisionId: z.string().min(1),
        optionId: z.string().min(1),
        note: z.string().optional(),
      }),
    )
    .optional(),
  annotations: z
    .array(
      z.object({
        anchorType: z.enum(FOLIO_REVIEW_BRIEF_ANNOTATION_ANCHORS),
        sectionId: z.string().nullable().optional(),
        quote: z.string().optional(),
        body: z.string().min(1),
      }),
    )
    .max(REVIEW_BRIEF_MAX_ANNOTATIONS_PER_OP)
    .optional(),
  note: z.string().optional(),
  targetStageId: z.string().nullable().optional(),
  notifyCurrentRun: z.boolean().optional(),
  expectedApiUrl: z.string().optional(),
});
export type FolioReviewBriefDecideInput = z.infer<typeof folioReviewBriefDecideInputSchema>;

export const folioReviewBriefDecideRpc = defineRpc({
  name: "folio.review_brief_decide",
  input: folioReviewBriefDecideInputSchema,
  output: z.object({
    site: folioStatusSchema,
    result: z.union([
      z.object({
        state: z.literal("ok"),
        brief: folioReviewBriefDetailSchema,
        taskStatus: z.string(),
        workflowState: z.string(),
        commentId: z.string().nullable(),
        createdAnnotations: z.array(folioReviewBriefAnnotationSchema),
        continuation: folioReviewBriefDeliveryReceiptSchema.optional(),
        notification: folioReviewBriefDeliveryReceiptSchema.optional(),
      }),
      folioTaskActionProblemSchema,
    ]),
  }),
});
export type FolioReviewBriefDecideOutput = z.infer<typeof folioReviewBriefDecideRpc.output>;

export const folioReviewBriefAnnotationStatusRpc = defineRpc({
  name: "folio.review_brief_annotation_status",
  input: z.object({
    taskId: z.string().min(1).max(128),
    briefId: z.string().min(1).max(128),
    annotationId: z.string().min(1).max(128),
    status: z.enum(FOLIO_REVIEW_BRIEF_ANNOTATION_STATUSES),
    expectedApiUrl: z.string().optional(),
  }),
  output: z.object({
    site: folioStatusSchema,
    result: z.union([
      z.object({
        state: z.literal("ok"),
        annotation: folioReviewBriefAnnotationSchema,
        brief: folioReviewBriefDetailSchema,
      }),
      folioTaskActionProblemSchema,
    ]),
  }),
});
export type FolioReviewBriefAnnotationStatusOutput = z.infer<
  typeof folioReviewBriefAnnotationStatusRpc.output
>;

export const FOLIO_HTML_PREVIEW_ERROR_CODES = [
  "too_large",
  "not_html",
  "invalid_utf8",
  "empty",
  "gone",
  "not_found",
  "unauthorized",
  "forbidden",
  "timeout",
  "offline",
  "redirect",
  "invalid_input",
  "site_changed",
] as const;
export type FolioHtmlPreviewErrorCode = (typeof FOLIO_HTML_PREVIEW_ERROR_CODES)[number];

export function normalizeRemotePreviewEndpoint(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const normalized = normalizeFolioUrl(trimmed, "Folio 地址");
  if (normalized.ok) return normalized.url;
  return trimmed.replace(/\/+$/, "");
}

/**
 * INV-8 remote preview cache scope: display URL + actual API base + same-URL Folio `siteId` +
 * authorization generation (the host settings revision, or an explicit generation override).
 * Host/installation isolation is supplied by Paseo's per-host plugin QueryClient; never put
 * credentials or tokens in this non-secret key.
 */
export interface RemotePreviewSiteScope {
  siteKey: string;
  displayUrl: string;
  apiUrl: string;
  siteId: string;
  authGeneration: string;
}

export function buildRemotePreviewSiteScope(input: {
  siteKey?: string | null;
  siteUrl?: string | null;
  displayUrl?: string | null;
  apiUrl?: string | null;
  siteId?: string | null;
  authGeneration?: string | number | null;
}): RemotePreviewSiteScope {
  const legacy = normalizeRemotePreviewEndpoint(input.siteKey);
  const apiUrl = normalizeRemotePreviewEndpoint(input.apiUrl || input.siteKey || input.displayUrl || input.siteUrl);
  const displayUrl = normalizeRemotePreviewEndpoint(
    input.displayUrl || input.siteUrl || input.siteKey || input.apiUrl,
  );
  const siteId = typeof input.siteId === "string" ? input.siteId.trim() : "";
  const authGeneration =
    input.authGeneration === undefined || input.authGeneration === null
      ? ""
      : String(input.authGeneration).trim();
  return {
    siteKey: apiUrl || displayUrl || legacy,
    displayUrl,
    apiUrl,
    siteId,
    authGeneration,
  };
}

export function remotePreviewSiteScopeKey(scope: RemotePreviewSiteScope): string {
  return JSON.stringify([scope.displayUrl, scope.apiUrl, scope.siteId, scope.authGeneration]);
}

/**
 * Fail-closed comparison of a remote preview response's `site` against the currently expected
 * preview scope. Missing fields in minimal/legacy responses are accepted; any present mismatch
 * (including a same-URL `siteId` change) rejects the response.
 */
export function matchesRemotePreviewSite(
  site: { url?: string | null; healthUrl?: string | null; siteId?: string | null } | null | undefined,
  scope: RemotePreviewSiteScope,
): boolean {
  if (!site || typeof site !== "object") return true;
  const responseUrl = normalizeRemotePreviewEndpoint(site.url);
  const responseApiUrl = normalizeRemotePreviewEndpoint(site.healthUrl);
  const responseSiteId = typeof site.siteId === "string" ? site.siteId.trim() : "";
  if (responseUrl && scope.displayUrl && responseUrl !== scope.displayUrl) return false;
  if (responseApiUrl && scope.apiUrl && responseApiUrl !== scope.apiUrl) return false;
  if (responseSiteId && scope.siteId && responseSiteId !== scope.siteId) return false;
  return true;
}

export const remotePreviewExpectations = {
    /** Display site pinned when the preview query started; never an authorization input. */
    expectedSiteUrl: z.string().max(2048).optional(),
    /** Actual API base pinned when the preview query started. */
    expectedApiUrl: z.string().max(2048).optional(),
    /** Same-URL Folio `/health.siteId` pinned when known. */
    expectedSiteId: z.string().max(256).optional(),
    /** Host settings revision pinned when the preview query started (stale generation guard). */
    expectedConfigRevision: z.string().max(256).optional(),
};

export const remoteAttachmentPreviewInput = z.object({
    taskId: z.string().min(1).max(128),
    attachmentId: z.string().min(1).max(128),
    ...remotePreviewExpectations,
});

export const folioAttachmentHtmlRpc = defineRpc({
  name: "folio.attachment_html",
  input: remoteAttachmentPreviewInput,
  output: z.object({
    site: folioStatusSchema,
    result: z.discriminatedUnion("state", [
      z.object({
        state: z.literal("ready"),
        attachmentId: z.string().optional(),
        html: z.string(),
        sizeBytes: z.number().nonnegative(),
        mimeType: z.string(),
      }),
      z.object({
        state: z.literal("error"),
        code: z.enum(FOLIO_HTML_PREVIEW_ERROR_CODES),
        message: z.string(),
      }),
    ]),
  }),
});
export type FolioAttachmentHtmlOutput = z.infer<typeof folioAttachmentHtmlRpc.output>;

export const folioOrdinaryTaskActionInputSchema = z.object({
  taskId: z.string().min(1).max(128),
  action: z.enum(["approve_stage", "reject_stage", "accept_task", "reject_unstaged", "ask_comment"]),
  stageId: z.string().optional(),
  expectedRunId: z.string().nullable().optional(),
  targetStageId: z.string().optional(),
  note: z.string().optional(),
  nextAction: z.string().optional(),
});
export type FolioOrdinaryTaskActionInput = z.infer<typeof folioOrdinaryTaskActionInputSchema>;

export const folioOrdinaryTaskActionRpc = defineRpc({
  name: "folio.ordinary_task_action",
  input: folioOrdinaryTaskActionInputSchema,
  output: z.object({
    site: folioStatusSchema,
    result: z.union([
      z.object({
        state: z.literal("ok"),
        taskId: z.string(),
        status: z.string(),
        workflowState: z.string(),
        message: z.string(),
      }),
      folioTaskActionProblemSchema,
    ]),
  }),
});
export type FolioOrdinaryTaskActionOutput = z.infer<typeof folioOrdinaryTaskActionRpc.output>;
