import type { PluginTheme } from "@getpaseo/plugin";
import { useComposers, useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  sideChatAddQuoteRpc,
  sideChatCreateThreadRpc,
  sideChatDeleteQuoteRpc,
  sideChatFetchRecentRepliesRpc,
  sideChatUpdateQuoteRpc,
  type RecentTimelineQuoteCandidate,
  type SideChatQuote,
  type SideChatSessionBundle,
} from "../shared/contract.js";
import { encodeMarkdownBlockquote, quoteRoleLabel } from "../shared/format.js";
import { resolveTargetComposer } from "./logic.js";

export interface QuotesTabProps {
  workspaceId: string;
  agentId: string;
  session: SideChatSessionBundle;
  highlightedQuoteId?: string | null;
  theme: PluginTheme;
  compact: boolean;
  onSessionUpdated: (session: SideChatSessionBundle) => void;
  onOpenThreadForQuote: (session: SideChatSessionBundle, threadId: string) => void;
}

export function QuotesTab({
  workspaceId,
  agentId,
  session,
  highlightedQuoteId,
  theme,
  compact,
  onSessionUpdated,
  onOpenThreadForQuote,
}: QuotesTabProps) {
  const fetchRecentReplies = useRpc(sideChatFetchRecentRepliesRpc);
  const addQuote = useRpc(sideChatAddQuoteRpc);
  const updateQuote = useRpc(sideChatUpdateQuoteRpc);
  const deleteQuote = useRpc(sideChatDeleteQuoteRpc);
  const createThread = useRpc(sideChatCreateThreadRpc);

  const byAgent = useComposers({ agentId });
  const targetComposer = resolveTargetComposer({ agentId, byAgent, focused: [] });

  const [pickerOpen, setPickerOpen] = useState(false);
  const [recentCandidates, setRecentCandidates] = useState<RecentTimelineQuoteCandidate[]>([]);
  const [pickerError, setPickerError] = useState("");

  const [manualOpen, setManualOpen] = useState(false);
  const [manualFilePath, setManualFilePath] = useState("");
  const [manualExcerpt, setManualExcerpt] = useState("");
  const [manualAnnotation, setManualAnnotation] = useState("");

  const [editingQuoteId, setEditingQuoteId] = useState<string | null>(null);
  const [editingAnnotation, setEditingAnnotation] = useState("");
  const [openingThreadQuoteId, setOpeningThreadQuoteId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [localError, setLocalError] = useState("");

  const fetchCandidatesMutation = useMutation({
    mutationFn: () => fetchRecentReplies({ agentId, limit: 60 }),
    onSuccess: (res) => {
      setPickerOpen(true);
      setRecentCandidates(res.candidates);
      setPickerError(res.error ?? "");
    },
    onError: (err) => {
      setPickerOpen(true);
      setPickerError(err instanceof Error ? err.message : "抓取最近回复失败。");
    },
  });

  const addQuoteMutation = useMutation({
    mutationFn: (input: {
      turnId?: string;
      itemId?: string;
      seqStart?: number;
      role?: "assistant" | "user" | "file" | "manual";
      speakerLabel?: string;
      filePath?: string;
      excerpt: string;
      annotation?: string;
      isConclusion?: boolean;
      openSideThreadAfter?: boolean;
    }) =>
      addQuote({
        workspaceId,
        agentId,
        turnId: input.turnId,
        itemId: input.itemId,
        seqStart: input.seqStart,
        role: input.role,
        speakerLabel: input.speakerLabel,
        filePath: input.filePath,
        excerpt: input.excerpt,
        annotation: input.annotation,
        isConclusion: input.isConclusion,
      }),
    onSuccess: async (res, variables) => {
      setLocalError("");
      setManualExcerpt("");
      setManualFilePath("");
      setManualAnnotation("");
      setManualOpen(false);
      onSessionUpdated(res.session);

      if (variables.openSideThreadAfter) {
        try {
          const created = await createThread({
            workspaceId,
            agentId,
            anchor: {
              kind: "quote",
              quoteId: res.quote.id,
              turnId: res.quote.turnId,
              itemId: res.quote.itemId,
              filePath: res.quote.filePath,
              excerpt: res.quote.excerpt,
            },
          });
          onOpenThreadForQuote(created.session, created.thread.id);
        } catch (err) {
          setLocalError(err instanceof Error ? err.message : "从引用开启副聊失败。");
        }
      } else {
        setNotice("已收藏至引用书签。");
      }
    },
    onError: (err) => {
      setLocalError(err instanceof Error ? err.message : "添加引用书签失败。");
    },
  });

  const updateQuoteMutation = useMutation({
    mutationFn: (input: {
      quoteId: string;
      annotation?: string;
      isConclusion?: boolean;
    }) =>
      updateQuote({
        workspaceId,
        agentId,
        ...input,
      }),
    onSuccess: (res) => {
      setLocalError("");
      setEditingQuoteId(null);
      onSessionUpdated(res.session);
    },
    onError: (err) => {
      setLocalError(err instanceof Error ? err.message : "更新引用书签失败。");
    },
  });

  const deleteQuoteMutation = useMutation({
    mutationFn: (quoteId: string) => deleteQuote({ workspaceId, agentId, quoteId }),
    onSuccess: (res) => {
      setLocalError("");
      onSessionUpdated(res.session);
    },
    onError: (err) => {
      setLocalError(err instanceof Error ? err.message : "删除引用书签失败。");
    },
  });

  const handleOpenOrCreateQuoteThread = async (quote: SideChatQuote) => {
    setLocalError("");
    if (openingThreadQuoteId) return;
    if (quote.linkedThreadId) {
      const exists = session.threads.find((t) => t.id === quote.linkedThreadId && !t.archived);
      if (exists) {
        onOpenThreadForQuote(session, exists.id);
        return;
      }
    }
    setOpeningThreadQuoteId(quote.id);
    try {
      const created = await createThread({
        workspaceId,
        agentId,
        anchor: {
          kind: "quote",
          quoteId: quote.id,
          turnId: quote.turnId,
          itemId: quote.itemId,
          filePath: quote.filePath,
          excerpt: quote.excerpt,
        },
      });
      onOpenThreadForQuote(created.session, created.thread.id);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "开启关联副聊失败。");
    } finally {
      setOpeningThreadQuoteId(null);
    }
  };

  const handleQuoteJumpToComposer = async (quote: SideChatQuote) => {
    setLocalError("");
    setNotice("");
    if (!targetComposer) {
      setLocalError("未找到当前主会话输入框，请先切回主会话标签页。");
      return;
    }
    const sourceParts = [quoteRoleLabel(quote.role, quote.speakerLabel)];
    if (quote.turnId) sourceParts.push(`Turn ${quote.turnId}`);
    if (quote.filePath) sourceParts.push(quote.filePath);
    const block = encodeMarkdownBlockquote(quote.excerpt, sourceParts.join(" · "));
    const withAnnotation = quote.annotation.trim()
      ? `${block}${quote.annotation.trim()}\n\n`
      : block;

    try {
      targetComposer.insertText(withAnnotation);
      await targetComposer.focus();
      setNotice("已跳回主会话输入框并插入引用块。");
    } catch {
      setNotice("已插入引用块至主输入框草稿（请手动切回主会话查看）。");
    }
  };

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;

  const findPinnedQuote = (candidate: RecentTimelineQuoteCandidate): SideChatQuote | undefined =>
    session.quotes.find(
      (q) =>
        (candidate.itemId && q.itemId === candidate.itemId) ||
        q.excerpt.trim() === candidate.excerpt.trim(),
    );

  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <View
        style={{
          paddingHorizontal: compact ? 12 : 14,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="抓取当前会话最近回复"
          disabled={fetchCandidatesMutation.isPending}
          onPress={() => fetchCandidatesMutation.mutate()}
          style={{
            flexShrink: 0,
            paddingHorizontal: 12,
            paddingVertical: 7,
            borderRadius: 8,
            backgroundColor: theme.colors.accent,
          }}
        >
          <Text style={{ color: theme.colors.accentForeground, fontSize: fontSm, fontWeight: "600" }}>
            {fetchCandidatesMutation.isPending ? "抓取中…" : "抓取当前会话最近回复"}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="手动添加引用书签"
          onPress={() => setManualOpen((v) => !v)}
          style={{
            flexShrink: 0,
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
            {manualOpen ? "收起手动录入" : "+ 手动摘录 / 文件定位"}
          </Text>
        </Pressable>

        {pickerOpen ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="收起抓取列表"
            onPress={() => setPickerOpen(false)}
            style={{ paddingHorizontal: 6, paddingVertical: 4 }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>收起抓取</Text>
          </Pressable>
        ) : null}
      </View>

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: compact ? 12 : 14,
          gap: 10,
        }}
      >
        {localError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>{localError}</Text>
        ) : null}
        {notice ? (
          <Text style={{ color: theme.colors.statusSuccess, fontSize: fontSm }}>{notice}</Text>
        ) : null}

        {manualOpen ? (
          <View
            style={{
              padding: 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              gap: 8,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
              手动添加引用书签与行内批注
            </Text>
            <TextInput
              value={manualFilePath}
              onChangeText={setManualFilePath}
              placeholder="可选文件定位（例如 src/auth/session.ts#L120）"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                fontSize: fontSm,
              }}
            />
            <TextInput
              value={manualExcerpt}
              onChangeText={setManualExcerpt}
              multiline
              placeholder="粘贴需要钉住的对话片段或代码摘录（支持 > 引用格式自动清洗）…"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                minHeight: 64,
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                fontSize: fontBase,
              }}
            />
            <TextInput
              value={manualAnnotation}
              onChangeText={setManualAnnotation}
              placeholder="可选行内批注草稿（例如：这里需要补边界校验）…"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                fontSize: fontSm,
              }}
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="保存引用书签"
                disabled={!manualExcerpt.trim() || addQuoteMutation.isPending}
                onPress={() =>
                  addQuoteMutation.mutate({
                    role: manualFilePath.trim() ? "file" : "manual",
                    filePath: manualFilePath,
                    excerpt: manualExcerpt,
                    annotation: manualAnnotation,
                  })
                }
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: 8,
                  backgroundColor: !manualExcerpt.trim() ? theme.colors.surface2 : theme.colors.accent,
                }}
              >
                <Text
                  style={{
                    color: !manualExcerpt.trim() ? theme.colors.foregroundMuted : theme.colors.accentForeground,
                    fontSize: fontSm,
                    fontWeight: "600",
                  }}
                >
                  保存书签
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {pickerOpen ? (
          <View
            style={{
              padding: 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.accent,
              backgroundColor: theme.colors.surface1,
              gap: 8,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
              当前主会话最近消息（点击一键收藏或开启副聊）
            </Text>
            {pickerError ? (
              <Text style={{ color: theme.colors.statusWarning, fontSize: fontSm }}>{pickerError}</Text>
            ) : null}
            {recentCandidates.length === 0 && !pickerError ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                当前主会话暂无可抓取的回复，可先通过「+ 手动摘录 / 文件定位」添加引用。
              </Text>
            ) : (
              recentCandidates.map((cand) => {
                const existingQuote = findPinnedQuote(cand);
                const pinned = Boolean(existingQuote);
                return (
                  <View
                    key={cand.key}
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                      gap: 6,
                    }}
                  >
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                      {cand.speakerLabel}
                      {cand.turnId ? ` · Turn ${cand.turnId}` : ""}
                    </Text>
                    <Text
                      numberOfLines={3}
                      style={{ color: theme.colors.foreground, fontSize: fontSm, lineHeight: 18 }}
                    >
                      {cand.excerpt}
                    </Text>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`收藏回复 ${cand.key}`}
                        disabled={pinned || addQuoteMutation.isPending}
                        onPress={() =>
                          addQuoteMutation.mutate({
                            turnId: cand.turnId,
                            itemId: cand.itemId,
                            seqStart: cand.seqStart,
                            role: cand.role,
                            speakerLabel: cand.speakerLabel,
                            excerpt: cand.excerpt,
                          })
                        }
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 5,
                          borderRadius: 6,
                          backgroundColor: pinned ? theme.colors.surface2 : theme.colors.accent,
                        }}
                      >
                        <Text
                          style={{
                            color: pinned ? theme.colors.foregroundMuted : theme.colors.accentForeground,
                            fontSize: fontSm,
                            fontWeight: "600",
                          }}
                        >
                          {pinned ? "已收藏" : "收藏书签"}
                        </Text>
                      </Pressable>

                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`以此开启副聊 ${cand.key}`}
                        disabled={addQuoteMutation.isPending || openingThreadQuoteId !== null}
                        onPress={() => {
                          if (existingQuote) {
                            void handleOpenOrCreateQuoteThread(existingQuote);
                            return;
                          }
                          addQuoteMutation.mutate({
                            turnId: cand.turnId,
                            itemId: cand.itemId,
                            seqStart: cand.seqStart,
                            role: cand.role,
                            speakerLabel: cand.speakerLabel,
                            excerpt: cand.excerpt,
                            openSideThreadAfter: true,
                          });
                        }}
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 5,
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface2,
                        }}
                      >
                        <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                          {existingQuote?.linkedThreadId ? "进入关联副聊" : "以此开启副聊"}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                );
              })
            )}
          </View>
        ) : null}

        {session.quotes.length === 0 ? (
          <View
            style={{
              padding: 16,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              gap: 6,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
              暂无引用书签（Quote Jump）
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm, lineHeight: 18 }}>
              点击上方「抓取当前会话最近回复」即可把关键回复钉成引用书签，随时写行内批注、衍生独立副聊，或一键跳回主输入框引用。
            </Text>
          </View>
        ) : (
          session.quotes.map((quote) => {
            const isHighlighted = highlightedQuoteId === quote.id;
            const isEditingAnnotation = editingQuoteId === quote.id;
            return (
              <View
                key={quote.id}
                style={{
                  padding: 12,
                  borderRadius: 10,
                  borderWidth: isHighlighted ? 2 : 1,
                  borderColor:
                    isHighlighted || quote.isConclusion ? theme.colors.accent : theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  gap: 8,
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    justifyContent: "space-between",
                    gap: 8,
                  }}
                >
                  <Text style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                    {quoteRoleLabel(quote.role, quote.speakerLabel)}
                    {quote.turnId ? ` · Turn ${quote.turnId}` : ""}
                    {quote.filePath ? ` · ${quote.filePath}` : ""}
                  </Text>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={quote.isConclusion ? "取消打包该引用" : "标为结论"}
                    onPress={() =>
                      updateQuoteMutation.mutate({
                        quoteId: quote.id,
                        isConclusion: !quote.isConclusion,
                      })
                    }
                    style={{
                      flexShrink: 0,
                      alignSelf: "flex-start",
                      paddingHorizontal: 10,
                      paddingVertical: 4,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: quote.isConclusion ? theme.colors.accent : theme.colors.border,
                      backgroundColor: quote.isConclusion ? theme.colors.accent : theme.colors.surface2,
                    }}
                  >
                    <Text
                      style={{
                        color: quote.isConclusion ? theme.colors.accentForeground : theme.colors.foreground,
                        fontSize: fontSm,
                        fontWeight: "600",
                      }}
                    >
                      {quote.isConclusion ? "✓ 已标为结论" : "标为结论"}
                    </Text>
                  </Pressable>
                </View>

                <View
                  style={{
                    paddingLeft: 10,
                    paddingVertical: 4,
                    borderLeftWidth: 3,
                    borderLeftColor: theme.colors.border,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: fontBase, lineHeight: 20 }}>
                    {quote.excerpt}
                  </Text>
                </View>

                {isEditingAnnotation ? (
                  <View style={{ gap: 6 }}>
                    <TextInput
                      value={editingAnnotation}
                      onChangeText={setEditingAnnotation}
                      placeholder="输入行内批注草稿…"
                      placeholderTextColor={theme.colors.foregroundMuted}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 7,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                        color: theme.colors.foreground,
                        fontSize: fontSm,
                      }}
                    />
                    <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="取消编辑引用批注"
                        onPress={() => setEditingQuoteId(null)}
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 4,
                          borderRadius: 6,
                          backgroundColor: theme.colors.surface2,
                        }}
                      >
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>取消</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="保存引用批注"
                        onPress={() =>
                          updateQuoteMutation.mutate({
                            quoteId: quote.id,
                            annotation: editingAnnotation,
                            isConclusion: editingAnnotation.trim().length > 0 ? true : quote.isConclusion,
                          })
                        }
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 4,
                          borderRadius: 6,
                          backgroundColor: theme.colors.accent,
                        }}
                      >
                        <Text
                          style={{
                            color: theme.colors.accentForeground,
                            fontSize: fontSm,
                            fontWeight: "600",
                          }}
                        >
                          保存批注
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                ) : quote.annotation.trim() ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="修改行内批注"
                    onPress={() => {
                      setEditingQuoteId(quote.id);
                      setEditingAnnotation(quote.annotation);
                    }}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 6,
                      backgroundColor: theme.colors.surface2,
                      borderLeftWidth: 3,
                      borderLeftColor: theme.colors.accent,
                    }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>
                      行内批注：{quote.annotation}
                    </Text>
                  </Pressable>
                ) : null}

                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    gap: 6,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="引用跳回主输入框"
                      hitSlop={6}
                      onPress={() => void handleQuoteJumpToComposer(quote)}
                      style={{ paddingHorizontal: 6, paddingVertical: 4, borderRadius: 4 }}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: fontSm, fontWeight: "600" }}>
                        引用回主会话 ↗
                      </Text>
                    </Pressable>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="从该引用开启副聊"
                      hitSlop={6}
                      disabled={openingThreadQuoteId === quote.id}
                      onPress={() => void handleOpenOrCreateQuoteThread(quote)}
                      style={{ paddingHorizontal: 6, paddingVertical: 4, borderRadius: 4 }}
                    >
                      <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                        {quote.linkedThreadId ? "进入关联副聊" : "开启副聊"}
                      </Text>
                    </Pressable>

                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="添加或编辑行内批注"
                      hitSlop={6}
                      onPress={() => {
                        setEditingQuoteId(quote.id);
                        setEditingAnnotation(quote.annotation);
                      }}
                      style={{ paddingHorizontal: 6, paddingVertical: 4, borderRadius: 4 }}
                    >
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                        {quote.annotation.trim() ? "编辑批注" : "+ 行内批注"}
                      </Text>
                    </Pressable>
                  </View>

                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="删除引用书签"
                    hitSlop={6}
                    onPress={() => deleteQuoteMutation.mutate(quote.id)}
                    style={{ paddingHorizontal: 6, paddingVertical: 4, borderRadius: 4 }}
                  >
                    <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>删除</Text>
                  </Pressable>
                </View>
              </View>
            );
          })
        )}
      </ScrollView>
    </View>
  );
}
