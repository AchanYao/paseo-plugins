import type { PluginTheme } from "@getpaseo/plugin";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import {
  ANNOTATION_QUICK_TAGS,
  type AnnotationTarget,
  type DecisionChoice,
} from "../../shared/canvas/contract.js";
import { formatTargetChipLabel } from "../../shared/canvas/format.js";
import { resolveDraftAnnotationComment } from "./logic.js";

export interface AnnotationDraftSubmission {
  comment: string;
  tag?: string;
  timecodeSec?: number;
  timecodeLabel?: string;
  decisionChoice?: DecisionChoice;
}

export interface AnnotationComposerProps {
  target: AnnotationTarget;
  nextNumber: number;
  theme: PluginTheme;
  compact: boolean;
  submitting: boolean;
  timecodeSec?: number;
  timecodeLabel?: string;
  decisionChoice?: DecisionChoice;
  error?: string;
  onCancel: () => void;
  onSubmit: (submission: AnnotationDraftSubmission) => Promise<void> | void;
}

export function AnnotationComposer({
  target,
  nextNumber,
  theme,
  compact,
  submitting,
  timecodeSec,
  timecodeLabel,
  decisionChoice,
  error,
  onCancel,
  onSubmit,
}: AnnotationComposerProps) {
  const [text, setText] = useState("");
  const [selectedTag, setSelectedTag] = useState<string | undefined>(undefined);

  useEffect(() => {
    setSelectedTag(undefined);
  }, [target, timecodeSec, decisionChoice?.optionId]);

  const chipLabel = formatTargetChipLabel(target, nextNumber);
  const resolvedComment = resolveDraftAnnotationComment({
    text,
    tag: selectedTag,
    timecodeLabel,
    decisionChoice,
  });
  const canSubmit = resolvedComment.length > 0 && !submitting;

  const placeholder = decisionChoice
    ? "可选补充选择理由或约束条件，或直接点击「确认选择」…"
    : timecodeLabel
      ? `输入 ${timecodeLabel} 处的修改意见，或点选上方快捷标签直接添加…`
      : "输入修改意见（或点选上方快捷标签快速打标）…";

  const submitLabel = submitting ? "保存中…" : decisionChoice ? "确认选择" : "添加";

  const submit = async () => {
    if (!resolvedComment || submitting) return;
    try {
      await onSubmit({
        comment: resolvedComment,
        ...(selectedTag ? { tag: selectedTag } : {}),
        ...(timecodeSec !== undefined ? { timecodeSec } : {}),
        ...(timecodeLabel ? { timecodeLabel } : {}),
        ...(decisionChoice ? { decisionChoice } : {}),
      });
      setText("");
      setSelectedTag(undefined);
    } catch {
      // Mutation onError surfaces the failure message; keep user's draft text intact.
    }
  };

  const tagChips = (
    <View style={{ flexDirection: "row", flexWrap: compact ? "nowrap" : "wrap", alignItems: "center", gap: 6 }}>
      {ANNOTATION_QUICK_TAGS.map((tag) => {
        const active = selectedTag === tag;
        return (
          <Pressable
            key={tag}
            accessibilityRole="button"
            accessibilityLabel={`快捷标签：${tag}`}
            accessibilityState={{ selected: active }}
            disabled={submitting}
            onPress={() => setSelectedTag((prev) => (prev === tag ? undefined : tag))}
            style={{
              minHeight: compact ? 36 : 26,
              paddingHorizontal: 9,
              paddingVertical: 4,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: active ? theme.colors.accent : theme.colors.border,
              backgroundColor: active ? theme.colors.accent : theme.colors.surface0,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text
              style={{
                color: active ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                fontSize: 11,
                fontWeight: active ? "700" : "500",
              }}
            >
              {tag}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );

  return (
    <View
      style={{
        gap: 8,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.accent,
        backgroundColor: theme.colors.surface2,
      }}
    >
      {/* Context pills: target + optional timecode / decision choice */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            alignSelf: "flex-start",
            maxWidth: compact ? "100%" : 260,
            flexShrink: 1,
            gap: 6,
            paddingLeft: 10,
            paddingRight: compact ? 4 : 8,
            minHeight: compact ? 38 : 26,
            borderRadius: 999,
            backgroundColor: theme.colors.accent,
          }}
        >
          <Text
            style={{
              color: theme.colors.accentForeground,
              fontSize: 12,
              fontWeight: "600",
              flexShrink: 1,
            }}
            numberOfLines={1}
          >
            {chipLabel}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="取消当前选区"
            onPress={onCancel}
            hitSlop={6}
            style={{
              minWidth: compact ? 32 : 20,
              minHeight: compact ? 32 : 20,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: theme.colors.accentForeground, fontSize: 13, fontWeight: "700" }}>
              ×
            </Text>
          </Pressable>
        </View>

        {timecodeLabel ? (
          <View
            style={{
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: theme.colors.accent,
              backgroundColor: theme.colors.surface0,
            }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "700" }}>
              ⏱ {timecodeLabel}
            </Text>
          </View>
        ) : null}

        {decisionChoice ? (
          <View
            style={{
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: theme.colors.statusSuccess,
              backgroundColor: theme.colors.surface0,
              maxWidth: compact ? "100%" : 240,
            }}
          >
            <Text
              style={{ color: theme.colors.statusSuccess, fontSize: 12, fontWeight: "700" }}
              numberOfLines={1}
            >
              ✓ 决策：{decisionChoice.optionLabel}
            </Text>
          </View>
        ) : null}
      </View>

      {/* Quick review tag preset chips (1-tap tagging, zero typing required) */}
      {compact ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          {tagChips}
        </ScrollView>
      ) : (
        tagChips
      )}

      {/* Comment input + submit */}
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "stretch" : "center",
          gap: 8,
        }}
      >
        <TextInput
          value={text}
          onChangeText={setText}
          placeholder={placeholder}
          placeholderTextColor={theme.colors.foregroundMuted}
          returnKeyType="done"
          onSubmitEditing={() => void submit()}
          editable={!submitting}
          style={{
            flex: 1,
            minWidth: compact ? 0 : 140,
            minHeight: compact ? 44 : 34,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            color: theme.colors.foreground,
            fontSize: 13,
          }}
        />

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={decisionChoice ? "确认选择" : "添加批注"}
          disabled={!canSubmit}
          onPress={() => void submit()}
          style={{
            minHeight: compact ? 44 : 34,
            paddingHorizontal: 14,
            borderRadius: 6,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: canSubmit ? theme.colors.accent : theme.colors.surface1,
            borderWidth: 1,
            borderColor: canSubmit ? theme.colors.accent : theme.colors.border,
          }}
        >
          <Text
            style={{
              color: canSubmit ? theme.colors.accentForeground : theme.colors.foregroundMuted,
              fontSize: 13,
              fontWeight: "600",
            }}
          >
            {submitLabel}
          </Text>
        </Pressable>
      </View>

      {error ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text>
      ) : null}
    </View>
  );
}
