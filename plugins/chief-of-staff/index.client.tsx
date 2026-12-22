import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SubagentPeekPanel, SubagentPeekPill } from "./client/peek-dock.js";
import { ChiefOfStaffScreen, ChiefOfStaffSidebarItem } from "./client/screen.js";
import { ChiefOfStaffSettingsScreen } from "./client/settings.js";
import {
  COS_PEEK_PANEL_ID,
  COS_PEEK_PILL_ID,
  COS_SCREEN_ID,
  COS_SETTINGS_ID,
  COS_SIDEBAR_ITEM_ID,
  chiefOfStaffAttachmentSource,
} from "./shared/contract.js";

export default function contribute(client: PluginClientContext) {
  const openSettings = () => client.openSettings(COS_SETTINGS_ID);

  const removeScreen = client.addScreen({
    id: COS_SCREEN_ID,
    title: "幕僚长 Chief of Staff",
    Component: (props) => <ChiefOfStaffScreen {...props} openSettings={openSettings} />,
  });

  const removeSidebarItem = client.addSidebarHeaderItem({
    id: COS_SIDEBAR_ITEM_ID,
    title: "幕僚长 Chief of Staff",
    Component: ChiefOfStaffSidebarItem,
  });

  const removePeekPanel = client.addAgentPanel({
    id: COS_PEEK_PANEL_ID,
    title: "子代理窥视",
    icon: "GitFork",
    locations: ["workspace", "explorer"],
    minWidth: 320,
    Component: SubagentPeekPanel,
  });

  const removePeekPill = client.addComposerPillItem({
    id: COS_PEEK_PILL_ID,
    title: "子代理窥视",
    Component: SubagentPeekPill,
  });

  const removeAttachment = client.addAttachmentSource(chiefOfStaffAttachmentSource);

  const removeSettings = client.addSettingsScreen({
    id: COS_SETTINGS_ID,
    title: "幕僚长",
    icon: "Radar",
    Component: ChiefOfStaffSettingsScreen,
  });

  const removeGlobalCmd = client.addCommandCenterItem({
    id: "cos-open-briefing",
    title: "打开幕僚长全局简报",
    icon: "Radar",
    keywords: ["chief of staff", "brief", "幕僚长", "简报", "triage", "舰队"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: COS_SCREEN_ID });
    },
  });

  const removeAgentPeekCmd = client.addCommandCenterItem({
    id: "cos-open-subagent-peek",
    title: "打开子代理窥视面板",
    icon: "GitFork",
    keywords: ["subagent", "peek", "子代理", "窥视", "chief of staff"],
    context: "agent",
    onSelect({ agent, workspaceLayout }) {
      workspaceLayout.open(
        { panelId: COS_PEEK_PANEL_ID, params: { agentId: agent.id } },
        { placement: { type: "beside" } },
      );
    },
  });

  const removeSlashCmd = client.addSlashCommand({
    name: "brief",
    description: "打开幕僚长全局简报或当前会话子代理窥视",
    argumentHint: "[peek]",
    context: "agent",
    onSubmit({ args, agent, workspaceLayout, openScreen }) {
      const normalized = args.trim().toLowerCase();
      if (normalized === "peek" || normalized === "subagents" || normalized === "子代理") {
        workspaceLayout.open(
          { panelId: COS_PEEK_PANEL_ID, params: { agentId: agent.id } },
          { placement: { type: "beside" } },
        );
        return;
      }
      openScreen({ screenId: COS_SCREEN_ID });
    },
  });

  return () => {
    removeSlashCmd();
    removeAgentPeekCmd();
    removeGlobalCmd();
    removeSettings();
    removeAttachment();
    removePeekPill();
    removePeekPanel();
    removeSidebarItem();
    removeScreen();
  };
}
