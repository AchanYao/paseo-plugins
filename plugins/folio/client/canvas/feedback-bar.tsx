import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, useComposers, usePaseo } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  CANVAS_ATTACHMENT_SOURCE_ID,
  type CanvasAnnotation,
} from "../../shared/canvas/contract.js";
import { buildCanvasAttachmentItem, formatAnnotationsPrompt } from "../../shared/canvas/format.js";
import { buildFeedbackSendState, resolveTargetComposer } from "./logic.js";

export interface FeedbackBarProps {
  cardId: string;
  title: string;
  version: number;
  agentId: string;
  annotations: readonly CanvasAnnotation[];
  theme: PluginTheme;
  compact: boolean;
  showSummaryHint?: boolean;
  fillActions?: boolean;
}

export function FeedbackBar({
  cardId,
  title,
  version,
  agentId,
  annotations,
  theme,
  compact,
  showSummaryHint = true,
  fillActions = false,
}: FeedbackBarProps) {
  const paseo = usePaseo();
  const agentStatus = useAgent(agentId, (agent) => agent.status);
  const byAgent = useComposers({ agentId });
  const focused = useComposers({ focused: true });
  const targetComposer = resolveTargetComposer({ agentId, byAgent, focused });

  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    setNotice("");
    setError("");
  }, [cardId, version]);

  const openAnnotations = annotations.filter((ann) => ann.status === "open");
  const openCount = openAnnotations.length;
  const disabled = openCount === 0 || sending;
  const sendState = buildFeedbackSendState(agentStatus, openCount);

  const handleAttachToComposer = async () => {
    setError("");
    setNotice("");
    if (openCount === 0) return;
    if (!targetComposer) {
      setError(
        agentId.trim()
          ? "未找到该画布所属会话的输入框（原会话可能已关闭），请切回对应会话后再试。"
          : "未找到可用的对话输入框，请先聚焦一个会话后再试。",
      );
      return;
    }
    try {
      const cardPrefix = `canvas-${cardId}-`;
      for (const existing of targetComposer.attachments) {
        if (
          existing.sourceId === CANVAS_ATTACHMENT_SOURCE_ID &&
          existing.item.id.startsWith(cardPrefix)
        ) {
          targetComposer.removeAttachment({
            sourceId: CANVAS_ATTACHMENT_SOURCE_ID,
            itemId: existing.item.id,
          });
        }
      }
      const item = buildCanvasAttachmentItem({
        cardId,
        title,
        version,
        annotations: openAnnotations,
      });
      targetComposer.addAttachment({
        sourceId: CANVAS_ATTACHMENT_SOURCE_ID,
        item,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "加入输入框失败。");
      return;
    }

    try {
      await targetComposer.focus();
      setNotice("已加入输入框草稿附件，可继续补充说明后发送。");
    } catch {
      setNotice("已加入输入框草稿附件（未能自动聚焦输入框，请手动切回对应会话查看）。");
    }
  };

  const handleDirectSend = async () => {
    setError("");
    setNotice("");
    if (openCount === 0 || sending) return;
    if (!agentId.trim()) {
      setError("当前画布未绑定会话 Agent，请使用「加入输入框」。");
      return;
    }
    setSending(true);
    try {
      const prompt = formatAnnotationsPrompt({
        cardId,
        title,
        version,
        annotations: openAnnotations,
      });
      await paseo.agents.ref(agentId).send(prompt, { activeTurnBehavior: "queue" });
      setNotice(
        sendState.isQueueing
          ? "已排队发送，当前回合结束后将自动执行局部更新。"
          : "已发送给 Agent，正在按批注生成新版本。",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "发送批注失败。");
    } finally {
      setSending(false);
    }
  };

  return (
    <View style={{ gap: 6 }}>
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "stretch" : "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        {showSummaryHint && !compact ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}>
            {openCount > 0
              ? `待发 ${openCount} 条批注 · 点击列表可定位画布徽章`
              : "切换到「点选标注」或「框选」以添加修改意见"}
          </Text>
        ) : null}

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            ...(compact || fillActions ? { width: "100%" } : {}),
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="加入输入框"
            disabled={disabled}
            onPress={() => void handleAttachToComposer()}
            style={{
              ...(compact
                ? { flex: 1, minHeight: 44 }
                : fillActions
                  ? { flex: 1, minHeight: 36, paddingHorizontal: 10 }
                  : { paddingHorizontal: 12, paddingVertical: 7 }),
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
              alignItems: "center",
              justifyContent: "center",
              opacity: disabled ? 0.5 : 1,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
              + 加入输入框
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={sendState.label}
            disabled={disabled}
            onPress={() => void handleDirectSend()}
            style={{
              ...(compact
                ? { flex: 1, minHeight: 44 }
                : fillActions
                  ? { flex: 1, minHeight: 36, paddingHorizontal: 10 }
                  : { paddingHorizontal: 14, paddingVertical: 7 }),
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
                fontSize: 13,
                fontWeight: "600",
              }}
            >
              {sending ? "发送中…" : sendState.label}
            </Text>
          </Pressable>
        </View>
      </View>

      {sendState.hint && openCount > 0 ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{sendState.hint}</Text>
      ) : null}

      {notice ? (
        <Text style={{ color: theme.colors.statusSuccess, fontSize: 12 }}>{notice}</Text>
      ) : null}

      {error ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text>
      ) : null}
    </View>
  );
}
