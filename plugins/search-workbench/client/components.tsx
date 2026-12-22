import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type {
  FacetBucket,
  SavedView,
  SearchFacets,
  SearchFilterState,
  SearchResultItem,
  StatusBucket,
  UpdatedRange,
} from "../shared/contract.js";
import { splitHighlightSegments, type FacetDimension } from "../shared/query.js";
import {
  formatCountWithCommas,
  formatProviderModel,
  formatRelativeTime,
  formatStatusBadge,
  lifecycleLabel,
  resolveNavigationTarget,
  resolveSolidBadgeColors,
  toneColor,
  withAlpha,
} from "./format.js";

const COMPACT_HIT_SLOP = { top: 8, bottom: 8, left: 6, right: 6 };

const SYNTAX_CHIPS: ReadonlyArray<{ label: string; insert: string }> = [
  { label: "type:agent|workspace", insert: "type:agent" },
  { label: "state:active|background|archived", insert: "state:archived" },
  { label: "project:名", insert: "project:" },
  { label: "status:running|attention|error|idle", insert: "status:attention" },
  { label: "provider:名", insert: "provider:" },
  { label: "model:模型", insert: "model:" },
  { label: "branch:分支", insert: "branch:" },
  { label: "updated:24h|7d|30d|90d", insert: "updated:7d" },
];

export function HighlightedText({
  text,
  keywords,
  theme,
  style,
  numberOfLines,
}: {
  text: string;
  keywords: readonly string[];
  theme: PluginTheme;
  style?: Record<string, unknown>;
  numberOfLines?: number;
}) {
  const segments = useMemo(() => splitHighlightSegments(text, keywords), [text, keywords]);
  const highlightBg = withAlpha(theme.colors.statusSuccess, 0.24);

  return (
    <Text style={style} numberOfLines={numberOfLines}>
      {segments.map((seg, idx) =>
        seg.matched ? (
          <Text
            key={`${idx}-${seg.text}`}
            style={{
              backgroundColor: highlightBg,
              color: theme.colors.foreground,
              fontWeight: "700",
            }}
          >
            {seg.text}
          </Text>
        ) : (
          <Text key={`${idx}-${seg.text}`}>{seg.text}</Text>
        ),
      )}
    </Text>
  );
}

export function SyntaxHelpBar({
  theme,
  onInsertSnippet,
}: {
  theme: PluginTheme;
  onInsertSnippet: (snippet: string) => void;
}) {
  const fontSm = theme.fontSize?.sm ?? 12;
  const fontCode = theme.fontSize?.code ?? 12;

  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 6,
        paddingVertical: 8,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm, fontWeight: "600" }}>
        支持语法:
      </Text>
      {SYNTAX_CHIPS.map((chip) => (
        <Pressable
          key={chip.label}
          accessibilityRole="button"
          accessibilityLabel={`插入语法 ${chip.insert}`}
          hitSlop={COMPACT_HIT_SLOP}
          onPress={() => onInsertSnippet(chip.insert)}
          style={{
            paddingVertical: 3,
            paddingHorizontal: 7,
            borderRadius: 5,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.border,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: fontCode }}>{chip.label}</Text>
        </Pressable>
      ))}
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
        支持全角 ： 与中英混输自动拆词（如 paseo搜索）
      </Text>
    </View>
  );
}

function FacetSectionHeader({
  title,
  syntaxKey,
  theme,
  collapsible,
  collapsed,
  onToggleCollapse,
}: {
  title: string;
  syntaxKey: string;
  theme: PluginTheme;
  collapsible?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}) {
  const fontSm = theme.fontSize?.sm ?? 12;
  const content = (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        marginBottom: collapsed ? 0 : 6,
      }}
    >
      <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
        {collapsible ? `${collapsed ? "▸ " : "▾ "}${title}` : title}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(11, fontSm - 1) }}>
        {syntaxKey}
      </Text>
    </View>
  );

  if (collapsible && onToggleCollapse) {
    return (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${collapsed ? "展开" : "收起"}${title}`}
        hitSlop={COMPACT_HIT_SLOP}
        onPress={onToggleCollapse}
      >
        {content}
      </Pressable>
    );
  }
  return content;
}

function FacetCheckRow({
  label,
  count,
  selected,
  theme,
  compact,
  dotColor,
  onPress,
}: {
  label: string;
  count: number;
  selected: boolean;
  theme: PluginTheme;
  compact: boolean;
  dotColor?: string;
  onPress: () => void;
}) {
  const fontSm = theme.fontSize?.sm ?? 12;
  const fontXs = Math.max(10, fontSm - 2);
  const fontBase = theme.fontSize?.base ?? 13;
  const activeBg = withAlpha(theme.colors.statusSuccess, 0.16);
  const activeBorder = withAlpha(theme.colors.statusSuccess, 0.45);
  const solidSuccess = resolveSolidBadgeColors(theme, "success");

  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityState={{ checked: selected }}
      accessibilityLabel={`${label} (${count})`}
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        minHeight: compact ? 44 : 30,
        paddingVertical: compact ? 8 : 5,
        paddingHorizontal: 8,
        borderRadius: 6,
        backgroundColor: selected ? activeBg : "transparent",
        borderWidth: 1,
        borderColor: selected ? activeBorder : "transparent",
        gap: 8,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
        <View
          style={{
            width: 15,
            height: 15,
            borderRadius: 4,
            borderWidth: 1,
            borderColor: selected ? solidSuccess.backgroundColor : theme.colors.border,
            backgroundColor: selected ? solidSuccess.backgroundColor : theme.colors.surface2,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {selected ? (
            <Text style={{ color: solidSuccess.color, fontSize: fontXs, fontWeight: "700" }}>
              ✓
            </Text>
          ) : null}
        </View>
        {dotColor ? (
          <View
            style={{
              width: 7,
              height: 7,
              borderRadius: 4,
              backgroundColor: dotColor,
            }}
          />
        ) : null}
        <Text
          numberOfLines={1}
          style={{
            color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
            fontSize: compact ? fontBase : fontSm,
            fontWeight: selected ? "600" : "400",
            flex: 1,
          }}
        >
          {label}
        </Text>
      </View>
      <Text
        style={{
          color: selected ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
          fontSize: fontSm,
          fontWeight: selected ? "700" : "500",
        }}
      >
        {formatCountWithCommas(count)}
      </Text>
    </Pressable>
  );
}

const STATUS_DOT_TONE: Record<StatusBucket, "success" | "warning" | "danger" | "muted"> = {
  running: "success",
  attention: "warning",
  error: "danger",
  idle: "muted",
};

export function FacetPanelContent({
  facets,
  filters,
  theme,
  compact,
  onToggleFacet,
}: {
  facets: SearchFacets;
  filters: SearchFilterState;
  theme: PluginTheme;
  compact: boolean;
  onToggleFacet: (dimension: FacetDimension, value: string | null) => void;
}) {
  const [projectSearch, setProjectSearch] = useState("");
  const [showAllProjects, setShowAllProjects] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [showAllModels, setShowAllModels] = useState(false);
  const [branchExpanded, setBranchExpanded] = useState(filters.branches.length > 0);
  const [branchSearch, setBranchSearch] = useState("");
  const [showAllBranches, setShowAllBranches] = useState(false);

  const fontSm = theme.fontSize?.sm ?? 12;
  const solidSuccess = useMemo(() => resolveSolidBadgeColors(theme, "success"), [theme]);

  const selectedProjectsLower = useMemo(
    () => new Set(filters.projects.map((p) => p.toLowerCase())),
    [filters.projects],
  );
  const selectedStatusesLower = useMemo(
    () => new Set(filters.statuses.map((s) => s.toLowerCase())),
    [filters.statuses],
  );
  const selectedProvidersLower = useMemo(
    () => new Set(filters.providers.map((p) => p.toLowerCase())),
    [filters.providers],
  );
  const selectedModelsLower = useMemo(
    () => new Set(filters.models.map((m) => m.toLowerCase())),
    [filters.models],
  );
  const selectedBranchesLower = useMemo(
    () => new Set(filters.branches.map((b) => b.toLowerCase())),
    [filters.branches],
  );

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    return q
      ? facets.projects.filter((b) => b.label.toLowerCase().includes(q))
      : facets.projects;
  }, [facets.projects, projectSearch]);

  const visibleProjects =
    showAllProjects || projectSearch.trim() ? filteredProjects : filteredProjects.slice(0, 5);
  const hiddenProjectsCount = Math.max(0, filteredProjects.length - visibleProjects.length);

  const filteredModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase();
    return q ? facets.models.filter((b) => b.label.toLowerCase().includes(q)) : facets.models;
  }, [facets.models, modelSearch]);

  const visibleModels =
    showAllModels || modelSearch.trim() ? filteredModels : filteredModels.slice(0, 5);
  const hiddenModelsCount = Math.max(0, filteredModels.length - visibleModels.length);

  const filteredBranches = useMemo(() => {
    const q = branchSearch.trim().toLowerCase();
    return q ? facets.branches.filter((b) => b.label.toLowerCase().includes(q)) : facets.branches;
  }, [facets.branches, branchSearch]);

  const visibleBranches =
    showAllBranches || branchSearch.trim() ? filteredBranches : filteredBranches.slice(0, 6);
  const hiddenBranchesCount = Math.max(0, filteredBranches.length - visibleBranches.length);

  const inlineFilterStyle = {
    backgroundColor: theme.colors.surface2,
    borderColor: theme.colors.border,
    borderWidth: 1,
    borderRadius: 6,
    paddingVertical: compact ? 8 : 5,
    paddingHorizontal: 8,
    color: theme.colors.foreground,
    fontSize: fontSm,
    marginBottom: 6,
  };

  return (
    <View style={{ gap: 16 }}>
      {/* 1. 实体类型 */}
      <View style={{ gap: 3 }}>
        <FacetSectionHeader title="实体类型" syntaxKey="type:" theme={theme} />
        {facets.types.map((bucket) => (
          <FacetCheckRow
            key={bucket.value}
            label={bucket.label}
            count={bucket.count}
            selected={filters.types.includes(bucket.value as "agent" | "workspace")}
            theme={theme}
            compact={compact}
            onPress={() => onToggleFacet("types", bucket.value)}
          />
        ))}
      </View>

      {/* 2. 生命周期 */}
      <View style={{ gap: 3 }}>
        <FacetSectionHeader title="生命周期" syntaxKey="state:" theme={theme} />
        {facets.states.map((bucket) => (
          <FacetCheckRow
            key={bucket.value}
            label={bucket.label}
            count={bucket.count}
            selected={filters.states.includes(bucket.value as "active" | "background" | "archived")}
            theme={theme}
            compact={compact}
            onPress={() => onToggleFacet("states", bucket.value)}
          />
        ))}
      </View>

      {/* 3. 活跃时间 */}
      <View style={{ gap: 6 }}>
        <FacetSectionHeader title="活跃时间" syntaxKey="updated:" theme={theme} />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {facets.updated.map((bucket) => {
            const active = filters.updated === (bucket.value as UpdatedRange);
            return (
              <Pressable
                key={bucket.value}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                accessibilityLabel={`时间范围 ${bucket.label} (${bucket.count})`}
                hitSlop={COMPACT_HIT_SLOP}
                onPress={() => onToggleFacet("updated", bucket.value)}
                style={{
                  paddingVertical: compact ? 8 : 5,
                  paddingHorizontal: 9,
                  borderRadius: 999,
                  backgroundColor: active ? solidSuccess.backgroundColor : theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: active ? solidSuccess.backgroundColor : theme.colors.border,
                }}
              >
                <Text
                  style={{
                    color: active ? solidSuccess.color : theme.colors.foreground,
                    fontSize: fontSm,
                    fontWeight: active ? "700" : "500",
                  }}
                >
                  {bucket.label} ({formatCountWithCommas(bucket.count)})
                </Text>
              </Pressable>
            );
          })}
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: filters.updated === null }}
            accessibilityLabel={`全部时间 (${facets.updatedAllCount})`}
            hitSlop={COMPACT_HIT_SLOP}
            onPress={() => onToggleFacet("updated", null)}
            style={{
              paddingVertical: compact ? 8 : 5,
              paddingHorizontal: 9,
              borderRadius: 999,
              backgroundColor: filters.updated === null ? theme.colors.surface1 : theme.colors.surface2,
              borderWidth: 1,
              borderColor: filters.updated === null ? theme.colors.accent : theme.colors.border,
            }}
          >
            <Text
              style={{
                color: filters.updated === null ? theme.colors.foreground : theme.colors.foregroundMuted,
                fontSize: fontSm,
                fontWeight: filters.updated === null ? "600" : "400",
              }}
            >
              全部 ({formatCountWithCommas(facets.updatedAllCount)})
            </Text>
          </Pressable>
        </View>
      </View>

      {/* 4. 所属项目 */}
      <View style={{ gap: 3 }}>
        <FacetSectionHeader title="所属项目" syntaxKey="project:" theme={theme} />
        {facets.projects.length > 5 || projectSearch.length > 0 ? (
          <TextInput
            value={projectSearch}
            onChangeText={setProjectSearch}
            placeholder="筛选项目名..."
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="筛选项目名"
            style={inlineFilterStyle}
          />
        ) : null}
        {visibleProjects.length === 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm, paddingHorizontal: 4 }}>
            暂无匹配项目
          </Text>
        ) : (
          visibleProjects.map((bucket) => (
            <FacetCheckRow
              key={bucket.value}
              label={bucket.label}
              count={bucket.count}
              selected={selectedProjectsLower.has(bucket.value.toLowerCase())}
              theme={theme}
              compact={compact}
              onPress={() => onToggleFacet("projects", bucket.value)}
            />
          ))
        )}
        {hiddenProjectsCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            hitSlop={COMPACT_HIT_SLOP}
            onPress={() => setShowAllProjects(true)}
            style={{ paddingVertical: 4, paddingHorizontal: 6 }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: fontSm }}>
              + 展开其余 {hiddenProjectsCount} 个项目 ({filteredProjects.length}) ▾
            </Text>
          </Pressable>
        ) : showAllProjects && filteredProjects.length > 5 ? (
          <Pressable
            accessibilityRole="button"
            hitSlop={COMPACT_HIT_SLOP}
            onPress={() => setShowAllProjects(false)}
            style={{ paddingVertical: 4, paddingHorizontal: 6 }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>收起项目列表 ▴</Text>
          </Pressable>
        ) : null}
      </View>

      {/* 5. 运行状态 */}
      <View style={{ gap: 3 }}>
        <FacetSectionHeader title="运行状态" syntaxKey="status:" theme={theme} />
        {facets.statuses.map((bucket) => {
          const tone = STATUS_DOT_TONE[bucket.value as StatusBucket] ?? "muted";
          return (
            <FacetCheckRow
              key={bucket.value}
              label={bucket.label}
              count={bucket.count}
              selected={selectedStatusesLower.has(bucket.value.toLowerCase())}
              theme={theme}
              compact={compact}
              dotColor={toneColor(theme, tone)}
              onPress={() => onToggleFacet("statuses", bucket.value)}
            />
          );
        })}
      </View>

      {/* 6. Provider / 模型 (仅 Agent) */}
      <View style={{ gap: 6 }}>
        <FacetSectionHeader title="Provider / 模型 (仅 Agent)" syntaxKey="provider: / model:" theme={theme} />
        {facets.providers.length > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {facets.providers.map((bucket) => {
              const active = selectedProvidersLower.has(bucket.value.toLowerCase());
              return (
                <Pressable
                  key={bucket.value}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={`Provider ${bucket.label} (${bucket.count})`}
                  hitSlop={COMPACT_HIT_SLOP}
                  onPress={() => onToggleFacet("providers", bucket.value)}
                  style={{
                    paddingVertical: compact ? 6 : 4,
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    backgroundColor: active
                      ? withAlpha(theme.colors.accent, 0.2)
                      : theme.colors.surface2,
                    borderWidth: 1,
                    borderColor: active ? theme.colors.accent : theme.colors.border,
                  }}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: fontSm,
                      fontWeight: active ? "600" : "400",
                    }}
                  >
                    {bucket.label} ({bucket.count})
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {facets.models.length > 5 || modelSearch.length > 0 ? (
          <TextInput
            value={modelSearch}
            onChangeText={setModelSearch}
            placeholder="筛选模型..."
            placeholderTextColor={theme.colors.foregroundMuted}
            accessibilityLabel="筛选模型"
            style={inlineFilterStyle}
          />
        ) : null}
        {visibleModels.length === 0 && (facets.models.length > 0 || modelSearch.length > 0) ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm, paddingHorizontal: 4 }}>
            暂无匹配模型
          </Text>
        ) : (
          visibleModels.map((bucket) => (
            <FacetCheckRow
              key={bucket.value}
              label={bucket.label}
              count={bucket.count}
              selected={selectedModelsLower.has(bucket.value.toLowerCase())}
              theme={theme}
              compact={compact}
              onPress={() => onToggleFacet("models", bucket.value)}
            />
          ))
        )}
        {hiddenModelsCount > 0 ? (
          <Pressable
            accessibilityRole="button"
            hitSlop={COMPACT_HIT_SLOP}
            onPress={() => setShowAllModels(true)}
            style={{ paddingVertical: 4, paddingHorizontal: 6 }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: fontSm }}>
              + 展开其余 {hiddenModelsCount} 个模型 ▾
            </Text>
          </Pressable>
        ) : null}
      </View>

      {/* 7. Git 分支 */}
      <View style={{ gap: 4 }}>
        <FacetSectionHeader
          title={`Git 分支 (${facets.branches.length} 个可筛选)`}
          syntaxKey="branch:"
          theme={theme}
          collapsible
          collapsed={!branchExpanded}
          onToggleCollapse={() => setBranchExpanded((v) => !v)}
        />
        {branchExpanded ? (
          <View style={{ gap: 3 }}>
            {facets.branches.length > 5 || branchSearch.length > 0 ? (
              <TextInput
                value={branchSearch}
                onChangeText={setBranchSearch}
                placeholder="筛选分支..."
                placeholderTextColor={theme.colors.foregroundMuted}
                accessibilityLabel="筛选分支"
                style={inlineFilterStyle}
              />
            ) : null}
            {visibleBranches.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm, paddingHorizontal: 4 }}>
                暂无可筛选分支
              </Text>
            ) : (
              visibleBranches.map((bucket: FacetBucket) => (
                <FacetCheckRow
                  key={bucket.value}
                  label={bucket.label}
                  count={bucket.count}
                  selected={selectedBranchesLower.has(bucket.value.toLowerCase())}
                  theme={theme}
                  compact={compact}
                  onPress={() => onToggleFacet("branches", bucket.value)}
                />
              ))
            )}
            {hiddenBranchesCount > 0 ? (
              <Pressable
                accessibilityRole="button"
                hitSlop={COMPACT_HIT_SLOP}
                onPress={() => setShowAllBranches(true)}
                style={{ paddingVertical: 4, paddingHorizontal: 6 }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: fontSm }}>
                  + 展开其余 {hiddenBranchesCount} 个分支 ▾
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

export function SearchResultRow({
  item,
  keywords,
  theme,
  compact,
  nowMs,
  onPress,
}: {
  item: SearchResultItem;
  keywords: readonly string[];
  theme: PluginTheme;
  compact: boolean;
  nowMs: number;
  onPress: (item: SearchResultItem) => void;
}) {
  const fontSm = theme.fontSize?.sm ?? 12;
  const fontSub = Math.max(11, fontSm - 1);
  const fontBase = theme.fontSize?.base ?? 14;
  const status = formatStatusBadge(item);
  const statusClr = toneColor(theme, status.tone);
  const navTarget = resolveNavigationTarget(item);
  const providerModel = formatProviderModel(item);
  const relTime = formatRelativeTime(item.updatedAt ?? item.archivedAt ?? item.createdAt, nowMs);

  const isAgent = item.entityType === "agent";
  const badgeTint = isAgent ? theme.colors.statusSuccess : theme.colors.accent;
  const compactWorkspaceHint =
    item.lifecycle === "archived" && item.latestAgentId ? "直达最近会话 →" : "直达工作区 →";

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${isAgent ? "Agent" : "Workspace"} ${item.title}，${lifecycleLabel(item.lifecycle)}，${status.label}`}
      onPress={() => onPress(item)}
      style={({ pressed }) => ({
        paddingVertical: compact ? 10 : 11,
        paddingHorizontal: compact ? 11 : 14,
        backgroundColor: pressed
          ? theme.colors.surface2
          : compact
            ? theme.colors.surface1
            : "transparent",
        borderRadius: compact ? 10 : 0,
        borderWidth: compact ? 1 : 0,
        borderBottomWidth: 1,
        borderColor: theme.colors.border,
        gap: 6,
      })}
    >
      {/* Top Row: Icon + Highlighted Title + Badges/Time */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 9, flex: 1, minWidth: 0 }}>
          <View
            style={{
              width: 22,
              height: 22,
              borderRadius: 5,
              backgroundColor: withAlpha(badgeTint, 0.16),
              borderWidth: 1,
              borderColor: withAlpha(badgeTint, 0.35),
              alignItems: "center",
              justifyContent: "center",
              marginTop: 1,
            }}
          >
            <Text style={{ color: badgeTint, fontSize: fontSub, fontWeight: "700" }}>
              {isAgent ? "A" : "W"}
            </Text>
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <HighlightedText
              text={item.title}
              keywords={keywords}
              theme={theme}
              numberOfLines={compact ? 2 : 1}
              style={{
                color: theme.colors.foreground,
                fontSize: fontBase,
                fontWeight: "600",
                lineHeight: 20,
              }}
            />
          </View>
        </View>

        {!compact ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View
              style={{
                paddingVertical: 2,
                paddingHorizontal: 7,
                borderRadius: 999,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSub }}>
                {lifecycleLabel(item.lifecycle)}
              </Text>
            </View>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingVertical: 2,
                paddingHorizontal: 8,
                borderRadius: 999,
                backgroundColor: withAlpha(statusClr, 0.14),
                borderWidth: 1,
                borderColor: withAlpha(statusClr, 0.35),
              }}
            >
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: statusClr }} />
              <Text style={{ color: statusClr, fontSize: fontSub, fontWeight: "600" }}>
                {status.label}
              </Text>
            </View>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: fontSm,
                minWidth: 64,
                textAlign: "right",
              }}
            >
              {relTime}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>→</Text>
          </View>
        ) : null}
      </View>

      {/* Metadata Row: condensed 1-line layout on compact, full context pills on desktop */}
      {compact ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 5,
            paddingLeft: 31,
            minWidth: 0,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: 5,
              flex: 1,
              minWidth: 0,
            }}
          >
            <View
              style={{
                paddingVertical: 2,
                paddingHorizontal: 6,
                borderRadius: 5,
                backgroundColor: theme.colors.surface2,
                maxWidth: "100%",
                flexShrink: 1,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSub }} numberOfLines={1}>
                {lifecycleLabel(item.lifecycle)}
              </Text>
            </View>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingVertical: 2,
                paddingHorizontal: 6,
                borderRadius: 5,
                backgroundColor: withAlpha(statusClr, 0.14),
                maxWidth: "100%",
                flexShrink: 1,
              }}
            >
              <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: statusClr }} />
              <Text style={{ color: statusClr, fontSize: fontSub, fontWeight: "600" }} numberOfLines={1}>
                {status.label}
              </Text>
            </View>
            {item.projectName ? (
              <View
                style={{
                  paddingVertical: 2,
                  paddingHorizontal: 6,
                  borderRadius: 5,
                  backgroundColor: theme.colors.surface2,
                  maxWidth: "100%",
                  flexShrink: 1,
                }}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSub }} numberOfLines={1}>
                  {item.projectName}
                </Text>
              </View>
            ) : null}
            {isAgent && (item.model || item.provider) ? (
              <View
                style={{
                  paddingVertical: 2,
                  paddingHorizontal: 6,
                  borderRadius: 5,
                  backgroundColor: theme.colors.surface2,
                  maxWidth: "100%",
                  flexShrink: 1,
                }}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSub }} numberOfLines={1}>
                  {item.model ?? item.provider}
                </Text>
              </View>
            ) : null}
            {!isAgent ? (
              <Text
                numberOfLines={1}
                style={{
                  color: theme.colors.statusSuccess,
                  fontSize: fontSub,
                  fontWeight: "600",
                  maxWidth: "100%",
                  flexShrink: 1,
                }}
              >
                {compactWorkspaceHint}
              </Text>
            ) : null}
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSub }}>{relTime}</Text>
        </View>
      ) : (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 6,
            paddingLeft: 31,
            minWidth: 0,
          }}
        >
          {item.projectName ? (
            <View
              style={{
                paddingVertical: 2,
                paddingHorizontal: 7,
                borderRadius: 5,
                backgroundColor: theme.colors.surface2,
                maxWidth: "100%",
                flexShrink: 1,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }} numberOfLines={1}>
                项目: {item.projectName}
              </Text>
            </View>
          ) : null}

          {isAgent && item.workspaceName ? (
            <View
              style={{
                paddingVertical: 2,
                paddingHorizontal: 7,
                borderRadius: 5,
                backgroundColor: theme.colors.surface2,
                maxWidth: "100%",
                flexShrink: 1,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }} numberOfLines={1}>
                {item.workspaceName}
              </Text>
            </View>
          ) : null}

          {item.branch ? (
            <View
              style={{
                paddingVertical: 2,
                paddingHorizontal: 7,
                borderRadius: 5,
                backgroundColor: theme.colors.surface2,
                maxWidth: "100%",
                flexShrink: 1,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }} numberOfLines={1}>
                ⎇ {item.branch}
              </Text>
            </View>
          ) : null}

          {isAgent && providerModel ? (
            <View
              style={{
                paddingVertical: 2,
                paddingHorizontal: 7,
                borderRadius: 5,
                backgroundColor: theme.colors.surface2,
                maxWidth: "100%",
                flexShrink: 1,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }} numberOfLines={1}>
                {providerModel}
              </Text>
            </View>
          ) : null}

          {!isAgent ? (
            <Text
              numberOfLines={1}
              style={{
                color: theme.colors.statusSuccess,
                fontSize: fontSm,
                fontWeight: "500",
                maxWidth: "100%",
                flexShrink: 1,
              }}
            >
              {navTarget.hint} →
            </Text>
          ) : null}
        </View>
      )}
    </Pressable>
  );
}

export function SkeletonList({ theme, compact }: { theme: PluginTheme; compact: boolean }) {
  return (
    <View style={{ gap: 10, padding: compact ? 12 : 14 }}>
      {[0, 1, 2, 3, 4].map((idx) => (
        <View
          key={idx}
          style={{
            padding: 12,
            borderRadius: 8,
            backgroundColor: theme.colors.surface1,
            borderWidth: 1,
            borderColor: theme.colors.border,
            gap: 8,
          }}
        >
          <View
            style={{
              height: 14,
              width: idx % 2 === 0 ? "62%" : "48%",
              borderRadius: 4,
              backgroundColor: theme.colors.surface2,
            }}
          />
          <View
            style={{
              height: 11,
              width: "38%",
              borderRadius: 4,
              backgroundColor: theme.colors.surface2,
            }}
          />
        </View>
      ))}
    </View>
  );
}

export function SaveViewOverlay({
  open,
  querySnapshot,
  theme,
  compact,
  saving,
  error,
  onClose,
  onSubmit,
}: {
  open: boolean;
  querySnapshot: string;
  theme: PluginTheme;
  compact: boolean;
  saving: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (name: string) => void;
}) {
  const [name, setName] = useState("");
  const solidSuccess = useMemo(() => resolveSolidBadgeColors(theme, "success"), [theme]);

  useEffect(() => {
    if (!open) {
      setName("");
    }
  }, [open]);

  if (!open) return null;

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const fontLg = theme.fontSize?.lg ?? 16;
  const minBtnHeight = compact ? 44 : 38;
  const useHostModal = typeof Modal === "function" && typeof Modal.Content === "function";

  const body = (
    <View style={{ gap: 12 }}>
      <View style={{ gap: 6 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>视图名称</Text>
        <TextInput
          value={name}
          onChangeText={setName}
          maxLength={60}
          placeholder="例如：Folio 近 7 天搜索归档"
          placeholderTextColor={theme.colors.foregroundMuted}
          accessibilityLabel="视图名称"
          style={{
            backgroundColor: theme.colors.surface0,
            borderWidth: 1,
            borderColor: theme.colors.accent,
            borderRadius: 8,
            paddingVertical: 10,
            paddingHorizontal: 12,
            color: theme.colors.foreground,
            fontSize: fontBase,
          }}
        />
      </View>

      <View style={{ gap: 6 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
          当前条件快照（将随视图保存）
        </Text>
        <View
          style={{
            backgroundColor: theme.colors.surface0,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            paddingVertical: 8,
            paddingHorizontal: 10,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
            {querySnapshot.trim() || "全部记录（无额外筛选条件）"}
          </Text>
        </View>
      </View>

      {error ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>{error}</Text>
      ) : null}

      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
        <Pressable
          accessibilityRole="button"
          onPress={onClose}
          style={{
            minHeight: minBtnHeight,
            paddingVertical: 8,
            paddingHorizontal: 14,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
            取消
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={saving || !name.trim()}
          onPress={() => {
            const trimmed = name.trim();
            if (!trimmed) return;
            onSubmit(trimmed);
          }}
          style={{
            minHeight: minBtnHeight,
            paddingVertical: 8,
            paddingHorizontal: 16,
            borderRadius: 8,
            backgroundColor:
              saving || !name.trim()
                ? withAlpha(solidSuccess.backgroundColor, 0.45)
                : solidSuccess.backgroundColor,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: solidSuccess.color, fontSize: fontBase, fontWeight: "700" }}>
            {saving ? "保存中..." : "保存视图"}
          </Text>
        </Pressable>
      </View>
    </View>
  );

  if (useHostModal) {
    return (
      <Modal
        title="保存当前筛选视图"
        icon={<Icon name="Bookmark" size={16} color={theme.colors.accent} />}
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onClose();
        }}
      >
        <Modal.Content scrollable contentContainerStyle={{ padding: 18, gap: 12 }}>
          {body}
        </Modal.Content>
      </Modal>
    );
  }

  return (
    <View
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 60,
        justifyContent: "center",
        alignItems: "center",
        padding: 16,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="点击遮罩关闭保存视图弹窗"
        onPress={onClose}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: withAlpha(theme.colors.surface0, 0.82),
        }}
      />
      <View
        style={{
          width: "100%",
          maxWidth: 440,
          maxHeight: "88%",
          backgroundColor: theme.colors.surface1,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
          padding: 18,
          gap: 12,
          zIndex: 1,
          minHeight: 0,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ color: theme.colors.foreground, fontSize: fontLg, fontWeight: "700" }}>
            保存当前筛选视图
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭保存视图弹窗"
            hitSlop={COMPACT_HIT_SLOP}
            onPress={onClose}
            style={{
              minWidth: compact ? 44 : 32,
              minHeight: compact ? 44 : 32,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontLg }}>✕</Text>
          </Pressable>
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" style={{ flexShrink: 1, minHeight: 0 }}>
          {body}
        </ScrollView>
      </View>
    </View>
  );
}

export function ManageViewsOverlay({
  open,
  views,
  theme,
  compact,
  busy,
  error,
  onClose,
  onRename,
  onDelete,
}: {
  open: boolean;
  views: readonly SavedView[];
  theme: PluginTheme;
  compact: boolean;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onRename: (view: SavedView, nextName: string) => Promise<boolean>;
  onDelete: (viewId: string) => void;
}) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const editingIdRef = useRef<string | null>(null);
  editingIdRef.current = editingId;

  const solidSuccess = useMemo(() => resolveSolidBadgeColors(theme, "success"), [theme]);
  const solidDanger = useMemo(() => resolveSolidBadgeColors(theme, "danger"), [theme]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      setEditingId(null);
      setDraftName("");
      setConfirmDeleteId(null);
    }
  }, [open]);

  if (!open) return null;

  const fontSm = theme.fontSize?.sm ?? 12;
  const fontBase = theme.fontSize?.base ?? 14;
  const fontLg = theme.fontSize?.lg ?? 16;
  const minBtnHeight = compact ? 44 : 34;
  const useHostModal = typeof Modal === "function" && typeof Modal.Content === "function";

  const body = (
    <View style={{ flex: 1, minHeight: 0, gap: 12 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
        内置预设视图为只读，自定义视图将自动持久化保存，支持重命名与二次确认删除。
      </Text>

      {error ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm }}>{error}</Text>
      ) : null}

      <ScrollView
        keyboardShouldPersistTaps="handled"
        style={{ flexShrink: 1, minHeight: 0, maxHeight: 340 }}
      >
        <View style={{ gap: 8 }}>
          {views.length === 0 ? (
            <View
              style={{
                padding: 16,
                borderRadius: 8,
                backgroundColor: theme.colors.surface0,
                borderWidth: 1,
                borderColor: theme.colors.border,
                alignItems: "center",
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                尚未保存自定义视图，点击顶部「+ 保存当前视图」即可创建。
              </Text>
            </View>
          ) : (
            views.map((view) => {
              const isEditing = editingId === view.id;
              const isConfirming = confirmDeleteId === view.id;
              return (
                <View
                  key={view.id}
                  style={{
                    padding: 10,
                    borderRadius: 8,
                    backgroundColor: theme.colors.surface0,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    gap: 6,
                  }}
                >
                  {isEditing ? (
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <TextInput
                        value={draftName}
                        onChangeText={setDraftName}
                        maxLength={60}
                        accessibilityLabel={`重命名视图 ${view.name}`}
                        style={{
                          flex: 1,
                          minHeight: minBtnHeight,
                          backgroundColor: theme.colors.surface1,
                          borderWidth: 1,
                          borderColor: theme.colors.accent,
                          borderRadius: 6,
                          paddingVertical: 6,
                          paddingHorizontal: 8,
                          color: theme.colors.foreground,
                          fontSize: fontBase,
                        }}
                      />
                      <Pressable
                        accessibilityRole="button"
                        hitSlop={COMPACT_HIT_SLOP}
                        disabled={busy || !draftName.trim()}
                        onPress={() => {
                          const next = draftName.trim();
                          if (!next) return;
                          const targetId = view.id;
                          void onRename(view, next).then((ok) => {
                            if (ok && mountedRef.current && editingIdRef.current === targetId) {
                              setEditingId(null);
                            }
                          });
                        }}
                        style={{
                          minHeight: minBtnHeight,
                          paddingVertical: 6,
                          paddingHorizontal: 12,
                          borderRadius: 6,
                          backgroundColor: solidSuccess.backgroundColor,
                          justifyContent: "center",
                        }}
                      >
                        <Text style={{ color: solidSuccess.color, fontSize: fontSm, fontWeight: "600" }}>
                          确定
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        hitSlop={COMPACT_HIT_SLOP}
                        onPress={() => setEditingId(null)}
                        style={{
                          minHeight: minBtnHeight,
                          paddingVertical: 6,
                          paddingHorizontal: 12,
                          borderRadius: 6,
                          backgroundColor: theme.colors.surface2,
                          justifyContent: "center",
                        }}
                      >
                        <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>取消</Text>
                      </Pressable>
                    </View>
                  ) : (
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <Text
                          numberOfLines={1}
                          style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}
                        >
                          <Text style={{ color: theme.colors.statusWarning }}>★ </Text>
                          {view.name}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}
                        >
                          {view.query || "全部记录"}
                        </Text>
                      </View>

                      {isConfirming ? (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`确认删除视图 ${view.name}`}
                            hitSlop={COMPACT_HIT_SLOP}
                            disabled={busy}
                            onPress={() => {
                              onDelete(view.id);
                              setConfirmDeleteId(null);
                            }}
                            style={{
                              minHeight: minBtnHeight,
                              paddingVertical: 6,
                              paddingHorizontal: 12,
                              borderRadius: 6,
                              backgroundColor: solidDanger.backgroundColor,
                              justifyContent: "center",
                            }}
                          >
                            <Text
                              style={{
                                color: solidDanger.color,
                                fontSize: fontSm,
                                fontWeight: "700",
                              }}
                            >
                              确认删除
                            </Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            hitSlop={COMPACT_HIT_SLOP}
                            onPress={() => setConfirmDeleteId(null)}
                            style={{
                              minHeight: minBtnHeight,
                              paddingVertical: 6,
                              paddingHorizontal: 10,
                              borderRadius: 6,
                              backgroundColor: theme.colors.surface2,
                              justifyContent: "center",
                            }}
                          >
                            <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>取消</Text>
                          </Pressable>
                        </View>
                      ) : (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`重命名 ${view.name}`}
                            hitSlop={COMPACT_HIT_SLOP}
                            onPress={() => {
                              setConfirmDeleteId(null);
                              setEditingId(view.id);
                              setDraftName(view.name);
                            }}
                            style={{
                              minHeight: minBtnHeight,
                              paddingHorizontal: 8,
                              justifyContent: "center",
                            }}
                          >
                            <Text style={{ color: theme.colors.accent, fontSize: fontSm, fontWeight: "600" }}>
                              重命名
                            </Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`删除 ${view.name}`}
                            hitSlop={COMPACT_HIT_SLOP}
                            onPress={() => {
                              setEditingId(null);
                              setConfirmDeleteId(view.id);
                            }}
                            style={{
                              minHeight: minBtnHeight,
                              paddingHorizontal: 8,
                              justifyContent: "center",
                            }}
                          >
                            <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm, fontWeight: "600" }}>
                              删除
                            </Text>
                          </Pressable>
                        </View>
                      )}
                    </View>
                  )}
                </View>
              );
            })
          )}
        </View>
      </ScrollView>

      <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
        <Pressable
          accessibilityRole="button"
          onPress={onClose}
          style={{
            minHeight: compact ? 44 : 38,
            paddingVertical: 8,
            paddingHorizontal: 16,
            borderRadius: 8,
            backgroundColor: theme.colors.surface2,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "600" }}>
            完成
          </Text>
        </Pressable>
      </View>
    </View>
  );

  if (useHostModal) {
    return (
      <Modal
        title="管理常用筛选视图"
        icon={<Icon name="Bookmark" size={16} color={theme.colors.accent} />}
        open={open}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onClose();
        }}
      >
        <Modal.Content scrollable={false} style={{ padding: 18 }}>
          {body}
        </Modal.Content>
      </Modal>
    );
  }

  return (
    <View
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        zIndex: 60,
        justifyContent: "center",
        alignItems: "center",
        padding: 16,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="点击遮罩关闭管理视图弹窗"
        onPress={onClose}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: withAlpha(theme.colors.surface0, 0.82),
        }}
      />
      <View
        style={{
          width: "100%",
          maxWidth: 480,
          maxHeight: "82%",
          backgroundColor: theme.colors.surface1,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
          padding: 18,
          gap: 12,
          zIndex: 1,
          minHeight: 0,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon name="Bookmark" size={16} color={theme.colors.accent} />
            <Text style={{ color: theme.colors.foreground, fontSize: fontLg, fontWeight: "700" }}>
              管理常用筛选视图
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭管理视图弹窗"
            hitSlop={COMPACT_HIT_SLOP}
            onPress={onClose}
            style={{
              minWidth: compact ? 44 : 32,
              minHeight: compact ? 44 : 32,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontLg }}>✕</Text>
          </Pressable>
        </View>
        {body}
      </View>
    </View>
  );
}
