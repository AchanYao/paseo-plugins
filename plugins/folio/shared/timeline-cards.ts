import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { folioStatusSchema } from "./contract.js";
import { remoteAttachmentPreviewInput, remotePreviewExpectations } from "./review-brief.js";

export const FOLIO_TOOL_CARD_KIND = "folio-tool-card";
export const FOLIO_TOOL_CARD_VERSION = 1;
export const FOLIO_TOOL_CARD_TRANSFORMER_ID = "folio-tool-card-transform";

export const MAX_TIMELINE_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_TIMELINE_ATTACHMENTS = 20;
export const MAX_TIMELINE_BODY_CHARS = 16_000;
export const MAX_TIMELINE_RAW_CHARS = 12_000;

export const SAFE_ENTITY_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const TASK_ID_RE = /^tsk_[A-Za-z0-9_-]+$/;
export const ATTACHMENT_ID_RE = /^att_[A-Za-z0-9_-]+$/;

export const ALLOWED_RASTER_MIMES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
] as const;

export type FolioRasterMimeType = (typeof ALLOWED_RASTER_MIMES)[number];

export const FOLIO_TOOL_CARD_ACTIONS = [
  "add_comment",
  "deliver_stage",
  "submit_review_brief",
  "reject_stage",
  "add_evidence",
  "shell_upload",
] as const;

export type FolioToolCardAction = (typeof FOLIO_TOOL_CARD_ACTIONS)[number];

export const folioTimelineAttachmentMetaSchema = z.object({
  id: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().nonnegative().nullable(),
});
export type FolioTimelineAttachmentMeta = z.infer<typeof folioTimelineAttachmentMetaSchema>;

export const folioBriefSectionSchema = z.object({
  id: z.string(),
  heading: z.string(),
  summary: z.string(),
  body: z.string(),
  collapsedByDefault: z.boolean().optional(),
});
export type FolioBriefSection = z.infer<typeof folioBriefSectionSchema>;

export const folioBriefDecisionSchema = z.object({
  id: z.string(),
  prompt: z.string(),
  options: z.array(z.string()),
});
export type FolioBriefDecision = z.infer<typeof folioBriefDecisionSchema>;

export const folioToolCardDataSchema = z.object({
  action: z.enum(FOLIO_TOOL_CARD_ACTIONS),
  status: z.enum(["running", "completed", "failed", "canceled"]),
  toolName: z.string(),
  callId: z.string(),
  taskId: z.string(),
  entityId: z.string(),
  stageRunId: z.string(),
  commentKind: z.string(),
  commentStatus: z.string(),
  scopeLabel: z.string(),
  title: z.string(),
  body: z.string(),
  summary: z.string(),
  nextAction: z.string(),
  fromStage: z.string(),
  toStage: z.string(),
  briefKind: z.string(),
  briefApprovalEffect: z.string(),
  briefBottomLine: z.string(),
  briefRev: z.number().int().positive().nullable().optional(),
  briefSections: z.array(folioBriefSectionSchema),
  briefDecisions: z.array(folioBriefDecisionSchema),
  evidenceKind: z.string(),
  evidenceStatus: z.string(),
  command: z.string(),
  commitSha: z.string(),
  exitCode: z.number().nullable(),
  attachmentIds: z.array(z.string()),
  attachmentsMeta: z.array(folioTimelineAttachmentMetaSchema),
  errorText: z.string(),
  rawPreview: z.string(),
  truncated: z.boolean(),
  isShellUpload: z.boolean(),
});

export type FolioToolCardData = z.infer<typeof folioToolCardDataSchema>;

const hydrateProblemOptions = [
  z.object({ state: z.literal("missing_token"), message: z.string() }),
  z.object({ state: z.literal("unauthorized"), message: z.string() }),
  z.object({ state: z.literal("forbidden"), message: z.string() }),
  z.object({ state: z.literal("not_found"), message: z.string() }),
  z.object({ state: z.literal("unavailable"), message: z.string() }),
  z.object({ state: z.literal("invalid_input"), message: z.string() }),
  z.object({ state: z.literal("unexpected"), message: z.string() }),
] as const;

export const folioTimelineHydratePayloadSchema = z.object({
  folioUrl: z.string(),
  entityId: z.string().optional(),
  title: z.string().optional(),
  body: z.string().optional(),
  summary: z.string().optional(),
  nextAction: z.string().optional(),
  commentKind: z.string().optional(),
  commentStatus: z.string().optional(),
  scopeLabel: z.string().optional(),
  fromStage: z.string().optional(),
  toStage: z.string().optional(),
  briefKind: z.string().optional(),
  briefApprovalEffect: z.string().optional(),
  briefBottomLine: z.string().optional(),
  briefRev: z.number().int().positive().nullable().optional(),
  briefSections: z.array(folioBriefSectionSchema).optional(),
  briefDecisions: z.array(folioBriefDecisionSchema).optional(),
  evidenceKind: z.string().optional(),
  evidenceStatus: z.string().optional(),
  command: z.string().optional(),
  commitSha: z.string().optional(),
  attachments: z.array(folioTimelineAttachmentMetaSchema),
});

export type FolioTimelineHydratePayload = z.infer<typeof folioTimelineHydratePayloadSchema>;

export const folioTimelineHydrateRpc = defineRpc({
  name: "folio.timeline_hydrate",
  input: z.object({
    taskId: z.string().min(1).max(128),
    action: z.enum(FOLIO_TOOL_CARD_ACTIONS),
    entityId: z.string().max(128).optional(),
    stageRunId: z.string().max(128).optional(),
    attachmentIds: z.array(z.string().max(128)).max(MAX_TIMELINE_ATTACHMENTS).optional(),
    needContent: z.boolean().optional(),
    ...remotePreviewExpectations,
  }),
  output: z.object({
    site: folioStatusSchema,
    result: z.discriminatedUnion("state", [
      z.object({ state: z.literal("ready"), data: folioTimelineHydratePayloadSchema }),
      ...hydrateProblemOptions,
    ]),
  }),
});

export type FolioTimelineHydrateResult = z.infer<typeof folioTimelineHydrateRpc.output>["result"];

export const folioAttachmentBytesRpc = defineRpc({
  name: "folio.attachment_bytes",
  input: remoteAttachmentPreviewInput,
  output: z.instanceof(Uint8Array),
});

export const ATTACHMENT_ERROR_PREFIXES = {
  tooLarge: "[TOO_LARGE]",
  notRaster: "[NOT_RASTER]",
  timeout: "[TIMEOUT]",
  unauthorized: "[UNAUTHORIZED]",
  forbidden: "[FORBIDDEN]",
  notFound: "[NOT_FOUND]",
  gone: "[GONE]",
  offline: "[OFFLINE]",
  redirect: "[REDIRECT]",
  invalidInput: "[INVALID_INPUT]",
} as const;
