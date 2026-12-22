import type { PluginClientContext } from "@getpaseo/plugin/client";
import { VisualLensCanvasStagePanel } from "./client/diagram-tab.js";
import { parseSlashLensTab, transformNoisyRawToolCall } from "./client/logic.js";
import { VisualLensToolCallRow } from "./client/tool-lens-tab.js";
import {
  VisualLensAgentPanel,
  VisualLensComposerPill,
} from "./client/visual-lens-panel.js";
import {
  VISUAL_LENS_CANVAS_PANEL_ID,
  VISUAL_LENS_COMPOSER_PILL_ID,
  VISUAL_LENS_PANEL_ID,
  VISUAL_LENS_TOOL_TIMELINE_KIND,
  VISUAL_LENS_TOOL_TIMELINE_VERSION,
  visualLensCanvasPanelParamsSchema,
  visualLensPanelParamsSchema,
  visualLensPatchAttachmentSource,
  visualLensToolTimelineDataSchema,
} from "./shared/contract.js";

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

  const removeComposerPill = client.addComposerPillItem
    ? client.addComposerPillItem({
        id: VISUAL_LENS_COMPOSER_PILL_ID,
        title: "透视镜",
        Component: VisualLensComposerPill,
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
      workspaceLayout.open(
        {
          panelId: VISUAL_LENS_PANEL_ID,
          params: { agentId: agent.id },
        },
        { placement: { type: "beside" } },
      );
    },
  });

  const removeSlashCommand = client.addSlashCommand({
    name: "lens",
    description: "打开透视镜 Visual Lens（可选 patch / diagrams / tools）",
    argumentHint: "[patch|diagrams|tools]",
    context: "agent",
    onSubmit({ agent, args, workspaceLayout }) {
      const targetTab = parseSlashLensTab(args);
      workspaceLayout.open(
        {
          panelId: VISUAL_LENS_PANEL_ID,
          params: {
            agentId: agent.id,
            ...(targetTab ? { tab: targetTab } : {}),
          },
        },
        { placement: { type: "beside" } },
      );
    },
  });

  return () => {
    removeSlashCommand();
    removeCommandCenter();
    removeComposerPill();
    removeAttachmentSource();
    removeToolTransformer();
    removeToolRenderer();
    removeCanvasStagePanel();
    removeAgentPanel();
  };
}
