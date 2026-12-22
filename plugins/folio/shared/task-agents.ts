import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const FOLIO_TASK_ID_LABEL = "folio.task_id";

export const folioTaskAgentKindSchema = z.enum(["source", "stage", "related"]);
export type FolioTaskAgentKind = z.infer<typeof folioTaskAgentKindSchema>;

export const folioTaskAgentAvailabilitySchema = z.enum(["local", "remote", "unavailable"]);
export type FolioTaskAgentAvailability = z.infer<typeof folioTaskAgentAvailabilitySchema>;

export const folioTaskAgentItemSchema = z.object({
  agentId: z.string(),
  kind: folioTaskAgentKindSchema,
  availability: folioTaskAgentAvailabilitySchema,
  isCurrent: z.boolean(),
  title: z.string(),
  stageName: z.string(),
  stagePosition: z.number().nullable(),
  stageArchived: z.boolean(),
  attempt: z.number().nullable(),
  runId: z.string(),
  runStatus: z.string(),
  paseoStatus: z.string(),
  requiresAttention: z.boolean(),
  attentionReason: z.string(),
  backgroundWorkCount: z.number(),
  provider: z.string(),
  model: z.string(),
  workspaceId: z.string(),
  archivedAt: z.string(),
  lastActivityAt: z.string(),
  connectionId: z.string(),
  unavailableReason: z.string(),
});
export type FolioTaskAgentItem = z.infer<typeof folioTaskAgentItemSchema>;

export const folioTaskAgentCountsSchema = z.object({
  total: z.number(),
  local: z.number(),
  running: z.number(),
  attention: z.number(),
  error: z.number(),
  archived: z.number(),
  remote: z.number(),
});
export type FolioTaskAgentCounts = z.infer<typeof folioTaskAgentCountsSchema>;

export const folioTaskAgentsOutputSchema = z.object({
  taskId: z.string(),
  taskTitle: z.string(),
  folioState: z.enum(["ready", "degraded"]),
  folioMessage: z.string(),
  folioUrl: z.string(),
  hostLabel: z.string(),
  items: z.array(folioTaskAgentItemSchema),
  counts: folioTaskAgentCountsSchema,
});
export type FolioTaskAgentsOutput = z.infer<typeof folioTaskAgentsOutputSchema>;

export const folioTaskAgentsRpc = defineRpc({
  name: "folio.task_agents",
  input: z.object({
    taskId: z.string().min(1),
    currentAgentId: z.string().optional(),
  }),
  output: folioTaskAgentsOutputSchema,
});
