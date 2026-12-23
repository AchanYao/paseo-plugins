import {
  type PluginWorkspaceRowBadgeItemProps,
  useTranslation,
} from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useCallback, useSyncExternalStore } from "react";
import { folioMessages } from "./i18n.js";
import { formatWorkspaceBadgePresentation } from "./workspace-stage-logic.js";
import type { WorkspaceStatesStore } from "./workspace-states-store.js";

export function createFolioWorkspaceStageBadge(store: WorkspaceStatesStore) {
  return function FolioWorkspaceStageBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
    const getSnapshot = useCallback(
      () => store.getWorkspaceState(workspaceId),
      [workspaceId],
    );
    const entry = useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
    const { t } = useTranslation(folioMessages);

    if (!WorkspaceRowBadge) return null;
    const presentation = formatWorkspaceBadgePresentation(entry, {
      text: (key) => t(key),
      stageWithState: (stage, state) => t("badge.stageWithState", { stage, state }),
    });
    if (!presentation) return null;

    return (
      <WorkspaceRowBadge
        icon={presentation.icon}
        label={presentation.label}
        tone={presentation.tone}
        accessibilityLabel={presentation.accessibilityLabel}
      />
    );
  };
}
