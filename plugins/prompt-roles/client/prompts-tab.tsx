import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginComposer } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import {
  DEFAULT_PROMPT_TAGS,
  promptUpsertInputSchema,
  type PromptTemplate,
  type PromptUpsertInput,
} from "../shared/contract.js";
import {
  collectAllPromptTags,
  extractTemplateVariables,
  filterPrompts,
  renderPromptTemplate,
} from "../shared/template.js";
import { attachPromptToComposer, insertPromptIntoComposer } from "./composer-helpers.js";

interface PromptDraft {
  id?: string;
  title: string;
  slug: string;
  description: string;
  tagsText: string;
  body: string;
  defaultValues: Record<string, string>;
}

function emptyDraft(): PromptDraft {
  return {
    title: "",
    slug: "",
    description: "",
    tagsText: DEFAULT_PROMPT_TAGS[0],
    body: "",
    defaultValues: {},
  };
}

function draftFromPrompt(prompt: PromptTemplate): PromptDraft {
  return {
    id: prompt.id,
    title: prompt.title,
    slug: prompt.slug,
    description: prompt.description,
    tagsText: prompt.tags.join(", "),
    body: prompt.body,
    defaultValues: { ...prompt.defaultValues },
  };
}

export interface PromptsTabProps {
  theme: PluginTheme;
  compact: boolean;
  prompts: readonly PromptTemplate[];
  targetComposer: PluginComposer | null;
  initialQuery?: string;
  initialPromptId?: string;
  revision?: number;
  onUpsertPrompt: (input: PromptUpsertInput) => Promise<unknown>;
  onDeletePrompt: (id: string) => Promise<unknown>;
  onTogglePinPrompt: (id: string, pinned: boolean) => Promise<unknown>;
  onNotify: (message: string, variant?: "success" | "error" | "info") => void;
}

export function PromptsTab({
  theme,
  compact,
  prompts,
  targetComposer,
  initialQuery = "",
  initialPromptId,
  revision = 0,
  onUpsertPrompt,
  onDeletePrompt,
  onTogglePinPrompt,
  onNotify,
}: PromptsTabProps) {
  const [query, setQuery] = useState(initialQuery);
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(initialPromptId ?? null);
  const [varInputs, setVarInputs] = useState<Record<string, Record<string, string>>>({});
  const [editingDraft, setEditingDraft] = useState<PromptDraft | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (initialQuery) setQuery(initialQuery);
  }, [initialQuery, revision]);

  useEffect(() => {
    if (initialPromptId) setExpandedId(initialPromptId);
  }, [initialPromptId, revision]);

  const allTags = useMemo(
    () => collectAllPromptTags(prompts, DEFAULT_PROMPT_TAGS),
    [prompts],
  );

  const visiblePrompts = useMemo(
    () => filterPrompts(prompts, { query, tag: selectedTag, pinnedOnly }),
    [prompts, query, selectedTag, pinnedOnly],
  );

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const fontCode = theme.fontSize?.code ?? 12;

  const getVarValues = (prompt: PromptTemplate): Record<string, string> => {
    return {
      ...prompt.defaultValues,
      ...(varInputs[prompt.id] ?? {}),
    };
  };

  const setVarValue = (promptId: string, name: string, value: string) => {
    setVarInputs((prev) => ({
      ...prev,
      [promptId]: {
        ...(prev[promptId] ?? {}),
        [name]: value,
      },
    }));
  };

  const handleInsert = async (prompt: PromptTemplate, mode: "insert" | "replace" = "insert") => {
    if (!targetComposer) {
      onNotify("未找到活跃输入框，已建议先打开会话标签页或直接复制模板。", "error");
      return;
    }
    try {
      const result = await insertPromptIntoComposer(
        targetComposer,
        prompt,
        getVarValues(prompt),
        mode,
      );
      if (result.missingVariables.length > 0) {
        onNotify(
          `已填入「${prompt.title}」，仍有未填变量：${result.missingVariables.join("、")}`,
          "info",
        );
      } else {
        onNotify(`已填入输入框：${prompt.title}`, "success");
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "填入输入框失败", "error");
    }
  };

  const handleAttach = async (prompt: PromptTemplate) => {
    if (!targetComposer) {
      onNotify("未找到活跃输入框，无法附加提示词卡片。", "error");
      return;
    }
    try {
      await attachPromptToComposer(targetComposer, prompt, getVarValues(prompt));
      onNotify(`已作为上下文附加到输入框：${prompt.title}`, "success");
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "附加提示词失败", "error");
    }
  };

  const handleTogglePin = async (prompt: PromptTemplate) => {
    try {
      await onTogglePinPrompt(prompt.id, !prompt.pinned);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "更新置顶状态失败", "error");
    }
  };

  const handleCopy = async (prompt: PromptTemplate) => {
    const rendered = renderPromptTemplate(prompt.body, getVarValues(prompt), {
      defaultValues: prompt.defaultValues,
    });
    try {
      await copyText(rendered.text);
      onNotify(`已复制渲染后的提示词：${prompt.title}`, "success");
    } catch {
      onNotify("复制失败，当前环境不支持剪贴板写入。", "error");
    }
  };

  const handleSaveDraft = async () => {
    if (!editingDraft) return;
    setFormError(null);
    const tags = editingDraft.tagsText
      .split(/[,，、\n]+/)
      .map((item) => item.trim())
      .filter(Boolean);

    const parsed = promptUpsertInputSchema.safeParse({
      ...(editingDraft.id ? { id: editingDraft.id } : {}),
      title: editingDraft.title,
      slug: editingDraft.slug,
      description: editingDraft.description,
      tags,
      body: editingDraft.body,
      defaultValues: editingDraft.defaultValues,
    });

    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? "请检查表单字段。");
      return;
    }

    setSaving(true);
    try {
      await onUpsertPrompt(parsed.data);
      setEditingDraft(null);
      onNotify(`已保存模板：${parsed.data.title}`, "success");
    } catch (err) {
      setFormError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (prompt: PromptTemplate) => {
    try {
      await onDeletePrompt(prompt.id);
      if (expandedId === prompt.id) setExpandedId(null);
      onNotify(
        prompt.builtin ? `已恢复默认模板：${prompt.title}` : `已删除模板：${prompt.title}`,
        "success",
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : "删除失败", "error");
    }
  };

  const draftVariables = useMemo(
    () => (editingDraft ? extractTemplateVariables(editingDraft.body) : []),
    [editingDraft],
  );

  return (
    <View style={{ gap: 12 }}>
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
          placeholder="搜索提示词标题、标签、别名（如 review / adr）或正文…"
          placeholderTextColor={theme.colors.foregroundMuted}
          accessibilityLabel="搜索提示词模板"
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
          accessibilityLabel="新建提示词模板"
          onPress={() => {
            setFormError(null);
            setEditingDraft(emptyDraft());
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
            + 新建模板
          </Text>
        </Pressable>
      </View>

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="筛选全部模板"
          onPress={() => {
            setSelectedTag(null);
            setPinnedOnly(false);
          }}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: 999,
            borderWidth: 1,
            borderColor:
              selectedTag === null && !pinnedOnly ? theme.colors.accent : theme.colors.border,
            backgroundColor:
              selectedTag === null && !pinnedOnly ? theme.colors.accent : theme.colors.surface1,
          }}
        >
          <Text
            style={{
              fontSize: fontSm,
              color:
                selectedTag === null && !pinnedOnly
                  ? theme.colors.accentForeground
                  : theme.colors.foreground,
            }}
          >
            全部 ({prompts.length})
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="仅看已置顶模板"
          onPress={() => setPinnedOnly((v) => !v)}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: pinnedOnly ? theme.colors.accent : theme.colors.border,
            backgroundColor: pinnedOnly ? theme.colors.accent : theme.colors.surface1,
          }}
        >
          <Text
            style={{
              fontSize: fontSm,
              color: pinnedOnly ? theme.colors.accentForeground : theme.colors.foreground,
            }}
          >
            ★ 已置顶
          </Text>
        </Pressable>

        {allTags.map((tag) => {
          const active = selectedTag === tag;
          return (
            <Pressable
              key={tag}
              accessibilityRole="button"
              accessibilityLabel={`按标签 ${tag} 筛选`}
              onPress={() => setSelectedTag(active ? null : tag)}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: active ? theme.colors.accent : theme.colors.border,
                backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
              }}
            >
              <Text
                style={{
                  fontSize: fontSm,
                  color: active ? theme.colors.accentForeground : theme.colors.foreground,
                }}
              >
                {tag}
              </Text>
            </Pressable>
          );
        })}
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
            {editingDraft.id ? "编辑提示词模板" : "新建自定义提示词模板"}
          </Text>

          <View style={{ flexDirection: compact ? "column" : "row", gap: 8 }}>
            <TextInput
              value={editingDraft.title}
              onChangeText={(title) => setEditingDraft((d) => (d ? { ...d, title } : d))}
              placeholder="标题（如：数据库迁移审查）"
              placeholderTextColor={theme.colors.foregroundMuted}
              accessibilityLabel="模板标题"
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
              placeholder="别名（如 db-migration）"
              placeholderTextColor={theme.colors.foregroundMuted}
              accessibilityLabel="模板快捷别名"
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
            value={editingDraft.tagsText}
            onChangeText={(tagsText) => setEditingDraft((d) => (d ? { ...d, tagsText } : d))}
            placeholder="标签，逗号分隔（如：代码审查, 架构拍板）"
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="模板标签"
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

          <TextInput
            value={editingDraft.description}
            onChangeText={(description) =>
              setEditingDraft((d) => (d ? { ...d, description } : d))
            }
            placeholder="一句话说明适用场景（可选）"
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="模板简介"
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

          <TextInput
            value={editingDraft.body}
            onChangeText={(body) => setEditingDraft((d) => (d ? { ...d, body } : d))}
            placeholder="模板正文，支持 {{topic}}、{{file}}、{{goal|默认值}} 占位符…"
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="模板正文"
            multiline
            style={{
              minHeight: 110,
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

          {draftVariables.length > 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
              已识别变量：{draftVariables.map((v) => `{{${v.name}}}`).join("  ")}
            </Text>
          ) : null}

          {formError ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>{formError}</Text>
          ) : null}

          <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="取消编辑模板"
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
              accessibilityLabel="保存提示词模板"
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
                {saving ? "保存中…" : "保存模板"}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {visiblePrompts.length === 0 ? (
        <View
          style={{
            padding: 18,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontBase }}>
            没有匹配的提示词模板。试试清除筛选条件，或点击「+ 新建模板」添加专属模板。
          </Text>
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          {visiblePrompts.map((prompt) => {
            const isExpanded = expandedId === prompt.id;
            const variables = extractTemplateVariables(prompt.body);
            const currentValues = getVarValues(prompt);
            const preview = renderPromptTemplate(prompt.body, currentValues, {
              defaultValues: prompt.defaultValues,
            });

            return (
              <View
                key={prompt.id}
                style={{
                  backgroundColor: theme.colors.surface1,
                  borderColor: isExpanded ? theme.colors.accent : theme.colors.border,
                  borderWidth: 1,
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
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`展开或收起模板 ${prompt.title}`}
                    onPress={() => setExpandedId(isExpanded ? null : prompt.id)}
                    style={{ flex: 1, gap: 4 }}
                  >
                    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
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
                        /prompt {prompt.slug}
                      </Text>
                      {prompt.customized ? (
                        <Text style={{ color: theme.colors.statusWarning, fontSize: fontSm }}>
                          已修改内置
                        </Text>
                      ) : !prompt.builtin ? (
                        <Text style={{ color: theme.colors.statusSuccess, fontSize: fontSm }}>
                          自定义
                        </Text>
                      ) : null}
                    </View>
                    {prompt.description ? (
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                        {prompt.description}
                      </Text>
                    ) : null}
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
                      {prompt.tags.map((tag) => (
                        <View
                          key={tag}
                          style={{
                            backgroundColor: theme.colors.surface2,
                            borderRadius: 4,
                            paddingHorizontal: 6,
                            paddingVertical: 2,
                          }}
                        >
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                            {tag}
                          </Text>
                        </View>
                      ))}
                      {variables.length > 0 ? (
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                          变量：{variables.map((v) => v.name).join(" · ")}
                        </Text>
                      ) : null}
                    </View>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={prompt.pinned ? `取消置顶 ${prompt.title}` : `置顶 ${prompt.title}`}
                    onPress={() => void handleTogglePin(prompt)}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: prompt.pinned ? theme.colors.accent : theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                    }}
                  >
                    <Text
                      style={{
                        color: prompt.pinned ? theme.colors.accent : theme.colors.foregroundMuted,
                        fontSize: fontSm,
                      }}
                    >
                      {prompt.pinned ? "★ 已置顶" : "☆ 置顶"}
                    </Text>
                  </Pressable>
                </View>

                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`一键填入 ${prompt.title}`}
                    onPress={() => void handleInsert(prompt, "insert")}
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
                      填入输入框
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`附加到输入框 ${prompt.title}`}
                    onPress={() => void handleAttach(prompt)}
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
                      附加卡片
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`填写变量 ${prompt.title}`}
                    onPress={() => setExpandedId(isExpanded ? null : prompt.id)}
                    style={{
                      borderColor: theme.colors.border,
                      borderWidth: 1,
                      borderRadius: 6,
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                    }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>
                      {isExpanded ? "收起详情" : variables.length > 0 ? "填变量 / 预览" : "预览"}
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`复制 ${prompt.title}`}
                    onPress={() => void handleCopy(prompt)}
                    style={{
                      borderColor: theme.colors.border,
                      borderWidth: 1,
                      borderRadius: 6,
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                    }}
                  >
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                      复制
                    </Text>
                  </Pressable>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`编辑 ${prompt.title}`}
                    onPress={() => {
                      setFormError(null);
                      setEditingDraft(draftFromPrompt(prompt));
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

                  {!prompt.builtin || prompt.customized ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={
                        prompt.builtin ? `恢复默认 ${prompt.title}` : `删除 ${prompt.title}`
                      }
                      onPress={() => void handleDelete(prompt)}
                      style={{
                        borderColor: theme.colors.statusDanger,
                        borderWidth: 1,
                        borderRadius: 6,
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                      }}
                    >
                      <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>
                        {prompt.builtin ? "恢复默认" : "删除"}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                {isExpanded ? (
                  <View
                    style={{
                      borderTopWidth: 1,
                      borderTopColor: theme.colors.border,
                      paddingTop: 10,
                      gap: 8,
                    }}
                  >
                    {variables.length > 0 ? (
                      <View style={{ gap: 6 }}>
                        <Text
                          style={{
                            color: theme.colors.foreground,
                            fontSize: fontSm,
                            fontWeight: "600",
                          }}
                        >
                          变量参数
                        </Text>
                        {variables.map((spec) => (
                          <View key={spec.name} style={{ gap: 3 }}>
                            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                              {`{{${spec.name}}}`}
                              {spec.inlineDefault ? `（默认：${spec.inlineDefault}）` : ""}
                            </Text>
                            <TextInput
                              value={currentValues[spec.name] ?? ""}
                              onChangeText={(val) => setVarValue(prompt.id, spec.name, val)}
                              placeholder={`输入 ${spec.name}`}
                              placeholderTextColor={theme.colors.foregroundMuted}
                              accessibilityLabel={`变量 ${spec.name}`}
                              style={{
                                backgroundColor: theme.colors.surface0,
                                color: theme.colors.foreground,
                                borderColor: theme.colors.border,
                                borderWidth: 1,
                                borderRadius: 6,
                                paddingHorizontal: 9,
                                paddingVertical: 6,
                                fontSize: fontSm,
                              }}
                            />
                          </View>
                        ))}
                      </View>
                    ) : null}

                    <View
                      style={{
                        backgroundColor: theme.colors.surface0,
                        borderColor: theme.colors.border,
                        borderWidth: 1,
                        borderRadius: 6,
                        padding: 10,
                        gap: 4,
                      }}
                    >
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                        渲染预览
                      </Text>
                      <Text style={{ color: theme.colors.foreground, fontSize: fontCode }}>
                        {preview.text}
                      </Text>
                    </View>
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}
