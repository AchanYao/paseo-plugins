import type { PluginTheme } from "@getpaseo/plugin";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { AnnotationTarget } from "../shared/contract.js";
import { formatTargetChipLabel } from "../shared/format.js";

export interface AnnotationComposerProps {
  target: AnnotationTarget;
  nextNumber: number;
  theme: PluginTheme;
  compact: boolean;
  submitting: boolean;
  error?: string;
  onCancel: () => void;
  onSubmit: (comment: string) => Promise<void> | void;
}

export function AnnotationComposer({
  target,
  nextNumber,
  theme,
  compact,
  submitting,
  error,
  onCancel,
  onSubmit,
}: AnnotationComposerProps) {
  const [text, setText] = useState("");
  const chipLabel = formatTargetChipLabel(target, nextNumber);
  const canSubmit = text.trim().length > 0 && !submitting;

  const submit = async () => {
    const trimmed = text.trim();
    if (!trimmed || submitting) return;
    try {
      await onSubmit(trimmed);
      setText("");
    } catch {
      // Mutation onError surfaces the failure message; keep user's draft text intact.
    }
  };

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
      <View
        style={{
          flexDirection: compact ? "column" : "row",
          alignItems: compact ? "stretch" : "center",
          gap: 8,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            alignSelf: "flex-start",
            maxWidth: compact ? "100%" : 220,
            flexShrink: 1,
            gap: 6,
            paddingLeft: 10,
            paddingRight: compact ? 4 : 8,
            minHeight: compact ? 44 : 28,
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
              minWidth: compact ? 36 : 20,
              minHeight: compact ? 36 : 20,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: theme.colors.accentForeground, fontSize: 13, fontWeight: "700" }}>
              ×
            </Text>
          </Pressable>
        </View>

        <TextInput
          value={text}
          onChangeText={setText}
          placeholder="输入修改意见（如：把推荐标签移到右上角并加微光边框）…"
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
          accessibilityLabel="添加批注"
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
            {submitting ? "保存中…" : "添加"}
          </Text>
        </Pressable>
      </View>

      {error ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{error}</Text>
      ) : null}
    </View>
  );
}
