import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  folioSlashCommandSnapshotSchema,
  folioTemplateShortcutSchema,
} from "./template-shortcuts.js";
import { URL_SOURCES } from "./url.js";
import { DEFAULT_FOLIO_CANVAS_SETTINGS, folioCanvasSettingsSchema } from "./canvas-settings.js";

export const folioSettings = defineSettings({
  id: "folio",
  scope: "host",
  version: 1,
  // The host uses {} for both a missing document and explicit reset. A non-empty
  // legacy document must be migrated offline, not silently pointed at the default root.
  schema: z.preprocess((value) => value && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value as object).length === 0 ? { canvas: DEFAULT_FOLIO_CANVAS_SETTINGS } : value, z.object({
    // Empty means "no saved site", so host env and personal config can supply one.
    // Stay on version 1 so a saved document from before `token` existed still loads.
    url: z.string().default(""),
    healthUrl: z.string().default(""),
    token: z.string().default(""),
    // Default on so interactive conversations can ask the agent to create tasks.
    enableAgentTools: z.boolean().default(true),
    // Optional per-template shortcuts injected as dedicated agent tools and slash commands.
    templateShortcuts: z.array(folioTemplateShortcutSchema).default([]),
    canvas: folioCanvasSettingsSchema,
  })),
});

type FolioSettingsValues = z.output<typeof folioSettings.schema>;

export function buildFolioSettingsSavePayload(values: FolioSettingsValues, changes: Partial<FolioSettingsValues>): FolioSettingsValues {
  return folioSettings.schema.parse({ ...values, ...changes });
}

export const folioCapabilitiesSchema = z.object({
  reviewBriefs: z.number().optional(),
  reviewBriefAttachments: z.number().optional(),
  adminAccept: z.boolean().optional(),
  fineGrainedTokens: z.number().optional(),
  sessionWatches: z.number().optional(),
  sessionWatchHandoff: z.number().optional(),
});
export type FolioCapabilities = z.infer<typeof folioCapabilitiesSchema>;

export const folioStatusSchema = z.object({
  state: z.enum(["online", "offline", "error"]),
  url: z.string(),
  healthUrl: z.string(),
  siteId: z.string().optional(),
  demo: z.boolean().nullable(),
  sdk: z.string(),
  message: z.string(),
  checkedAt: z.string(),
  urlSource: z.enum(URL_SOURCES),
  capabilities: folioCapabilitiesSchema.optional(),
});

export const folioStatusRpc = defineRpc({
  name: "folio.status",
  input: z.object({}),
  output: folioStatusSchema,
});

export type FolioStatus = z.infer<typeof folioStatusSchema>;

export const folioBoardBriefSummarySchema = z.object({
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
export type FolioBoardBriefSummary = z.infer<typeof folioBoardBriefSummarySchema>;

export const folioBoardTaskSchema = z.object({
  id: z.string(),
  title: z.string(),
  projectId: z.string().optional(),
  projectName: z.string(),
  status: z.string(),
  workflowState: z.string(),
  priority: z.string().optional(),
  nextAction: z.string(),
  updatedAt: z.string(),
  attention: z.object({
    reason: z.string(),
    stageName: z.string(),
    stageKind: z.string(),
    currentStageId: z.string().nullable().optional(),
    currentRunId: z.string().nullable().optional(),
    briefSummary: folioBoardBriefSummarySchema.nullable().optional(),
  }).nullable(),
  currentStageName: z.string().nullable().optional(),
  currentStageKind: z.string().nullable().optional(),
});

export type FolioBoardTask = z.infer<typeof folioBoardTaskSchema>;

export const folioBoardScopeSchema = z.enum(["active", "all"]);
export type FolioBoardScope = z.infer<typeof folioBoardScopeSchema>;

export const folioBoardRpc = defineRpc({
  name: "folio.board",
  input: z.object({
    scope: folioBoardScopeSchema.optional(),
    force: z.boolean().optional(),
  }),
  output: z.object({
    site: folioStatusSchema,
    tasks: z.discriminatedUnion("state", [
      z.object({ state: z.literal("ready"), items: z.array(folioBoardTaskSchema) }),
      z.object({ state: z.literal("missing_token"), message: z.string() }),
      z.object({ state: z.literal("unauthorized"), message: z.string() }),
      z.object({ state: z.literal("forbidden"), message: z.string() }),
      z.object({ state: z.literal("unavailable"), message: z.string() }),
      z.object({ state: z.literal("unexpected"), message: z.string() }),
    ]),
  }),
});

export type FolioBoard = z.infer<typeof folioBoardRpc.output>;

export const folioBoardStateEventSchema = z.object({
  version: z.number(),
  state: z.enum(["ready", "missing_token", "unauthorized", "forbidden", "unavailable", "unexpected"]),
  attentionCount: z.number(),
  activeCount: z.number(),
  checkedAt: z.string(),
  message: z.string(),
  siteUrl: z.string(),
  siteState: z.enum(["online", "offline", "error"]),
});
export type FolioBoardStateEvent = z.infer<typeof folioBoardStateEventSchema>;

export const folioBoardStateSub = defineSubscription({
  name: "folio.board_state",
  input: z.object({
    kind: z.enum(["sidebar", "board"]).optional(),
  }),
  event: folioBoardStateEventSchema,
});

const folioProblemOptions = [
  z.object({ state: z.literal("missing_token"), message: z.string() }),
  z.object({ state: z.literal("unauthorized"), message: z.string() }),
  z.object({ state: z.literal("forbidden"), message: z.string() }),
  z.object({ state: z.literal("unavailable"), message: z.string() }),
  z.object({ state: z.literal("unexpected"), message: z.string() }),
  z.object({ state: z.literal("invalid_input"), message: z.string() }),
] as const;

export const folioProblemSchema = z.discriminatedUnion("state", [...folioProblemOptions]);
export type FolioProblem = z.infer<typeof folioProblemSchema>;

export const folioStageSummarySchema = z.object({
  id: z.string(),
  position: z.number(),
  name: z.string(),
  kind: z.string(),
  isolateWorkspace: z.boolean(),
  autoAdvance: z.boolean(),
  allowAgentDispatch: z.boolean().optional(),
});
export type FolioStageSummary = z.infer<typeof folioStageSummarySchema>;

export const folioAttachModeSchema = z.enum(["adopt", "deliver"]);
export type FolioAttachMode = z.infer<typeof folioAttachModeSchema>;

export const folioAttachSessionInputSchema = z.object({
  agentId: z.string().optional(),
  serverId: z.string().optional(),
  connectionId: z.string().optional(),
  workspaceId: z.string().optional(),
  templateStageId: z.string().optional(),
  mode: folioAttachModeSchema.optional(),
  summary: z.string().optional(),
  nextAction: z.string().optional(),
});
export type FolioAttachSessionInput = z.infer<typeof folioAttachSessionInputSchema>;

export const folioProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  summary: z.string(),
  isDefault: z.boolean(),
  defaultTemplateId: z.string().nullable(),
  defaultCwd: z.string(),
  defaultTemplateStages: z.array(folioStageSummarySchema).optional(),
});
export type FolioProject = z.infer<typeof folioProjectSchema>;

export const folioTemplateSchema = z.object({
  id: z.string(),
  name: z.string(),
  stages: z.array(folioStageSummarySchema).optional(),
});
export type FolioTemplate = z.infer<typeof folioTemplateSchema>;

export const folioCreateMetaResultSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("ready"),
    projects: z.array(folioProjectSchema),
    templates: z.array(folioTemplateSchema),
    supportsAttachSession: z.boolean().optional(),
  }),
  ...folioProblemOptions,
]);
export type FolioCreateMetaResult = z.infer<typeof folioCreateMetaResultSchema>;

export const folioCreateMetaRpc = defineRpc({
  name: "folio.create_meta",
  input: z.object({}),
  output: z.object({
    site: folioStatusSchema,
    meta: folioCreateMetaResultSchema,
  }),
});
export type FolioCreateMeta = z.infer<typeof folioCreateMetaRpc.output>;

export const folioCreatedTaskSchema = z.object({
  id: z.string(),
  title: z.string(),
  projectId: z.string(),
  projectName: z.string(),
});
export type FolioCreatedTask = z.infer<typeof folioCreatedTaskSchema>;

export const folioWakeStatusSchema = z.enum(["registered", "not_registered", "unknown"]);
export type FolioWakeStatus = z.infer<typeof folioWakeStatusSchema>;

export const folioCreateTaskResultSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("created"),
    task: folioCreatedTaskSchema,
    started: z.boolean(),
    startError: z.string(),
    autoStart: z.boolean(),
    timelineWarning: z.string(),
    wakeRegistered: z.boolean().optional(),
    wakeStatus: folioWakeStatusSchema.optional(),
    wakeNote: z.string().optional(),
    attachedStageId: z.string().optional(),
    attachedStageName: z.string().optional(),
    attachMode: folioAttachModeSchema.optional(),
    attachedAgentId: z.string().optional(),
    skippedStageCount: z.number().optional(),
    workflowState: z.string().optional(),
    currentStageName: z.string().optional(),
    labelSyncWarning: z.string().optional(),
  }),
  ...folioProblemOptions,
]);
export type FolioCreateTaskResult = z.infer<typeof folioCreateTaskResultSchema>;

export const folioCreateTaskInputSchema = z.object({
  title: z.string(),
  projectId: z.string().optional(),
  description: z.string().optional(),
  acceptanceCriteria: z.string().optional(),
  nextAction: z.string().optional(),
  priority: z.string().optional(),
  templateId: z.string().optional(),
  autoStart: z.boolean().optional(),
  verifyTemplateExists: z.boolean().optional(),
  shortcutLabel: z.string().optional(),
  wakeOnComplete: z.boolean().optional(),
  attachSession: folioAttachSessionInputSchema.optional(),
  workspacePath: z.string().optional(),
  agentId: z.string().optional(),
  agentTitle: z.string().optional(),
  hostId: z.string().optional(),
  hostLabel: z.string().optional(),
  workspaceId: z.string().optional(),
  workspaceName: z.string().optional(),
  workspaceBranch: z.string().optional(),
  selectionRole: z.enum(["user", "assistant"]).optional(),
  selectionMessageId: z.string().optional(),
});
export type FolioCreateTaskInput = z.infer<typeof folioCreateTaskInputSchema>;

export const folioCreateTaskRpc = defineRpc({
  name: "folio.create_task",
  input: folioCreateTaskInputSchema,
  output: z.object({
    site: folioStatusSchema,
    result: folioCreateTaskResultSchema,
  }),
});
export type FolioCreateTask = z.infer<typeof folioCreateTaskRpc.output>;

export const FOLIO_TASK_CARD_KIND = "folio-task-created";
export const FOLIO_TASK_CARD_VERSION = 1;

export const folioTaskCardSchema = z.object({
  taskId: z.string(),
  title: z.string(),
  projectName: z.string(),
  started: z.boolean(),
  autoStart: z.boolean(),
  startError: z.string(),
  startDeferredForAttachments: z.boolean().optional(),
  folioUrl: z.string(),
  wakeEnabled: z.boolean().optional(),
  wakeStatus: folioWakeStatusSchema.optional(),
  wakeNote: z.string().optional(),
  attachedStageId: z.string().optional(),
  attachedStageName: z.string().optional(),
  attachMode: folioAttachModeSchema.optional(),
  attachedAgentId: z.string().optional(),
  skippedStageCount: z.number().optional(),
  workflowState: z.string().optional(),
  currentStageName: z.string().optional(),
  labelSyncWarning: z.string().optional(),
});
export type FolioTaskCard = z.infer<typeof folioTaskCardSchema>;

export const folioTemplateShortcutsSub = defineSubscription({
  name: "folio.template_shortcuts",
  input: z.object({}),
  event: z.object({
    shortcuts: z.array(folioSlashCommandSnapshotSchema),
  }),
});

export const folioCreatePanelParamsSchema = z.object({
  templateId: z.string().optional(),
  projectId: z.string().optional(),
  draftId: z.string().optional(),
  canvasDraftId: z.string().optional(),
});
export type FolioCreatePanelParams = z.infer<typeof folioCreatePanelParamsSchema>;

export const FOLIO_REVIEW_BRIEF_PANEL_ID = "review-brief";

export const folioReviewBriefPanelParamsSchema = z.object({
  taskId: z.string().trim().min(1),
  sourceAgentId: z.string().trim().min(1).optional(),
});
export type FolioReviewBriefPanelParams = z.infer<typeof folioReviewBriefPanelParamsSchema>;

export const FOLIO_TASK_COMMENT_KINDS = [
  "note",
  "question",
  "change_request",
  "decision",
  "review",
  "handoff",
] as const;
export type FolioTaskCommentKind = (typeof FOLIO_TASK_COMMENT_KINDS)[number];

export const FOLIO_TASK_PRIORITIES = ["none", "low", "medium", "high", "urgent"] as const;
export type FolioTaskPriority = (typeof FOLIO_TASK_PRIORITIES)[number];

const folioTaskActionProblemOptions = [
  z.object({ state: z.literal("missing_token"), message: z.string() }),
  z.object({ state: z.literal("unauthorized"), message: z.string() }),
  z.object({ state: z.literal("forbidden"), message: z.string() }),
  z.object({ state: z.literal("not_found"), message: z.string() }),
  z.object({ state: z.literal("conflict"), code: z.string().optional(), message: z.string() }),
  z.object({ state: z.literal("unavailable"), message: z.string() }),
  z.object({ state: z.literal("unexpected"), message: z.string() }),
  z.object({ state: z.literal("invalid_input"), message: z.string() }),
] as const;

export const folioTaskActionProblemSchema = z.discriminatedUnion("state", [...folioTaskActionProblemOptions]);
export type FolioTaskActionProblem = z.infer<typeof folioTaskActionProblemSchema>;

export const folioTaskCommentItemSchema = z.object({
  id: z.string(),
  seq: z.number(),
  actorType: z.string(),
  actorName: z.string(),
  kind: z.string(),
  body: z.string(),
  summary: z.string(),
  createdAt: z.string(),
});
export type FolioTaskCommentItem = z.infer<typeof folioTaskCommentItemSchema>;

export const folioTaskDetailSchema = z.object({
  id: z.string(),
  title: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  description: z.string(),
  acceptanceCriteria: z.string(),
  nextAction: z.string(),
  priority: z.string(),
  status: z.string(),
  workflowState: z.string(),
  currentStageId: z.string(),
  currentStageName: z.string(),
  currentRunId: z.string().nullable(),
  hasWorkflow: z.boolean(),
  updatedAt: z.string(),
  comments: z.array(folioTaskCommentItemSchema),
});
export type FolioTaskDetail = z.infer<typeof folioTaskDetailSchema>;

export const folioTaskDetailRpc = defineRpc({
  name: "folio.task_detail",
  input: z.object({
    taskId: z.string().min(1),
  }),
  output: z.object({
    site: folioStatusSchema,
    result: z.discriminatedUnion("state", [
      z.object({ state: z.literal("ready"), detail: folioTaskDetailSchema }),
      ...folioTaskActionProblemOptions,
    ]),
  }),
});
export type FolioTaskDetailResult = z.infer<typeof folioTaskDetailRpc.output>["result"];

export const folioTaskCommentRpc = defineRpc({
  name: "folio.task_comment",
  input: z.object({
    taskId: z.string().min(1),
    body: z.string(),
    kind: z.enum(FOLIO_TASK_COMMENT_KINDS).optional(),
  }),
  output: z.object({
    site: folioStatusSchema,
    result: z.discriminatedUnion("state", [
      z.object({ state: z.literal("ok"), commentId: z.string(), createdAt: z.string() }),
      ...folioTaskActionProblemOptions,
    ]),
  }),
});
export type FolioTaskCommentResult = z.infer<typeof folioTaskCommentRpc.output>["result"];

export const folioTaskUpdateRpc = defineRpc({
  name: "folio.task_update",
  input: z.object({
    taskId: z.string().min(1),
    title: z.string().optional(),
    description: z.string().optional(),
    acceptanceCriteria: z.string().optional(),
    nextAction: z.string().optional(),
    priority: z.string().optional(),
  }),
  output: z.object({
    site: folioStatusSchema,
    result: z.discriminatedUnion("state", [
      z.object({ state: z.literal("ok"), taskId: z.string(), title: z.string(), updatedAt: z.string() }),
      ...folioTaskActionProblemOptions,
    ]),
  }),
});
export type FolioTaskUpdateResult = z.infer<typeof folioTaskUpdateRpc.output>["result"];

export const folioTaskCloseRpc = defineRpc({
  name: "folio.task_close",
  input: z.object({
    taskId: z.string().min(1),
    reason: z.string(),
    expectedRunId: z.string().nullable().optional(),
  }),
  output: z.object({
    site: folioStatusSchema,
    result: z.discriminatedUnion("state", [
      z.object({ state: z.literal("ok"), taskId: z.string(), status: z.string(), closedAt: z.string() }),
      ...folioTaskActionProblemOptions,
    ]),
  }),
});
export type FolioTaskCloseResult = z.infer<typeof folioTaskCloseRpc.output>["result"];

export type SaveFolioSettings = (
  values: FolioSettingsValues,
  revision: string,
) => Promise<boolean>;
