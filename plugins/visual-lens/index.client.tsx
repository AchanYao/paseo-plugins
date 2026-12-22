import type { PluginClientContext } from "@getpaseo/plugin/client";
import { VisualLensChatFooter } from "./client/chat-footer.js";
import { VisualLensCanvasStagePanel } from "./client/diagram-tab.js";
import {
  openVisualLensExplorer,
  parseSlashLensTab,
  toggleVisualLensExplorer,
  transformNoisyRawToolCall,
} from "./client/logic.js";
import { VisualLensToolCallRow } from "./client/tool-lens-tab.js";
import { VisualLensToolComposerPill } from "./client/tool-pill.js";
import {
  VisualLensAgentPanel,
  VisualLensLiveExplorerPanel,
} from "./client/visual-lens-panel.js";
import {
  VISUAL_LENS_CANVAS_PANEL_ID,
  VISUAL_LENS_CHAT_FOOTER_ID,
  VISUAL_LENS_EXPLORER_PANEL_ID,
  VISUAL_LENS_HEADER_TOGGLE_ID,
  VISUAL_LENS_PANEL_ID,
  VISUAL_LENS_TOOL_PILL_ID,
  VISUAL_LENS_TOOL_TIMELINE_KIND,
  VISUAL_LENS_TOOL_TIMELINE_VERSION,
  visualLensCanvasPanelParamsSchema,
  visualLensExplorerPanelParamsSchema,
  visualLensPanelParamsSchema,
  visualLensPatchAttachmentSource,
  visualLensToolTimelineDataSchema,
} from "./shared/contract.js";

function registerHeaderToggleButtons(
  client: PluginClientContext,
  addHeaderButton: NonNullable<Partial<PluginClientContext>["addHeaderButton"]>,
): () => void {
  const registrations = new Map<string, ReturnType<typeof addHeaderButton>>();
  let disposed = false;
  let unsubscribeUpdates: (() => void) | undefined;
  let releaseSubscription: (() => Promise<void>) | undefined;

  const ensureButton = (workspaceId: string) => {
    if (disposed || !workspaceId || registrations.has(workspaceId)) return;
    const registration = addHeaderButton.call(client, {
      id: VISUAL_LENS_HEADER_TOGGLE_ID,
      workspaceId,
      button: {
        title: "切换透视镜",
        icon: "ScanEye",
        behavior: {
          kind: "action",
          onPress: () => {
            toggleVisualLensExplorer(client.workspaceLayout(workspaceId));
          },
        },
      },
    });
    registrations.set(workspaceId, registration);
  };

  const removeButton = (workspaceId: string) => {
    const registration = registrations.get(workspaceId);
    if (!registration) return;
    registrations.delete(workspaceId);
    registration.remove();
  };

  const syncWorkspaces = (entries: ReadonlyArray<{ id: string }>) => {
    if (disposed) return;
    const activeIds = new Set<string>();
    for (const entry of entries) {
      if (entry.id) {
        activeIds.add(entry.id);
        ensureButton(entry.id);
      }
    }
    for (const existingId of Array.from(registrations.keys())) {
      if (!activeIds.has(existingId)) {
        removeButton(existingId);
      }
    }
  };

  if (typeof client.paseo?.workspaces?.list === "function") {
    void client.paseo.workspaces
      .list({ subscribe: {} })
      .then((result) => {
        if (disposed) {
          void result.subscription?.release().catch(() => undefined);
          return;
        }
        syncWorkspaces(result.entries ?? []);
        if (result.subscription) {
          releaseSubscription = () => result.subscription!.release();
          unsubscribeUpdates = result.subscription.subscribe({
            snapshot: (snapshot) => {
              syncWorkspaces(snapshot.entries ?? []);
            },
            update: (message) => {
              if (message.type !== "workspace_update") return;
              if (message.payload.kind === "upsert") {
                ensureButton(message.payload.workspace.id);
              } else if (message.payload.kind === "remove") {
                removeButton(message.payload.id);
              }
            },
          });
        }
      })
      .catch(() => undefined);
  }

  return () => {
    disposed = true;
    unsubscribeUpdates?.();
    void releaseSubscription?.().catch(() => undefined);
    for (const registration of registrations.values()) {
      registration.remove();
    }
    registrations.clear();
  };
}

export default function contribute(client: PluginClientContext) {
  const removeAgentPanel = client.addAgentPanel({
    id: VISUAL_LENS_PANEL_ID,
    title: "透视镜 Visual Lens",
    icon: "ScanEye",
    locations: ["workspace", "explorer"],
    minWidth: 380,
    params: visualLensPanelParamsSchema,
    Component: VisualLensAgentPanel,
  });

  const removeExplorerPanel = client.addWorkspacePanel({
    id: VISUAL_LENS_EXPLORER_PANEL_ID,
    title: "透视镜",
    icon: "ScanEye",
    locations: ["explorer"],
    minWidth: 340,
    params: visualLensExplorerPanelParamsSchema,
    Component: VisualLensLiveExplorerPanel,
  });

  const removeCanvasStagePanel = client.addWorkspacePanel({
    id: VISUAL_LENS_CANVAS_PANEL_ID,
    title: "图表画布预览",
    icon: "Network",
    params: visualLensCanvasPanelParamsSchema,
    identity: (params) => `${params.agentId}:${params.diagramId ?? "latest"}`,
    Component: VisualLensCanvasStagePanel,
  });

  const removeToolRenderer = client.addTimelineRenderer({
    kind: VISUAL_LENS_TOOL_TIMELINE_KIND,
    version: VISUAL_LENS_TOOL_TIMELINE_VERSION,
    schema: visualLensToolTimelineDataSchema,
    Component: VisualLensToolCallRow,
  });

  const removeToolTransformer = client.addTimelineTransformer({
    id: VISUAL_LENS_TOOL_TIMELINE_KIND,
    query: { itemType: "tool_call" },
    transform: transformNoisyRawToolCall,
  });

  const removeAttachmentSource = client.addAttachmentSource(visualLensPatchAttachmentSource);

  const maybeAddHeaderButton = (client as Partial<PluginClientContext>).addHeaderButton;
  const removeHeaderToggle =
    typeof maybeAddHeaderButton === "function"
      ? registerHeaderToggleButtons(client, maybeAddHeaderButton)
      : () => {};

  const maybeAddChatFooter = (client as Partial<PluginClientContext>).addChatFooterItem;
  const removeChatFooter =
    typeof maybeAddChatFooter === "function"
      ? maybeAddChatFooter.call(client, {
          id: VISUAL_LENS_CHAT_FOOTER_ID,
          Component: VisualLensChatFooter,
        })
      : () => {};

  const maybeAddComposerPillItem = (client as Partial<PluginClientContext>).addComposerPillItem;
  const removeToolPill =
    typeof maybeAddComposerPillItem === "function"
      ? maybeAddComposerPillItem.call(client, {
          id: VISUAL_LENS_TOOL_PILL_ID,
          title: "本会话工具调用",
          Component: VisualLensToolComposerPill,
        })
      : () => {};

  const removeCommandCenter = client.addCommandCenterItem({
    id: "visual-lens-open",
    title: "打开透视镜 Visual Lens",
    icon: "ScanEye",
    keywords: [
      "visual",
      "lens",
      "diff",
      "patch",
      "mermaid",
      "svg",
      "diagram",
      "tool",
      "透视镜",
      "补丁",
      "图表",
      "工具",
    ],
    context: "agent",
    onSelect({ agent, workspaceLayout }) {
      openVisualLensExplorer(workspaceLayout, { agentId: agent.id });
    },
  });

  const removeSlashCommand = client.addSlashCommand({
    name: "lens",
    description: "打开透视镜 Visual Lens（可选 patch / diagrams / tools）",
    argumentHint: "[patch|diagrams|tools]",
    context: "agent",
    onSubmit({ agent, args, workspaceLayout }) {
      const targetTab = parseSlashLensTab(args);
      openVisualLensExplorer(workspaceLayout, {
        agentId: agent.id,
        ...(targetTab ? { tab: targetTab } : {}),
      });
    },
  });

  return () => {
    removeSlashCommand();
    removeCommandCenter();
    removeToolPill();
    removeChatFooter();
    removeHeaderToggle();
    removeAttachmentSource();
    removeToolTransformer();
    removeToolRenderer();
    removeCanvasStagePanel();
    removeExplorerPanel();
    removeAgentPanel();
  };
}
