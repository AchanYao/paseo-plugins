import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, useComposers, usePaseo } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  SIDE_CHAT_ATTACHMENT_SOURCE_ID,
  type SideChatSessionBundle,
} from "../shared/contract.js";
import {
  buildSideChatAttachmentItem,
  collectSelectedHandoffItems,
  formatSideChatContext,
} from "../shared/format.js";
import {
  buildInjectButtonLabel,
  buildPackageSendState,
  resolveTargetComposer,
  sessionAttachmentIdPrefix,
} from "./logic.js";

export interface HandoffBarProps {
  workspaceId: string;
  agentId: string;
  session: SideChatSessionBundle | null;
  theme: PluginTheme;
  compact: boolean;
}

export function HandoffBar({
  workspaceId,
  agentId,
  session,
  theme,
  compact,
}: HandoffBarProps) {
  const paseo = usePaseo();
  const agentStatus = useAgent(agentId, (agent) => agent.status);
  const byAgent = useComposers({ agentId });
  const targetComposer = resolveTargetComposer({ agentId, byAgent, focused: [] });

  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    setNotice("");
    setError("");
  }, [workspaceId, agentId]);

  const selection = session
    ? collectSelectedHandoffItems(session)
    : { conclusions: [], quotes: [], totalCount: 0 };
  const totalCount = selection.totalCount;
  const disabled = totalCount === 0 || sending;
  const injectLabel = buildInjectButtonLabel(totalCount);
  const sendState = buildPackageSendState(agentStatus, totalCount);

  const handleInjectAttachment = async () => {
    setError("");
    setNotice("");
    if (totalCount === 0) return;
    if (!targetComposer) {
      setError("未找到当前主会话的输入框（主会话可能已归档或关闭），请先切回对应会话。");
      return;
    }

    const formatted = formatSideChatContext({
      agentId,
      conclusions: selection.conclusions,
      quotes: selection.quotes,
    });

    try {
      if (typeof targetComposer.addAttachment === "function") {
        const prefix = sessionAttachmentIdPrefix(workspaceId, agentId);
        for (const existing of targetComposer.attachments ?? []) {
          if (
            existing.sourceId === SIDE_CHAT_ATTACHMENT_SOURCE_ID &&
            existing.item.id.startsWith(prefix)
          ) {
            targetComposer.removeAttachment({
              sourceId: SIDE_CHAT_ATTACHMENT_SOURCE_ID,
              itemId: existing.item.id,
            });
          }
        }
        const item = buildSideChatAttachmentItem({
          workspaceId,
          agentId,
          conclusions: selection.conclusions,
          quotes: selection.quotes,
        });
        targetComposer.addAttachment({
          sourceId: SIDE_CHAT_ATTACHMENT_SOURCE_ID,
          item,
        });
      } else {
        targetComposer.insertText(`${formatted}\n\n`);
      }
    } catch {
      try {
        targetComposer.insertText(`${formatted}\n\n`);
      } catch (fallbackErr) {
        setError(fallbackErr instanceof Error ? fallbackErr.message : "注入主输入框失败。");
        return;
      }
    }

    try {
      await targetComposer.focus();
      setNotice(`已将 ${totalCount} 条副聊结论/引用批注作为 <side-chat-context> 注入主输入框草稿。`);
    } catch {
      setNotice(`已注入主输入框草稿（请手动聚焦主会话输入框确认后发送）。`);
    }
  };

  const handleInsertDraftText = async () => {
    setError("");
    setNotice("");
    if (totalCount === 0) return;
    if (!targetComposer) {
      setError("未找到当前主会话的输入框，请先打开对应主会话标签页。");
      return;
    }
    const formatted = formatSideChatContext({
      agentId,
      conclusions: selection.conclusions,
      quotes: selection.quotes,
    });
    try {
      targetComposer.insertText(`${formatted}\n\n`);
      await targetComposer.focus().catch(() => undefined);
      setNotice("已将 <side-chat-context> 文本写入主输入框草稿，可自由删改后发送。");
    } catch (err) {
      setError(err instanceof Error ? err.message : "写入草稿文本失败。");
    }
  };

  const handlePackageAndSend = async () => {
    setError("");
    setNotice("");
    if (totalCount === 0 || sending) return;
    if (!agentId.trim()) {
      setError("当前面板未绑定有效的主会话 Agent。");
      return;
    }
    setSending(true);
    try {
      const prompt = formatSideChatContext({
        agentId,
        conclusions: selection.conclusions,
        quotes: selection.quotes,
        includePromptInstruction: true,
      });
      await paseo.agents.ref(agentId).send(prompt, { activeTurnBehavior: "queue" });
      setNotice(
        sendState.isQueueing
          ? "已将打包的结论与引用批注加入主会话队列，当前回合结束后执行。"
          : "已打包结论与引用批注发送至主会话。",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "打包批注发送失败。");
    } finally {
      setSending(false);
    }
  };

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;

  return (
    <View
      style={{
        borderTopWidth: 1,
        borderTopColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        paddingHorizontal: compact ? 12 : 14,
        paddingVertical: compact ? 10 : 12,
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
        <Text style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: fontSm }}>
          {totalCount > 0
            ? `已选 ${selection.conclusions.length} 条副聊结论 + ${selection.quotes.length} 条引用批注（回注前不占主上下文）`
            : "点击消息或引用书签上的「标为结论」，由你决定哪些结论进入主会话上下文"}
        </Text>
        {totalCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="写入草稿文本"
            disabled={disabled}
            onPress={() => void handleInsertDraftText()}
            style={{
              flexShrink: 0,
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: fontSm }}>
              写入文本
            </Text>
          </Pressable>
        ) : null}
      </View>

      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: "stretch",
          gap: 8,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={injectLabel}
          disabled={disabled}
          onPress={() => void handleInjectAttachment()}
          style={{
            flex: 1,
            minHeight: compact ? 42 : 36,
            paddingHorizontal: 12,
            paddingVertical: 8,
            borderRadius: 8,
            backgroundColor: disabled ? theme.colors.surface2 : theme.colors.accent,
            borderWidth: 1,
            borderColor: disabled ? theme.colors.border : theme.colors.accent,
            alignItems: "center",
            justifyContent: "center",
            opacity: disabled ? 0.55 : 1,
          }}
        >
          <Text
            style={{
              color: disabled ? theme.colors.foregroundMuted : theme.colors.accentForeground,
              fontSize: fontBase,
              fontWeight: "600",
            }}
          >
            {injectLabel}
          </Text>
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={sendState.label}
          disabled={disabled}
          onPress={() => void handlePackageAndSend()}
          style={{
            minHeight: compact ? 42 : 36,
            paddingHorizontal: 12,
            paddingVertical: 8,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            alignItems: "center",
            justifyContent: "center",
            opacity: disabled ? 0.55 : 1,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
            {sending ? "发送中…" : sendState.label}
          </Text>
        </Pressable>
      </View>

      {sendState.hint && totalCount > 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>{sendState.hint}</Text>
      ) : null}
      {notice ? (
        <Text style={{ color: theme.colors.statusSuccess, fontSize: fontSm }}>{notice}</Text>
      ) : null}
      {error ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>{error}</Text>
      ) : null}
    </View>
  );
}
