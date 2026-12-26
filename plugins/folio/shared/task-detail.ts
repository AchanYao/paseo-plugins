import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { folioCapabilitiesSchema } from "./contract.js";
import {
  folioAcceptanceActionSchema,
  folioReviewBriefAttachmentSchema,
  folioReviewBriefDetailSchema,
  folioReviewBriefSummarySchema,
} from "./review-brief.js";
import { folioTaskAgentItemSchema } from "./task-agents.js";

export const folioTaskDetailSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  status: z.string(),
  workflowState: z.string(),
  priority: z.string(),
  currentStageId: z.string(),
  currentStageName: z.string(),
  currentStageKind: z.string(),
  currentRunId: z.string().nullable().optional(),
  nextAction: z.string(),
  descriptionSummary: z.string(),
  updatedAt: z.string(),
  externalUrl: z.string(),
});
export type FolioTaskDetailSummary = z.infer<typeof folioTaskDetailSummarySchema>;

export const folioTaskDetailRunSchema = z.object({
  runId: z.string(),
  attempt: z.number().nullable(),
  runStatus: z.string(),
  kind: z.string(),
  roleName: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  connectionId: z.string(),
  agent: folioTaskAgentItemSchema.nullable(),
});
export type FolioTaskDetailRun = z.infer<typeof folioTaskDetailRunSchema>;

export const folioTaskDetailStageSchema = z.object({
  id: z.string(),
  position: z.number().nullable(),
  name: z.string(),
  kind: z.string(),
  status: z.string(),
  roleName: z.string(),
  archived: z.boolean(),
  isCurrent: z.boolean(),
  runs: z.array(folioTaskDetailRunSchema),
});
export type FolioTaskDetailStage = z.infer<typeof folioTaskDetailStageSchema>;

export const folioTaskDetailCountsSchema = z.object({
  stagesTotal: z.number(),
  sessionsTotal: z.number(),
  local: z.number(),
  running: z.number(),
  attention: z.number(),
  error: z.number(),
  archived: z.number(),
  remote: z.number(),
});
export type FolioTaskDetailCounts = z.infer<typeof folioTaskDetailCountsSchema>;

export const folioErrorCodeSchema = z.enum([
  "missing_token",
  "unauthorized",
  "forbidden",
  "not_found",
  "transient",
]);
export type FolioErrorCode = z.infer<typeof folioErrorCodeSchema>;

export const folioTaskDetailOutputSchema = z.object({
  taskId: z.string(),
  folioState: z.enum(["ready", "degraded"]),
  folioMessage: z.string(),
  folioErrorCode: folioErrorCodeSchema.optional(),
  folioUrl: z.string(),
  folioApiUrl: z.string().optional(),
  hostLabel: z.string(),
  task: folioTaskDetailSummarySchema.nullable(),
  stages: z.array(folioTaskDetailStageSchema),
  sourceAgent: folioTaskAgentItemSchema.nullable(),
  relatedAgents: z.array(folioTaskAgentItemSchema),
  counts: folioTaskDetailCountsSchema,
  capabilities: folioCapabilitiesSchema.optional(),
  acceptanceAction: folioAcceptanceActionSchema.nullable().optional(),
  stageStopReason: z.string().nullable().optional(),
  paseoPermissionPending: z.boolean().optional(),
  activeBrief: folioReviewBriefDetailSchema.nullable().optional(),
  briefs: z.array(folioReviewBriefSummarySchema).optional(),
  attachments: z.array(folioReviewBriefAttachmentSchema).optional(),
});
export type FolioTaskDetailOutput = z.infer<typeof folioTaskDetailOutputSchema>;

const TASK_ID_UNSAFE_RE = /[\s/\\?#\u0000-\u001f\u007f]/;

export const folioTaskWorkbenchRpc = defineRpc({
  name: "folio.task_workbench",
  input: z.object({
    taskId: z
      .string()
      .trim()
      .min(1)
      .refine((value) => value !== "." && value !== ".." && !TASK_ID_UNSAFE_RE.test(value), {
        message: "Invalid taskId",
      }),
  }),
  output: folioTaskDetailOutputSchema,
});
