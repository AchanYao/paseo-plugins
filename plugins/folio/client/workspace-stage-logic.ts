import {
  classifyWorkspaceStateTone,
  type FolioWorkspaceStateEntry,
  type WorkspaceBadgeTone,
} from "../shared/workspace-states.js";
import type { FolioTranslationKey } from "./i18n.js";

export type WorkspaceBadgeTranslator = {
  text: (key: Exclude<FolioTranslationKey, "badge.stageWithState" | "error.siteUnconfigured" | "error.siteInvalid" | "error.openFailed">) => string;
  stageWithState: (stage: string, state: string) => string;
};

export type WorkspaceBadgePresentation = {
  icon: string;
  label: string;
  tone: WorkspaceBadgeTone;
  accessibilityLabel: string;
};

export function classifyWorkspaceBadgeTone(input: {
  status: string;
  workflowState: string;
  attentionReason: string;
}): WorkspaceBadgeTone {
  return classifyWorkspaceStateTone(input);
}

type BadgeStateTranslationKey = Exclude<
  FolioTranslationKey,
  | "badge.toggleTitle"
  | "badge.stageWithState"
  | "header.openTask"
  | "header.shortLabel"
  | "error.siteUnconfigured"
  | "error.siteInvalid"
  | "error.openFailed"
>;

function stateTextKey(entry: Pick<FolioWorkspaceStateEntry, "attentionReason" | "stageKind" | "workflowState" | "status">): BadgeStateTranslationKey | null {
  if (entry.attentionReason === "permission") return "attention.permission";
  if (entry.attentionReason === "workflow_failed") return "attention.workflow_failed";
  if (entry.attentionReason === "blocked") return "attention.blocked";
  if (entry.attentionReason === "awaiting_review" && entry.stageKind === "human_only") {
    return "attention.awaiting_review_human";
  }
  if (entry.attentionReason === "awaiting_review") return "attention.awaiting_review";
  if (entry.attentionReason === "awaiting_delivery") return "attention.awaiting_delivery";
  if (entry.attentionReason === "needs_check") return "attention.needs_check";

  // Keep status priority aligned with classifyWorkspaceStateTone so danger/warning icons
  // never pair with a misleading "Running" label.
  if (entry.status === "blocked") return "status.blocked";
  if (entry.status === "awaiting_review") return "status.awaiting_review";

  switch (entry.workflowState) {
    case "idle":
      return "workflow.idle";
    case "waiting_dependencies":
      return "workflow.waiting_dependencies";
    case "waiting_slot":
      return "workflow.waiting_slot";
    case "waiting_timer":
      return "workflow.waiting_timer";
    case "running":
      return "workflow.running";
    case "waiting_human":
      return "workflow.waiting_human";
    case "awaiting_delivery":
      return "workflow.awaiting_delivery";
    case "blocked":
      return "workflow.blocked";
    case "completed":
      return "workflow.completed";
    case "failed":
      return "workflow.failed";
    case "closed":
      return "workflow.closed";
    default:
      break;
  }

  switch (entry.status) {
    case "backlog":
      return "status.backlog";
    case "ready":
      return "status.ready";
    case "in_progress":
      return "status.in_progress";
    case "blocked":
      return "status.blocked";
    case "awaiting_review":
      return "status.awaiting_review";
    case "done":
      return "status.done";
    case "closed":
      return "status.closed";
    default:
      return null;
  }
}

export function badgeIconForState(input: {
  tone: WorkspaceBadgeTone;
  workflowState: string;
}): string {
  if (input.tone === "danger") return "AlertCircle";
  if (input.tone === "warning") return "AlertTriangle";
  if (input.tone === "info") return "Workflow";
  if (input.workflowState === "waiting_timer") return "Clock";
  return "PauseCircle";
}

export function formatWorkspaceBadgePresentation(
  entry: FolioWorkspaceStateEntry | undefined,
  t: WorkspaceBadgeTranslator,
): WorkspaceBadgePresentation | null {
  if (!entry || !entry.showBadge) return null;

  const tone = classifyWorkspaceBadgeTone({
    status: entry.status,
    workflowState: entry.workflowState,
    attentionReason: entry.attentionReason,
  });
  const key = stateTextKey(entry);
  const stateLabel = key ? t.text(key) : entry.attentionReason || entry.workflowState || entry.status;
  const stageName = entry.stageName.trim();

  let label: string;
  if (stageName && stateLabel) {
    label = t.stageWithState(stageName, stateLabel);
  } else {
    label = stageName || stateLabel;
  }
  if (!label) return null;

  const icon = badgeIconForState({ tone, workflowState: entry.workflowState });
  const accessibilityLabel = entry.taskTitle ? `${entry.taskTitle}: ${label}` : label;
  return { icon, label, tone, accessibilityLabel };
}
