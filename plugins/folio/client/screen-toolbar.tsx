import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { FolioStatus } from "../shared/contract.js";
import { statusColor, statusLabel, urlSourceLabel } from "./presentation.js";
import { type ProjectOption, type TaskGroupBy, hostAddressSummary } from "./screen-logic.js";
import type { TaskView } from "./tasks.js";

const VIEWS: { id: TaskView; label: string }[] = [
  { id: "active", label: "活跃" },
  { id: "attention", label: "需关注" },
  { id: "all", label: "全部" },
];

export type ScreenToolbarProps = {
  theme: PluginTheme;
  compact: boolean;
  site: FolioStatus | null;
  canOpenSite: boolean;
  isFetching: boolean;
  showControls: boolean;
  counts: { active: number; attention: number; all: number | null } | null;
  view: TaskView;
  onChangeView: (view: TaskView) => void;
  query: string;
  onChangeQuery: (query: string) => void;
  projects: readonly ProjectOption[];
  projectKey: string;
  onOpenProjectPicker: () => void;
  groupBy: TaskGroupBy;
  onChangeGroupBy: (groupBy: TaskGroupBy) => void;
  siteFormOpen: boolean;
  onToggleSiteForm: () => void;
  onRefresh: () => void;
  onOpenSite: () => void;
  onOpenSettings?: () => void;
  onOpenCompactMenu: () => void;
};

function viewCount(counts: { active: number; attention: number; all: number | null } | null, view: TaskView): string {
  if (!counts) return "";
  if (view === "active") return ` ${counts.active}`;
  if (view === "attention") return ` ${counts.attention}`;
  if (counts.all === null) return "";
  return ` ${counts.all}`;
}

export function ScreenToolbar(props: ScreenToolbarProps) {
  const { theme, compact, site, showControls, counts } = props;
  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;
  const lgFont = theme.fontSize?.lg ?? 16;

  const statusToneKey = site ? statusColor(site.state) : null;
  const statusDotColor = statusToneKey ? theme.colors[statusToneKey] : theme.colors.foregroundMuted;
  const statusTextValue = site ? statusLabel(site.state) : "读取中";
  const siteSummary = site ? hostAddressSummary(site.url, urlSourceLabel(site.urlSource)) : "";
  const activeProject = props.projects.find((item) => item.key === props.projectKey) ?? null;
  const projectButtonLabel = activeProject
    ? `项目 ${activeProject.label}`
    : `项目 全部 (${props.projects.length})`;

  if (compact) {
    return (
      <View
        style={{
          backgroundColor: theme.colors.surface0,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          paddingHorizontal: 14,
          paddingTop: 10,
          paddingBottom: 10,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: lgFont + 1, fontWeight: "700" }}>
              Folio
            </Text>
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: statusDotColor }} />
            <Text
              numberOfLines={1}
              style={{ color: statusDotColor, fontSize: smFont, fontWeight: "500", flexShrink: 1 }}
            >
              {statusTextValue}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="刷新任务列表"
              disabled={props.isFetching}
              onPress={props.onRefresh}
              style={({ pressed }) => ({
                minWidth: 44,
                minHeight: 44,
                alignItems: "center",
                justifyContent: "center",
                borderRadius: 8,
                backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                opacity: props.isFetching ? 0.5 : 1,
              })}
            >
              <Icon name="RefreshCw" size={16} color={theme.colors.foregroundMuted} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="筛选与站点操作"
              onPress={props.onOpenCompactMenu}
              style={({ pressed }) => ({
                minWidth: 44,
                minHeight: 44,
                alignItems: "center",
                justifyContent: "center",
                borderRadius: 8,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                borderWidth: 1,
                borderColor: theme.colors.border,
              })}
            >
              <Icon name="MoreHorizontal" size={18} color={theme.colors.foreground} />
            </Pressable>
          </View>
        </View>

        {showControls ? (
          <>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                paddingHorizontal: 10,
                minHeight: 44,
                borderRadius: 8,
                backgroundColor: theme.colors.surface1,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Icon name="Search" size={15} color={theme.colors.foregroundMuted} />
              <TextInput
                value={props.query}
                onChangeText={props.onChangeQuery}
                placeholder="搜索标题、项目或当前阶段…"
                placeholderTextColor={theme.colors.foregroundMuted}
                autoCapitalize="none"
                autoCorrect={false}
                style={{
                  flex: 1,
                  color: theme.colors.foreground,
                  fontSize: baseFont,
                  paddingVertical: 8,
                }}
              />
              {props.query ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="清空搜索词"
                  onPress={() => props.onChangeQuery("")}
                  style={{ minWidth: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}
                >
                  <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
                </Pressable>
              ) : null}
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  backgroundColor: theme.colors.surface1,
                  borderRadius: 8,
                  padding: 2,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  flex: 1,
                }}
              >
                {VIEWS.map((item) => {
                  const selected = props.view === item.id;
                  return (
                    <Pressable
                      key={item.id}
                      accessibilityRole="button"
                      accessibilityLabel={`${item.label}${viewCount(counts, item.id)}`}
                      accessibilityState={{ selected }}
                      onPress={() => props.onChangeView(item.id)}
                      style={{
                        flex: 1,
                        minHeight: 44,
                        paddingHorizontal: 6,
                        borderRadius: 6,
                        alignItems: "center",
                        justifyContent: "center",
                        flexDirection: "row",
                        gap: 4,
                        backgroundColor: selected ? theme.colors.surface2 : "transparent",
                      }}
                    >
                      {item.id === "attention" && (counts?.attention ?? 0) > 0 ? (
                        <View
                          style={{
                            width: 5,
                            height: 5,
                            borderRadius: 2.5,
                            backgroundColor: theme.colors.statusWarning,
                          }}
                        />
                      ) : null}
                      <Text
                        numberOfLines={1}
                        style={{
                          color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                          fontSize: smFont,
                          fontWeight: selected ? "600" : "500",
                        }}
                      >
                        {item.label}
                        {viewCount(counts, item.id)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="打开筛选"
                onPress={props.onOpenCompactMenu}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  minHeight: 44,
                  paddingHorizontal: 12,
                  borderRadius: 8,
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: props.projectKey || props.groupBy === "project" ? theme.colors.accent : theme.colors.border,
                })}
              >
                <Icon name="SlidersHorizontal" size={14} color={theme.colors.foreground} />
                <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                  筛选
                </Text>
              </Pressable>
            </View>
          </>
        ) : null}
      </View>
    );
  }

  const secondaryBtnStyle = (active: boolean = false) => ({
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: 5,
    paddingHorizontal: 10,
    minHeight: 30,
    borderRadius: 6,
    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
    borderWidth: 1,
    borderColor: active ? theme.colors.accent : theme.colors.border,
  });

  return (
    <View
      style={{
        backgroundColor: theme.colors.surface0,
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      }}
    >
      {/* Row 1: Title, online status summary, and primary site actions */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
          paddingHorizontal: 16,
          paddingVertical: 10,
          borderBottomWidth: showControls ? 1 : 0,
          borderBottomColor: theme.colors.border,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flex: 1, minWidth: 0 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: lgFont, fontWeight: "700" }}>
            Folio
          </Text>
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: statusDotColor }} />
          <Text style={{ color: statusDotColor, fontSize: smFont, fontWeight: "600" }}>
            {statusTextValue}
          </Text>
          {siteSummary ? (
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foregroundMuted, fontSize: smFont, flexShrink: 1 }}
            >
              · {siteSummary}
            </Text>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="刷新"
            disabled={props.isFetching}
            onPress={props.onRefresh}
            style={({ pressed }) => [
              secondaryBtnStyle(false),
              { opacity: props.isFetching ? 0.55 : pressed ? 0.85 : 1 },
            ]}
          >
            <Icon name="RefreshCw" size={13} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500" }}>
              {props.isFetching ? "刷新中" : "刷新"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="打开 Folio"
            disabled={!props.canOpenSite}
            onPress={props.onOpenSite}
            style={({ pressed }) => [
              secondaryBtnStyle(false),
              { opacity: !props.canOpenSite ? 0.45 : pressed ? 0.85 : 1 },
            ]}
          >
            <Icon name="ExternalLink" size={13} color={theme.colors.foregroundMuted} />
            <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500" }}>
              打开 Folio
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="指定站点"
            accessibilityState={{ expanded: props.siteFormOpen }}
            onPress={props.onToggleSiteForm}
            style={({ pressed }) => [
              secondaryBtnStyle(props.siteFormOpen),
              { opacity: pressed ? 0.85 : 1 },
            ]}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500" }}>
              {props.siteFormOpen ? "指定站点 ▴" : "指定站点"}
            </Text>
          </Pressable>

          {props.onOpenSettings ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="插件设置"
              onPress={props.onOpenSettings}
              style={({ pressed }) => [
                secondaryBtnStyle(false),
                { opacity: pressed ? 0.85 : 1 },
              ]}
            >
              <Icon name="Settings" size={13} color={theme.colors.foregroundMuted} />
              <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500" }}>
                设置
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Row 2: Segmented counts, search, project filter, grouping toggle */}
      {showControls ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 10,
            paddingHorizontal: 16,
            paddingVertical: 8,
            flexWrap: "wrap",
          }}
        >
          {/* Segmented view counts */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              backgroundColor: theme.colors.surface1,
              borderRadius: 6,
              padding: 2,
              borderWidth: 1,
              borderColor: theme.colors.border,
              flexShrink: 0,
            }}
          >
            {VIEWS.map((item) => {
              const selected = props.view === item.id;
              return (
                <Pressable
                  key={item.id}
                  accessibilityRole="button"
                  accessibilityLabel={`${item.label}${viewCount(counts, item.id)}`}
                  accessibilityState={{ selected }}
                  onPress={() => props.onChangeView(item.id)}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 4,
                    borderRadius: 5,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    backgroundColor: selected ? theme.colors.surface2 : "transparent",
                  }}
                >
                  {item.id === "attention" && (counts?.attention ?? 0) > 0 ? (
                    <View
                      style={{
                        width: 5,
                        height: 5,
                        borderRadius: 2.5,
                        backgroundColor: theme.colors.statusWarning,
                      }}
                    />
                  ) : null}
                  <Text
                    style={{
                      color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: smFont,
                      fontWeight: selected ? "600" : "500",
                    }}
                  >
                    {item.label}
                    {viewCount(counts, item.id)}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* Keyword search */}
          <View
            style={{
              flex: 1,
              minWidth: 200,
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 10,
              minHeight: 30,
              borderRadius: 6,
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Icon name="Search" size={13} color={theme.colors.foregroundMuted} />
            <TextInput
              value={props.query}
              onChangeText={props.onChangeQuery}
              placeholder="搜索标题、项目或当前阶段…"
              placeholderTextColor={theme.colors.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              style={{
                flex: 1,
                color: theme.colors.foreground,
                fontSize: smFont + 0.5,
                paddingVertical: 4,
              }}
            />
            {props.query ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="清空搜索词"
                onPress={() => props.onChangeQuery("")}
                style={{ padding: 2 }}
              >
                <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>

          {/* Project dropdown trigger */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={projectButtonLabel}
            onPress={props.onOpenProjectPicker}
            style={({ pressed }) => [
              secondaryBtnStyle(Boolean(props.projectKey)),
              { maxWidth: 200, opacity: pressed ? 0.85 : 1 },
            ]}
          >
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500", flexShrink: 1 }}
            >
              {projectButtonLabel}
            </Text>
            <Icon name="ChevronDown" size={12} color={theme.colors.foregroundMuted} />
          </Pressable>

          {/* Grouping toggle */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              backgroundColor: theme.colors.surface1,
              borderRadius: 6,
              padding: 2,
              borderWidth: 1,
              borderColor: theme.colors.border,
              flexShrink: 0,
            }}
          >
            {(
              [
                { id: "priority", label: "按优先级" },
                { id: "project", label: "按项目" },
              ] as const
            ).map((opt) => {
              const selected = props.groupBy === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  accessibilityLabel={opt.label}
                  accessibilityState={{ selected }}
                  onPress={() => props.onChangeGroupBy(opt.id)}
                  style={{
                    paddingHorizontal: 9,
                    paddingVertical: 4,
                    borderRadius: 5,
                    backgroundColor: selected ? theme.colors.surface2 : "transparent",
                  }}
                >
                  <Text
                    style={{
                      color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: smFont,
                      fontWeight: selected ? "600" : "500",
                    }}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}
    </View>
  );
}
