import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginAgentPanelProps,
  type PluginScreenProps,
  type PluginSidebarItemProps,
  type PluginWorkspacePanelProps,
  useComposers,
} from "@getpaseo/plugin/client";
import { ScrollView, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  PROMPT_ROLES_SCREEN_ID,
  type PromptRolesPanelParams,
  type PromptRolesTab,
} from "../shared/contract.js";
import { CheatSheetTab } from "./cheatsheet-tab.js";
import { pickTargetComposer } from "./composer-helpers.js";
import { PromptsTab } from "./prompts-tab.js";
import { RolesTab } from "./roles-tab.js";
import {
  useEffectiveActiveRoleId,
  usePromptRolesMutations,
  usePromptRolesState,
} from "./use-store.js";

const TABS: readonly { id: PromptRolesTab; label: string }[] = [
  { id: "prompts", label: "提示词" },
  { id: "roles", label: "协作角色" },
  { id: "cheatsheet", label: "速查卡" },
];

interface PromptRolesHubProps {
  theme: PluginTheme;
  compact: boolean;
  agentId?: string;
  initialTab?: PromptRolesTab;
  initialQuery?: string;
  initialPromptId?: string;
  revision?: number;
  title?: string;
}

export function PromptRolesHub({
  theme,
  compact,
  agentId,
  initialTab = "prompts",
  initialQuery = "",
  initialPromptId,
  revision = 0,
  title = "提示词与协作角色",
}: PromptRolesHubProps) {
  const toast = typeof useToast === "function" ? useToast() : null;
  const [activeTab, setActiveTab] = useState<PromptRolesTab>(initialTab);
  const [focusedPromptId, setFocusedPromptId] = useState<string | undefined>(initialPromptId);
  const [banner, setBanner] = useState<{ text: string; tone: "success" | "error" | "info" } | null>(
    null,
  );

  useEffect(() => {
    if (initialTab) setActiveTab(initialTab);
  }, [initialTab, revision]);

  useEffect(() => {
    if (initialPromptId) setFocusedPromptId(initialPromptId);
  }, [initialPromptId, revision]);

  const stateQuery = usePromptRolesState(agentId);
  const effectiveActiveRoleId = useEffectiveActiveRoleId(agentId, stateQuery.data);
  const mutations = usePromptRolesMutations();

  const agentComposers = useComposers(agentId ? { agentId } : { focused: true });
  const focusedComposers = useComposers({ focused: true });
  const agentComposer = agentId ? (agentComposers[0] ?? null) : null;
  const targetComposer = useMemo(
    () => pickTargetComposer(agentComposers, focusedComposers),
    [agentComposers, focusedComposers],
  );

  const notify = (message: string, variant: "success" | "error" | "info" = "info") => {
    setBanner({ text: message, tone: variant });
    if (toast) {
      if (variant === "error") toast.error(message);
      else toast.show(message, { variant });
    }
  };

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const fontLg = theme.fontSize?.lg ?? 17;

  const activeRole = useMemo(() => {
    const data = stateQuery.data;
    if (!data || !effectiveActiveRoleId) return null;
    return data.roles.find((role) => role.id === effectiveActiveRoleId) ?? null;
  }, [stateQuery.data, effectiveActiveRoleId]);

  const bannerColor =
    banner?.tone === "error"
      ? theme.colors.statusDanger
      : banner?.tone === "success"
        ? theme.colors.statusSuccess
        : theme.colors.foregroundMuted;

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: theme.colors.surface0,
      }}
    >
      <View
        style={{
          paddingHorizontal: compact ? 12 : 18,
          paddingTop: compact ? 12 : 16,
          paddingBottom: 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          gap: 10,
        }}
      >
        <View
          style={{
            flexDirection: compact ? "column" : "row",
            justifyContent: "space-between",
            alignItems: compact ? "flex-start" : "center",
            gap: 6,
          }}
        >
          <View style={{ gap: 2 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: fontLg, fontWeight: "700" }}>
              {title}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
              {activeRole
                ? `当前角色：${activeRole.name}`
                : agentId
                  ? "当前会话未绑定角色 · 支持一键填参、角色切换与速查"
                  : "全局提示词与角色库 · 支持快捷键、斜杠命令与附件检索"}
            </Text>
          </View>
          {stateQuery.data ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
              {stateQuery.data.prompts.length} 个模板 · {stateQuery.data.roles.length} 个角色
            </Text>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", gap: 6 }}>
          {TABS.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <Pressable
                key={tab.id}
                accessibilityRole="tab"
                accessibilityLabel={tab.label}
                onPress={() => setActiveTab(tab.id)}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: active ? theme.colors.accent : theme.colors.border,
                  backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
                }}
              >
                <Text
                  style={{
                    color: active ? theme.colors.accentForeground : theme.colors.foreground,
                    fontSize: fontSm,
                    fontWeight: "600",
                  }}
                >
                  {tab.label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {stateQuery.data?.storage.error ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: fontSm }}>
            存储目录配置无效（{stateQuery.data.storage.error}），写入已暂停，请前往插件设置修正。
          </Text>
        ) : null}

        {banner ? (
          <Text style={{ color: bannerColor, fontSize: fontSm }}>{banner.text}</Text>
        ) : null}
      </View>

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: compact ? 12 : 18,
          paddingBottom: 28,
        }}
      >
        {stateQuery.isLoading ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontBase }}>
            正在加载提示词与协作角色库…
          </Text>
        ) : stateQuery.isError ? (
          <View
            style={{
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.statusDanger,
              borderWidth: 1,
              borderRadius: 10,
              padding: 12,
              gap: 6,
            }}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: fontBase, fontWeight: "600" }}>
              加载提示词与角色库失败
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
              {stateQuery.error instanceof Error ? stateQuery.error.message : "请检查守护进程状态"}
            </Text>
          </View>
        ) : stateQuery.data ? (
          <>
            {activeTab === "prompts" ? (
              <PromptsTab
                theme={theme}
                compact={compact}
                prompts={stateQuery.data.prompts}
                targetComposer={targetComposer}
                initialQuery={initialQuery}
                initialPromptId={focusedPromptId}
                revision={revision}
                onUpsertPrompt={(input) => mutations.upsertPrompt.mutateAsync(input)}
                onDeletePrompt={(id) => mutations.deletePrompt.mutateAsync({ id })}
                onTogglePinPrompt={(id, pinned) =>
                  mutations.togglePinPrompt.mutateAsync({ id, pinned })
                }
                onNotify={notify}
              />
            ) : null}

            {activeTab === "roles" ? (
              <RolesTab
                theme={theme}
                compact={compact}
                agentId={agentId}
                roles={stateQuery.data.roles}
                activeRoleId={effectiveActiveRoleId}
                agentComposer={agentComposer}
                targetComposer={targetComposer}
                onSelectSessionRole={(roleId) =>
                  agentId
                    ? mutations.setSessionRole.mutateAsync({ agentId, roleId })
                    : Promise.resolve()
                }
                onUpsertRole={(input) => mutations.upsertRole.mutateAsync(input)}
                onDeleteRole={(id) => mutations.deleteRole.mutateAsync({ id })}
                onTogglePinRole={(id, pinned) =>
                  mutations.togglePinRole.mutateAsync({ id, pinned })
                }
                onNotify={notify}
              />
            ) : null}

            {activeTab === "cheatsheet" ? (
              <CheatSheetTab
                theme={theme}
                compact={compact}
                agentId={agentId}
                prompts={stateQuery.data.prompts}
                roles={stateQuery.data.roles}
                activeRoleId={effectiveActiveRoleId}
                sessionRoleCount={stateQuery.data.sessionRoleCount}
                targetComposer={targetComposer}
                initialQuery={initialQuery}
                revision={revision}
                onJumpToPrompt={(promptId) => {
                  setFocusedPromptId(promptId);
                  setActiveTab("prompts");
                }}
                onJumpToRoles={() => setActiveTab("roles")}
                onNotify={notify}
              />
            ) : null}
          </>
        ) : null}
      </ScrollView>
    </View>
  );
}

export function PromptRolesAgentPanel({
  theme,
  layout,
  params,
  revision,
}: PluginAgentPanelProps<PromptRolesPanelParams>) {
  return (
    <PromptRolesHub
      theme={theme}
      compact={layout.compact}
      agentId={params.agentId}
      initialTab={params.tab ?? "prompts"}
      initialQuery={params.query ?? ""}
      initialPromptId={params.promptId}
      revision={revision}
    />
  );
}

export function PromptRolesWorkspacePanel({
  theme,
  layout,
  params,
  revision,
}: PluginWorkspacePanelProps<PromptRolesPanelParams>) {
  return (
    <PromptRolesHub
      theme={theme}
      compact={layout.compact}
      initialTab={params.tab ?? "prompts"}
      initialQuery={params.query ?? ""}
      initialPromptId={params.promptId}
      revision={revision}
    />
  );
}

export function PromptRolesScreen({ theme, layout, params }: PluginScreenProps) {
  const initialTab: PromptRolesTab =
    params.tab === "roles" || params.tab === "cheatsheet" ? params.tab : "prompts";
  return (
    <PromptRolesHub
      theme={theme}
      compact={layout.compact}
      agentId={params.agentId}
      initialTab={initialTab}
      initialQuery={params.query ?? ""}
      initialPromptId={params.promptId}
      title="提示词与协作角色库"
    />
  );
}

export function PromptRolesSidebarItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Sparkles"
      label="提示词与角色"
      active={currentScreen?.screenId === PROMPT_ROLES_SCREEN_ID}
      onPress={() => openScreen({ screenId: PROMPT_ROLES_SCREEN_ID })}
    />
  );
}
