import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { VisualLensToolTimelineData } from "../shared/contract.js";
import {
  formatDurationBadge,
  type ToolCallStatus,
  type ToolLensCallEntry,
  type ToolLensCategory,
  type ToolLensSummary,
} from "../shared/tool-lens.js";
import { toneColor } from "./logic.js";

const CATEGORY_ICONS: Readonly<Record<ToolLensCategory, string>> = {
  read: "FileText",
  edit: "FilePen",
  test: "FlaskConical",
  shell: "Terminal",
  search: "Search",
  fetch: "Globe",
  subagent: "GitBranch",
  mcp: "Blocks",
};

function renderSafeIcon(name: string, size: number, color: string, fallback: string) {
  if (Icon) {
    return <Icon name={name} size={size} color={color} />;
  }
  return <Text style={{ color, fontSize: size }}>{fallback}</Text>;
}

function statusMeta(
  status: ToolCallStatus,
  theme: PluginTheme,
): { label: string; color: string } {
  switch (status) {
    case "running":
      return { label: "运行中", color: theme.colors.accent };
    case "completed":
      return { label: "完成", color: theme.colors.statusSuccess };
    case "failed":
      return { label: "失败", color: theme.colors.statusDanger };
    case "canceled":
      return { label: "已取消", color: theme.colors.foregroundMuted };
  }
}

function ExpandableToolCallCard({
  call,
  theme,
  compact,
}: {
  call: ToolLensCallEntry;
  theme: PluginTheme;
  compact: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const smFont = theme.fontSize?.sm ?? 12;
  const codeFont = theme.fontSize?.code ?? 12;
  const st = statusMeta(call.status, theme);
  const durationLabel = formatDurationBadge(call.durationMs);

  const borderColor =
    call.status === "failed"
      ? theme.colors.statusDanger
      : call.isSlow
        ? theme.colors.statusWarning
        : theme.colors.border;

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: 1,
        borderColor,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`展开工具调用详情 ${call.title}`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((prev) => !prev)}
        style={{
          minHeight: compact ? 42 : 34,
          paddingHorizontal: compact ? 10 : 12,
          paddingVertical: 7,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View
          style={{
            flex: 1,
            minWidth: 0,
            flexDirection: "row",
            alignItems: "center",
            gap: 7,
          }}
        >
          {renderSafeIcon(
            CATEGORY_ICONS[call.category],
            14,
            call.status === "failed" ? theme.colors.statusDanger : theme.colors.foregroundMuted,
            "•",
          )}
          <Text
            style={{
              color: theme.colors.foreground,
              fontSize: smFont,
              fontWeight: "600",
              flexShrink: 1,
            }}
            numberOfLines={1}
          >
            {call.title}
          </Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          {durationLabel ? (
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 1,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: call.isSlow ? theme.colors.statusWarning : theme.colors.border,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  color: call.isSlow ? theme.colors.statusWarning : theme.colors.foregroundMuted,
                  fontSize: smFont - 1,
                  fontWeight: call.isSlow ? "700" : "500",
                }}
              >
                {call.isSlow ? `慢 ${durationLabel}` : durationLabel}
              </Text>
            </View>
          ) : null}

          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 999,
                backgroundColor: st.color,
              }}
            />
            <Text style={{ color: st.color, fontSize: smFont, fontWeight: "600" }}>
              {st.label}
            </Text>
          </View>

          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
            {expanded ? "▾" : "▸"}
          </Text>
        </View>
      </Pressable>

      {expanded ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            padding: 10,
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
            原始工具名：{call.rawName} · 调用编号：{call.callId}
          </Text>

          {call.errorMessage ? (
            <View
              style={{
                padding: 8,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.statusDanger,
                backgroundColor: theme.colors.surface1,
                gap: 2,
              }}
            >
              <Text style={{ color: theme.colors.statusDanger, fontSize: smFont, fontWeight: "700" }}>
                错误详情
              </Text>
              <Text
                selectable
                style={{
                  color: theme.colors.foreground,
                  fontSize: codeFont,
                  lineHeight: codeFont + 5,
                }}
              >
                {call.errorMessage}
              </Text>
            </View>
          ) : null}

          {call.rawInputPreview ? (
            <View style={{ gap: 3 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, fontWeight: "600" }}>
                原始输入摘要
              </Text>
              <View
                style={{
                  padding: 8,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Text
                  selectable
                  style={{
                    color: theme.colors.foreground,
                    fontSize: codeFont,
                    lineHeight: codeFont + 5,
                  }}
                >
                  {call.rawInputPreview}
                </Text>
              </View>
            </View>
          ) : null}

          {call.rawOutputPreview ? (
            <View style={{ gap: 3 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, fontWeight: "600" }}>
                原始输出摘要
              </Text>
              <View
                style={{
                  padding: 8,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Text
                  selectable
                  style={{
                    color: theme.colors.foreground,
                    fontSize: codeFont,
                    lineHeight: codeFont + 5,
                  }}
                >
                  {call.rawOutputPreview}
                </Text>
              </View>
            </View>
          ) : null}

          {!call.errorMessage && !call.rawInputPreview && !call.rawOutputPreview ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
              无附加原始载荷。
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function ToolLensTab({
  toolLens,
  theme,
  compact,
}: {
  toolLens: ToolLensSummary;
  theme: PluginTheme;
  compact: boolean;
}) {
  const [selectedCategory, setSelectedCategory] = useState<ToolLensCategory | null>(null);
  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;

  const visibleCalls = selectedCategory
    ? toolLens.calls.filter((c) => c.category === selectedCategory)
    : toolLens.calls;

  if (toolLens.totalCalls === 0) {
    return (
      <View
        style={{
          padding: 24,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          alignItems: "center",
          gap: 6,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: baseFont, fontWeight: "600" }}>
          暂无工具调用记录
        </Text>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: smFont,
            textAlign: "center",
            lineHeight: smFont + 6,
          }}
        >
          Agent 执行文件读取、代码编辑、测试命令、搜索或 MCP 扩展调用后，将自动聚合为高可读性的执行摘要胶囊，并高亮慢调用与错误详情。
        </Text>
      </View>
    );
  }

  const totalDurationBadge = formatDurationBadge(toolLens.totalDurationMs);

  return (
    <View style={{ flex: 1, gap: 10 }}>
      {/* Executive summary strip */}
      <View
        style={{
          padding: compact ? 10 : 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 10,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "700" }}>
            执行透视胶囊 · 共 {toolLens.totalCalls} 次调用
            {totalDurationBadge ? ` · 累计耗时 ${totalDurationBadge}` : ""}
          </Text>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {toolLens.slowCalls > 0 ? (
              <Text style={{ color: theme.colors.statusWarning, fontSize: smFont, fontWeight: "700" }}>
                慢调用 {toolLens.slowCalls}
              </Text>
            ) : null}
            {toolLens.failedCalls > 0 ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: smFont, fontWeight: "700" }}>
                失败 {toolLens.failedCalls}
              </Text>
            ) : null}
          </View>
        </View>

        {/* Executive Pills */}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {toolLens.pills.map((pill) => {
            const active = selectedCategory === pill.category;
            const color = toneColor(pill.tone, theme);
            return (
              <Pressable
                key={pill.id}
                accessibilityRole="button"
                accessibilityLabel={`筛选工具透视 ${pill.label}`}
                onPress={() =>
                  setSelectedCategory((prev) => (prev === pill.category ? null : pill.category))
                }
                style={{
                  minHeight: compact ? 40 : 32,
                  paddingHorizontal: 11,
                  paddingVertical: 6,
                  borderRadius: 999,
                  borderWidth: 1.5,
                  borderColor: active ? theme.colors.accent : pill.tone === "neutral" ? theme.colors.border : color,
                  backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <View
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: 999,
                    backgroundColor: color,
                  }}
                />
                <Text
                  style={{
                    color: theme.colors.foreground,
                    fontSize: smFont,
                    fontWeight: "600",
                  }}
                >
                  {pill.label}
                </Text>
                {pill.slowCount > 0 ? (
                  <Text style={{ color: theme.colors.statusWarning, fontSize: smFont - 1, fontWeight: "700" }}>
                    ⏱{formatDurationBadge(pill.maxDurationMs)}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}

          {selectedCategory !== null ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重置工具分类筛选"
              onPress={() => setSelectedCategory(null)}
              style={{
                minHeight: compact ? 40 : 32,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                显示全部
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Expandable per-call raw detail list */}
      <View style={{ gap: 6 }}>
        {visibleCalls.map((call) => (
          <ExpandableToolCallCard
            key={call.callId}
            call={call}
            theme={theme}
            compact={compact}
          />
        ))}
      </View>
    </View>
  );
}

/**
 * Timeline renderer for noisy raw-JSON `unknown` tool calls transformed by `transformNoisyRawToolCall`.
 */
export function VisualLensToolCallRow({
  item,
  theme,
  layout,
}: PluginTimelineItemProps<VisualLensToolTimelineData>) {
  const data = item.data;
  const entry: ToolLensCallEntry = {
    callId: data.callId,
    category: data.category,
    rawName: data.rawName,
    title: data.title,
    additions: 0,
    deletions: 0,
    status: data.status,
    ...(data.durationMs !== undefined ? { durationMs: data.durationMs } : {}),
    isSlow: data.isSlow,
    ...(data.errorMessage ? { errorMessage: data.errorMessage } : {}),
    ...(data.rawInputPreview ? { rawInputPreview: data.rawInputPreview } : {}),
    ...(data.rawOutputPreview ? { rawOutputPreview: data.rawOutputPreview } : {}),
  };

  return (
    <View style={{ paddingVertical: 2 }}>
      <ExpandableToolCallCard call={entry} theme={theme} compact={layout.compact} />
    </View>
  );
}
