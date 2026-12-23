import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const FOLIO_STAGE_ID_LABEL = "folio.stage_id";
export const FOLIO_RUN_ID_LABEL = "folio.run_id";

export const workspaceBadgeToneSchema = z.enum(["muted", "success", "warning", "danger", "info"]);
export type WorkspaceBadgeTone = z.infer<typeof workspaceBadgeToneSchema>;

export const folioWorkspaceStateEntrySchema = z.object({
  workspaceId: z.string(),
  taskId: z.string(),
  taskTitle: z.string(),
  status: z.string(),
  workflowState: z.string(),
  stageName: z.string(),
  stageKind: z.string(),
  attentionReason: z.string(),
  tone: workspaceBadgeToneSchema,
  showBadge: z.boolean(),
  folioState: z.enum(["ready", "degraded"]),
  folioMessage: z.string(),
  siteUrl: z.string(),
  siteError: z.string(),
  taskUrl: z.string(),
  sourceArchived: z.boolean(),
  updatedAt: z.string(),
});
export type FolioWorkspaceStateEntry = z.infer<typeof folioWorkspaceStateEntrySchema>;

export const folioWorkspaceStatesEventSchema = z.object({
  siteUrl: z.string(),
  siteError: z.string(),
  folioState: z.enum(["idle", "ready", "degraded"]),
  folioMessage: z.string(),
  items: z.array(folioWorkspaceStateEntrySchema),
  updatedAt: z.string(),
});
export type FolioWorkspaceStatesEvent = z.infer<typeof folioWorkspaceStatesEventSchema>;

export const folioWorkspaceStatesSub = defineSubscription({
  name: "folio.workspace_states",
  input: z.object({}),
  event: folioWorkspaceStatesEventSchema,
});

/** Pure classifier shared by daemon snapshot emission and client badge presentation. */
export function classifyWorkspaceStateTone(input: {
  status: string;
  workflowState: string;
  attentionReason: string;
}): WorkspaceBadgeTone {
  const { status, workflowState, attentionReason } = input;
  if (
    workflowState === "failed" ||
    workflowState === "blocked" ||
    status === "blocked" ||
    attentionReason === "permission" ||
    attentionReason === "workflow_failed" ||
    attentionReason === "blocked"
  ) {
    return "danger";
  }
  if (
    workflowState === "waiting_human" ||
    workflowState === "awaiting_delivery" ||
    status === "awaiting_review" ||
    attentionReason === "awaiting_review" ||
    attentionReason === "awaiting_delivery" ||
    attentionReason === "needs_check"
  ) {
    return "warning";
  }
  if (workflowState === "running") {
    return "info";
  }
  return "muted";
}
