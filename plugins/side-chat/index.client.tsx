import type { PluginClientContext } from "@getpaseo/plugin/client";
import { parseSideSlashArgs } from "./client/logic.js";
import { SideChatAgentPanel } from "./client/panel.js";
import { SideChatSettingsScreen } from "./client/settings.js";
import {
  SIDE_CHAT_PANEL_ID,
  SIDE_CHAT_SETTINGS_ID,
  sideChatAddNoteRpc,
  sideChatAskRpc,
  sideChatAttachmentSource,
  sideChatPanelParamsSchema,
} from "./shared/contract.js";

export default function contribute(client: PluginClientContext) {
  const openSettings = () => client.openSettings(SIDE_CHAT_SETTINGS_ID);
  function BoundSideChatAgentPanel(
    props: Parameters<typeof SideChatAgentPanel>[0],
  ) {
    return <SideChatAgentPanel {...props} openSettings={openSettings} />;
  }

  const removeAgentPanel = client.addAgentPanel({
    id: SIDE_CHAT_PANEL_ID,
    title: "副聊 Side Chat",
    icon: "MessageSquarePlus",
    locations: ["workspace", "explorer"],
    minWidth: 340,
    params: sideChatPanelParamsSchema,
    Component: BoundSideChatAgentPanel,
  });

  const removeOpenPanelCmd = client.addCommandCenterItem({
    id: "side-chat-open-panel",
    title: "打开副聊面板 (Side Chat)",
    icon: "MessageSquarePlus",
    keywords: ["side", "chat", "副聊", "草稿", "结论", "笔记"],
    context: "agent",
    onSelect({ agent, workspaceLayout }) {
      workspaceLayout.open(
        { panelId: SIDE_CHAT_PANEL_ID, params: { agentId: agent.id, tab: "threads" } },
        { placement: { type: "beside" } },
      );
    },
  });

  const removeOpenQuotesCmd = client.addCommandCenterItem({
    id: "side-chat-open-quotes",
    title: "打开引用书签 (Quote Jump)",
    icon: "NotebookPen",
    keywords: ["quote", "jump", "bookmark", "引用", "书签", "批注"],
    context: "agent",
    onSelect({ agent, workspaceLayout }) {
      workspaceLayout.open(
        { panelId: SIDE_CHAT_PANEL_ID, params: { agentId: agent.id, tab: "quotes" } },
        { placement: { type: "beside" } },
      );
    },
  });

  const removeSlashCommand = client.addSlashCommand({
    name: "side",
    description: "打开侧边副聊面板，或将内容记入副聊笔记 / 快问（?问题），绝不污染主会话上下文",
    argumentHint: "[?问题 | 随手笔记]",
    context: "agent",
    async onSubmit({ args, agent, workspace, rpc, workspaceLayout }) {
      const parsed = parseSideSlashArgs(args);
      if (parsed.kind === "open-panel") {
        workspaceLayout.open(
          { panelId: SIDE_CHAT_PANEL_ID, params: { agentId: agent.id, tab: "threads" } },
          { placement: { type: "beside" } },
        );
        return;
      }
      if (parsed.kind === "ask") {
        const res = await rpc(sideChatAskRpc, {
          workspaceId: workspace.id,
          agentId: agent.id,
          question: parsed.question,
        });
        workspaceLayout.open(
          {
            panelId: SIDE_CHAT_PANEL_ID,
            params: { agentId: agent.id, tab: "threads", threadId: res.thread.id },
          },
          { placement: { type: "beside" } },
        );
        return;
      }
      const res = await rpc(sideChatAddNoteRpc, {
        workspaceId: workspace.id,
        agentId: agent.id,
        text: parsed.text,
      });
      workspaceLayout.open(
        {
          panelId: SIDE_CHAT_PANEL_ID,
          params: { agentId: agent.id, tab: "threads", threadId: res.thread.id },
        },
        { placement: { type: "beside" } },
      );
    },
  });

  const removeAttachmentSource = client.addAttachmentSource(sideChatAttachmentSource);

  const removeSettings = client.addSettingsScreen({
    id: SIDE_CHAT_SETTINGS_ID,
    title: "副聊与引用 (Side Chat)",
    icon: "MessageSquarePlus",
    Component: SideChatSettingsScreen,
  });

  return () => {
    removeSlashCommand();
    removeOpenQuotesCmd();
    removeOpenPanelCmd();
    removeAgentPanel();
    removeAttachmentSource();
    removeSettings();
  };
}
