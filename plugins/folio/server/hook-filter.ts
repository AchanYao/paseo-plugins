export type HookAgentLike = {
  id: string;
  workspaceId: string | null;
  background?: boolean;
};

export type HookDecision = "ignore" | "check_associations" | "refresh_if_fallback";

/**
 * Filters noisy global Paseo lifecycle hooks so ordinary non-Folio chats never trigger
 * local `agents.list` scans or Folio HTTP refreshes.
 */
export function classifyAgentTurnAfterHook(input: {
  agent: HookAgentLike;
  isKnownFolioWorkspace: (workspaceId: string) => boolean;
  isSseHealthy: boolean;
}): HookDecision {
  if (input.agent.background) return "ignore";
  const wsId = input.agent.workspaceId?.trim() ?? "";
  if (!wsId || !input.isKnownFolioWorkspace(wsId)) return "ignore";
  return input.isSseHealthy ? "ignore" : "refresh_if_fallback";
}

export function classifyAgentCreateAfterHook(input: {
  agent: HookAgentLike;
}): HookDecision {
  if (input.agent.background) return "ignore";
  return "check_associations";
}

export function classifyAgentArchiveAfterHook(input: {
  agent: HookAgentLike;
  isKnownFolioWorkspace: (workspaceId: string) => boolean;
}): HookDecision {
  if (input.agent.background) return "ignore";
  const wsId = input.agent.workspaceId?.trim() ?? "";
  if (wsId && !input.isKnownFolioWorkspace(wsId)) return "ignore";
  return "check_associations";
}

export function classifyAgentCloseAfterHook(input: {
  agent: HookAgentLike;
  isKnownFolioWorkspace: (workspaceId: string) => boolean;
}): HookDecision {
  if (input.agent.background) return "ignore";
  const wsId = input.agent.workspaceId?.trim() ?? "";
  if (!wsId || !input.isKnownFolioWorkspace(wsId)) return "ignore";
  return "check_associations";
}

export function classifyWorkspaceArchiveAfterHook(input: {
  workspaceId: string;
  isKnownFolioWorkspace: (workspaceId: string) => boolean;
}): HookDecision {
  const wsId = input.workspaceId.trim();
  if (!wsId || !input.isKnownFolioWorkspace(wsId)) return "ignore";
  return "check_associations";
}
