import { defineAttachmentSource, defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { canvasStorageGenerationSchema } from "../canvas-settings.js";

export const CANVAS_CARD_TIMELINE_KIND = "canvas-card";
export const CANVAS_CARD_TIMELINE_VERSION = 1;
export const CANVAS_TOOL_CALL_TIMELINE_KIND = "canvas-tool-call";
export const CANVAS_TOOL_CALL_TIMELINE_VERSION = 1;
export const CANVAS_REVIEW_PANEL_ID = "canvas-review";
export const CANVAS_ATTACHMENT_SOURCE_ID = "canvas-annotations";

export const CANVAS_TOOL_NAMES = [
  "canvas_create",
  "canvas_create_review",
  "canvas_read",
  "canvas_patch",
  "canvas_get_annotations",
  "canvas_export_folio_attachment",
] as const;
export type CanvasToolName = (typeof CANVAS_TOOL_NAMES)[number];

export const FOLIO_TASK_ID_LABEL = "folio.task_id";

export const canvasToolNameSchema = z.enum(CANVAS_TOOL_NAMES);

export const canvasToolCallStatusSchema = z.enum(["running", "completed", "failed", "canceled"]);
export type CanvasToolCallStatus = z.infer<typeof canvasToolCallStatusSchema>;

export const canvasToolCallPhaseSchema = z.enum(["streaming", "complete"]);
export type CanvasToolCallPhase = z.infer<typeof canvasToolCallPhaseSchema>;

export const canvasToolCallSummaryFieldSchema = z.object({
  label: z.string().min(1).max(40),
  value: z.string().max(160),
});
export type CanvasToolCallSummaryField = z.infer<typeof canvasToolCallSummaryFieldSchema>;

export const canvasToolCallTimelineDataSchema = z.object({
  callId: z.string().min(1).max(200),
  toolName: canvasToolNameSchema,
  actionLabel: z.string().min(1).max(40),
  rawName: z.string().max(240),
  server: z.string().max(120).optional(),
  status: canvasToolCallStatusSchema,
  phase: canvasToolCallPhaseSchema,
  targetSummary: z.string().max(200).optional(),
  detailFields: z.array(canvasToolCallSummaryFieldSchema).max(12).optional(),
  inputPreview: z.string().max(1200).optional(),
  outputPreview: z.string().max(1200).optional(),
  errorMessage: z.string().max(1200).optional(),
});
export type CanvasToolCallTimelineData = z.infer<typeof canvasToolCallTimelineDataSchema>;
export const MAX_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_TIMELINE_DATA_BYTES = 60 * 1024;
export const MAX_VERSIONS_PER_CARD = 200;
export const MAX_ANNOTATIONS_PER_CARD = 500;
export const MAX_EDITS_PER_PATCH = 50;
export const MAX_RESOLVED_IDS_PER_PATCH = 100;
export const MAX_ASSET_BYTES = 8 * 1024 * 1024;
export const MAX_CARD_ASSETS_TOTAL_BYTES = 24 * 1024 * 1024;
export const MAX_ASSETS_PER_CARD = 8;
export const ASSET_CHUNK_MAX_BASE64_CHARS = 1024 * 1024;
export const CARD_ID_REGEX = /^crd_[a-zA-Z0-9_-]{4,48}$/;
export const ASSET_ID_REGEX = /^ast_[a-f0-9]{12}$/;

export const ALLOWED_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
] as const;
export const canvasAssetMimeTypeSchema = z.enum(ALLOWED_IMAGE_MIME_TYPES);
export type CanvasAssetMimeType = z.infer<typeof canvasAssetMimeTypeSchema>;

export const cardIdSchema = z.string().regex(CARD_ID_REGEX, "无效的画布编号");
export const assetIdSchema = z.string().regex(ASSET_ID_REGEX, "无效的画布资产编号");
export const workspaceIdSchema = z.string().trim().min(1).max(200);

export const canvasCardAssetSchema = z.object({
  assetId: assetIdSchema,
  mimeType: canvasAssetMimeTypeSchema,
  byteLength: z.number().int().positive().max(MAX_ASSET_BYTES),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});
export type CanvasCardAsset = z.infer<typeof canvasCardAssetSchema>;

export const canvasModeSchema = z.enum(["interact", "annotate", "box"]);
export type CanvasMode = z.infer<typeof canvasModeSchema>;

export const canvasSourceTypeSchema = z.enum(["html"]);
export type CanvasSourceType = z.infer<typeof canvasSourceTypeSchema>;

export const annotationRectSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  width: z.number().finite().min(0),
  height: z.number().finite().min(0),
});
export type AnnotationRect = z.infer<typeof annotationRectSchema>;

export const semanticMetaValueSchema = z.union([z.string().max(240), z.number().finite(), z.boolean()]);
export type SemanticMetaValue = z.infer<typeof semanticMetaValueSchema>;

export const semanticMetaSchema = z
  .record(z.string().max(64), semanticMetaValueSchema)
  .refine((obj) => Object.keys(obj).length <= 24, "semanticMeta 最多包含 24 个字段");

export const annotationTargetSchema = z.object({
  kind: z.enum(["semantic", "dom", "box"]),
  label: z.string().min(1).max(200),
  semanticId: z.string().max(160).optional(),
  semanticRole: z.string().max(120).optional(),
  semanticMeta: semanticMetaSchema.optional(),
  selector: z.string().max(400).optional(),
  tagName: z.string().max(64).optional(),
  textExcerpt: z.string().max(240).optional(),
  rect: annotationRectSchema,
});
export type AnnotationTarget = z.infer<typeof annotationTargetSchema>;

export const ANNOTATION_QUICK_TAGS = [
  "构图/裁剪",
  "字号/对比度",
  "节奏偏慢",
  "文案调整",
  "确认通过",
] as const;
export type AnnotationQuickTag = (typeof ANNOTATION_QUICK_TAGS)[number];

export const decisionChoiceSchema = z.object({
  optionId: z.string().trim().min(1).max(120),
  optionLabel: z.string().trim().min(1).max(200),
});
export type DecisionChoice = z.infer<typeof decisionChoiceSchema>;

export const annotationStatusSchema = z.enum(["open", "resolved"]);
export type AnnotationStatus = z.infer<typeof annotationStatusSchema>;

export const canvasAnnotationSchema = z.object({
  id: z.string().min(1),
  number: z.number().int().positive(),
  version: z.number().int().positive(),
  status: annotationStatusSchema,
  resolvedInVersion: z.number().int().positive().optional(),
  comment: z.string().min(1).max(4000),
  target: annotationTargetSchema,
  timecodeSec: z.number().finite().min(0).max(86_400 * 7).optional(),
  timecodeLabel: z.string().trim().min(1).max(32).optional(),
  tag: z.string().trim().min(1).max(60).optional(),
  decisionChoice: decisionChoiceSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CanvasAnnotation = z.infer<typeof canvasAnnotationSchema>;

export const canvasVersionSummarySchema = z.object({
  version: z.number().int().positive(),
  summary: z.string(),
  createdAt: z.string(),
  byteLength: z.number().int().nonnegative(),
});
export type CanvasVersionSummary = z.infer<typeof canvasVersionSummarySchema>;

export const canvasCardSummarySchema = z.object({
  cardId: z.string().min(1),
  workspaceId: z.string().min(1),
  agentId: z.string(),
  title: z.string().min(1),
  sourceType: canvasSourceTypeSchema.default("html"),
  boardId: z.string().optional(),
  folioTaskId: z.string().min(1).max(160).optional(),
  latestVersion: z.number().int().positive(),
  openAnnotationCount: z.number().int().nonnegative(),
  resolvedAnnotationCount: z.number().int().nonnegative(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CanvasCardSummary = z.infer<typeof canvasCardSummarySchema>;

export const canvasCardDetailSchema = z.object({
  cardId: z.string().min(1),
  workspaceId: z.string().min(1),
  agentId: z.string(),
  title: z.string().min(1),
  sourceType: canvasSourceTypeSchema.default("html"),
  boardId: z.string().optional(),
  folioTaskId: z.string().min(1).max(160).optional(),
  latestVersion: z.number().int().positive(),
  activeVersion: z.number().int().positive(),
  html: z.string(),
  assets: z.array(canvasCardAssetSchema).optional(),
  versions: z.array(canvasVersionSummarySchema),
  annotations: z.array(canvasAnnotationSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CanvasCardDetail = z.infer<typeof canvasCardDetailSchema>;

export const canvasTimelineCardDataSchema = z.object({
  cardId: z.string().min(1),
  workspaceId: z.string().min(1),
  title: z.string().min(1),
  initialVersion: z.number().int().positive(),
  createdAt: z.string(),
});
export type CanvasTimelineCardData = z.infer<typeof canvasTimelineCardDataSchema>;

export const canvasReviewPanelParamsSchema = z.object({
  cardId: cardIdSchema.optional(),
  version: z.number().int().positive().optional(),
  agentId: z.string().min(1).max(200).optional(),
});
export type CanvasReviewPanelParams = z.infer<typeof canvasReviewPanelParamsSchema>;

export const canvasGetCardRpc = defineRpc({
  name: "canvas.card.get",
  input: z.object({
    storageGeneration: canvasStorageGenerationSchema,
    workspaceId: workspaceIdSchema,
    cardId: cardIdSchema,
    version: z.number().int().positive().optional(),
  }),
  output: z.object({
    found: z.boolean(),
    card: canvasCardDetailSchema.nullable(),
  }),
});

export const canvasGetAssetRpc = defineRpc({
  name: "canvas.asset.get",
  input: z.object({
    storageGeneration: canvasStorageGenerationSchema,
    workspaceId: workspaceIdSchema,
    cardId: cardIdSchema,
    assetId: assetIdSchema,
  }),
  output: z.instanceof(Uint8Array),
});

export const canvasListCardsRpc = defineRpc({
  name: "canvas.card.list",
  input: z.object({
    storageGeneration: canvasStorageGenerationSchema,
    workspaceId: workspaceIdSchema,
    agentId: z.string().min(1).max(200).optional(),
  }),
  output: z.object({
    cards: z.array(canvasCardSummarySchema),
  }),
});

export const canvasAddAnnotationRpc = defineRpc({
  name: "canvas.annotation.add",
  input: z.object({
    storageGeneration: canvasStorageGenerationSchema,
    workspaceId: workspaceIdSchema,
    cardId: cardIdSchema,
    version: z.number().int().positive(),
    comment: z.string().trim().min(1).max(4000),
    target: annotationTargetSchema,
    timecodeSec: z.number().finite().min(0).max(86_400 * 7).optional(),
    timecodeLabel: z.string().trim().min(1).max(32).optional(),
    tag: z.string().trim().min(1).max(60).optional(),
    decisionChoice: decisionChoiceSchema.optional(),
  }),
  output: z.object({
    card: canvasCardDetailSchema,
    annotation: canvasAnnotationSchema,
  }),
});

export const canvasUpdateAnnotationRpc = defineRpc({
  name: "canvas.annotation.update",
  input: z.object({
    storageGeneration: canvasStorageGenerationSchema,
    workspaceId: workspaceIdSchema,
    cardId: cardIdSchema,
    annotationId: z.string().min(1).max(100),
    comment: z.string().trim().min(1).max(4000).optional(),
    status: annotationStatusSchema.optional(),
    tag: z.string().trim().max(60).nullable().optional(),
  }),
  output: z.object({
    card: canvasCardDetailSchema,
    annotation: canvasAnnotationSchema,
  }),
});

export const canvasDeleteAnnotationRpc = defineRpc({
  name: "canvas.annotation.delete",
  input: z.object({
    storageGeneration: canvasStorageGenerationSchema,
    workspaceId: workspaceIdSchema,
    cardId: cardIdSchema,
    annotationId: z.string().min(1).max(100),
  }),
  output: z.object({
    card: canvasCardDetailSchema,
  }),
});

export const canvasAttachmentItemSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  url: z.url(),
  text: z.string(),
  resourceType: z.string(),
});
export type CanvasAttachmentItem = z.infer<typeof canvasAttachmentItemSchema>;

export const canvasSearchAttachmentsRpc = defineRpc({
  name: "canvas.attachments.search",
  input: z.object({
    query: z.string().max(200),
  }),
  output: z.object({
    items: z.array(canvasAttachmentItemSchema),
  }),
});

export const canvasAttachmentSource = defineAttachmentSource({
  id: CANVAS_ATTACHMENT_SOURCE_ID,
  title: "画布批注",
  icon: "MessageSquarePlus",
  pickerTitle: "附加画布批注",
  searchPlaceholder: "按画布标题或编号搜索",
  search: canvasSearchAttachmentsRpc,
});

export const canvasStorageInfoRpc = defineRpc({
  name: "canvas.storage.info",
  input: z.object({
    storageGeneration: canvasStorageGenerationSchema,
    workspaceId: workspaceIdSchema.optional(),
  }),
  output: z.object({
    baseDir: z.string(),
    resolvedWorkspaceDir: z.string(),
    isCustom: z.boolean(),
    error: z.string().optional(),
  }),
});

export const stageRunIdSchema = z.string().regex(/^run_[A-Za-z0-9_-]{1,120}$/);
export const stageTaskIdSchema = z.string().regex(/^tsk_[A-Za-z0-9_-]{1,120}$/);

export const canvasStageIntentSchema = z.object({
  cardId: cardIdSchema,
  version: z.number().int().positive(),
  expectedRunId: stageRunIdSchema,
  assetId: assetIdSchema.optional(),
  filename: z.string().trim().min(1).max(160).optional(),
});

export const canvasStageReceiptSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("uploaded"),
    taskId: stageTaskIdSchema,
    taskUrl: z.string(),
    attachmentId: z.string().min(1),
    filename: z.string(),
    mimeType: z.string(),
    byteLength: z.number().int().positive(),
    stageRunId: stageRunIdSchema.nullable(),
    expectedRunId: stageRunIdSchema,
  }),
  z.object({
    state: z.literal("unknown"),
    taskId: stageTaskIdSchema,
    taskUrl: z.string(),
    message: z.string(),
  }),
  z.object({
    state: z.literal("rejected"),
    message: z.string(),
    currentRunId: stageRunIdSchema.optional(),
  }),
]);
export type CanvasStageReceipt = z.infer<typeof canvasStageReceiptSchema>;

export const canvasStageBindingRpc = defineRpc({
  name: "canvas.folio.binding",
  input: z.object({ storageGeneration: canvasStorageGenerationSchema, workspaceId: workspaceIdSchema, cardId: cardIdSchema, agentId: z.string().min(1).max(200) }),
  output: z.object({ taskId: stageTaskIdSchema, initialRunId: stageRunIdSchema.nullable(), taskUrl: z.string().optional() }).nullable(),
});

export const canvasExportFolioAttachmentRpc = defineRpc({
  name: "canvas.folio.export_attachment",
  input: canvasStageIntentSchema.extend({ workspaceId: workspaceIdSchema, storageGeneration: canvasStorageGenerationSchema }),
  output: canvasStageReceiptSchema,
});

export const canvasWatchCardEventSchema = z.object({
  type: z.enum(["card-updated", "annotations-updated"]),
  workspaceId: workspaceIdSchema,
  cardId: cardIdSchema,
  latestVersion: z.number().int().positive(),
  updatedAt: z.string(),
});
export type CanvasWatchCardEvent = z.infer<typeof canvasWatchCardEventSchema>;

export const canvasWatchCardSub = defineSubscription({
  name: "canvas.card.watch",
  input: z.object({
    storageGeneration: canvasStorageGenerationSchema,
    workspaceId: workspaceIdSchema,
    cardId: cardIdSchema.optional(),
  }),
  event: canvasWatchCardEventSchema.extend({ storageGeneration: canvasStorageGenerationSchema }),
});
