import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type {
  CanvasToolCallStatus,
  CanvasToolCallTimelineData,
  CanvasToolName,
} from "../../shared/canvas/contract.js";

const TOOL_ICON_NAMES: Readonly<Record<CanvasToolName, string>> = {
  canvas_create: "LayoutTemplate",
  canvas_create_review: "SlidersHorizontal",
  canvas_read: "FileCode",
  canvas_patch: "SquarePen",
  canvas_get_annotations: "MessageSquareText",
  canvas_export_folio_attachment: "Paperclip",
};

function statusPresentation(
  status: CanvasToolCallStatus,
  theme: PluginTheme,
): { label: string; color: string } {
  switch (status) {
    case "running":
      return { label: "运行中", color: theme.colors.accent };
    case "completed":
      return { label: "已完成", color: theme.colors.statusSuccess };
    case "failed":
      return { label: "失败", color: theme.colors.statusDanger };
    case "canceled":
      return { label: "已取消", color: theme.colors.foregroundMuted };
  }
}

function renderOptionalIcon(name: string, size: number, color: string, fallback: string) {
  if (Icon) {
    return <Icon name={name} size={size} color={color} />;
  }
  return (
    <Text style={{ color, fontSize: size, lineHeight: size + 2 }}>
      {fallback}
    </Text>
  );
}

export function CanvasToolCallRow({
  item,
  theme,
  layout,
}: PluginTimelineItemProps<CanvasToolCallTimelineData>) {
  const [expanded, setExpanded] = useState(false);
  const data = item.data;
  const statusInfo = statusPresentation(data.status, theme);
  const smFont = theme.fontSize?.sm ?? 12;
  const codeFont = theme.fontSize?.code ?? 11;
  const hasDetails = Boolean(
    data.errorMessage ||
      (data.detailFields && data.detailFields.length > 0) ||
      data.inputPreview ||
      data.outputPreview,
  );
  const borderColor =
    data.status === "failed" ? theme.colors.statusDanger : theme.colors.border;

  const accessibilityLabel = data.targetSummary
    ? `${data.actionLabel}，${data.targetSummary}，${statusInfo.label}`
    : `${data.actionLabel}，${statusInfo.label}`;

  return (
    <View style={{ paddingVertical: 2 }}>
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
          accessibilityLabel={accessibilityLabel}
          accessibilityState={{ expanded }}
          onPress={() => setExpanded((prev) => !prev)}
          style={{
            minHeight: layout.compact ? 40 : 32,
            paddingHorizontal: layout.compact ? 10 : 12,
            paddingVertical: layout.compact ? 8 : 6,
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
              gap: 6,
            }}
          >
            {renderOptionalIcon(
              TOOL_ICON_NAMES[data.toolName],
              14,
              theme.colors.foregroundMuted,
              "•",
            )}
            <Text
              style={{
                color: theme.colors.foreground,
                fontSize: smFont,
                fontWeight: "600",
                flexShrink: 0,
              }}
              numberOfLines={1}
            >
              {data.actionLabel}
            </Text>
            {data.targetSummary ? (
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: smFont,
                  flexShrink: 1,
                  minWidth: 0,
                }}
                numberOfLines={1}
              >
                {data.targetSummary}
              </Text>
            ) : null}
          </View>

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              flexShrink: 0,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
              }}
            >
              <View
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 999,
                  backgroundColor: statusInfo.color,
                }}
              />
              <Text
                style={{
                  color: statusInfo.color,
                  fontSize: smFont,
                  fontWeight: "600",
                }}
                numberOfLines={1}
              >
                {statusInfo.label}
              </Text>
            </View>
            {renderOptionalIcon(
              expanded ? "ChevronDown" : "ChevronRight",
              14,
              theme.colors.foregroundMuted,
              expanded ? "▾" : "▸",
            )}
          </View>
        </Pressable>

        {expanded ? (
          <View
            style={{
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
              paddingHorizontal: layout.compact ? 10 : 12,
              paddingVertical: layout.compact ? 8 : 10,
              gap: 8,
            }}
          >
            {data.errorMessage ? (
              <View
                style={{
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.statusDanger,
                  backgroundColor: theme.colors.surface1,
                  padding: 8,
                  gap: 2,
                }}
              >
                <Text
                  style={{
                    color: theme.colors.statusDanger,
                    fontSize: smFont,
                    fontWeight: "600",
                  }}
                >
                  错误
                </Text>
                <Text
                  selectable
                  style={{
                    color: theme.colors.foreground,
                    fontSize: codeFont,
                    lineHeight: codeFont + 5,
                  }}
                >
                  {data.errorMessage}
                </Text>
              </View>
            ) : null}

            {data.detailFields && data.detailFields.length > 0 ? (
              <View style={{ gap: 4 }}>
                {data.detailFields.map((field, index) => (
                  <View
                    key={`${field.label}-${index}`}
                    style={{
                      flexDirection: layout.compact ? "column" : "row",
                      alignItems: "flex-start",
                      gap: layout.compact ? 1 : 8,
                    }}
                  >
                    <Text
                      style={{
                        color: theme.colors.foregroundMuted,
                        fontSize: smFont,
                        minWidth: layout.compact ? undefined : 72,
                        flexShrink: 0,
                      }}
                    >
                      {field.label}
                    </Text>
                    <Text
                      selectable
                      style={{
                        color: theme.colors.foreground,
                        fontSize: smFont,
                        flexShrink: 1,
                        minWidth: 0,
                      }}
                    >
                      {field.value}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            {data.inputPreview ? (
              <View style={{ gap: 3 }}>
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: smFont,
                    fontWeight: "600",
                  }}
                >
                  输入摘要
                </Text>
                <View
                  style={{
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                    padding: 8,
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
                    {data.inputPreview}
                  </Text>
                </View>
              </View>
            ) : null}

            {data.outputPreview ? (
              <View style={{ gap: 3 }}>
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: smFont,
                    fontWeight: "600",
                  }}
                >
                  输出摘要
                </Text>
                <View
                  style={{
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                    padding: 8,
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
                    {data.outputPreview}
                  </Text>
                </View>
              </View>
            ) : null}

            {!hasDetails ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                暂无更多详情。
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}
