import {
  type PluginComposerItemProps,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  useComposer,
  useComposers,
  useRpc,
} from "@getpaseo/plugin/client";
import {
  Combobox,
  ComposerPill,
  ScrollView,
  Select,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import {
  PROMPT_ROLES_METADATA_KEY,
  PROMPT_ROLES_SCREEN_ID,
  promptRolesGetStateRpc,
  type PromptTemplate,
  type RolePreset,
} from "../shared/contract.js";
import { filterPrompts, renderPromptTemplate } from "../shared/template.js";
import {
  attachRoleToComposer,
  insertPromptIntoComposer,
  syncRoleMetadataToComposer,
} from "./composer-helpers.js";
import {
  useEffectiveActiveRoleId,
  usePromptRolesMutations,
  usePromptRolesState,
} from "./use-store.js";

function QuickRolePopoverContent({
  theme,
  close,
  openScreen,
  agentId,
}: PluginComposerPillPopoverProps) {
  const toast = typeof useToast === "function" ? useToast() : null;
  const stateQuery = usePromptRolesState(agentId);
  const effectiveActiveRoleId = useEffectiveActiveRoleId(agentId, stateQuery.data);
  const mutations = usePromptRolesMutations();
  const agentComposers = useComposers(agentId ? { agentId } : { focused: true });
  const composer = agentComposers[0] ?? null;

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;

  const pinnedPrompts = useMemo(
    () => (stateQuery.data ? filterPrompts(stateQuery.data.prompts, { pinnedOnly: true }).slice(0, 5) : []),
    [stateQuery.data],
  );

  const roles = stateQuery.data?.roles ?? [];

  const handleSelectRole = async (role: RolePreset | null) => {
    if (!agentId) return;
    try {
      await mutations.setSessionRole.mutateAsync({ agentId, roleId: role ? role.id : null });
      await syncRoleMetadataToComposer(composer, role ? role.id : null);
      toast?.show(role ? `已切换会话角色：${role.name}` : "已取消当前会话角色", {
        variant: "success",
      });
      close();
    } catch (err) {
      toast?.error(err instanceof Error ? err.message : "切换会话角色失败");
    }
  };

  const handleAttachRole = async (role: RolePreset) => {
    if (!composer) return;
    try {
      await attachRoleToComposer(composer, role);
      toast?.show(`已附加角色到本轮输入框：${role.name}`, { variant: "success" });
      close();
    } catch (err) {
      toast?.error(err instanceof Error ? err.message : "附加角色失败");
    }
  };

  const handleQuickPrompt = async (prompt: PromptTemplate) => {
    if (!composer) return;
    try {
      await insertPromptIntoComposer(composer, prompt, prompt.defaultValues);
      toast?.show(`已填入：${prompt.title}`, { variant: "success" });
      close();
    } catch (err) {
      toast?.error(err instanceof Error ? err.message : "填入提示词失败");
    }
  };

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
      <View
        style={{
          paddingHorizontal: 14,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          flexDirection: "row",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "700" }}>
          快速角色与置顶提示词
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="打开完整提示词与角色库"
          onPress={() => {
            openScreen({
              screenId: PROMPT_ROLES_SCREEN_ID,
              params: agentId ? { agentId } : undefined,
            });
            close();
          }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: fontSm, fontWeight: "600" }}>
            完整库 →
          </Text>
        </Pressable>
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 12 }}>
        {stateQuery.isLoading ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
            正在加载提示词与协作角色…
          </Text>
        ) : stateQuery.isError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>
            加载失败：
            {stateQuery.error instanceof Error ? stateQuery.error.message : "请检查守护进程状态"}
          </Text>
        ) : (
          <>
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm, fontWeight: "600" }}>
                  会话协作角色
                </Text>
                {effectiveActiveRoleId ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="清除会话角色"
                    onPress={() => void handleSelectRole(null)}
                  >
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>清除</Text>
                  </Pressable>
                ) : null}
              </View>
              {roles.map((role) => {
                const active = role.id === effectiveActiveRoleId;
                return (
                  <View
                    key={role.id}
                    style={{
                      backgroundColor: theme.colors.surface1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      borderWidth: 1,
                      borderRadius: 8,
                      padding: 8,
                      flexDirection: "row",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 8,
                    }}
                  >
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`切换角色 ${role.name}`}
                      onPress={() => void handleSelectRole(active ? null : role)}
                      style={{ flex: 1, gap: 2 }}
                    >
                      <Text
                        style={{
                          color: theme.colors.foreground,
                          fontSize: fontSm,
                          fontWeight: active ? "700" : "500",
                        }}
                      >
                        {active ? "● " : ""}
                        {role.name}
                      </Text>
                      <Text
                        numberOfLines={1}
                        style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}
                      >
                        {role.summary}
                      </Text>
                    </Pressable>
                    {composer ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`附加角色 ${role.name}`}
                        onPress={() => void handleAttachRole(role)}
                        style={{
                          borderWidth: 1,
                          borderColor: theme.colors.border,
                          borderRadius: 6,
                          paddingHorizontal: 7,
                          paddingVertical: 4,
                        }}
                      >
                        <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>附加</Text>
                      </Pressable>
                    ) : null}
                  </View>
                );
              })}
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm, fontWeight: "600" }}>
                ★ 置顶提示词一键填入
              </Text>
              {pinnedPrompts.map((prompt) => (
                <Pressable
                  key={prompt.id}
                  accessibilityRole="button"
                  accessibilityLabel={`快速填入 ${prompt.title}`}
                  onPress={() => void handleQuickPrompt(prompt)}
                  style={{
                    backgroundColor: theme.colors.surface1,
                    borderColor: theme.colors.border,
                    borderWidth: 1,
                    borderRadius: 8,
                    padding: 8,
                    gap: 2,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                    {prompt.title}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                    /prompt {prompt.slug} · {prompt.tags.join(" / ")}
                  </Text>
                </Pressable>
              ))}
            </View>
          </>
        )}
      </ScrollView>
    </View>
  );
}

export function PromptRolesComposerPill({
  agentId,
  openPopover,
}: PluginComposerPillItemProps) {
  const stateQuery = usePromptRolesState(agentId);
  const effectiveActiveRoleId = useEffectiveActiveRoleId(agentId, stateQuery.data);
  const activeRole = useMemo(() => {
    const data = stateQuery.data;
    if (!data || !effectiveActiveRoleId) return null;
    return data.roles.find((r) => r.id === effectiveActiveRoleId) ?? null;
  }, [stateQuery.data, effectiveActiveRoleId]);

  return (
    <ComposerPill
      icon={activeRole ? "UserCheck" : "Sparkles"}
      label={activeRole ? `角色：${activeRole.name}` : "提示词 / 角色"}
      title={activeRole ? `当前协作角色：${activeRole.name}` : "快捷提示词与协作角色"}
      onPress={() => openPopover(QuickRolePopoverContent)}
    />
  );
}

interface PromptComboboxItem {
  id: string;
  label: string;
  description?: string;
  prompt: PromptTemplate;
}

export function PromptQuickCombobox(_props: PluginComposerItemProps) {
  const composer = useComposer();
  const fetchState = useRpc(promptRolesGetStateRpc);

  return (
    <Combobox<PromptComboboxItem>
      title="快捷提示词"
      icon="Sparkles"
      value={null}
      search={async ({ query }) => {
        const state = await fetchState({});
        return filterPrompts(state.prompts, { query })
          .slice(0, 20)
          .map((prompt) => ({
            id: prompt.id,
            label: `${prompt.pinned ? "★ " : ""}${prompt.title}`,
            description: `/prompt ${prompt.slug} · ${prompt.tags.join(" / ")}`,
            prompt,
          }));
      }}
      onSelect={async ({ item }) => {
        const rendered = renderPromptTemplate(item.prompt.body, {}, {
          defaultValues: item.prompt.defaultValues,
        });
        composer.insertText(rendered.text);
        await composer.focus().catch(() => undefined);
      }}
    />
  );
}

const NO_ROLE_VALUE = "__none__";

export function RoleQuickSelect(_props: PluginComposerItemProps) {
  const composer = useComposer();
  const stateQuery = usePromptRolesState();
  const roles = stateQuery.data?.roles ?? [];

  const rawMeta = composer.agent.metadata[PROMPT_ROLES_METADATA_KEY];
  const currentValue =
    typeof rawMeta === "string" && roles.some((r) => r.id === rawMeta)
      ? rawMeta
      : NO_ROLE_VALUE;

  const options = useMemo(
    () => [
      { value: NO_ROLE_VALUE, label: "默认无角色", description: "标准协作模式" },
      ...roles.map((role) => ({
        value: role.id,
        label: role.name,
        description: role.summary,
      })),
    ],
    [roles],
  );

  return (
    <Select
      title="协作角色"
      icon="UserCheck"
      value={currentValue}
      options={options}
      onValueChange={async ({ value }) => {
        // On a running agent, write "" on explicit clear so agent.open.before and useAgent
        // treat it as authoritative over any previously persisted daemon session role.
        const nextMeta = value === NO_ROLE_VALUE ? (composer.context === "agent" ? "" : null) : value;
        await composer.setMetadata({
          [PROMPT_ROLES_METADATA_KEY]: nextMeta,
        });
      }}
    />
  );
}
