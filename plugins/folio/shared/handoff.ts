import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { canvasStorageGenerationSchema } from "./canvas-settings.js";

/**
 * Contracts for the ordinary Conversation → Folio Canvas handoff.
 * Frozen technical contract v9 / task tsk_-CWLqCrvZudP. Client-side panel launch data
 * never enters persistent tab params: only a short one-use `draftId` does.
 */

export const CANVAS_HANDOFF_LAUNCH_MAX_ENTRIES = 20;
export const CANVAS_HANDOFF_LAUNCH_DRAFT_TTL_MS = 10 * 60 * 1000;

export const canvasHandoffLaunchSourceSchema = z.object({
  hostId: z.string().min(1),
  hostLabel: z.string().optional(),
  workspaceId: z.string().min(1),
  workspaceName: z.string().optional(),
  workspaceBranch: z.string().optional(),
  workspaceDirectory: z.string().optional(),
  agentId: z.string().min(1),
  agentTitle: z.string().optional(),
});
export type CanvasHandoffLaunchSource = z.infer<typeof canvasHandoffLaunchSourceSchema>;

export const canvasHandoffLaunchCardSchema = z.object({
  cardId: z.string().min(1),
  title: z.string().min(1),
  version: z.number().int().positive(),
});
export type CanvasHandoffLaunchCard = z.infer<typeof canvasHandoffLaunchCardSchema>;

export const canvasHandoffLaunchDraftSchema = z.object({
  storageGeneration: canvasStorageGenerationSchema,
  draftId: z.string().min(1),
  source: canvasHandoffLaunchSourceSchema,
  card: canvasHandoffLaunchCardSchema,
  createdAt: z.number().nonnegative(),
});
export type CanvasHandoffLaunchDraft = z.infer<typeof canvasHandoffLaunchDraftSchema>;

export const canvasHandoffSourceRefSchema = z.object({
  workspaceId: z.string().min(1).max(200),
  agentId: z.string().min(1).max(200),
});
export type CanvasHandoffSourceRef = z.infer<typeof canvasHandoffSourceRefSchema>;

/**
 * Per-card selection: one explicit version per card. `includeNotes` is opt-in per version.
 * A non-empty `originalAssetIds` means the user explicitly chose original images instead of
 * HTML (only offered when the inline HTML would exceed 2 MiB). Empty means self-contained HTML.
 */
export const canvasHandoffSelectionSchema = z.object({
  cardId: z.string().min(1),
  version: z.number().int().positive(),
  includeNotes: z.boolean().default(false),
  originalAssetIds: z.array(z.string().regex(/^ast_[a-f0-9]{12}$/)).max(8).default([]),
});
export type CanvasHandoffSelection = z.infer<typeof canvasHandoffSelectionSchema>;

export const canvasHandoffFileKindSchema = z.enum(["html", "original_image", "notes"]);
export type CanvasHandoffFileKind = z.infer<typeof canvasHandoffFileKindSchema>;

export const canvasHandoffPlannedFileSchema = z.object({
  kind: canvasHandoffFileKindSchema,
  cardId: z.string().min(1),
  version: z.number().int().positive(),
  filename: z.string().min(1),
  mimeType: z.string().min(1),
  byteLength: z.number().int().nonnegative(),
});
export type CanvasHandoffPlannedFile = z.infer<typeof canvasHandoffPlannedFileSchema>;

export const canvasHandoffOriginalImageSchema = z.object({
  assetId: z.string().min(1),
  filename: z.string().min(1),
  mimeType: z.string().optional(),
  byteLength: z.number().int().nonnegative().optional(),
  eligible: z.boolean(),
  reason: z.string().optional(),
});
export type CanvasHandoffOriginalImage = z.infer<typeof canvasHandoffOriginalImageSchema>;

export const canvasHandoffCardEvaluationSchema = z.object({
  cardId: z.string().min(1),
  title: z.string().min(1),
  version: z.number().int().positive(),
  /**
   * `ready`: HTML will be sent (or explicit original images are selected and valid).
   * `over_limit`: inline HTML exceeds 2 MiB; user must choose eligible original images.
   * `broken`: missing/corrupt asset or invalid HTML; cannot send this version.
   */
  state: z.enum(["ready", "over_limit", "broken", "invalid"]),
  message: z.string().optional(),
  htmlByteLength: z.number().int().nonnegative().optional(),
  imageCount: z.number().int().nonnegative().optional(),
  openNoteCount: z.number().int().nonnegative(),
  originalImages: z.array(canvasHandoffOriginalImageSchema).default([]),
});
export type CanvasHandoffCardEvaluation = z.infer<typeof canvasHandoffCardEvaluationSchema>;

const canvasHandoffProblemOptions = [
  z.object({ state: z.literal("missing_token"), message: z.string() }),
  z.object({ state: z.literal("unauthorized"), message: z.string() }),
  z.object({ state: z.literal("forbidden"), message: z.string() }),
  z.object({ state: z.literal("unavailable"), message: z.string() }),
  z.object({ state: z.literal("unexpected"), message: z.string() }),
  z.object({ state: z.literal("invalid_input"), message: z.string() }),
  z.object({ state: z.literal("source_invalid"), message: z.string() }),
  z.object({ state: z.literal("site_changed"), message: z.string() }),
  z.object({ state: z.literal("snapshot_changed"), message: z.string() }),
  z.object({ state: z.literal("storage_changed"), message: z.string() }),
  z.object({ state: z.literal("pending_check"), message: z.string() }),
] as const;

export const canvasHandoffProblemSchema = z.discriminatedUnion("state", [...canvasHandoffProblemOptions]);
export type CanvasHandoffProblem = z.infer<typeof canvasHandoffProblemSchema>;

export const canvasHandoffCandidateVersionSchema = z.object({
  version: z.number().int().positive(),
  summary: z.string().default(""),
  createdAt: z.string().optional(),
  byteLength: z.number().int().nonnegative().optional(),
  imageCount: z.number().int().nonnegative().default(0),
  openAnnotationCount: z.number().int().nonnegative().default(0),
});
export type CanvasHandoffCandidateVersion = z.infer<typeof canvasHandoffCandidateVersionSchema>;

export const canvasHandoffCandidateCardSchema = z.object({
  cardId: z.string().min(1),
  title: z.string().min(1),
  latestVersion: z.number().int().positive(),
  openAnnotationCount: z.number().int().nonnegative().default(0),
  versions: z.array(canvasHandoffCandidateVersionSchema).min(1),
});
export type CanvasHandoffCandidateCard = z.infer<typeof canvasHandoffCandidateCardSchema>;

export const canvasHandoffCandidatesInputSchema = canvasHandoffSourceRefSchema.extend({
  storageGeneration: canvasStorageGenerationSchema,
});
export type CanvasHandoffCandidatesInput = z.infer<typeof canvasHandoffCandidatesInputSchema>;

export const canvasHandoffCandidatesRpc = defineRpc({
  name: "folio.canvas_handoff_candidates",
  input: canvasHandoffCandidatesInputSchema,
  output: z.discriminatedUnion("state", [
    z.object({
      state: z.literal("ready"),
      source: z.object({
        workspaceId: z.string().min(1),
        agentId: z.string().min(1),
        workspaceName: z.string().optional(),
        agentTitle: z.string().optional(),
      }),
      cards: z.array(canvasHandoffCandidateCardSchema),
    }),
    z.object({ state: z.literal("unavailable"), message: z.string() }),
    z.object({ state: z.literal("unexpected"), message: z.string() }),
    z.object({ state: z.literal("invalid_input"), message: z.string() }),
    z.object({ state: z.literal("source_invalid"), message: z.string() }),
    z.object({ state: z.literal("storage_changed"), message: z.string() }),
  ]),
});
export type CanvasHandoffCandidates = z.infer<typeof canvasHandoffCandidatesRpc.output>;

export const canvasHandoffPreflightInputSchema = z.object({
  workspaceId: z.string().min(1),
  agentId: z.string().min(1),
  preflightGeneration: z.number().int().nonnegative(),
  selections: z.array(canvasHandoffSelectionSchema).min(1).max(32),
  storageGeneration: canvasStorageGenerationSchema,
});
export type CanvasHandoffPreflightInput = z.infer<typeof canvasHandoffPreflightInputSchema>;

export const canvasHandoffPreflightRpc = defineRpc({
  name: "folio.canvas_handoff_preflight",
  input: canvasHandoffPreflightInputSchema,
  output: z.discriminatedUnion("state", [
    z.object({
      state: z.literal("ready"),
      preflightGeneration: z.number().int().nonnegative(),
      source: canvasHandoffSourceRefSchema,
      cards: z.array(canvasHandoffCardEvaluationSchema),
      files: z.array(canvasHandoffPlannedFileSchema),
      /** Empty while any card row is invalid/over_limit/broken; submit requires a non-empty digest. */
      snapshotDigest: z.string(),
      confirmationId: z.string().uuid().optional(),
    }),
    ...canvasHandoffProblemOptions,
  ]),
});
export type CanvasHandoffPreflight = z.infer<typeof canvasHandoffPreflightRpc.output>;

export const canvasHandoffCreateInputSchema = z.object({
  title: z.string().min(1),
  projectId: z.string().min(1).optional(),
  description: z.string().optional(),
  acceptanceCriteria: z.string().optional(),
  priority: z.string().optional(),
  templateId: z.string().optional(),
  autoStart: z.boolean().optional(),
  wakeOnComplete: z.boolean().optional(),
  attachSession: z
    .object({
      agentId: z.string().optional(),
      serverId: z.string().optional(),
      connectionId: z.string().optional(),
      workspaceId: z.string().optional(),
      templateStageId: z.string().optional(),
      mode: z.enum(["adopt", "deliver"]).optional(),
      summary: z.string().optional(),
      nextAction: z.string().optional(),
    })
    .optional(),
});
export type CanvasHandoffCreateInput = z.infer<typeof canvasHandoffCreateInputSchema>;

export const canvasHandoffSubmitInputSchema = z.object({
  clientSubmissionId: z.string().min(1),
  source: canvasHandoffSourceRefSchema,
  storageGeneration: canvasStorageGenerationSchema,
  /** Must match the preflight generation the client confirmed for this source/selections. */
  preflightGeneration: z.number().int().nonnegative(),
  confirmationId: z.string().uuid(),
  /** Display site URL pinned when preflight ran; a change before submit must fail closed. */
  expectedSiteUrl: z.string().min(1),
  /** API base pinned when preflight ran; never re-resolved or redirected on submit. */
  expectedApiUrl: z.string().min(1),
  createInput: canvasHandoffCreateInputSchema,
  selections: z.array(canvasHandoffSelectionSchema).min(1).max(32),
  expectedSnapshotDigest: z.string().min(1),
});
export type CanvasHandoffSubmitInput = z.infer<typeof canvasHandoffSubmitInputSchema>;

export const canvasHandoffFileStatusSchema = z.enum(["pending", "uploaded", "failed", "unknown"]);
export type CanvasHandoffFileStatus = z.infer<typeof canvasHandoffFileStatusSchema>;

export const canvasHandoffFileReceiptSchema = canvasHandoffPlannedFileSchema.extend({
  status: canvasHandoffFileStatusSchema,
  attachmentId: z.string().optional(),
  message: z.string().optional(),
});
export type CanvasHandoffFileReceipt = z.infer<typeof canvasHandoffFileReceiptSchema>;

export const canvasHandoffOperationSchema = z.object({
  handoffId: z.string().min(1),
  clientSubmissionId: z.string().min(1),
  source: z.object({
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
    workspaceName: z.string().optional(),
    agentTitle: z.string().optional(),
  }),
  site: z.object({
    displayUrl: z.string(),
    apiUrl: z.string().optional(),
    siteId: z.string().optional(),
    projectId: z.string().optional(),
    projectName: z.string().optional(),
  }),
  title: z.string(),
  taskId: z.string().optional(),
  taskUrl: z.string().optional(),
  closed: z.boolean().optional(),
  createState: z.enum(["creating", "created", "create_unknown"]),
  createMessage: z.string().optional(),
  files: z.array(canvasHandoffFileReceiptSchema),
  willStart: z.boolean(),
  wakeRequested: z.boolean(),
  startState: z.enum(["not_requested", "waiting", "starting", "started", "observed", "failed", "forbidden", "unknown"]),
  startMessage: z.string().optional(),
  wakeState: z.enum(["not_requested", "registered", "failed", "unknown"]),
  wakeMessage: z.string().optional(),
  timelineMessage: z.string().optional(),
  blocked: z
    .object({
      reason: z.enum(["site_changed", "auth_revoked"]),
      message: z.string(),
    })
    .optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CanvasHandoffOperation = z.infer<typeof canvasHandoffOperationSchema>;

const canvasHandoffOperationOutputSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("ready"), operation: canvasHandoffOperationSchema }),
  ...canvasHandoffProblemOptions.map((schema) => schema.extend({ operation: canvasHandoffOperationSchema.optional() })),
]);

export const canvasHandoffSubmitRpc = defineRpc({
  name: "folio.canvas_handoff_submit",
  input: canvasHandoffSubmitInputSchema,
  output: canvasHandoffOperationOutputSchema,
});
export type CanvasHandoffSubmit = z.infer<typeof canvasHandoffSubmitRpc.output>;

export const canvasHandoffGetInputSchema = z
  .object({
    handoffId: z.string().min(1).optional(),
    clientSubmissionId: z.string().min(1).optional(),
  })
  .refine((value) => Boolean(value.handoffId || value.clientSubmissionId), {
    message: "需要 handoffId 或 clientSubmissionId。",
  });
export type CanvasHandoffGetInput = z.infer<typeof canvasHandoffGetInputSchema>;

export const canvasHandoffGetRpc = defineRpc({
  name: "folio.canvas_handoff_get",
  input: canvasHandoffGetInputSchema,
  output: z.discriminatedUnion("state", [
    z.object({ state: z.literal("ready"), operation: canvasHandoffOperationSchema }),
    z.object({ state: z.literal("not_found"), message: z.string() }),
    z.object({ state: z.literal("unavailable"), message: z.string() }),
    z.object({ state: z.literal("unexpected"), message: z.string() }),
    z.object({ state: z.literal("invalid_input"), message: z.string() }),
  ]),
});
export type CanvasHandoffGet = z.infer<typeof canvasHandoffGetRpc.output>;

const handoffOperationIdInputSchema = z.object({ handoffId: z.string().min(1) });
export type CanvasHandoffOperationIdInput = z.infer<typeof handoffOperationIdInputSchema>;

const canvasHandoffRetryUploadsInputSchema = handoffOperationIdInputSchema.extend({
  storageGeneration: canvasStorageGenerationSchema,
});
export type CanvasHandoffRetryUploadsInput = z.infer<typeof canvasHandoffRetryUploadsInputSchema>;

export const canvasHandoffReconcileRpc = defineRpc({
  name: "folio.canvas_handoff_reconcile",
  input: handoffOperationIdInputSchema,
  output: canvasHandoffOperationOutputSchema,
});
export type CanvasHandoffReconcile = z.infer<typeof canvasHandoffReconcileRpc.output>;

export const canvasHandoffRetryUploadsRpc = defineRpc({
  name: "folio.canvas_handoff_retry_uploads",
  input: canvasHandoffRetryUploadsInputSchema,
  output: canvasHandoffOperationOutputSchema,
});
export type CanvasHandoffRetryUploads = z.infer<typeof canvasHandoffRetryUploadsRpc.output>;

export const canvasHandoffStartRpc = defineRpc({
  name: "folio.canvas_handoff_start",
  input: handoffOperationIdInputSchema,
  output: canvasHandoffOperationOutputSchema,
});
export type CanvasHandoffStart = z.infer<typeof canvasHandoffStartRpc.output>;

export const canvasHandoffAbandonRpc = defineRpc({
  name: "folio.canvas_handoff_abandon",
  input: handoffOperationIdInputSchema,
  output: canvasHandoffOperationOutputSchema,
});
export type CanvasHandoffAbandon = z.infer<typeof canvasHandoffAbandonRpc.output>;
