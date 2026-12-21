import type { PluginClientContext } from "@getpaseo/plugin/client";
import { CanvasTimelineCard } from "./client/inline-card.js";
import { CanvasReviewPanel } from "./client/review-panel.js";
import { CanvasSettingsScreen } from "./client/settings.js";
import { CanvasToolCallRow } from "./client/tool-call-row.js";
import { transformCanvasToolCall } from "./client/tool-call-transform.js";
import {
  CANVAS_CARD_TIMELINE_KIND,
  CANVAS_CARD_TIMELINE_VERSION,
  CANVAS_REVIEW_PANEL_ID,
  CANVAS_SETTINGS_ID,
  CANVAS_TOOL_CALL_TIMELINE_KIND,
  CANVAS_TOOL_CALL_TIMELINE_VERSION,
  canvasAttachmentSource,
  canvasReviewPanelParamsSchema,
  canvasTimelineCardDataSchema,
  canvasToolCallTimelineDataSchema,
} from "./shared/contract.js";

export default function contribute(client: PluginClientContext) {
  const removeRenderer = client.addTimelineRenderer({
    kind: CANVAS_CARD_TIMELINE_KIND,
    version: CANVAS_CARD_TIMELINE_VERSION,
    schema: canvasTimelineCardDataSchema,
    Component: CanvasTimelineCard,
  });

  const removeToolCallRenderer = client.addTimelineRenderer({
    kind: CANVAS_TOOL_CALL_TIMELINE_KIND,
    version: CANVAS_TOOL_CALL_TIMELINE_VERSION,
    schema: canvasToolCallTimelineDataSchema,
    Component: CanvasToolCallRow,
  });

  const removeToolCallTransformer = client.addTimelineTransformer({
    id: CANVAS_TOOL_CALL_TIMELINE_KIND,
    query: { itemType: "tool_call" },
    transform: transformCanvasToolCall,
  });

  const removePanel = client.addWorkspacePanel({
    id: CANVAS_REVIEW_PANEL_ID,
    title: "画布审阅面板",
    icon: "LayoutTemplate",
    params: canvasReviewPanelParamsSchema,
    identity: (params) => params.cardId ?? "latest",
    Component: CanvasReviewPanel,
  });

  const removeCmdAgent = client.addCommandCenterItem({
    id: "canvas-open-review-agent",
    title: "打开画布审阅面板",
    icon: "LayoutTemplate",
    keywords: ["canvas", "画布", "标注", "审阅", "prototype"],
    context: "agent",
    onSelect({ agent, workspaceLayout }) {
      workspaceLayout.open(
        { panelId: CANVAS_REVIEW_PANEL_ID, params: { agentId: agent.id } },
        { placement: { type: "beside" } },
      );
    },
  });

  const removeCmdWorkspace = client.addCommandCenterItem({
    id: "canvas-open-review-workspace",
    title: "打开画布审阅面板",
    icon: "LayoutTemplate",
    keywords: ["canvas", "画布", "标注", "审阅", "prototype"],
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open(
        { panelId: CANVAS_REVIEW_PANEL_ID },
        { placement: { type: "beside" } },
      );
    },
  });

  const removeAttachment = client.addAttachmentSource(canvasAttachmentSource);

  const removeSettings = client.addSettingsScreen({
    id: CANVAS_SETTINGS_ID,
    title: "画布与标注",
    icon: "LayoutTemplate",
    Component: CanvasSettingsScreen,
  });

  return () => {
    removeToolCallTransformer();
    removeToolCallRenderer();
    removeRenderer();
    removePanel();
    removeCmdAgent();
    removeCmdWorkspace();
    removeAttachment();
    removeSettings();
  };
}
