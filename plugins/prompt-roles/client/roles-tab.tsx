import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginComposer } from "@getpaseo/plugin/client";
import { useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import {
  roleUpsertInputSchema,
  type RolePreset,
  type RoleUpsertInput,
} from "../shared/contract.js";
import { filterRoles } from "../shared/template.js";
import { attachRoleToComposer, syncRoleMetadataToComposer } from "./composer-helpers.js";

interface RoleDraft {
  id?: string;
  name: string;
  slug: string;
  summary: string;
  tone: string;
  focusAreasText: string;
  instructions: string;
}

function emptyRoleDraft(): RoleDraft {
  return {
    name: "",
    slug: "",
    summary: "",
    tone: "",
    focusAreasText: "",
    instructions: "",
  };
}

function draftFromRole(role: RolePreset): RoleDraft {
  return {
    id: role.id,
    name: role.name,
    slug: role.slug,
    summary: role.summary,
    tone: role.tone,
    focusAreasText: role.focusAreas.join(", "),
    instructions: role.instructions,
  };
}

export interface RolesTabProps {
  theme: PluginTheme;
  compact: boolean;
  agentId?: string;
  roles: readonly RolePreset[];
  activeRoleId: string | null;
  agentComposer: PluginComposer | null;
  targetComposer: PluginComposer | null;
  onSelectSessionRole: (roleId: string | null) => Promise<unknown>;
  onUpsertRole: (input: RoleUpsertInput) => Promise<unknown>;
  onDeleteRole: (id: string) => Promise<unknown>;
  onTogglePinRole: (id: string, pinned: boolean) => Promise<unknown>;
  onNotify: (message: string, variant?: "success" | "error" | "info") => void;
}

export function RolesTab({
  theme,
  compact,
  agentId,
  roles,
  activeRoleId,
  agentComposer,
  targetComposer,
  onSelectSessionRole,
  onUpsertRole,
  onDeleteRole,
  onTogglePinRole,
  onNotify,
}: RolesTabProps) {
  const [query, setQuery] = useState("");
  const [editingDraft, setEditingDraft] = useState<RoleDraft | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const visibleRoles = useMemo(() => filterRoles(roles, query), [roles, query]);
  const activeRole = useMemo(
    () => roles.find((item) => item.id === activeRoleId) ?? null,
    [roles, activeRoleId],
  );

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const fontCode = theme.fontSize?.code ?? 12;

  const handleActivateRole = async (role: RolePreset | null) => {
    if (!agentId) {
      if (role && targetComposer) {
        try {
          await attachRoleToComposer(targetComposer, role);
          onNotify(`已附加角色「${role.name}」到当前聚焦输入框。`, "success");
        } catch (err) {
          onNotify(err instanceof Error ? err.message : "附加角色失败", "error");
        }
      } else {
        onNotify("当前为全局视图，请在具体会话中激活会话级角色，或使用「附加到输入框」。", "info");
      }
      return;
    }

    try {
      await onSelectSessionRole(role ? role.id : null);
      await syncRoleMetadataToComposer(agentComposer, role ? role.id : null);
      onNotify(
        role
          ? `已绑定会话角色「${role.name}」（下次重开自动注入 <active-role>；也可点击「附加到本轮」立即生效）。`
          : "已清除当前会话的协作角色绑定。",
        "success",
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "角色切换失败", "error");
    }
  };

  const handleAttachRole = async (role: RolePreset) => {
    if (!targetComposer) {
      onNotify("未找到活跃输入框，无法附加角色指令。", "error");
      return;
    }
    try {
      await attachRoleToComposer(targetComposer, role);
      onNotify(`已附加 <active-role> 上下文：${role.name}`, "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "附加角色指令失败", "error");
    }
  };

  const handleTogglePin = async (role: RolePreset) => {
    try {
      await onTogglePinRole(role.id, !role.pinned);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "更新角色置顶状态失败", "error");
    }
  };

  const handleSaveDraft = async () => {
    if (!editingDraft) return;
    setFormError(null);
    const focusAreas = editingDraft.focusAreasText
      .split(/[,，、\n]+/)
      .map((item) => item.trim())
      .filter(Boolean);

    const parsed = roleUpsertInputSchema.safeParse({
      ...(editingDraft.id ? { id: editingDraft.id } : {}),
      name: editingDraft.name,
      slug: editingDraft.slug,
      summary: editingDraft.summary,
      tone: editingDraft.tone,
      focusAreas,
      instructions: editingDraft.instructions,
    });

    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? "请检查角色字段。");
      return;
    }

    setSaving(true);
    try {
      await onUpsertRole(parsed.data);
      setEditingDraft(null);
      onNotify(`已保存协作角色：${parsed.data.name}`, "success");
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "保存角色失败");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (role: RolePreset) => {
    try {
      await onDeleteRole(role.id);
      onNotify(
        role.builtin ? `已恢复默认角色：${role.name}` : `已删除自定义角色：${role.name}`,
        "success",
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "删除角色失败", "error");
    }
  };

  return (
    <View style={{ gap: 12 }}>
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
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
            {activeRole ? `当前会话角色：${activeRole.name}` : "当前会话未绑定协作角色"}
          </Text>
          {activeRole && agentId ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="清除当前会话角色"
              onPress={() => void handleActivateRole(null)}
              style={{
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: 6,
                paddingHorizontal: 8,
                paddingVertical: 4,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                取消绑定
              </Text>
            </Pressable>
          ) : null}
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
          {activeRole
            ? `${activeRole.summary}（仅增强分析与表达视角，不覆盖核心安全规则与用户明确约束。）`
            : agentId
              ? "选择一个专家角色绑定到本会话，或在任意角色卡片上点击「附加到本轮」即时注入。"
              : "在具体会话面板中可将角色绑定到会话；在全局视图可直接维护角色或附加到当前聚焦输入框。"}
        </Text>
        {activeRole ? (
          <View style={{ flexDirection: "row", gap: 8, marginTop: 2 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="将当前角色附加到本轮输入框"
              onPress={() => void handleAttachRole(activeRole)}
              style={{
                backgroundColor: theme.colors.accent,
                borderRadius: 6,
                paddingHorizontal: 10,
                paddingVertical: 6,
              }}
            >
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                附加到本轮输入框
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      <View
        style={{
          flexDirection: compact ? "column" : "row",
          gap: 8,
          alignItems: compact ? "stretch" : "center",
        }}
      >
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="搜索角色名称、别名（如 architect / pm / redteam）或关注维度…"
          placeholderTextColor={theme.colors.foregroundMuted}
          accessibilityLabel="搜索协作角色"
          style={{
            flex: 1,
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
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="新建协作角色"
          onPress={() => {
            setFormError(null);
            setEditingDraft(emptyRoleDraft());
          }}
          style={{
            backgroundColor: theme.colors.accent,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 8,
            alignItems: "center",
          }}
        >
          <Text
            style={{
              color: theme.colors.accentForeground,
              fontSize: fontSm,
              fontWeight: "600",
            }}
          >
            + 新建角色
          </Text>
        </Pressable>
      </View>

      {editingDraft ? (
        <View
          style={{
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.accent,
            borderWidth: 1,
            borderRadius: 10,
            padding: 12,
            gap: 10,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
            {editingDraft.id ? "编辑协作角色" : "新建自定义协作角色"}
          </Text>
          <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
            <TextInput
              value={editingDraft.name}
              onChangeText={(name) => setEditingDraft((d) => (d ? { ...d, name } : d))}
              placeholder="角色名称（如：性能调优专家）"
              placeholderTextColor={theme.colors.foregroundMuted}
              accessibilityLabel="角色名称"
              style={{
                flex: 1,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 6,
                paddingHorizontal: 10,
                paddingVertical: 7,
                fontSize: fontBase,
              }}
            />
            <TextInput
              value={editingDraft.slug}
              onChangeText={(slug) => setEditingDraft((d) => (d ? { ...d, slug } : d))}
              placeholder="别名（如 perf-lead）"
              placeholderTextColor={theme.colors.foregroundMuted}
              accessibilityLabel="角色别名"
              style={{
                flex: compact ? 1 : 0.6,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 6,
                paddingHorizontal: 10,
                paddingVertical: 7,
                fontSize: fontBase,
              }}
            />
          </View>
          <TextInput
            value={editingDraft.summary}
            onChangeText={(summary) => setEditingDraft((d) => (d ? { ...d, summary } : d))}
            placeholder="一句话角色定位"
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="角色定位"
            style={{
              backgroundColor: theme.colors.surface0,
              color: theme.colors.foreground,
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 6,
              paddingHorizontal: 10,
              paddingVertical: 7,
              fontSize: fontSm,
            }}
          />
          <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
            <TextInput
              value={editingDraft.tone}
              onChangeText={(tone) => setEditingDraft((d) => (d ? { ...d, tone } : d))}
              placeholder="语气风格（可选，如：克制、直奔根因）"
              placeholderTextColor={theme.colors.foregroundMuted}
              accessibilityLabel="语气风格"
              style={{
                flex: 1,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 6,
                paddingHorizontal: 10,
                paddingVertical: 7,
                fontSize: fontSm,
              }}
            />
            <TextInput
              value={editingDraft.focusAreasText}
              onChangeText={(focusAreasText) =>
                setEditingDraft((d) => (d ? { ...d, focusAreasText } : d))
              }
              placeholder="关注点（逗号分隔，如：延迟, 内存, 并发）"
              placeholderTextColor={theme.colors.foregroundMuted}
              accessibilityLabel="关注领域"
              style={{
                flex: 1,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                borderColor: theme.colors.border,
                borderWidth: 1,
                borderRadius: 6,
                paddingHorizontal: 10,
                paddingVertical: 7,
                fontSize: fontSm,
              }}
            />
          </View>
          <TextInput
            value={editingDraft.instructions}
            onChangeText={(instructions) =>
              setEditingDraft((d) => (d ? { ...d, instructions } : d))
            }
            placeholder="角色协作指令（将自动封装在 <active-role> 块内，且保留核心安全边界）"
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="角色协作指令"
            multiline
            style={{
              minHeight: 100,
              backgroundColor: theme.colors.surface0,
              color: theme.colors.foreground,
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 6,
              paddingHorizontal: 10,
              paddingVertical: 8,
              fontSize: fontCode,
              textAlignVertical: "top",
            }}
          />

          {formError ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>{formError}</Text>
          ) : null}

          <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="取消编辑角色"
              onPress={() => {
                setEditingDraft(null);
                setFormError(null);
              }}
              style={{
                borderWidth: 1,
                borderColor: theme.colors.border,
                borderRadius: 6,
                paddingHorizontal: 12,
                paddingVertical: 7,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>取消</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="保存协作角色"
              disabled={saving}
              onPress={() => void handleSaveDraft()}
              style={{
                backgroundColor: theme.colors.accent,
                borderRadius: 6,
                paddingHorizontal: 14,
                paddingVertical: 7,
                opacity: saving ? 0.6 : 1,
              }}
            >
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {saving ? "保存中…" : "保存角色"}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      <View style={{ gap: 10 }}>
        {visibleRoles.map((role) => {
          const isActive = role.id === activeRoleId;
          return (
            <View
              key={role.id}
              style={{
                backgroundColor: theme.colors.surface1,
                borderColor: isActive ? theme.colors.accent : theme.colors.border,
                borderWidth: isActive ? 2 : 1,
                borderRadius: 10,
                padding: 12,
                gap: 8,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  gap: 8,
                }}
              >
                <View style={{ flex: 1, gap: 4 }}>
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                    <Text
                      style={{
                        color: theme.colors.foreground,
                        fontSize: fontBase,
                        fontWeight: "600",
                      }}
                    >
                      {role.name}
                    </Text>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontCode }}>
                      /role {role.slug}
                    </Text>
                    {isActive ? (
                      <Text style={{ color: theme.colors.statusSuccess, fontSize: fontSm, fontWeight: "600" }}>
                        ● 当前生效
                      </Text>
                    ) : null}
                  </View>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                    {role.summary}
                  </Text>
                  {role.focusAreas.length > 0 ? (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
                      {role.focusAreas.map((area) => (
                        <View
                          key={area}
                          style={{
                            backgroundColor: theme.colors.surface2,
                            borderRadius: 4,
                            paddingHorizontal: 6,
                            paddingVertical: 2,
                          }}
                        >
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                            {area}
                          </Text>
                        </View>
                      ))}
                    </View>
                  ) : null}
                </View>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={role.pinned ? `取消置顶角色 ${role.name}` : `置顶角色 ${role.name}`}
                  onPress={() => void handleTogglePin(role)}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 4,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: role.pinned ? theme.colors.accent : theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  }}
                >
                  <Text
                    style={{
                      color: role.pinned ? theme.colors.accent : theme.colors.foregroundMuted,
                      fontSize: fontSm,
                    }}
                  >
                    {role.pinned ? "★" : "☆"}
                  </Text>
                </Pressable>
              </View>

              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={isActive ? `停用角色 ${role.name}` : `启用角色 ${role.name}`}
                  onPress={() => void handleActivateRole(isActive ? null : role)}
                  style={{
                    backgroundColor: isActive ? theme.colors.surface2 : theme.colors.accent,
                    borderColor: isActive ? theme.colors.border : theme.colors.accent,
                    borderWidth: 1,
                    borderRadius: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                  }}
                >
                  <Text
                    style={{
                      color: isActive ? theme.colors.foreground : theme.colors.accentForeground,
                      fontSize: fontSm,
                      fontWeight: "600",
                    }}
                  >
                    {isActive ? "取消会话绑定" : agentId ? "设为会话角色" : "应用到输入框"}
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`附加角色到本轮 ${role.name}`}
                  onPress={() => void handleAttachRole(role)}
                  style={{
                    backgroundColor: theme.colors.surface2,
                    borderColor: theme.colors.border,
                    borderWidth: 1,
                    borderRadius: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>
                    附加到本轮
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`编辑角色 ${role.name}`}
                  onPress={() => {
                    setFormError(null);
                    setEditingDraft(draftFromRole(role));
                  }}
                  style={{
                    borderColor: theme.colors.border,
                    borderWidth: 1,
                    borderRadius: 6,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                    编辑
                  </Text>
                </Pressable>

                {!role.builtin || role.customized ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={
                      role.builtin ? `恢复默认角色 ${role.name}` : `删除角色 ${role.name}`
                    }
                    onPress={() => void handleDelete(role)}
                    style={{
                      borderColor: theme.colors.statusDanger,
                      borderWidth: 1,
                      borderRadius: 6,
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                    }}
                  >
                    <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>
                      {role.builtin ? "恢复默认" : "删除"}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          );
        })}
      </View>
    </View>
  );
}
