import {
  type PluginAgentPanelProps,
  useAgent,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { Image, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  chatCardCopyImageRpc,
  chatCardGetMessagesRpc,
  chatCardRenderPngRpc,
  chatCardSettings,
  DEFAULT_CHAT_CARD_SETTINGS,
  MAX_CONTACT_NAME_CHARS,
  MAX_FOOTER_CHARS,
  type ChatCardAvatarPresetId,
  type ChatCardLayout,
  type ChatCardMessage,
  type ChatCardRenderedPage,
  type ChatCardScale,
  type ChatCardTheme,
} from "../shared/contract.js";
import {
  AVATAR_PRESET_OPTIONS,
  countConversationTurns,
  displayNameForModel,
  formatBytes,
  LAYOUT_OPTIONS,
  previewMessageText,
  resolveAvatarPresetId,
  SCALE_OPTIONS,
  selectRecentTurnIds,
  THEME_OPTIONS,
} from "../shared/logic.js";

type BannerTone = "success" | "warning" | "error" | "info";

interface StatusBanner {
  tone: BannerTone;
  text: string;
}

interface ChipGroupProps<Value extends string | number> {
  label: string;
  value: Value;
  options: readonly { readonly value: Value; readonly label: string }[];
  onChange: (value: Value) => void;
  theme: PluginAgentPanelProps["theme"];
  disabled?: boolean;
}

function ChipGroup<Value extends string | number>({
  label,
  value,
  options,
  onChange,
  theme,
  disabled,
}: ChipGroupProps<Value>) {
  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 13;
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize, fontWeight: "600" }}>
        {label}
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {options.map((opt) => {
          const active = opt.value === value;
          return (
            <Pressable
              key={String(opt.value)}
              accessibilityRole="button"
              accessibilityLabel={`${label}：${opt.label}`}
              accessibilityState={{ selected: active, disabled }}
              disabled={disabled}
              onPress={() => onChange(opt.value)}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: active ? theme.colors.accent : theme.colors.border,
                backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
                opacity: disabled ? 0.55 : 1,
              }}
            >
              <Text
                style={{
                  color: active ? theme.colors.accentForeground : theme.colors.foreground,
                  fontSize: baseSize,
                  fontWeight: active ? "600" : "400",
                }}
              >
                {opt.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function ChatCardPanel({ params, theme, layout, tab }: PluginAgentPanelProps) {
  const agentId = params.agentId;
  const { setTitle } = tab;

  const agentTitle = useAgent(agentId, (agent) => agent.title);
  const agentModel = useAgent(agentId, (agent) => agent.model);
  const agentProvider = useAgent(agentId, (agent) => agent.provider);

  const settings = useSettings(chatCardSettings);
  const toast = typeof useToast === "function" ? useToast() : null;

  const fetchMessages = useRpc(chatCardGetMessagesRpc);
  const renderPng = useRpc(chatCardRenderPngRpc);
  const copyImage = useRpc(chatCardCopyImageRpc);

  const messagesQuery = useQuery({
    queryKey: ["chat-card", "messages", agentId] as const,
    queryFn: () => fetchMessages({ agentId }),
  });

  const [cardTheme, setCardTheme] = useState<ChatCardTheme>(
    DEFAULT_CHAT_CARD_SETTINGS.defaultTheme,
  );
  const [cardLayout, setCardLayout] = useState<ChatCardLayout>(
    DEFAULT_CHAT_CARD_SETTINGS.defaultLayout,
  );
  const [cardScale, setCardScale] = useState<ChatCardScale>(
    DEFAULT_CHAT_CARD_SETTINGS.defaultScale,
  );
  const [contactName, setContactName] = useState("");
  const [avatarPresetId, setAvatarPresetId] = useState<ChatCardAvatarPresetId>("claude");
  const [footer, setFooter] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [turnListExpanded, setTurnListExpanded] = useState(true);
  const [renderedPages, setRenderedPages] = useState<ChatCardRenderedPage[]>([]);
  const [renderMeta, setRenderMeta] = useState<{
    engine: "playwright" | "cdp";
    scale: ChatCardScale;
  } | null>(null);
  const [activePageIndex, setActivePageIndex] = useState(0);
  const [banner, setBanner] = useState<StatusBanner | null>(null);

  const settingsAppliedRef = useRef(false);
  const contactTouchedRef = useRef(false);
  const avatarTouchedRef = useRef(false);
  const selectionInitAgentRef = useRef<string | null>(null);
  const userClearedSelectionRef = useRef(false);
  const activeAgentRef = useRef(agentId);
  const renderTokenRef = useRef(0);

  useEffect(() => {
    setTitle(agentTitle ? `聊天长图：${agentTitle}` : "聊天长图");
    return () => setTitle(null);
  }, [agentTitle, setTitle]);

  // Reset per-agent state when switching agentId and invalidate in-flight renders
  useEffect(() => {
    activeAgentRef.current = agentId;
    renderTokenRef.current += 1;
    contactTouchedRef.current = false;
    avatarTouchedRef.current = false;
    selectionInitAgentRef.current = null;
    userClearedSelectionRef.current = false;
    setSelectedIds([]);
    setRenderedPages([]);
    setRenderMeta(null);
    setActivePageIndex(0);
    setBanner(null);
  }, [agentId]);

  // Seed style defaults from plugin settings once loaded
  useEffect(() => {
    if (settings.status === "ready" && !settingsAppliedRef.current) {
      settingsAppliedRef.current = true;
      setCardTheme(settings.values.defaultTheme);
      setCardLayout(settings.values.defaultLayout);
      setCardScale(settings.values.defaultScale);
      setFooter(settings.values.defaultFooter.slice(0, MAX_FOOTER_CHARS));
    }
  }, [settings]);

  // Seed contact name & avatar preset from agent metadata
  useEffect(() => {
    const fetched = messagesQuery.data;
    const effectiveModel = agentModel || fetched?.model || "";
    const effectiveProvider = agentProvider || fetched?.provider || "";

    if (!contactTouchedRef.current) {
      const candidate =
        agentTitle?.trim() ||
        fetched?.contactName?.trim() ||
        displayNameForModel(effectiveModel, effectiveProvider, "助手");
      if (candidate) {
        setContactName(
          candidate.length > MAX_CONTACT_NAME_CHARS
            ? `${candidate.slice(0, MAX_CONTACT_NAME_CHARS - 1)}…`
            : candidate,
        );
      }
    }

    if (!avatarTouchedRef.current) {
      const matched = resolveAvatarPresetId(
        effectiveModel || effectiveProvider,
        fetched?.avatarPresetId ?? "claude",
      );
      setAvatarPresetId(matched);
    }
  }, [agentTitle, agentModel, agentProvider, messagesQuery.data]);

  const allMessages: readonly ChatCardMessage[] = messagesQuery.data?.messages ?? [];

  // Initialize selection when messages first arrive for this agent (or prune removed IDs on refresh)
  useEffect(() => {
    if (!messagesQuery.data) return;
    if (selectionInitAgentRef.current !== agentId) {
      selectionInitAgentRef.current = agentId;
      userClearedSelectionRef.current = false;
      setSelectedIds(messagesQuery.data.messages.map((m) => m.id));
      return;
    }
    const valid = new Set(messagesQuery.data.messages.map((m) => m.id));
    setSelectedIds((prev) => {
      const kept = prev.filter((id) => valid.has(id));
      if (kept.length > 0 || userClearedSelectionRef.current) {
        return kept;
      }
      return messagesQuery.data.messages.map((m) => m.id);
    });
  }, [agentId, messagesQuery.data]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedMessages = useMemo(
    () => allMessages.filter((m) => selectedSet.has(m.id)),
    [allMessages, selectedSet],
  );
  const totalTurns = useMemo(() => countConversationTurns(allMessages), [allMessages]);

  const renderMutation = useMutation({
    mutationFn: async (vars: {
      token: number;
      targetAgentId: string;
      payload: Parameters<typeof renderPng>[0];
    }) => renderPng(vars.payload),
    onSuccess(result, vars) {
      if (
        vars.token !== renderTokenRef.current ||
        vars.targetAgentId !== activeAgentRef.current
      ) {
        return;
      }
      setRenderedPages(result.pages);
      setRenderMeta({ engine: result.engine, scale: result.scale });
      setActivePageIndex(0);
      setBanner({
        tone: "info",
        text: `已生成 ${result.pages.length} 页 PNG（${result.scale}× · ${result.messageCount} 条消息），点击「复制图片」即可直接粘贴`,
      });
    },
    onError(err, vars) {
      if (
        vars.token !== renderTokenRef.current ||
        vars.targetAgentId !== activeAgentRef.current
      ) {
        return;
      }
      setBanner({
        tone: "error",
        text: `生成失败：${err instanceof Error ? err.message : String(err)}`,
      });
    },
  });

  const copyMutation = useMutation({
    mutationFn: async (vars: { imageId: string; pageIndex: number }) =>
      copyImage({ imageId: vars.imageId }),
    onSuccess(result, vars) {
      const pageNum = vars.pageIndex + 1;
      if (result.copied) {
        const msg = `已复制第 ${pageNum} 页 PNG 到系统剪贴板，可直接 ⌘V 粘贴`;
        setBanner({ tone: "success", text: msg });
        toast?.show(msg, { variant: "success" });
        return;
      }
      if (result.reason === "unsupported_platform") {
        const msg = "当前宿主机非 macOS，无法直接写入图片剪贴板，请使用「复制图片路径」";
        setBanner({ tone: "warning", text: msg });
        toast?.show(msg, { variant: "warning" });
        return;
      }
      const errMsg = result.error || "复制 PNG 到系统剪贴板失败";
      setBanner({ tone: "error", text: errMsg });
      toast?.error(errMsg);
    },
    onError(err) {
      const errMsg = `复制失败：${err instanceof Error ? err.message : String(err)}`;
      setBanner({ tone: "error", text: errMsg });
      toast?.error(errMsg);
    },
  });

  const activePage = renderedPages[activePageIndex] ?? null;

  const toggleMessageId = (id: string) => {
    setSelectedIds((prev) => {
      const next = prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id];
      userClearedSelectionRef.current = next.length === 0;
      return next;
    });
  };

  const handleGenerate = () => {
    if (!selectedMessages.length || renderMutation.isPending) return;
    setBanner(null);
    const token = ++renderTokenRef.current;
    const trimmedName = (contactName.trim() || "助手").slice(0, MAX_CONTACT_NAME_CHARS);
    const trimmedFooter = footer.trim().slice(0, MAX_FOOTER_CHARS);
    renderMutation.mutate({
      token,
      targetAgentId: agentId,
      payload: {
        messages: selectedMessages,
        theme: cardTheme,
        layout: cardLayout,
        scale: cardScale,
        contactName: trimmedName,
        avatarPresetId,
        footer: trimmedFooter,
      },
    });
  };

  const handleCopyImage = () => {
    if (!activePage || copyMutation.isPending) return;
    copyMutation.mutate({ imageId: activePage.imageId, pageIndex: activePageIndex });
  };

  const handleCopyPath = async () => {
    if (!activePage) return;
    try {
      await copyText(activePage.filePath);
      const msg = `已复制图片路径：${activePage.filePath}`;
      setBanner({ tone: "success", text: msg });
      toast?.show("已复制图片路径", { variant: "success" });
    } catch (err) {
      const errMsg = `复制路径失败：${err instanceof Error ? err.message : String(err)}`;
      setBanner({ tone: "error", text: errMsg });
      toast?.error(errMsg);
    }
  };

  const smSize = theme.fontSize?.sm ?? 12;
  const baseSize = theme.fontSize?.base ?? 14;
  const lgSize = theme.fontSize?.lg ?? 16;
  const pad = layout.compact ? 12 : 16;

  const bannerColor = (tone: BannerTone): string => {
    if (tone === "success") return theme.colors.statusSuccess;
    if (tone === "warning") return theme.colors.statusWarning;
    if (tone === "error") return theme.colors.statusDanger;
    return theme.colors.foreground;
  };

  const previewAspectRatio =
    activePage && activePage.width > 0 && activePage.height > 0
      ? activePage.width / activePage.height
      : 0.56;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: pad, gap: 14 }}
    >
      {/* Header */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: lgSize, fontWeight: "700" }}>
            聊天长图（Chat Card）
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            {messagesQuery.isLoading
              ? "正在加载当前对话消息…"
              : messagesQuery.isError
                ? "对话加载失败"
                : `共 ${allMessages.length} 条消息（约 ${totalTurns} 轮）· 已选 ${selectedMessages.length} 条`}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="刷新对话"
          disabled={messagesQuery.isFetching}
          onPress={() => void messagesQuery.refetch()}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            opacity: messagesQuery.isFetching ? 0.6 : 1,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
            {messagesQuery.isFetching ? "刷新中…" : "刷新对话"}
          </Text>
        </Pressable>
      </View>

      {/* Conversation turn selection card */}
      <View
        style={{
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 10,
          padding: 12,
          gap: 10,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 6,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "600" }}>
            选择对话范围
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {[
              {
                key: "all",
                label: "全部",
                onPress: () => {
                  userClearedSelectionRef.current = false;
                  setSelectedIds(allMessages.map((m) => m.id));
                },
              },
              {
                key: "last6",
                label: "近 6 轮",
                onPress: () => {
                  userClearedSelectionRef.current = false;
                  setSelectedIds(selectRecentTurnIds(allMessages, 6));
                },
              },
              {
                key: "last12",
                label: "近 12 轮",
                onPress: () => {
                  userClearedSelectionRef.current = false;
                  setSelectedIds(selectRecentTurnIds(allMessages, 12));
                },
              },
              {
                key: "clear",
                label: "清空",
                onPress: () => {
                  userClearedSelectionRef.current = true;
                  setSelectedIds([]);
                },
              },
            ].map((btn) => (
              <Pressable
                key={btn.key}
                accessibilityRole="button"
                accessibilityLabel={btn.label}
                disabled={allMessages.length === 0}
                onPress={btn.onPress}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 4,
                  borderRadius: 5,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                  opacity: allMessages.length === 0 ? 0.5 : 1,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>
                  {btn.label}
                </Text>
              </Pressable>
            ))}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={turnListExpanded ? "收起消息列表" : "展开消息列表"}
              onPress={() => setTurnListExpanded((v) => !v)}
              style={{
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: 5,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
                {turnListExpanded ? "收起" : "展开"}
              </Text>
            </Pressable>
          </View>
        </View>

        {messagesQuery.isError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: smSize }}>
            无法读取会话记录：
            {messagesQuery.error instanceof Error
              ? messagesQuery.error.message
              : String(messagesQuery.error)}
          </Text>
        ) : allMessages.length === 0 && !messagesQuery.isLoading ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
            当前对话还没有可导出的用户或助手正文消息。
          </Text>
        ) : turnListExpanded ? (
          <ScrollView
            nestedScrollEnabled
            style={{ maxHeight: layout.compact ? 180 : 220 }}
            contentContainerStyle={{ gap: 6 }}
          >
            {allMessages.map((msg, idx) => {
              const checked = selectedSet.has(msg.id);
              const isMe = msg.side === "me";
              return (
                <Pressable
                  key={msg.id}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked }}
                  accessibilityLabel={`第 ${idx + 1} 条 ${isMe ? "我" : "AI"}：${previewMessageText(msg.text, 40)}`}
                  onPress={() => toggleMessageId(msg.id)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: checked ? theme.colors.accent : theme.colors.border,
                    backgroundColor: checked ? theme.colors.surface2 : theme.colors.surface0,
                  }}
                >
                  <Text
                    style={{
                      color: checked ? theme.colors.accent : theme.colors.foregroundMuted,
                      fontSize: smSize,
                      fontWeight: "700",
                      width: 22,
                    }}
                  >
                    {checked ? "[✓]" : "[ ]"}
                  </Text>
                  <Text
                    style={{
                      color: isMe ? theme.colors.accent : theme.colors.foregroundMuted,
                      fontSize: smSize,
                      fontWeight: "600",
                      width: 24,
                    }}
                  >
                    {isMe ? "我" : "AI"}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      color: theme.colors.foreground,
                      fontSize: smSize,
                    }}
                  >
                    {previewMessageText(msg.text, 64)}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        ) : null}

        {messagesQuery.data?.truncated ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: smSize }}>
            历史消息较长，已自动截取最近 {allMessages.length} 条正文消息。
          </Text>
        ) : null}
      </View>

      {/* Style controls card */}
      <View
        style={{
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 10,
          padding: 12,
          gap: 12,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "600" }}>
          样式与导出选项
        </Text>

        <ChipGroup
          label="主题风格"
          value={cardTheme}
          options={THEME_OPTIONS}
          onChange={setCardTheme}
          theme={theme}
          disabled={renderMutation.isPending}
        />

        <View
          style={{
            flexDirection: layout.compact ? "column" : "row",
            gap: 12,
          }}
        >
          <View style={{ flex: 1 }}>
            <ChipGroup
              label="画幅排版"
              value={cardLayout}
              options={LAYOUT_OPTIONS}
              onChange={setCardLayout}
              theme={theme}
              disabled={renderMutation.isPending}
            />
          </View>
          <View style={{ flex: 1 }}>
            <ChipGroup
              label="清晰度倍率"
              value={cardScale}
              options={SCALE_OPTIONS}
              onChange={setCardScale}
              theme={theme}
              disabled={renderMutation.isPending}
            />
          </View>
        </View>

        <ChipGroup
          label="模型头像"
          value={avatarPresetId}
          options={AVATAR_PRESET_OPTIONS}
          onChange={(next) => {
            avatarTouchedRef.current = true;
            setAvatarPresetId(next);
          }}
          theme={theme}
          disabled={renderMutation.isPending}
        />

        <View style={{ gap: 6 }}>
          <Text
            style={{ color: theme.colors.foregroundMuted, fontSize: smSize, fontWeight: "600" }}
          >
            顶栏联系人名称
          </Text>
          <TextInput
            value={contactName}
            maxLength={MAX_CONTACT_NAME_CHARS}
            onChangeText={(text) => {
              contactTouchedRef.current = true;
              setContactName(text);
            }}
            placeholder="例如：Claude / Gemini / 对话标题"
            placeholderTextColor={theme.colors.foregroundMuted}
            editable={!renderMutation.isPending}
            style={{
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 6,
              paddingHorizontal: 10,
              paddingVertical: 8,
              backgroundColor: theme.colors.surface0,
              color: theme.colors.foreground,
              fontSize: baseSize,
            }}
          />
        </View>

        <View style={{ gap: 6 }}>
          <Text
            style={{ color: theme.colors.foregroundMuted, fontSize: smSize, fontWeight: "600" }}
          >
            页脚署名（可选）
          </Text>
          <TextInput
            value={footer}
            maxLength={MAX_FOOTER_CHARS}
            onChangeText={setFooter}
            placeholder="留空不显示页脚，例如：Generated by Paseo Chat Card"
            placeholderTextColor={theme.colors.foregroundMuted}
            editable={!renderMutation.isPending}
            style={{
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 6,
              paddingHorizontal: 10,
              paddingVertical: 8,
              backgroundColor: theme.colors.surface0,
              color: theme.colors.foreground,
              fontSize: baseSize,
            }}
          />
        </View>

        {/* Primary Generate Action */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="生成图片"
          disabled={selectedMessages.length === 0 || renderMutation.isPending}
          onPress={handleGenerate}
          style={{
            backgroundColor: theme.colors.accent,
            borderRadius: 8,
            paddingVertical: 11,
            paddingHorizontal: 16,
            alignItems: "center",
            justifyContent: "center",
            opacity: selectedMessages.length === 0 || renderMutation.isPending ? 0.5 : 1,
          }}
        >
          <Text
            style={{
              color: theme.colors.accentForeground,
              fontSize: baseSize,
              fontWeight: "700",
            }}
          >
            {renderMutation.isPending ? "正在渲染 PNG…" : "生成图片"}
          </Text>
        </Pressable>
      </View>

      {/* Inline Status / Toast Banner */}
      {banner ? (
        <View
          style={{
            backgroundColor: theme.colors.surface1,
            borderColor: bannerColor(banner.tone),
            borderWidth: 1,
            borderRadius: 8,
            paddingHorizontal: 12,
            paddingVertical: 9,
          }}
        >
          <Text style={{ color: bannerColor(banner.tone), fontSize: smSize, fontWeight: "500" }}>
            {banner.text}
          </Text>
        </View>
      ) : null}

      {/* Rendered PNG Preview + 1-Click Copy */}
      {activePage ? (
        <View
          style={{
            backgroundColor: theme.colors.surface1,
            borderColor: theme.colors.border,
            borderWidth: 1,
            borderRadius: 10,
            padding: 12,
            gap: 10,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: baseSize, fontWeight: "600" }}>
              预览 · 第 {activePageIndex + 1} / {renderedPages.length} 页
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smSize }}>
              {activePage.width}×{activePage.height} px · {formatBytes(activePage.byteLength)}
              {renderMeta ? ` · ${renderMeta.scale}×` : ""}
            </Text>
          </View>

          {renderedPages.length > 1 ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="上一页"
                disabled={activePageIndex <= 0}
                onPress={() => setActivePageIndex((i) => Math.max(0, i - 1))}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                  opacity: activePageIndex <= 0 ? 0.45 : 1,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>上一页</Text>
              </Pressable>
              <Text
                style={{
                  flex: 1,
                  textAlign: "center",
                  color: theme.colors.foregroundMuted,
                  fontSize: smSize,
                }}
              >
                第 {activePageIndex + 1} / {renderedPages.length} 页
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="下一页"
                disabled={activePageIndex >= renderedPages.length - 1}
                onPress={() =>
                  setActivePageIndex((i) => Math.min(renderedPages.length - 1, i + 1))
                }
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                  opacity: activePageIndex >= renderedPages.length - 1 ? 0.45 : 1,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smSize }}>下一页</Text>
              </Pressable>
            </View>
          ) : null}

          {/* Copy Action Bar */}
          <View
            style={{
              flexDirection: layout.compact ? "column" : "row",
              gap: 8,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制图片"
              disabled={copyMutation.isPending}
              onPress={handleCopyImage}
              style={{
                flex: 1,
                backgroundColor: theme.colors.accent,
                borderRadius: 8,
                paddingVertical: 10,
                paddingHorizontal: 14,
                alignItems: "center",
                justifyContent: "center",
                opacity: copyMutation.isPending ? 0.6 : 1,
              }}
            >
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: baseSize,
                  fontWeight: "700",
                }}
              >
                {copyMutation.isPending ? "正在复制…" : "复制图片"}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制图片路径"
              onPress={() => void handleCopyPath()}
              style={{
                paddingVertical: 10,
                paddingHorizontal: 14,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: baseSize }}>
                复制图片路径
              </Text>
            </Pressable>
          </View>

          {/* Inline PNG Preview Image */}
          <View
            style={{
              backgroundColor: theme.colors.surface2,
              borderColor: theme.colors.border,
              borderWidth: 1,
              borderRadius: 8,
              padding: 8,
              alignItems: "center",
            }}
          >
            <Image
              source={{ uri: activePage.dataUrl }}
              resizeMode="contain"
              accessibilityLabel={`聊天长图第 ${activePageIndex + 1} 页预览`}
              style={{
                width: "100%",
                aspectRatio: previewAspectRatio,
                maxHeight: 960,
                borderRadius: 4,
              }}
            />
          </View>
        </View>
      ) : null}
    </ScrollView>
  );
}
