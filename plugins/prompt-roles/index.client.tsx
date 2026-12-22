import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  insertPromptIntoComposer,
  syncRoleMetadataToComposer,
} from "./client/composer-helpers.js";
import {
  PromptQuickCombobox,
  PromptRolesComposerPill,
  RoleQuickSelect,
} from "./client/composer-widgets.js";
import { PromptRolesSettingsScreen } from "./client/settings.js";
import {
  PromptRolesAgentPanel,
  PromptRolesScreen,
  PromptRolesSidebarItem,
  PromptRolesWorkspacePanel,
} from "./client/workspace-panel.js";
import {
  ACTION_OPEN_CHEATSHEET_ID,
  ACTION_OPEN_LIBRARY_ID,
  ACTION_OPEN_PANEL_ID,
  PROMPT_ROLES_AGENT_PANEL_ID,
  PROMPT_ROLES_SCREEN_ID,
  PROMPT_ROLES_SETTINGS_ID,
  PROMPT_ROLES_WORKSPACE_PANEL_ID,
  panelParamsSchema,
  promptRolesAttachmentSource,
  promptRolesGetStateRpc,
  promptRolesSetSessionRoleRpc,
} from "./shared/contract.js";
import {
  findPromptByQuery,
  findRoleByQuery,
  parsePromptSlashArgs,
} from "./shared/template.js";

const CLEAR_ROLE_KEYWORDS = new Set(["off", "none", "clear", "reset", "关闭", "无", "清除", "重置"]);

export default function contribute(client: PluginClientContext) {
  const removers: Array<() => void> = [];

  removers.push(
    client.addScreen({
      id: PROMPT_ROLES_SCREEN_ID,
      title: "提示词与协作角色",
      Component: PromptRolesScreen,
    }),
  );

  removers.push(
    client.addSidebarHeaderItem({
      id: PROMPT_ROLES_SCREEN_ID,
      title: "提示词与角色",
      Component: PromptRolesSidebarItem,
    }),
  );

  removers.push(
    client.addAgentPanel({
      id: PROMPT_ROLES_AGENT_PANEL_ID,
      title: "提示词与角色",
      icon: "Sparkles",
      locations: ["workspace", "explorer"],
      minWidth: 340,
      params: panelParamsSchema,
      Component: PromptRolesAgentPanel,
    }),
  );

  removers.push(
    client.addWorkspacePanel({
      id: PROMPT_ROLES_WORKSPACE_PANEL_ID,
      title: "提示词与角色",
      icon: "Sparkles",
      locations: ["workspace", "explorer"],
      minWidth: 340,
      params: panelParamsSchema,
      Component: PromptRolesWorkspacePanel,
    }),
  );

  removers.push(
    client.addComposerPillItem({
      id: "prompt-roles-active-role",
      title: "提示词与协作角色",
      Component: PromptRolesComposerPill,
    }),
  );

  removers.push(
    client.addComposerItem({
      id: "prompt-roles-quick-prompt",
      Component: PromptQuickCombobox,
    }),
  );

  removers.push(
    client.addComposerItem({
      id: "prompt-roles-quick-role",
      Component: RoleQuickSelect,
    }),
  );

  removers.push(client.addAttachmentSource(promptRolesAttachmentSource));

  removers.push(
    client.addSettingsScreen({
      id: PROMPT_ROLES_SETTINGS_ID,
      title: "提示词与角色",
      icon: "Sparkles",
      Component: PromptRolesSettingsScreen,
    }),
  );

  removers.push(
    client.addAction({
      id: ACTION_OPEN_PANEL_ID,
      title: "打开提示词与角色面板",
      icon: "Sparkles",
      context: "agent",
      run({ agent, workspaceLayout }) {
        workspaceLayout.open(
          {
            panelId: PROMPT_ROLES_AGENT_PANEL_ID,
            params: { agentId: agent.id, tab: "prompts" },
          },
          { placement: { type: "beside" } },
        );
      },
    }),
  );

  removers.push(
    client.addAction({
      id: ACTION_OPEN_CHEATSHEET_ID,
      title: "打开交互式速查卡",
      icon: "BookOpen",
      context: "agent",
      run({ agent, workspaceLayout }) {
        workspaceLayout.open(
          {
            panelId: PROMPT_ROLES_AGENT_PANEL_ID,
            params: { agentId: agent.id, tab: "cheatsheet" },
          },
          { placement: { type: "beside" } },
        );
      },
    }),
  );

  removers.push(
    client.addAction({
      id: ACTION_OPEN_LIBRARY_ID,
      title: "打开提示词与角色全屏库",
      icon: "Library",
      context: "global",
      run({ openScreen }) {
        openScreen({ screenId: PROMPT_ROLES_SCREEN_ID });
      },
    }),
  );

  removers.push(
    client.addKeybinding({
      action: ACTION_OPEN_PANEL_ID,
      combo: "Mod+Alt+P",
    }),
  );

  removers.push(
    client.addKeybinding({
      action: ACTION_OPEN_CHEATSHEET_ID,
      combo: "Mod+Alt+H",
    }),
  );

  removers.push(
    client.addKeybinding({
      action: ACTION_OPEN_LIBRARY_ID,
      combo: "Mod+Alt+L",
    }),
  );

  removers.push(
    client.addCommandCenterItem({
      id: "prompt-roles-cmd-open-panel",
      action: ACTION_OPEN_PANEL_ID,
      keywords: ["prompt", "提示词", "模板", "shortcut", "role", "角色"],
    }),
  );

  removers.push(
    client.addCommandCenterItem({
      id: "prompt-roles-cmd-open-cheatsheet",
      action: ACTION_OPEN_CHEATSHEET_ID,
      keywords: ["cheatsheet", "速查", "快捷键", "slash", "命令"],
    }),
  );

  removers.push(
    client.addCommandCenterItem({
      id: "prompt-roles-cmd-open-library",
      action: ACTION_OPEN_LIBRARY_ID,
      keywords: ["prompt", "roles", "提示词库", "角色预设", "管理"],
    }),
  );

  removers.push(
    client.addCommandCenterItem({
      id: "prompt-roles-cmd-open-roles-agent",
      title: "切换当前会话协作角色",
      icon: "UserCheck",
      keywords: ["role", "persona", "角色", "评审", "架构", "红队"],
      context: "agent",
      onSelect({ agent, workspaceLayout }) {
        workspaceLayout.open(
          {
            panelId: PROMPT_ROLES_AGENT_PANEL_ID,
            params: { agentId: agent.id, tab: "roles" },
          },
          { placement: { type: "beside" } },
        );
      },
    }),
  );

  removers.push(
    client.addCommandCenterItem({
      id: "prompt-roles-cmd-open-workspace-panel",
      title: "在工作区打开提示词与角色面板",
      icon: "Sparkles",
      keywords: ["prompt", "role", "提示词", "角色", "速查"],
      context: "workspace",
      onSelect({ workspaceLayout }) {
        workspaceLayout.open(
          {
            panelId: PROMPT_ROLES_WORKSPACE_PANEL_ID,
            params: { tab: "prompts" },
          },
          { placement: { type: "beside" } },
        );
      },
    }),
  );

  removers.push(
    client.addSlashCommand({
      name: "prompt",
      description: "填入快捷提示词模板；留空打开提示词面板",
      argumentHint: "[别名或关键词] [key=value ...]",
      context: "agent",
      async onSubmit({ args, agent, workspaceLayout, rpc, composers }) {
        const parsed = parsePromptSlashArgs(args);
        if (!parsed.query) {
          workspaceLayout.open(
            {
              panelId: PROMPT_ROLES_AGENT_PANEL_ID,
              params: { agentId: agent.id, tab: "prompts" },
            },
            { placement: { type: "beside" } },
          );
          return;
        }

        const state = await rpc(promptRolesGetStateRpc, { agentId: agent.id });
        const matched = findPromptByQuery(state.prompts, parsed.query);
        if (!matched) {
          workspaceLayout.open(
            {
              panelId: PROMPT_ROLES_AGENT_PANEL_ID,
              params: { agentId: agent.id, tab: "prompts", query: parsed.query },
            },
            { placement: { type: "beside" } },
          );
          return;
        }

        const composer = composers({ agentId: agent.id })[0] ?? composers({ focused: true })[0];
        if (!composer) {
          workspaceLayout.open(
            {
              panelId: PROMPT_ROLES_AGENT_PANEL_ID,
              params: { agentId: agent.id, tab: "prompts", promptId: matched.id },
            },
            { placement: { type: "beside" } },
          );
          return;
        }

        await insertPromptIntoComposer(composer, matched, parsed.variables);
      },
    }),
  );

  removers.push(
    client.addSlashCommand({
      name: "role",
      description: "切换当前会话协作角色；留空打开角色面板，输入 off 清除",
      argumentHint: "[角色名/别名 | off]",
      context: "agent",
      async onSubmit({ args, agent, workspaceLayout, rpc, composers }) {
        const trimmed = args.trim();
        if (!trimmed) {
          workspaceLayout.open(
            {
              panelId: PROMPT_ROLES_AGENT_PANEL_ID,
              params: { agentId: agent.id, tab: "roles" },
            },
            { placement: { type: "beside" } },
          );
          return;
        }

        const composer = composers({ agentId: agent.id })[0] ?? null;

        if (CLEAR_ROLE_KEYWORDS.has(trimmed.toLowerCase())) {
          await rpc(promptRolesSetSessionRoleRpc, { agentId: agent.id, roleId: null });
          await syncRoleMetadataToComposer(composer, null);
          return;
        }

        const state = await rpc(promptRolesGetStateRpc, { agentId: agent.id });
        const matched = findRoleByQuery(state.roles, trimmed);
        if (!matched) {
          throw new Error(`未找到匹配角色「${trimmed}」，请运行 /role 打开角色列表查看可用别名。`);
        }

        await rpc(promptRolesSetSessionRoleRpc, { agentId: agent.id, roleId: matched.id });
        await syncRoleMetadataToComposer(composer, matched.id);
      },
    }),
  );

  removers.push(
    client.addSlashCommand({
      name: "cheatsheet",
      description: "打开交互式速查卡（快捷键、斜杠命令、角色与置顶模板）",
      argumentHint: "[搜索词]",
      context: "agent",
      onSubmit({ args, agent, workspaceLayout }) {
        const query = args.trim();
        workspaceLayout.open(
          {
            panelId: PROMPT_ROLES_AGENT_PANEL_ID,
            params: {
              agentId: agent.id,
              tab: "cheatsheet",
              ...(query ? { query } : {}),
            },
          },
          { placement: { type: "beside" } },
        );
      },
    }),
  );

  return () => {
    for (let i = removers.length - 1; i >= 0; i -= 1) {
      removers[i]?.();
    }
  };
}
