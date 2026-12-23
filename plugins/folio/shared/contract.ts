import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  folioSlashCommandSnapshotSchema,
  folioTemplateShortcutSchema,
  type FolioTemplateShortcut,
} from "./template-shortcuts.js";
import { URL_SOURCES } from "./url.js";

export const folioSettings = defineSettings({
  id: "folio",
  scope: "host",
  version: 1,
  schema: z.object({
    // Empty means "no saved site", so host env and personal config can supply one.
    // Stay on version 1 so a saved document from before `token` existed still loads.
    url: z.string().default(""),
    healthUrl: z.string().default(""),
    token: z.string().default(""),
    // Default on so interactive conversations can ask the agent to create tasks.
    enableAgentTools: z.boolean().default(true),
    // Optional per-template shortcuts injected as dedicated agent tools and slash commands.
    templateShortcuts: z.array(folioTemplateShortcutSchema).default([]),
  }),
});

export const folioStatusSchema = z.object({
  state: z.enum(["online", "offline", "error"]),
  url: z.string(),
  healthUrl: z.string(),
  demo: z.boolean().nullable(),
  sdk: z.string(),
  message: z.string(),
  checkedAt: z.string(),
  urlSource: z.enum(URL_SOURCES),
});

export const folioStatusRpc = defineRpc({
  name: "folio.status",
  input: z.object({}),
  output: folioStatusSchema,
});

export type FolioStatus = z.infer<typeof folioStatusSchema>;

export const folioBoardTaskSchema = z.object({
  id: z.string(),
  title: z.string(),
  projectName: z.string(),
  status: z.string(),
  workflowState: z.string(),
  nextAction: z.string(),
  updatedAt: z.string(),
  attention: z.object({
    reason: z.string(),
    stageName: z.string(),
    stageKind: z.string(),
  }).nullable(),
  currentStageName: z.string().nullable().optional(),
  currentStageKind: z.string().nullable().optional(),
});

export type FolioBoardTask = z.infer<typeof folioBoardTaskSchema>;

export const folioBoardRpc = defineRpc({
  name: "folio.board",
  input: z.object({}),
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

export const folioProjectSchema = z.object({
  id: z.string(),
  name: z.string(),
  summary: z.string(),
  isDefault: z.boolean(),
  defaultTemplateId: z.string().nullable(),
  defaultCwd: z.string(),
});
export type FolioProject = z.infer<typeof folioProjectSchema>;

export const folioTemplateSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type FolioTemplate = z.infer<typeof folioTemplateSchema>;

export const folioCreateMetaResultSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("ready"),
    projects: z.array(folioProjectSchema),
    templates: z.array(folioTemplateSchema),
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

export const folioCreateTaskResultSchema = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("created"),
    task: folioCreatedTaskSchema,
    started: z.boolean(),
    startError: z.string(),
    autoStart: z.boolean(),
    timelineWarning: z.string(),
    wakeRegistered: z.boolean().optional(),
    wakeNote: z.string().optional(),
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
  workspacePath: z.string().optional(),
  agentId: z.string().optional(),
  agentTitle: z.string().optional(),
  hostId: z.string().optional(),
  hostLabel: z.string().optional(),
  workspaceId: z.string().optional(),
  workspaceName: z.string().optional(),
  workspaceBranch: z.string().optional(),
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
  folioUrl: z.string(),
  wakeEnabled: z.boolean().optional(),
  wakeNote: z.string().optional(),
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
});
export type FolioCreatePanelParams = z.infer<typeof folioCreatePanelParamsSchema>;

export const folioWakeAttachRpc = defineRpc({
  name: "folio.wake_attach",
  input: z.object({}),
  output: z.object({ ok: z.boolean() }),
});

export type SaveFolioSettings = (
  values: {
    url: string;
    healthUrl: string;
    token: string;
    enableAgentTools: boolean;
    templateShortcuts: FolioTemplateShortcut[];
  },
  revision: string,
) => Promise<boolean>;
