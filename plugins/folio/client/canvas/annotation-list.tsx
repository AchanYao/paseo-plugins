import type { PluginTheme } from "@getpaseo/plugin";
import { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { CanvasAnnotation } from "../../shared/canvas/contract.js";
import { formatTimecode, targetKindLabel, targetKindLongLabel } from "../../shared/canvas/format.js";
import { pickThemeContrastForeground } from "../../shared/canvas/sandbox-document.js";
import {
  filterReviewAnnotations,
  visibleInlineAnnotations,
  type ReviewAnnotationFilter,
} from "./logic.js";

function kindColor(kind: CanvasAnnotation["target"]["kind"], theme: PluginTheme): string {
  if (kind === "semantic") return theme.colors.accent;
  if (kind === "box") return theme.colors.statusWarning;
  return theme.colors.foregroundMuted;
}

interface AnnotationRowProps {
  annotation: CanvasAnnotation;
  selected: boolean;
  theme: PluginTheme;
  compact: boolean;
  detailed: boolean;
  busy: boolean;
  onSelect: (annotationId: string) => void;
  onSaveEdit: (annotationId: string, nextComment: string) => Promise<void> | void;
  onDelete: (annotationId: string) => Promise<void> | void;
  onCompareVersion?: (version: number) => void;
}

function AnnotationRow({
  annotation,
  selected,
  theme,
  compact,
  detailed,
  busy,
  onSelect,
  onSaveEdit,
  onDelete,
  onCompareVersion,
}: AnnotationRowProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(annotation.comment);
  const isResolved = annotation.status === "resolved";
  const badgeBg = isResolved ? theme.colors.statusSuccess : theme.colors.statusWarning;
  const badgeFg = isResolved
    ? pickThemeContrastForeground(theme.colors.statusSuccess, [
        theme.colors.accentForeground,
        theme.colors.surface0,
      ])
    : pickThemeContrastForeground(theme.colors.statusWarning, [
        theme.colors.surface0,
        theme.colors.foreground,
      ]);
  const tagTone = kindColor(annotation.target.kind, theme);

  const commitEdit = async () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    try {
      await onSaveEdit(annotation.id, trimmed);
      setEditing(false);
    } catch {
      // Keep edit box open while parent mutation onError displays the error.
    }
  };

  const handleDelete = async () => {
    try {
      await onDelete(annotation.id);
    } catch {
      // Handled by parent mutation onError.
    }
  };

  return (
    <View
      style={{
        padding: detailed ? 10 : 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
        gap: 6,
        opacity: isResolved ? 0.78 : 1,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`定位批注 #${annotation.number}`}
        onPress={() => onSelect(annotation.id)}
        style={{ gap: 5 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View
            style={{
              minWidth: 20,
              height: 20,
              paddingHorizontal: 5,
              borderRadius: 999,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: badgeBg,
            }}
          >
            <Text style={{ color: badgeFg, fontSize: 11, fontWeight: "700" }}>
              {isResolved ? `✓${annotation.number}` : annotation.number}
            </Text>
          </View>

          <View
            style={{
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: 4,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: tagTone,
            }}
          >
            <Text style={{ color: tagTone, fontSize: 11, fontWeight: "600" }}>
              {detailed ? targetKindLongLabel(annotation.target.kind) : targetKindLabel(annotation.target.kind)}
            </Text>
          </View>

          <Text
            style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600", flex: 1 }}
            numberOfLines={1}
          >
            {annotation.target.label}
          </Text>

          {isResolved ? (
            <Text style={{ color: theme.colors.statusSuccess, fontSize: 11, fontWeight: "600" }}>
              v{annotation.resolvedInVersion ?? annotation.version} 已处理
            </Text>
          ) : (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>
              v{annotation.version}
            </Text>
          )}
        </View>

        {annotation.timecodeLabel || annotation.timecodeSec !== undefined || annotation.tag || annotation.decisionChoice ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
            {annotation.timecodeLabel || annotation.timecodeSec !== undefined ? (
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 2,
                  borderRadius: 4,
                  backgroundColor: theme.colors.surface0,
                  borderWidth: 1,
                  borderColor: theme.colors.accent,
                }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 11, fontWeight: "700" }}>
                  ⏱ {annotation.timecodeLabel ?? formatTimecode(annotation.timecodeSec!)}
                </Text>
              </View>
            ) : null}
            {annotation.tag ? (
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 2,
                  borderRadius: 4,
                  backgroundColor: theme.colors.surface0,
                  borderWidth: 1,
                  borderColor: theme.colors.statusWarning,
                }}
              >
                <Text style={{ color: theme.colors.statusWarning, fontSize: 11, fontWeight: "600" }}>
                  {annotation.tag}
                </Text>
              </View>
            ) : null}
            {annotation.decisionChoice ? (
              <View
                style={{
                  paddingHorizontal: 6,
                  paddingVertical: 2,
                  borderRadius: 4,
                  backgroundColor: theme.colors.surface0,
                  borderWidth: 1,
                  borderColor: theme.colors.statusSuccess,
                  maxWidth: "100%",
                }}
              >
                <Text
                  style={{ color: theme.colors.statusSuccess, fontSize: 11, fontWeight: "600" }}
                  numberOfLines={1}
                >
                  ✓ 选择：{annotation.decisionChoice.optionLabel}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {detailed && (annotation.target.semanticId || annotation.target.selector) ? (
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: 11,
              paddingHorizontal: 6,
              paddingVertical: 3,
              borderRadius: 4,
              backgroundColor: theme.colors.surface0,
            }}
            numberOfLines={1}
          >
            {annotation.target.semanticId
              ? `data-canvas-id="${annotation.target.semanticId}"`
              : annotation.target.selector}
          </Text>
        ) : null}

        {!editing ? (
          <Text
            style={{
              color: isResolved ? theme.colors.foregroundMuted : theme.colors.foreground,
              fontSize: 13,
              lineHeight: 18,
              textDecorationLine: isResolved ? "line-through" : "none",
            }}
          >
            {annotation.comment}
          </Text>
        ) : null}
      </Pressable>

      {editing ? (
        <View style={{ gap: 6 }}>
          <TextInput
            value={draft}
            onChangeText={setDraft}
            multiline={detailed}
            editable={!busy}
            style={{
              minHeight: compact ? 44 : 34,
              paddingHorizontal: 8,
              paddingVertical: 6,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.accent,
              backgroundColor: theme.colors.surface0,
              color: theme.colors.foreground,
              fontSize: 13,
            }}
          />
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setDraft(annotation.comment);
                setEditing(false);
              }}
              style={{
                minHeight: compact ? 44 : 30,
                paddingHorizontal: 12,
                borderRadius: 6,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>取消</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={busy || !draft.trim()}
              onPress={() => void commitEdit()}
              style={{
                minHeight: compact ? 44 : 30,
                paddingHorizontal: 12,
                borderRadius: 6,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: busy || !draft.trim() ? theme.colors.surface2 : theme.colors.accent,
                opacity: busy || !draft.trim() ? 0.55 : 1,
              }}
            >
              <Text
                style={{
                  color: busy || !draft.trim() ? theme.colors.foregroundMuted : theme.colors.accentForeground,
                  fontSize: 12,
                  fontWeight: "600",
                }}
              >
                保存
              </Text>
            </Pressable>
          </View>
        </View>
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: compact ? 6 : 12 }}>
          {detailed ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => onSelect(annotation.id)}
              hitSlop={4}
              style={
                compact
                  ? { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: 8 }
                  : undefined
              }
            >
              <Text style={{ color: theme.colors.accent, fontSize: 12 }}>定位</Text>
            </Pressable>
          ) : null}
          {isResolved && onCompareVersion ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => onCompareVersion(annotation.version)}
              hitSlop={4}
              style={
                compact
                  ? { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: 8 }
                  : undefined
              }
            >
              <Text style={{ color: theme.colors.accent, fontSize: 12 }}>
                对比 v{annotation.version}
              </Text>
            </Pressable>
          ) : null}
          {!isResolved ? (
            <Pressable
              accessibilityRole="button"
              disabled={busy}
              onPress={() => {
                setDraft(annotation.comment);
                setEditing(true);
              }}
              hitSlop={4}
              style={
                compact
                  ? { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: 8 }
                  : undefined
              }
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>编辑</Text>
            </Pressable>
          ) : null}
          <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={() => void handleDelete()}
            hitSlop={4}
            style={
              compact
                ? { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center", paddingHorizontal: 8 }
                : undefined
            }
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>删除</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

export interface InlineAnnotationListProps {
  annotations: readonly CanvasAnnotation[];
  selectedAnnotationId: string | null;
  theme: PluginTheme;
  compact: boolean;
  busy: boolean;
  onSelect: (annotationId: string) => void;
  onSaveEdit: (annotationId: string, nextComment: string) => Promise<void> | void;
  onDelete: (annotationId: string) => Promise<void> | void;
}

/**
 * Confirmed Option A inline list:
 * - Hidden when there are 0 open annotations.
 * - On compact screens, collapsed into an expandable accordion row.
 * - On wide screens, shows the first 2 open annotations with an expand toggle for the rest.
 */
export function InlineAnnotationList({
  annotations,
  selectedAnnotationId,
  theme,
  compact,
  busy,
  onSelect,
  onSaveEdit,
  onDelete,
}: InlineAnnotationListProps) {
  const [expanded, setExpanded] = useState(false);
  const [compactOpen, setCompactOpen] = useState(false);
  const { openAnnotations, visible, hiddenCount } = visibleInlineAnnotations(annotations, expanded);

  if (openAnnotations.length === 0) return null;

  if (compact) {
    return (
      <View style={{ gap: 6 }}>
        <Pressable
          accessibilityRole="button"
          onPress={() => setCompactOpen((v) => !v)}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 10,
            paddingVertical: 10,
            minHeight: 44,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
            待发批注列表 ({openAnnotations.length})
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
            {compactOpen ? "收起 ▴" : "点击展开 ▾"}
          </Text>
        </Pressable>
        {compactOpen
          ? openAnnotations.map((ann) => (
              <AnnotationRow
                key={ann.id}
                annotation={ann}
                selected={selectedAnnotationId === ann.id}
                theme={theme}
                compact={compact}
                detailed={false}
                busy={busy}
                onSelect={onSelect}
                onSaveEdit={onSaveEdit}
                onDelete={onDelete}
              />
            ))
          : null}
      </View>
    );
  }

  return (
    <View style={{ gap: 6 }}>
      {visible.map((ann) => (
        <AnnotationRow
          key={ann.id}
          annotation={ann}
          selected={selectedAnnotationId === ann.id}
          theme={theme}
          compact={compact}
          detailed={false}
          busy={busy}
          onSelect={onSelect}
          onSaveEdit={onSaveEdit}
          onDelete={onDelete}
        />
      ))}
      {hiddenCount > 0 ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => setExpanded(true)}
          style={{ alignSelf: "flex-start", paddingVertical: 4, paddingHorizontal: 6 }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
            展开其余 {hiddenCount} 条待发批注
          </Text>
        </Pressable>
      ) : null}
      {expanded && openAnnotations.length > 2 ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => setExpanded(false)}
          style={{ alignSelf: "flex-start", paddingVertical: 4, paddingHorizontal: 6 }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>收起批注列表</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export interface ReviewAnnotationQueueProps {
  annotations: readonly CanvasAnnotation[];
  selectedAnnotationId: string | null;
  theme: PluginTheme;
  compact: boolean;
  busy: boolean;
  onSelect: (annotationId: string) => void;
  onSaveEdit: (annotationId: string, nextComment: string) => Promise<void> | void;
  onDelete: (annotationId: string) => Promise<void> | void;
  onCompareVersion: (version: number) => void;
}

export function ReviewAnnotationQueue({
  annotations,
  selectedAnnotationId,
  theme,
  compact,
  busy,
  onSelect,
  onSaveEdit,
  onDelete,
  onCompareVersion,
}: ReviewAnnotationQueueProps) {
  const [filter, setFilter] = useState<ReviewAnnotationFilter>("open");
  const openCount = annotations.filter((a) => a.status === "open").length;
  const resolvedCount = annotations.length - openCount;
  const items = filterReviewAnnotations(annotations, filter);

  const tabs: Array<{ id: ReviewAnnotationFilter; label: string }> = [
    { id: "open", label: `待发 (${openCount})` },
    { id: "resolved", label: `已处理 (${resolvedCount})` },
    { id: "all", label: `全部 (${annotations.length})` },
  ];

  return (
    <View style={{ flex: 1, gap: 10 }}>
      <View
        style={{
          flexDirection: "row",
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          gap: 4,
        }}
      >
        {tabs.map((tab) => {
          const active = filter === tab.id;
          return (
            <Pressable
              key={tab.id}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              onPress={() => setFilter(tab.id)}
              style={{
                minHeight: compact ? 44 : 34,
                paddingHorizontal: 10,
                alignItems: "center",
                justifyContent: "center",
                borderBottomWidth: 2,
                borderBottomColor: active ? theme.colors.accent : "transparent",
              }}
            >
              <Text
                style={{
                  color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                  fontSize: 12,
                  fontWeight: active ? "700" : "500",
                }}
              >
                {tab.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {items.length === 0 ? (
        <View
          style={{
            padding: 16,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 19 }}>
            {filter === "open"
              ? "当前暂无待发批注。切换到「点选标注」或「框选」后点击画布任意区域即可添加。"
              : filter === "resolved"
                ? "尚无已处理批注。Agent 通过 canvas_patch 核销批注后会显示在这里。"
                : "还没有任何批注。"}
          </Text>
        </View>
      ) : (
        <View style={{ gap: 8 }}>
          {items.map((ann) => (
            <AnnotationRow
              key={ann.id}
              annotation={ann}
              selected={selectedAnnotationId === ann.id}
              theme={theme}
              compact={compact}
              detailed={true}
              busy={busy}
              onSelect={onSelect}
              onSaveEdit={onSaveEdit}
              onDelete={onDelete}
              onCompareVersion={onCompareVersion}
            />
          ))}
        </View>
      )}
    </View>
  );
}
