import type { PluginTheme } from "@getpaseo/plugin";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { CanvasMode, CanvasVersionSummary } from "../../shared/canvas/contract.js";
import { HTML_VIEWPORT_PRESETS, type HtmlViewportPresetId } from "../../shared/html-sandbox.js";

const MODE_OPTIONS: Array<{ id: CanvasMode; label: string }> = [
  { id: "interact", label: "交互" },
  { id: "annotate", label: "点选标注" },
  { id: "box", label: "框选" },
];

export function ModeSegmentedControl({
  mode,
  theme,
  compact,
  onChange,
}: {
  mode: CanvasMode;
  theme: PluginTheme;
  compact: boolean;
  onChange: (next: CanvasMode) => void;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        padding: 2,
        borderRadius: 8,
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.border,
        ...(compact ? { width: "100%" } : {}),
      }}
    >
      {MODE_OPTIONS.map((opt) => {
        const active = mode === opt.id;
        return (
          <Pressable
            key={opt.id}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(opt.id)}
            style={{
              ...(compact ? { flex: 1, minHeight: 44 } : { paddingHorizontal: 10, paddingVertical: 5 }),
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 6,
              backgroundColor: active ? theme.colors.accent : "transparent",
            }}
          >
            <Text
              style={{
                color: active ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                fontSize: 12,
                fontWeight: active ? "700" : "500",
              }}
            >
              {opt.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function VersionSwitcher({
  versions,
  activeVersion,
  latestVersion,
  theme,
  compact = false,
  onChange,
}: {
  versions: readonly CanvasVersionSummary[];
  activeVersion: number;
  latestVersion: number;
  theme: PluginTheme;
  compact?: boolean;
  onChange: (version: number) => void;
}) {
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ flexGrow: 0, flexShrink: 1, minWidth: 0, maxWidth: compact ? 220 : 280 }}
      contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 4 }}
    >
      {versions.map((ver) => {
        const active = ver.version === activeVersion;
        const isLatest = ver.version === latestVersion;
        return (
          <Pressable
            key={ver.version}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(ver.version)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 4,
              minHeight: compact ? 44 : 26,
              minWidth: compact ? 44 : 34,
              paddingHorizontal: 9,
              paddingVertical: 4,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: active ? theme.colors.accent : theme.colors.border,
              backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
            }}
          >
            {isLatest ? (
              <View
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 999,
                  backgroundColor: theme.colors.statusSuccess,
                }}
              />
            ) : null}
            <Text
              style={{
                color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontSize: 12,
                fontWeight: active ? "700" : "500",
              }}
            >
              v{ver.version}
              {isLatest && versions.length > 1 ? " · 最新" : ""}
            </Text>
          </Pressable>
        );
      })}
    </ScrollView>
  );
}

export function FallbackPreviewBadge({ theme }: { theme: PluginTheme }) {
  return (
    <View
      style={{
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: 999,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface2,
      }}
    >
      <Text style={{ color: theme.colors.statusWarning, fontSize: 12, fontWeight: "600" }}>
        降级预览
      </Text>
    </View>
  );
}

export function ViewportPresetControl({
  preset,
  theme,
  onChange,
}: {
  preset: HtmlViewportPresetId;
  theme: PluginTheme;
  onChange: (next: HtmlViewportPresetId) => void;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        padding: 2,
        borderRadius: 8,
        backgroundColor: theme.colors.surface0,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      {HTML_VIEWPORT_PRESETS.map((opt) => {
        const active = preset === opt.id;
        return (
          <Pressable
            key={opt.id}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(opt.id)}
            style={{
              paddingHorizontal: 9,
              paddingVertical: 4,
              borderRadius: 6,
              backgroundColor: active ? theme.colors.surface2 : "transparent",
            }}
          >
            <Text
              style={{
                color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontSize: 12,
                fontWeight: active ? "600" : "500",
              }}
            >
              {opt.shortLabel}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
