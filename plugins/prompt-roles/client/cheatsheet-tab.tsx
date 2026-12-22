import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginComposer } from "@getpaseo/plugin/client";
import { Shortcut, copyText } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { PromptTemplate, RolePreset } from "../shared/contract.js";
import { CHEATSHEET_SHORTCUTS, CHEATSHEET_SLASH_COMMANDS } from "../shared/defaults.js";
import { filterPrompts, renderPromptTemplate } from "../shared/template.js";
import { attachRoleToComposer, insertPromptIntoComposer } from "./composer-helpers.js";

export interface CheatSheetTabProps {
  theme: PluginTheme;
  compact: boolean;
  agentId?: string;
  prompts: readonly PromptTemplate[];
  roles: readonly RolePreset[];
  activeRoleId: string | null;
  sessionRoleCount: number;
  targetComposer: PluginComposer | null;
  initialQuery?: string;
  revision?: number;
  onJumpToPrompt: (promptId: string) => void;
  onJumpToRoles: () => void;
  onNotify: (message: string, variant?: "success" | "error" | "info") => void;
}

export function CheatSheetTab({
  theme,
  compact,
  agentId,
  prompts,
  roles,
  activeRoleId,
  sessionRoleCount,
  targetComposer,
  initialQuery = "",
  revision = 0,
  onJumpToPrompt,
  onJumpToRoles,
  onNotify,
}: CheatSheetTabProps) {
  const [query, setQuery] = useState(initialQuery);

  useEffect(() => {
    if (initialQuery) setQuery(initialQuery);
  }, [initialQuery, revision]);

  const normalizedQuery = query.trim().toLowerCase();

  const activeRole = useMemo(
    () => roles.find((item) => item.id === activeRoleId) ?? null,
    [roles, activeRoleId],
  );

  const pinnedPrompts = useMemo(
    () => filterPrompts(prompts, { query, pinnedOnly: true }),
    [prompts, query],
  );

  const visibleSlashCommands = useMemo(() => {
    if (!normalizedQuery) return CHEATSHEET_SLASH_COMMANDS;
    return CHEATSHEET_SLASH_COMMANDS.filter((item) =>
      `${item.command} ${item.syntax} ${item.description} ${item.example}`
        .toLowerCase()
        .includes(normalizedQuery),
    );
  }, [normalizedQuery]);

  const visibleShortcuts = useMemo(() => {
    if (!normalizedQuery) return CHEATSHEET_SHORTCUTS;
    return CHEATSHEET_SHORTCUTS.filter((item) =>
      `${item.label} ${item.description} ${item.comboFallback}`
        .toLowerCase()
        .includes(normalizedQuery),
    );
  }, [normalizedQuery]);

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const fontCode = theme.fontSize?.code ?? 12;
  const hasShortcutComponent = typeof Shortcut === "function";

  const handleQuickInsertPrompt = async (prompt: PromptTemplate) => {
    if (!targetComposer) {
      onNotify("未找到活跃输入框，已建议复制或切换到会话标签页。", "error");
      return;
    }
    try {
      await insertPromptIntoComposer(targetComposer, prompt, prompt.defaultValues);
      onNotify(`已快速填入：${prompt.title}`, "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "快速填入失败", "error");
    }
  };

  const handleAttachActiveRole = async (role: RolePreset) => {
    if (!targetComposer) return;
    try {
      await attachRoleToComposer(targetComposer, role);
      onNotify(`已附加角色上下文：${role.name}`, "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "附加角色上下文失败", "error");
    }
  };

  const handleCopyPrompt = async (prompt: PromptTemplate) => {
    const rendered = renderPromptTemplate(prompt.body, {}, { defaultValues: prompt.defaultValues });
    try {
      await copyText(rendered.text);
      onNotify(`已复制：${prompt.title}`, "success");
    } catch {
      onNotify("复制失败，当前环境不支持剪贴板写入。", "error");
    }
  };

  const handleInsertSlashExample = async (example: string) => {
    if (!targetComposer) {
      try {
        await copyText(example);
        onNotify(`已复制示例命令：${example}`, "info");
      } catch {
        onNotify("未找到活跃输入框，且无法写入剪贴板。", "error");
      }
      return;
    }
    try {
      targetComposer.setPrompt(example);
      await targetComposer.focus().catch(() => undefined);
      onNotify(`已填入命令示例：${example}`, "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "填入示例命令失败", "error");
    }
  };

  return (
    <View style={{ gap: 14 }}>
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder="过滤速查卡（快捷键、斜杠命令、置顶提示词）…"
        placeholderTextColor={theme.colors.foregroundMuted}
        accessibilityLabel="搜索速查卡"
        style={{
          backgroundColor: theme.colors.surface1,
          color: theme.colors.foreground,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          fontSize: fontBase,
        }}
      />

      <View
        style={{
          backgroundColor: theme.colors.surface1,
          borderColor: activeRole ? theme.colors.accent : theme.colors.border,
          borderWidth: 1,
          borderRadius: 10,
          padding: 12,
          gap: 6,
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
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
              当前协作角色状态
            </Text>
            <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
              {activeRole
                ? `${activeRole.name} (/role ${activeRole.slug})`
                : agentId
                  ? "未绑定角色（标准协作模式）"
                  : `全局模式（已有 ${sessionRoleCount} 个会话绑定了角色）`}
            </Text>
          </View>
          <View style={{ flexDirection: "row", gap: 6 }}>
            {activeRole && targetComposer ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="附加当前角色到输入框"
                onPress={() => void handleAttachActiveRole(activeRole)}
                style={{
                  backgroundColor: theme.colors.accent,
                  borderRadius: 6,
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                }}
              >
                <Text
                  style={{
                    color: theme.colors.accentForeground,
                    fontSize: fontSm,
                    fontWeight: "600",
                  }}
                >
                  附加到本轮
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="切换到协作角色页"
              onPress={onJumpToRoles}
              style={{
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: 6,
                paddingHorizontal: 10,
                paddingVertical: 5,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>切换角色</Text>
            </Pressable>
          </View>
        </View>
        {activeRole ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
            {activeRole.summary}
          </Text>
        ) : null}
      </View>

      <View style={{ gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
          ★ 置顶提示词速用 ({pinnedPrompts.length})
        </Text>
        {pinnedPrompts.length === 0 ? (
          <View
            style={{
              backgroundColor: theme.colors.surface1,
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 8,
              padding: 10,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
              {normalizedQuery
                ? "没有匹配的置顶提示词。"
                : "暂无置顶提示词，可在「提示词」标签页点击 ☆ 置顶高频模板。"}
            </Text>
          </View>
        ) : (
          <View style={{ gap: 6 }}>
            {pinnedPrompts.map((prompt) => (
              <View
                key={prompt.id}
                style={{
                  backgroundColor: theme.colors.surface1,
                  borderColor: theme.colors.border,
                  borderWidth: 1,
                  borderRadius: 8,
                  padding: 10,
                  flexDirection: compact ? "column" : "row",
                  justifyContent: "space-between",
                  alignItems: compact ? "stretch" : "center",
                  gap: 8,
                }}
              >
                <View style={{ flex: 1, gap: 2 }}>
                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: fontBase,
                      fontWeight: "600",
                    }}
                  >
                    {prompt.title}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontCode }}>
                    /prompt {prompt.slug} · {prompt.tags.join(" / ")}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`速查填入 ${prompt.title}`}
                    onPress={() => void handleQuickInsertPrompt(prompt)}
                    style={{
                      backgroundColor: theme.colors.accent,
                      borderRadius: 6,
                      paddingHorizontal: 9,
                      paddingVertical: 5,
                    }}
                  >
                    <Text
                      style={{
                        color: theme.colors.accentForeground,
                        fontSize: fontSm,
                        fontWeight: "600",
                      }}
                    >
                      一键填入
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`展开填参 ${prompt.title}`}
                    onPress={() => onJumpToPrompt(prompt.id)}
                    style={{
                      borderColor: theme.colors.border,
                      borderWidth: 1,
                      borderRadius: 6,
                      paddingHorizontal: 9,
                      paddingVertical: 5,
                    }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>填参</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`复制置顶模板 ${prompt.title}`}
                    onPress={() => void handleCopyPrompt(prompt)}
                    style={{
                      borderColor: theme.colors.border,
                      borderWidth: 1,
                      borderRadius: 6,
                      paddingHorizontal: 9,
                      paddingVertical: 5,
                    }}
                  >
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                      复制
                    </Text>
                  </Pressable>
                </View>
              </View>
            ))}
          </View>
        )}
      </View>

      <View style={{ gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
          斜杠命令 ({visibleSlashCommands.length})
        </Text>
        <View style={{ gap: 6 }}>
          {visibleSlashCommands.map((item) => (
            <View
              key={item.command}
              style={{
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 8,
                padding: 10,
                gap: 4,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: fontCode, fontWeight: "600" }}>
                  {item.syntax}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`填入命令示例 ${item.command}`}
                  onPress={() => void handleInsertSlashExample(item.example)}
                  style={{
                    borderColor: theme.colors.border,
                    borderWidth: 1,
                    borderRadius: 6,
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>填入示例</Text>
                </Pressable>
              </View>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                {item.description}
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontCode }}>
                示例：{item.example}
              </Text>
            </View>
          ))}
        </View>
      </View>

      <View style={{ gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
          快捷键 ({visibleShortcuts.length})
        </Text>
        <View style={{ gap: 6 }}>
          {visibleShortcuts.map((item) => (
            <View
              key={item.id}
              style={{
                backgroundColor: theme.colors.surface1,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 8,
                padding: 10,
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 10,
              }}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "500" }}>
                  {item.label}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                  {item.description}
                </Text>
              </View>
              <View
                style={{
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                  borderWidth: 1,
                  borderRadius: 6,
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                {item.actionId && hasShortcutComponent ? (
                  <Shortcut action={item.actionId} />
                ) : (
                  <Text style={{ color: theme.colors.foreground, fontSize: fontCode }}>
                    {item.comboFallback}
                  </Text>
                )}
              </View>
            </View>
          ))}
        </View>
      </View>
    </View>
  );
}
