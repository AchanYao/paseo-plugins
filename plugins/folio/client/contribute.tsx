import { type PluginClientContext, openExternalUrl } from "@getpaseo/plugin/client";
import { FolioCreatePanel } from "./create-panel.js";
import {
  registerFolioChatSelectionAction,
  selectionDraftStore,
  type FolioChatSelectionActionClient,
} from "./chat-selection.js";
import { parseSlashArgs, slashSourceFields } from "./create-logic.js";
import { folioMessages } from "./i18n.js";
import { FolioScreen, FolioSidebarItem } from "./screen.js";
import { FolioChatFooterItem } from "./chat-footer.js";
import { FolioReviewBriefPanel } from "./review-brief-panel.js";
import {
  type ReviewPanelOpenOptions,
  type ReviewPanelOpenResult,
  planReviewPanelPlacement,
} from "./review-brief-panel-logic.js";
import { FolioSettingsScreen } from "./settings.js";
import { FolioTaskCardTimeline } from "./task-card.js";
import { FolioToolCardTimeline } from "./timeline-tool-card.js";
import { transformFolioToolCall } from "./timeline-transform.js";
import { FolioTaskAgentsPill } from "./task-agents-pill.js";
import { createSlashCommandSync } from "./template-shortcuts-logic.js";
import { createFolioWorkspaceStageBadge } from "./workspace-stage-badge.js";
import {
  createHeaderButtonSync,
  createWorkspaceStatesStore,
} from "./workspace-states-store.js";
import {
  FOLIO_REVIEW_BRIEF_PANEL_ID,
  FOLIO_TASK_CARD_KIND,
  FOLIO_TASK_CARD_VERSION,
  folioCreatePanelParamsSchema,
  folioCreateTaskRpc,
  folioReviewBriefPanelParamsSchema,
  folioTaskCardSchema,
  folioTemplateShortcutsSub,
  folioWakeAttachRpc,
} from "../shared/contract.js";
import {
  FOLIO_TOOL_CARD_KIND,
  FOLIO_TOOL_CARD_TRANSFORMER_ID,
  FOLIO_TOOL_CARD_VERSION,
  folioToolCardDataSchema,
} from "../shared/timeline-cards.js";
import { folioWorkspaceStatesSub } from "../shared/workspace-states.js";
import { folioCanvasStateSub, type CanvasState } from "../shared/canvas-settings.js";
import mountCanvas from "./canvas/contribute.js";
import { isCanvasStateReady, setCanvasState } from "./canvas/storage-generation.js";

export default function contribute(client: PluginClientContext) {
  let stopCanvas: (() => void) | undefined;
  const syncCanvasState = (state: CanvasState | null) => {
    setCanvasState(state);
    if (isCanvasStateReady(state)) {
      stopCanvas ??= mountCanvas(client);
    } else if (stopCanvas) {
      stopCanvas();
      stopCanvas = undefined;
    }
  };
  const stopCanvasState = client.subscribe(
    folioCanvasStateSub,
    {},
    (state) => syncCanvasState(state),
    { onClosed: () => syncCanvasState(null) },
  );
  void stopCanvasState.ready?.catch(() => syncCanvasState(null));
  // Lightweight cold-start handshake so the plugin subprocess captures PaseoApi on client connect.
  if (typeof client.rpc === "function") {
    void client.rpc(folioWakeAttachRpc, {}).catch(() => {});
  }
  const openSettings = () => client.openSettings("folio");
  client.addScreen({
    id: "folio",
    title: "Folio",
    Component: (props) => <FolioScreen {...props} openSettings={openSettings} />,
  });
  client.addSidebarHeaderItem({ id: "folio", title: "Folio", Component: FolioSidebarItem });
  client.addSettingsScreen({ id: "folio", title: "Folio", icon: "NotebookPen", Component: FolioSettingsScreen });
  client.addWorkspacePanel({
    id: "create-task",
    title: "新建 Folio 任务",
    icon: "NotebookPen",
    params: folioCreatePanelParamsSchema,
    Component: FolioCreatePanel,
  });
  const stopReviewPanel = client.addWorkspacePanel({
    id: FOLIO_REVIEW_BRIEF_PANEL_ID,
    title: "Folio 审阅",
    icon: "FileCheck2",
    locations: ["workspace"],
    params: folioReviewBriefPanelParamsSchema,
    identity: (params) => params.taskId,
    Component: FolioReviewBriefPanel,
  });
  client.addCommandCenterItem({
    id: "folio-create-task-agent",
    title: "新建 Folio 任务",
    icon: "NotebookPen",
    keywords: ["folio", "任务", "提单", "新建"],
    context: "agent",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "create-task" }, { placement: { type: "beside" } });
    },
  });
  client.addCommandCenterItem({
    id: "folio-create-task-workspace",
    title: "新建 Folio 任务",
    icon: "NotebookPen",
    keywords: ["folio", "任务", "提单", "新建"],
    context: "workspace",
    onSelect({ workspaceLayout }) {
      workspaceLayout.open({ panelId: "create-task" }, { placement: { type: "beside" } });
    },
  });
  client.addSlashCommand({
    name: "folio",
    description: "创建 Folio 任务；留空打开提单面板",
    argumentHint: "<标题>",
    context: "agent",
    async onSubmit({ args, agent, workspace, workspaceLayout, rpc }) {
      const parsed = parseSlashArgs(args);
      if (parsed.kind === "open-panel") {
        workspaceLayout.open({ panelId: "create-task" }, { placement: { type: "beside" } });
        return;
      }
      const response = await rpc(folioCreateTaskRpc, {
        title: parsed.title,
        autoStart: true,
        wakeOnComplete: true,
        ...slashSourceFields({ agent, workspace }),
      });
      if (response.result.state !== "created") throw new Error(response.result.message);
    },
  });
  client.addTimelineRenderer({
    kind: FOLIO_TASK_CARD_KIND,
    version: FOLIO_TASK_CARD_VERSION,
    schema: folioTaskCardSchema,
    Component: FolioTaskCardTimeline,
  });
  const openFolioScreen = (taskId: string) => {
    if (typeof client.openScreen === "function") {
      client.openScreen({ screenId: "folio", params: { taskId } });
    }
  };
  const stopToolCardRenderer = client.addTimelineRenderer({
    kind: FOLIO_TOOL_CARD_KIND,
    version: FOLIO_TOOL_CARD_VERSION,
    schema: folioToolCardDataSchema,
    Component: (props) => <FolioToolCardTimeline {...props} onOpenFolioScreen={openFolioScreen} />,
  });
  const openReviewPanel = (
    workspaceId: string,
    taskId: string,
    options?: ReviewPanelOpenOptions,
  ): ReviewPanelOpenResult => {
    const wsLayout = client.workspaceLayout(workspaceId);
    const sourceAgentId = (options?.sourceAgentId ?? "").trim();
    const state = typeof wsLayout.get === "function" ? wsLayout.get() : null;
    const plan = planReviewPanelPlacement(state, {
      taskId,
      sourceAgentId,
      compact: options?.compact,
    });
    if (plan.kind === "not_in_workspace") {
      return {
        ok: false,
        reason: "not_in_workspace",
        message: "当前会话不在该工作区的可见标签中，无法在旁侧打开。",
      };
    }
    const target = {
      panelId: FOLIO_REVIEW_BRIEF_PANEL_ID,
      params: sourceAgentId ? { taskId, sourceAgentId } : { taskId },
    };
    if (plan.kind === "reveal_and_move") {
      wsLayout.open(target, { intent: "reveal" });
      if (typeof wsLayout.move === "function") {
        wsLayout.move(plan.existingTabId, plan.placement);
      }
      return { ok: true };
    }
    if (plan.kind === "open_and_ensure_split") {
      const opened = wsLayout.open(target, {
        placement: plan.placement,
        intent: "reveal",
      });
      if (
        opened?.paneId &&
        opened.paneId === plan.sourcePaneId &&
        typeof wsLayout.move === "function"
      ) {
        wsLayout.move(opened.tabId, { type: "split", paneId: plan.sourcePaneId, side: "right" });
      }
      return { ok: true };
    }
    wsLayout.open(
      target,
      plan.placement
        ? { placement: plan.placement, intent: "reveal" }
        : { intent: "reveal" },
    );
    return { ok: true };
  };
  const maybeAddChatFooterItem = (client as Partial<PluginClientContext>).addChatFooterItem;
  const stopChatFooter =
    typeof maybeAddChatFooterItem === "function"
      ? maybeAddChatFooterItem.call(client, {
          id: "folio-review-banner",
          Component: (props) => (
            <FolioChatFooterItem {...props} onOpenReviewPanel={openReviewPanel} />
          ),
        })
      : () => {};
  const maybeAddTimelineTransformer = (client as Partial<PluginClientContext>).addTimelineTransformer;
  const stopToolCardTransformer =
    typeof maybeAddTimelineTransformer === "function"
      ? maybeAddTimelineTransformer.call(client, {
          id: FOLIO_TOOL_CARD_TRANSFORMER_ID,
          query: { itemType: "tool_call" },
          transform: transformFolioToolCall,
        })
      : () => {};
  const slashSync = createSlashCommandSync({
    addSlashCommand: (command) => client.addSlashCommand(command),
  });
  const stopShortcutsSub =
    typeof (client as Partial<PluginClientContext>).subscribe === "function"
      ? client.subscribe(folioTemplateShortcutsSub, {}, (event) => {
          slashSync.apply(event.shortcuts);
        })
      : () => {};
  const maybeAddComposerPillItem = (client as Partial<PluginClientContext>).addComposerPillItem;
  const stopPill =
    typeof maybeAddComposerPillItem === "function"
      ? maybeAddComposerPillItem.call(client, {
          id: "task-agents",
          title: "同任务会话",
          Component: FolioTaskAgentsPill,
        })
      : () => {};

  const workspaceStatesStore = createWorkspaceStatesStore();
  const maybeAddHeaderButton = (client as Partial<PluginClientContext>).addHeaderButton;
  const headerButtonSync =
    typeof maybeAddHeaderButton === "function"
      ? createHeaderButtonSync({
          addHeaderButton: (contribution) => maybeAddHeaderButton.call(client, contribution),
          openUrl: (url) => openExternalUrl(url),
          title: folioMessages.message("header.openTask"),
          label: folioMessages.message("header.shortLabel"),
          formatError: (kind, detail) => {
            const key =
              kind === "unconfigured"
                ? "error.siteUnconfigured"
                : kind === "invalid"
                  ? "error.siteInvalid"
                  : "error.openFailed";
            return client.i18n.t(folioMessages, key, { detail });
          },
        })
      : null;
  const maybeAddBadge = (client as Partial<PluginClientContext>).addWorkspaceRowBadgeItem;
  const stopBadge =
    typeof maybeAddBadge === "function"
      ? maybeAddBadge.call(client, {
          id: "folio-stage",
          title: folioMessages.message("badge.toggleTitle"),
          icon: "Workflow",
          Component: createFolioWorkspaceStageBadge(workspaceStatesStore),
        })
      : () => {};
  const stopWorkspaceStatesSub =
    (headerButtonSync !== null || typeof maybeAddBadge === "function") &&
    typeof (client as Partial<PluginClientContext>).subscribe === "function"
      ? client.subscribe(
          folioWorkspaceStatesSub,
          {},
          (event) => {
            workspaceStatesStore.apply(event);
            headerButtonSync?.apply(event.items);
          },
          {
            onClosed: () => {
              workspaceStatesStore.clear();
            },
          },
        )
      : () => {};

  const stopChatSelectionAction = registerFolioChatSelectionAction(
    client as FolioChatSelectionActionClient,
    selectionDraftStore,
  );

  return () => {
    stopCanvasState();
    setCanvasState(null);
    stopCanvas?.();
    stopChatSelectionAction();
    selectionDraftStore.clear();
    stopWorkspaceStatesSub();
    stopBadge();
    headerButtonSync?.dispose();
    workspaceStatesStore.clear();
    stopShortcutsSub();
    slashSync.dispose();
    stopPill();
    stopChatFooter();
    stopReviewPanel();
    stopToolCardTransformer();
    stopToolCardRenderer();
  };
}
