import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ChatCardPanel } from "./client/chat-card-panel.js";
import { ChatCardSettingsScreen } from "./client/settings.js";
import { CHAT_CARD_PANEL_ID, CHAT_CARD_SETTINGS_ID } from "./shared/contract.js";

export default function contribute(client: PluginClientContext) {
  const removePanel = client.addAgentPanel({
    id: CHAT_CARD_PANEL_ID,
    title: "聊天长图",
    icon: "Image",
    minWidth: 380,
    Component: ChatCardPanel,
  });

  const removeCommand = client.addCommandCenterItem({
    id: "chat-card-open-agent",
    title: "生成聊天长图",
    icon: "Image",
    keywords: ["chat-card", "聊天长图", "长图", "截图", "分享", "png", "export"],
    context: "agent",
    onSelect({ agent, workspaceLayout }) {
      workspaceLayout.open(
        { panelId: CHAT_CARD_PANEL_ID, params: { agentId: agent.id } },
        { placement: { type: "beside" } },
      );
    },
  });

  const removeSlash = client.addSlashCommand({
    name: "chat-card",
    description: "打开当前对话的聊天长图生成面板",
    argumentHint: "",
    context: "agent",
    onSubmit({ agent, workspaceLayout }) {
      workspaceLayout.open(
        { panelId: CHAT_CARD_PANEL_ID, params: { agentId: agent.id } },
        { placement: { type: "beside" } },
      );
    },
  });

  const removeSettings = client.addSettingsScreen({
    id: CHAT_CARD_SETTINGS_ID,
    title: "聊天长图",
    icon: "Image",
    Component: ChatCardSettingsScreen,
  });

  return () => {
    removePanel();
    removeCommand();
    removeSlash();
    removeSettings();
  };
}
