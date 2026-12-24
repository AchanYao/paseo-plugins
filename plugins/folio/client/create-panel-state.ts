import type { FolioCreatePanelParams } from "../shared/contract.js";
import type {
  FolioSelectionDraft,
  FolioSelectionSource,
  SelectionDraftStore,
} from "./chat-selection.js";
import type { WakeEligibilityAgentLike } from "./create-logic.js";

export type SelectionDraftTransition =
  | {
      mode: "apply-draft";
      draft: FolioSelectionDraft;
      projectId: string;
      templateChoice: string | null;
    }
  | {
      mode: "clear-lock";
      projectId: string;
      templateChoice: string | null;
    };

/** Computes how the create panel updates selection draft state on initial mount or revision bumps. */
export function resolveSelectionDraftTransition(input: {
  params?: FolioCreatePanelParams;
  store: Pick<SelectionDraftStore, "get">;
}): SelectionDraftTransition {
  const projectId = input.params?.projectId ?? "";
  const templateChoice = input.params?.templateId !== undefined ? input.params.templateId : null;
  const draft = input.store.get(input.params?.draftId);
  if (draft) {
    return { mode: "apply-draft", draft, projectId, templateChoice };
  }
  return { mode: "clear-lock", projectId, templateChoice };
}

export type EffectiveConversationAgentLike = WakeEligibilityAgentLike & {
  title?: string | null;
};

/**
 * Resolves the conversation identity used for provenance, wake eligibility, and session attachment.
 * When a selection source is locked, never falls back to the workspace's active/focused pane agent.
 */
export function resolveEffectiveConversation(input: {
  lockedSelection: FolioSelectionSource | null;
  lockedAgent: EffectiveConversationAgentLike | null | undefined;
  workspaceConversationAgentId: string | null;
  workspaceConversationAgent: EffectiveConversationAgentLike | null | undefined;
}): {
  agentId: string | null;
  agentTitle: string | null;
  agentForEligibility: EffectiveConversationAgentLike | null;
  isLocked: boolean;
} {
  if (input.lockedSelection) {
    return {
      agentId: input.lockedSelection.agentId,
      agentTitle: input.lockedSelection.agentTitle ?? input.lockedAgent?.title ?? null,
      agentForEligibility: input.lockedAgent ?? null,
      isLocked: true,
    };
  }
  return {
    agentId: input.workspaceConversationAgentId,
    agentTitle: input.workspaceConversationAgent?.title ?? null,
    agentForEligibility: input.workspaceConversationAgent ?? null,
    isLocked: false,
  };
}
