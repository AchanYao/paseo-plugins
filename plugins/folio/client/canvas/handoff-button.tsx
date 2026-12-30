import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, useWorkspace, useWorkspaceLayout } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { CanvasCardDetail } from "../../shared/canvas/contract.js";
import { handoffLaunchStore } from "../handoff-draft.js";
import { getCanvasStorageGate } from "./storage-generation.js";

export function CanvasHandoffButton({ card, agentId, hostId, storageGeneration, theme, compact }: {
  card: CanvasCardDetail | null;
  agentId: string;
  hostId: string;
  storageGeneration: string;
  theme: PluginTheme;
  compact: boolean;
}) {
  const workspaceId = card?.workspaceId ?? "";
  const workspace = useWorkspace(workspaceId);
  const owner = useAgent(agentId);
  const layout = useWorkspaceLayout(workspaceId);
  const [error, setError] = useState(false);
  if (!card || card.folioTaskId || !hostId || !owner || !workspace || workspaceId.startsWith("cwd_") ||
    owner.id !== card.agentId || owner.workspaceId !== workspaceId || owner.background || workspace.archivingAt ||
    Object.keys(owner.labels ?? {}).some((name) => ["folio.task_id", "folio.run_id", "folio.stage_id", "folio.spawn_nonce"].includes(name))) return null;
  return (
    <View>
      <Pressable accessibilityRole="button" onPress={() => {
        const gate = getCanvasStorageGate();
        if (!gate.ready || gate.storageGeneration !== storageGeneration) return;
        const draft = handoffLaunchStore.save({
          storageGeneration,
          source: { hostId, workspaceId, workspaceName: workspace.name, agentId: owner.id, agentTitle: owner.title ?? undefined },
          card: { cardId: card.cardId, title: card.title, version: card.activeVersion },
        });
        try {
          layout.open({ panelId: "folio/create-task", params: { canvasDraftId: draft.draftId } }, { placement: { type: "beside" } });
          setError(false);
        } catch {
          handoffLaunchStore.consume(draft.draftId);
          setError(true);
        }
      }} style={{ minHeight: compact ? 44 : 28, borderWidth: 1, borderColor: theme.colors.accent, borderRadius: 6, paddingHorizontal: 10, justifyContent: "center" }}>
        <Text style={{ color: theme.colors.accent, fontWeight: "600", fontSize: 12 }}>交给 Folio</Text>
      </Pressable>
      {error ? <Text style={{ color: theme.colors.statusDanger }}>无法打开建单面板。未提交。</Text> : null}
    </View>
  );
}
