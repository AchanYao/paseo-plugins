import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  sideChatAddNoteRpc,
  sideChatAskRpc,
  sideChatCreateThreadRpc,
  sideChatDeleteMessageRpc,
  sideChatDeleteThreadRpc,
  sideChatUpdateMessageRpc,
  type SideChatMessage,
  type SideChatSessionBundle,
  type SideChatThread,
} from "../shared/contract.js";
import { messageRoleLabel } from "../shared/format.js";

export interface ThreadsTabProps {
  workspaceId: string;
  agentId: string;
  session: SideChatSessionBundle;
  activeThread: SideChatThread | null;
  theme: PluginTheme;
  compact: boolean;
  onSelectThread: (threadId: string) => void;
  onSessionUpdated: (session: SideChatSessionBundle, focusThreadId?: string) => void;
  onJumpToQuote: (quoteId: string) => void;
}

export function ThreadsTab({
  workspaceId,
  agentId,
  session,
  activeThread,
  theme,
  compact,
  onSelectThread,
  onSessionUpdated,
  onJumpToQuote,
}: ThreadsTabProps) {
  const createThread = useRpc(sideChatCreateThreadRpc);
  const deleteThread = useRpc(sideChatDeleteThreadRpc);
  const addNote = useRpc(sideChatAddNoteRpc);
  const askSide = useRpc(sideChatAskRpc);
  const updateMessage = useRpc(sideChatUpdateMessageRpc);
  const deleteMessage = useRpc(sideChatDeleteMessageRpc);

  const [draftText, setDraftText] = useState("");
  const [anchorFilePath, setAnchorFilePath] = useState("");
  const [showFileAnchorInput, setShowFileAnchorInput] = useState(false);
  const [confirmDeleteThreadId, setConfirmDeleteThreadId] = useState<string | null>(null);

  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const [editingMessageText, setEditingMessageText] = useState("");
  const [annotatingMessageId, setAnnotatingMessageId] = useState<string | null>(null);
  const [annotatingText, setAnnotatingText] = useState("");
  const [localError, setLocalError] = useState("");

  const activeThreads = session.threads.filter((t) => !t.archived);

  const createThreadMutation = useMutation({
    mutationFn: () =>
      createThread({
        workspaceId,
        agentId,
        ...(anchorFilePath.trim()
          ? { anchor: { kind: "file", filePath: anchorFilePath.trim() } }
          : {}),
      }),
    onSuccess: (res) => {
      setLocalError("");
      setAnchorFilePath("");
      setShowFileAnchorInput(false);
      setConfirmDeleteThreadId(null);
      onSessionUpdated(res.session, res.thread.id);
    },
    onError: (err) => {
      setLocalError(err instanceof Error ? err.message : "新建副聊失败。");
    },
  });

  const deleteThreadMutation = useMutation({
    mutationFn: (threadId: string) => deleteThread({ workspaceId, agentId, threadId }),
    onSuccess: (res) => {
      setLocalError("");
      setConfirmDeleteThreadId(null);
      onSessionUpdated(res.session);
    },
    onError: (err) => {
      setLocalError(err instanceof Error ? err.message : "删除副聊线程失败。");
    },
  });

  const addNoteMutation = useMutation({
    mutationFn: (input: { text: string; isConclusion: boolean }) =>
      addNote({
        workspaceId,
        agentId,
        threadId: activeThread?.id,
        text: input.text,
        isConclusion: input.isConclusion,
        ...(anchorFilePath.trim() && !activeThread
          ? { anchor: { kind: "file", filePath: anchorFilePath.trim() } }
          : {}),
      }),
    onSuccess: (res) => {
      setLocalError("");
      setDraftText("");
      setAnchorFilePath("");
      setShowFileAnchorInput(false);
      onSessionUpdated(res.session, res.thread.id);
    },
    onError: (err) => {
      setLocalError(err instanceof Error ? err.message : "保存笔记失败。");
    },
  });

  const askMutation = useMutation({
    mutationFn: (question: string) =>
      askSide({
        workspaceId,
        agentId,
        threadId: activeThread?.id,
        question,
        ...(anchorFilePath.trim() && !activeThread
          ? { anchor: { kind: "file", filePath: anchorFilePath.trim() } }
          : {}),
      }),
    onSuccess: (res) => {
      setLocalError("");
      setDraftText("");
      setAnchorFilePath("");
      setShowFileAnchorInput(false);
      onSessionUpdated(res.session, res.thread.id);
    },
    onError: (err) => {
      setLocalError(err instanceof Error ? err.message : "副聊快问执行失败。");
    },
  });

  const updateMessageMutation = useMutation({
    mutationFn: (input: {
      threadId: string;
      messageId: string;
      text?: string;
      annotation?: string;
      isConclusion?: boolean;
    }) =>
      updateMessage({
        workspaceId,
        agentId,
        ...input,
      }),
    onSuccess: (res) => {
      setLocalError("");
      setEditingMessageId(null);
      setAnnotatingMessageId(null);
      onSessionUpdated(res.session, res.thread.id);
    },
    onError: (err) => {
      setLocalError(err instanceof Error ? err.message : "更新消息失败。");
    },
  });

  const deleteMessageMutation = useMutation({
    mutationFn: (input: { threadId: string; messageId: string }) =>
      deleteMessage({
        workspaceId,
        agentId,
        ...input,
      }),
    onSuccess: (res) => {
      setLocalError("");
      onSessionUpdated(res.session, res.thread.id);
    },
    onError: (err) => {
      setLocalError(err instanceof Error ? err.message : "删除消息失败。");
    },
  });

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const isSubmitting = addNoteMutation.isPending || askMutation.isPending;

  const anchorQuoteExists = Boolean(
    activeThread?.anchor?.quoteId &&
      session.quotes.some((q) => q.id === activeThread.anchor?.quoteId),
  );
  const isConfirmingThreadDelete =
    activeThread !== null && confirmDeleteThreadId === activeThread.id;

  const renderMessageCard = (thread: SideChatThread, msg: SideChatMessage) => {
    const isEditing = editingMessageId === msg.id;
    const isAnnotating = annotatingMessageId === msg.id;

    return (
      <View
        key={msg.id}
        style={{
          padding: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: msg.isConclusion ? theme.colors.accent : theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 8,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <View
              style={{
                paddingHorizontal: 7,
                paddingVertical: 2,
                borderRadius: 5,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                {messageRoleLabel(msg.role)}
              </Text>
            </View>
            {msg.executionMeta?.targetLabel ? (
              <Text
                numberOfLines={1}
                style={{ color: theme.colors.foregroundMuted, fontSize: fontSm, flexShrink: 1 }}
              >
                · {msg.executionMeta.targetLabel}
              </Text>
            ) : null}
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={msg.isConclusion ? "取消标为结论" : "标为结论"}
            onPress={() =>
              updateMessageMutation.mutate({
                threadId: thread.id,
                messageId: msg.id,
                isConclusion: !msg.isConclusion,
              })
            }
            style={{
              flexShrink: 0,
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: msg.isConclusion ? theme.colors.accent : theme.colors.border,
              backgroundColor: msg.isConclusion ? theme.colors.accent : theme.colors.surface2,
            }}
          >
            <Text
              style={{
                color: msg.isConclusion ? theme.colors.accentForeground : theme.colors.foreground,
                fontSize: fontSm,
                fontWeight: "600",
              }}
            >
              {msg.isConclusion ? "✓ 已标为结论" : "标为结论"}
            </Text>
          </Pressable>
        </View>

        {isEditing ? (
          <View style={{ gap: 6 }}>
            <TextInput
              value={editingMessageText}
              onChangeText={setEditingMessageText}
              multiline
              placeholder="编辑副聊内容…"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                minHeight: 68,
                padding: 8,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                color: theme.colors.foreground,
                fontSize: fontBase,
              }}
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="取消编辑消息"
                onPress={() => setEditingMessageId(null)}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: 6,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>取消</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="保存消息修改"
                disabled={!editingMessageText.trim() || updateMessageMutation.isPending}
                onPress={() =>
                  updateMessageMutation.mutate({
                    threadId: thread.id,
                    messageId: msg.id,
                    text: editingMessageText,
                  })
                }
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: 6,
                  backgroundColor: theme.colors.accent,
                }}
              >
                <Text style={{ color: theme.colors.accentForeground, fontSize: fontSm, fontWeight: "600" }}>
                  保存
                </Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <Text style={{ color: theme.colors.foreground, fontSize: fontBase, lineHeight: 20 }}>
            {msg.text}
          </Text>
        )}

        {isAnnotating ? (
          <View style={{ gap: 6 }}>
            <TextInput
              value={annotatingText}
              onChangeText={setAnnotatingText}
              placeholder="添加行内批注草稿（打包回注时一并附带）…"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={{
                padding: 8,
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
                accessibilityLabel="取消批注"
                onPress={() => setAnnotatingMessageId(null)}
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
                accessibilityLabel="保存行内批注"
                onPress={() =>
                  updateMessageMutation.mutate({
                    threadId: thread.id,
                    messageId: msg.id,
                    annotation: annotatingText,
                  })
                }
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: theme.colors.accent,
                }}
              >
                <Text style={{ color: theme.colors.accentForeground, fontSize: fontSm, fontWeight: "600" }}>
                  保存批注
                </Text>
              </Pressable>
            </View>
          </View>
        ) : msg.annotation.trim() ? (
          <View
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
              批注：{msg.annotation}
            </Text>
          </View>
        ) : null}

        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="编辑内容"
              hitSlop={6}
              onPress={() => {
                setEditingMessageId(msg.id);
                setEditingMessageText(msg.text);
              }}
              style={{ paddingHorizontal: 6, paddingVertical: 4, borderRadius: 4 }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>编辑</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="行内批注"
              hitSlop={6}
              onPress={() => {
                setAnnotatingMessageId(msg.id);
                setAnnotatingText(msg.annotation);
              }}
              style={{ paddingHorizontal: 6, paddingVertical: 4, borderRadius: 4 }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                {msg.annotation.trim() ? "改批注" : "+ 批注"}
              </Text>
            </Pressable>
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="删除此条消息"
            hitSlop={6}
            onPress={() =>
              deleteMessageMutation.mutate({
                threadId: thread.id,
                messageId: msg.id,
              })
            }
            style={{ paddingHorizontal: 6, paddingVertical: 4, borderRadius: 4 }}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>删除</Text>
          </Pressable>
        </View>
      </View>
    );
  };

  return (
    <View style={{ flex: 1, minHeight: 0 }}>
      <View
        style={{
          paddingHorizontal: compact ? 12 : 14,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          gap: 8,
        }}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          {activeThreads.map((thread) => {
            const selected = activeThread?.id === thread.id;
            const conclusionCount = thread.messages.filter((m) => m.isConclusion).length;
            return (
              <Pressable
                key={thread.id}
                accessibilityRole="button"
                accessibilityLabel={`切换副聊 ${thread.title}`}
                onPress={() => {
                  setConfirmDeleteThreadId(null);
                  onSelectThread(thread.id);
                }}
                style={{
                  flexShrink: 0,
                  maxWidth: 200,
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: selected ? theme.colors.accent : theme.colors.border,
                  backgroundColor: selected ? theme.colors.accent : theme.colors.surface1,
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    color: selected ? theme.colors.accentForeground : theme.colors.foreground,
                    fontSize: fontSm,
                    fontWeight: selected ? "600" : "400",
                  }}
                >
                  {thread.title}
                  {conclusionCount > 0 ? ` · ${conclusionCount}` : ""}
                </Text>
              </Pressable>
            );
          })}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="新建副聊"
            disabled={createThreadMutation.isPending}
            onPress={() => createThreadMutation.mutate()}
            style={{
              flexShrink: 0,
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}
            >
              + 新建副聊
            </Text>
          </Pressable>

          {activeThread ? (
            isConfirmingThreadDelete ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="确认删除当前副聊"
                  disabled={deleteThreadMutation.isPending}
                  onPress={() => deleteThreadMutation.mutate(activeThread.id)}
                  style={{
                    flexShrink: 0,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 999,
                    backgroundColor: theme.colors.statusDanger,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.accentForeground, fontSize: fontSm, fontWeight: "600" }}
                  >
                    确认删除？
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="取消删除副聊"
                  onPress={() => setConfirmDeleteThreadId(null)}
                  style={{
                    flexShrink: 0,
                    paddingHorizontal: 8,
                    paddingVertical: 5,
                  }}
                >
                  <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                    取消
                  </Text>
                </Pressable>
              </View>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="删除当前副聊"
                disabled={deleteThreadMutation.isPending}
                onPress={() => setConfirmDeleteThreadId(activeThread.id)}
                style={{
                  flexShrink: 0,
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                }}
              >
                <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                  删除线程
                </Text>
              </Pressable>
            )
          ) : null}
        </ScrollView>

        {activeThread?.anchor && activeThread.anchor.kind !== "session" ? (
          <View
            style={{
              padding: 8,
              borderRadius: 8,
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.border,
              gap: 4,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text
                numberOfLines={1}
                style={{ flex: 1, color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}
              >
                关联锚点
                {activeThread.anchor.filePath ? ` · ${activeThread.anchor.filePath}` : ""}
                {activeThread.anchor.turnId ? ` · Turn ${activeThread.anchor.turnId}` : ""}
              </Text>
              {anchorQuoteExists ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="跳转到关联引用书签"
                  hitSlop={6}
                  onPress={() => {
                    const qId = activeThread.anchor?.quoteId;
                    if (qId) onJumpToQuote(qId);
                  }}
                  style={{ flexShrink: 0, paddingHorizontal: 4, paddingVertical: 2 }}
                >
                  <Text
                    numberOfLines={1}
                    style={{ color: theme.colors.accent, fontSize: fontSm, fontWeight: "600" }}
                  >
                    定位书签 →
                  </Text>
                </Pressable>
              ) : null}
            </View>
            {activeThread.anchor.excerpt ? (
              <Text
                numberOfLines={2}
                style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}
              >
                “{activeThread.anchor.excerpt}”
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: compact ? 12 : 14,
          gap: 10,
        }}
      >
        {!activeThread || activeThread.messages.length === 0 ? (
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
              上下文隔离的侧边草稿与副聊
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm, lineHeight: 18 }}>
              在这里随手记录推演想法、向副聊快问支线细节，或从「引用书签」针对某段回复开启副聊。所有内容默认不进入主 Agent 上下文，仅当你点击「标为结论」并回注时才会精简注入。
            </Text>
          </View>
        ) : (
          activeThread.messages.map((msg) => renderMessageCard(activeThread, msg))
        )}
      </ScrollView>

      <View
        style={{
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
          paddingHorizontal: compact ? 12 : 14,
          paddingVertical: 10,
          backgroundColor: theme.colors.surface0,
          gap: 8,
        }}
      >
        {localError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>{localError}</Text>
        ) : null}

        {showFileAnchorInput && !activeThread ? (
          <TextInput
            value={anchorFilePath}
            onChangeText={setAnchorFilePath}
            placeholder="可选关联文件路径（例如 src/auth/token.ts#L42）"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              color: theme.colors.foreground,
              fontSize: fontSm,
            }}
          />
        ) : null}

        <TextInput
          value={draftText}
          onChangeText={setDraftText}
          multiline
          placeholder="输入副聊问题或随手笔记（不污染主会话）…"
          placeholderTextColor={theme.colors.foregroundMuted}
          style={{
            minHeight: compact ? 64 : 56,
            maxHeight: 140,
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            color: theme.colors.foreground,
            fontSize: fontBase,
          }}
        />

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          {!activeThread ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关联文件路径"
              onPress={() => setShowFileAnchorInput((v) => !v)}
              style={{ paddingVertical: 4 }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                {showFileAnchorInput ? "收起文件路径" : "+ 关联文件路径"}
              </Text>
            </Pressable>
          ) : (
            <Text
              numberOfLines={1}
              style={{ flex: 1, minWidth: 100, color: theme.colors.foregroundMuted, fontSize: fontSm }}
            >
              当前线程：{activeThread.title}
            </Text>
          )}

          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="存为笔记"
              disabled={!draftText.trim() || isSubmitting}
              onPress={() => addNoteMutation.mutate({ text: draftText, isConclusion: false })}
              style={{
                flexShrink: 0,
                paddingHorizontal: 10,
                paddingVertical: 7,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                opacity: !draftText.trim() || isSubmitting ? 0.5 : 1,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                存为笔记
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="直接存为结论"
              disabled={!draftText.trim() || isSubmitting}
              onPress={() => addNoteMutation.mutate({ text: draftText, isConclusion: true })}
              style={{
                flexShrink: 0,
                paddingHorizontal: 10,
                paddingVertical: 7,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                opacity: !draftText.trim() || isSubmitting ? 0.5 : 1,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                + 存为结论
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="副聊快问"
              disabled={!draftText.trim() || isSubmitting}
              onPress={() => askMutation.mutate(draftText)}
              style={{
                flexShrink: 0,
                paddingHorizontal: 12,
                paddingVertical: 7,
                borderRadius: 8,
                backgroundColor: !draftText.trim() || isSubmitting ? theme.colors.surface2 : theme.colors.accent,
                opacity: !draftText.trim() || isSubmitting ? 0.55 : 1,
              }}
            >
              <Text
                style={{
                  color: !draftText.trim() || isSubmitting ? theme.colors.foregroundMuted : theme.colors.accentForeground,
                  fontSize: fontSm,
                  fontWeight: "600",
                }}
              >
                {askMutation.isPending ? "推演中…" : "副聊快问"}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </View>
  );
}
