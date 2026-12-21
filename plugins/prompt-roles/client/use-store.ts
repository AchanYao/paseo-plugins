import { useAgent, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  PROMPT_ROLES_METADATA_KEY,
  promptRolesDeletePromptRpc,
  promptRolesDeleteRoleRpc,
  promptRolesGetStateRpc,
  promptRolesResetDefaultsRpc,
  promptRolesSetSessionRoleRpc,
  promptRolesTogglePinPromptRpc,
  promptRolesTogglePinRoleRpc,
  promptRolesUpsertPromptRpc,
  promptRolesUpsertRoleRpc,
  promptRolesWatchSub,
  type PromptRolesState,
} from "../shared/contract.js";
import { resolveEffectiveActiveRoleId } from "../shared/role-prompt.js";

export const PROMPT_ROLES_QUERY_KEY = ["prompt-roles", "state"] as const;

export function usePromptRolesState(agentId?: string) {
  const queryClient = useQueryClient();
  const getState = useRpc(promptRolesGetStateRpc);

  const query = useQuery<PromptRolesState>({
    queryKey: [...PROMPT_ROLES_QUERY_KEY, agentId ?? "global"] as const,
    queryFn: () => getState(agentId ? { agentId } : {}),
  });

  useSubscription(
    promptRolesWatchSub,
    agentId ? { agentId } : {},
    () => {
      void queryClient.invalidateQueries({ queryKey: PROMPT_ROLES_QUERY_KEY });
    },
  );

  return query;
}

export function useEffectiveActiveRoleId(
  agentId: string | undefined,
  state: PromptRolesState | undefined,
): string | null {
  const metadataValue = useAgent(
    agentId ?? "",
    (agent) => agent.metadata[PROMPT_ROLES_METADATA_KEY],
  );
  if (!state) return null;
  if (!agentId) return state.activeRoleId;
  return resolveEffectiveActiveRoleId(state.activeRoleId, metadataValue, state.roles);
}

export function usePromptRolesMutations() {
  const queryClient = useQueryClient();
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: PROMPT_ROLES_QUERY_KEY });

  const upsertPromptRpc = useRpc(promptRolesUpsertPromptRpc);
  const deletePromptRpc = useRpc(promptRolesDeletePromptRpc);
  const togglePinPromptRpc = useRpc(promptRolesTogglePinPromptRpc);
  const upsertRoleRpc = useRpc(promptRolesUpsertRoleRpc);
  const deleteRoleRpc = useRpc(promptRolesDeleteRoleRpc);
  const togglePinRoleRpc = useRpc(promptRolesTogglePinRoleRpc);
  const setSessionRoleRpc = useRpc(promptRolesSetSessionRoleRpc);
  const resetDefaultsRpc = useRpc(promptRolesResetDefaultsRpc);

  const upsertPrompt = useMutation({
    mutationFn: upsertPromptRpc,
    onSuccess: invalidate,
  });

  const deletePrompt = useMutation({
    mutationFn: deletePromptRpc,
    onSuccess: invalidate,
  });

  const togglePinPrompt = useMutation({
    mutationFn: togglePinPromptRpc,
    onSuccess: invalidate,
  });

  const upsertRole = useMutation({
    mutationFn: upsertRoleRpc,
    onSuccess: invalidate,
  });

  const deleteRole = useMutation({
    mutationFn: deleteRoleRpc,
    onSuccess: invalidate,
  });

  const togglePinRole = useMutation({
    mutationFn: togglePinRoleRpc,
    onSuccess: invalidate,
  });

  const setSessionRole = useMutation({
    mutationFn: setSessionRoleRpc,
    onSuccess: invalidate,
  });

  const resetDefaults = useMutation({
    mutationFn: resetDefaultsRpc,
    onSuccess: invalidate,
  });

  return {
    upsertPrompt,
    deletePrompt,
    togglePinPrompt,
    upsertRole,
    deleteRole,
    togglePinRole,
    setSessionRole,
    resetDefaults,
  };
}
