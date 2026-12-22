import {
  type PluginScreenProps,
  type PluginSidebarItemProps,
  useRpc,
} from "@getpaseo/plugin/client";
import {
  Icon,
  ScrollView,
  Shortcut,
  SidebarRow,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  ACTION_OPEN_WORKBENCH_ID,
  BUILTIN_PRESET_VIEWS,
  DEFAULT_PAGE_SIZE,
  WORKBENCH_SCREEN_ID,
  searchQueryRpc,
  searchRefreshRpc,
  searchViewsDeleteRpc,
  searchViewsListRpc,
  searchViewsSaveRpc,
  type SavedView,
  type SearchResultItem,
  type SortOrder,
} from "../shared/contract.js";
import { shouldShowArchivedWorkspaceNotice } from "../shared/filter.js";
import {
  buildActiveFilterPills,
  countActiveFilterDimensions,
  hasAnyActiveFilter,
  parseSearchQuery,
  removeFilterPill,
  serializeSearchQuery,
  toggleFacetValue,
  type ActiveFilterPill,
  type FacetDimension,
} from "../shared/query.js";
import {
  FacetPanelContent,
  ManageViewsOverlay,
  SaveViewOverlay,
  SearchResultRow,
  SkeletonList,
  SyntaxHelpBar,
} from "./components.js";
import {
  formatCompactNumber,
  formatCountWithCommas,
  formatErrorMessage,
  formatRelativeTime,
  resolveNavigationTarget,
  resolveSolidBadgeColors,
  sortOrderLabel,
  withAlpha,
} from "./format.js";
import {
  getCachedHostSessionState,
  setCachedHostSessionState,
  type CachedWorkbenchSessionState,
} from "./session-cache.js";

const COMPACT_HIT_SLOP = { top: 8, bottom: 8, left: 6, right: 6 };
const SORT_OPTIONS: readonly SortOrder[] = ["updated_desc", "created_desc", "title_asc"];

function encodeParamKey(params: Record<string, string>): string {
  const qPart = typeof params.q === "string" ? `1:${params.q}` : "0:";
  const vPart = typeof params.view === "string" ? `1:${params.view}` : "0:";
  return `${qPart}\u0000${vPart}`;
}

function resolveInitialState(
  hostId: string,
  params: Record<string, string>,
): CachedWorkbenchSessionState {
  if (typeof params.q === "string") {
    return { rawQuery: params.q, sort: "updated_desc", activeViewId: null };
  }
  if (typeof params.view === "string" && params.view.trim()) {
    const preset = BUILTIN_PRESET_VIEWS.find((p) => p.id === params.view);
    if (preset) {
      return { rawQuery: preset.query, sort: preset.sort, activeViewId: preset.id };
    }
    return { rawQuery: "", sort: "updated_desc", activeViewId: params.view };
  }
  const cached = getCachedHostSessionState(hostId);
  if (cached) return cached;
  return { rawQuery: "", sort: "updated_desc", activeViewId: "preset:all" };
}

export function SearchWorkbenchSidebarItem({
  currentScreen,
  openScreen,
}: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Search"
      active={currentScreen?.screenId === WORKBENCH_SCREEN_ID}
      trailing={<Shortcut action={ACTION_OPEN_WORKBENCH_ID} />}
      onPress={() => openScreen({ screenId: WORKBENCH_SCREEN_ID })}
    />
  );
}

/**
 * Host-keyed outer wrapper: remounts the screen completely whenever `host.id` changes so
 * transitional renders never dispatch queries, leak modals/drafts, or overwrite session state
 * across hosts.
 */
export function SearchWorkbenchScreen(props: PluginScreenProps) {
  return <SearchWorkbenchScreenInner key={props.host.id} {...props} />;
}

function SearchWorkbenchScreenInner({
  theme,
  host,
  layout,
  params,
  navigation,
}: PluginScreenProps) {
  const hostId = host.id;
  const compact = layout.compact;
  const toast = useToast();
  const queryClient = useQueryClient();

  const runSearchQuery = useRpc(searchQueryRpc);
  const runSearchRefresh = useRpc(searchRefreshRpc);
  const runListViews = useRpc(searchViewsListRpc);
  const runSaveView = useRpc(searchViewsSaveRpc);
  const runDeleteView = useRpc(searchViewsDeleteRpc);

  const initial = useMemo(() => resolveInitialState(hostId, params), [hostId, params]);

  const [rawQuery, setRawQuery] = useState<string>(initial.rawQuery);
  const [debouncedQuery, setDebouncedQuery] = useState<string>(initial.rawQuery);
  const [sort, setSort] = useState<SortOrder>(initial.sort);
  const [activeViewId, setActiveViewId] = useState<string | null>(initial.activeViewId);
  const [refreshEpoch, setRefreshEpoch] = useState(0);

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [facetOverlayOpen, setFacetOverlayOpen] = useState(false);
  const [syntaxHelpOpen, setSyntaxHelpOpen] = useState(false);
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [saveModalOpen, setSaveModalOpen] = useState(false);
  const [manageModalOpen, setManageModalOpen] = useState(false);

  const [extraItems, setExtraItems] = useState<SearchResultItem[]>([]);
  const [extraHasMore, setExtraHasMore] = useState<boolean | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [viewError, setViewError] = useState<string | null>(null);
  const [pendingViewParam, setPendingViewParam] = useState<string | null>(
    params.view && !BUILTIN_PRESET_VIEWS.some((p) => p.id === params.view) ? params.view : null,
  );

  // Track mount lifetime so async callbacks settled after host switch/unmount never mutate local UI.
  const mountedRef = useRef(true);
  const loadMoreGenRef = useRef(0);
  const prevParamKeyRef = useRef(encodeParamKey(params));

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadMoreGenRef.current += 1;
    };
  }, []);

  // Sync URL params when navigating to this same host with updated `params.q` / `params.view`.
  useEffect(() => {
    const paramKey = encodeParamKey(params);
    if (prevParamKeyRef.current !== paramKey) {
      prevParamKeyRef.current = paramKey;
      const next = resolveInitialState(hostId, params);
      setRawQuery(next.rawQuery);
      setDebouncedQuery(next.rawQuery);
      setSort(next.sort);
      setActiveViewId(next.activeViewId);
      setPendingViewParam(
        params.view && !BUILTIN_PRESET_VIEWS.some((p) => p.id === params.view)
          ? params.view
          : null,
      );
      loadMoreGenRef.current += 1;
      setLoadingMore(false);
      setExtraItems([]);
      setExtraHasMore(null);
      setRefreshError(null);
    }
  }, [hostId, params]);

  // Persist screen state per host so returning from an Agent/Workspace restores the last query.
  useEffect(() => {
    setCachedHostSessionState(hostId, { rawQuery, sort, activeViewId });
  }, [hostId, rawQuery, sort, activeViewId]);

  // Debounce typed query changes.
  useEffect(() => {
    if (rawQuery === debouncedQuery) return;
    const timer = setTimeout(() => {
      setDebouncedQuery(rawQuery);
    }, 140);
    return () => clearTimeout(timer);
  }, [rawQuery, debouncedQuery]);

  const parsedFilters = useMemo(() => parseSearchQuery(rawQuery), [rawQuery]);
  const activePills = useMemo(() => buildActiveFilterPills(parsedFilters), [parsedFilters]);
  const activeDimCount = useMemo(
    () => countActiveFilterDimensions(parsedFilters),
    [parsedFilters],
  );
  const hasFilters = useMemo(() => hasAnyActiveFilter(parsedFilters), [parsedFilters]);

  const viewsQuery = useQuery({
    queryKey: ["search-workbench", hostId, "views"],
    queryFn: () => runListViews({}),
    retry: false,
    refetchOnReconnect: true,
    refetchOnWindowFocus: false,
  });

  const customViews: readonly SavedView[] = viewsQuery.data?.views ?? [];

  // Apply custom view from URL ?view= once views finish loading, and always clear pendingViewParam on settle.
  useEffect(() => {
    if (!pendingViewParam || !viewsQuery.isSuccess) return;
    const match = customViews.find((v) => v.id === pendingViewParam);
    if (match) {
      setRawQuery(match.query);
      setDebouncedQuery(match.query);
      setSort(match.sort);
      setActiveViewId(match.id);
    }
    setPendingViewParam(null);
  }, [pendingViewParam, viewsQuery.isSuccess, customViews]);

  const searchQuery = useQuery({
    queryKey: ["search-workbench", hostId, "query", debouncedQuery, sort, refreshEpoch],
    queryFn: () =>
      runSearchQuery({
        query: debouncedQuery,
        sort,
        offset: 0,
        limit: DEFAULT_PAGE_SIZE,
      }),
    retry: false,
    refetchOnReconnect: true,
    refetchOnWindowFocus: false,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === hostId ? previous : undefined,
  });

  const currentIndexedAt = searchQuery.data?.indexStats.indexedAt ?? null;

  // Reset pagination & cancel any in-flight load-more whenever query, sort, refresh, or snapshot changes.
  useEffect(() => {
    loadMoreGenRef.current += 1;
    setLoadingMore(false);
    setExtraItems([]);
    setExtraHasMore(null);
  }, [debouncedQuery, sort, refreshEpoch, hostId, currentIndexedAt]);

  const refreshMutation = useMutation({
    mutationFn: async (_vars: { targetHostId: string }) => runSearchRefresh({}),
    onMutate: () => {
      if (mountedRef.current) setRefreshError(null);
    },
    onSuccess: (_data, vars) => {
      void queryClient.invalidateQueries({
        queryKey: ["search-workbench", vars.targetHostId, "query"],
      });
      if (!mountedRef.current) return;
      setRefreshError(null);
      setRefreshEpoch((e) => e + 1);
    },
    onError: (err: unknown) => {
      if (!mountedRef.current) return;
      setRefreshError(formatErrorMessage(err));
    },
  });

  const saveViewMutation = useMutation({
    mutationFn: async (input: {
      targetHostId: string;
      id?: string;
      name: string;
      query: string;
      sort: SortOrder;
    }) =>
      runSaveView({
        ...(input.id ? { id: input.id } : {}),
        name: input.name,
        query: input.query,
        sort: input.sort,
      }),
    onMutate: () => {
      if (mountedRef.current) setViewError(null);
    },
    onSuccess: (data, variables) => {
      queryClient.setQueryData(["search-workbench", variables.targetHostId, "views"], {
        views: data.views,
      });
      if (!mountedRef.current) return;
      if (!variables.id) {
        setActiveViewId(data.view.id);
        setSaveModalOpen(false);
        toast.show(`已保存常用筛选视图「${data.view.name}」`, { variant: "success" });
      } else {
        toast.show(`已更新视图「${data.view.name}」`, { variant: "success" });
      }
    },
    onError: (err: unknown) => {
      if (!mountedRef.current) return;
      setViewError(formatErrorMessage(err));
    },
  });

  const deleteViewMutation = useMutation({
    mutationFn: async (input: { targetHostId: string; id: string }) =>
      runDeleteView({ id: input.id }),
    onMutate: () => {
      if (mountedRef.current) setViewError(null);
    },
    onSuccess: (data, variables) => {
      queryClient.setQueryData(["search-workbench", variables.targetHostId, "views"], {
        views: data.views,
      });
      if (!mountedRef.current) return;
      if (activeViewId === data.deletedId) {
        setActiveViewId(null);
      }
      toast.show("已删除常用筛选视图", { variant: "info" });
    },
    onError: (err: unknown) => {
      if (!mountedRef.current) return;
      setViewError(formatErrorMessage(err));
    },
  });

  const applyQueryImmediate = useCallback(
    (nextQuery: string, nextViewId: string | null = null, nextSort?: SortOrder) => {
      setRawQuery(nextQuery);
      setDebouncedQuery(nextQuery);
      setActiveViewId(nextViewId);
      setPendingViewParam(null);
      if (nextSort) setSort(nextSort);
      setRefreshError(null);
    },
    [],
  );

  const handleQueryInputChange = useCallback((text: string) => {
    setRawQuery(text);
    setActiveViewId(null);
    setPendingViewParam(null);
    setRefreshError(null);
  }, []);

  const handleToggleFacet = useCallback(
    (dimension: FacetDimension, value: string | null) => {
      const next = toggleFacetValue(parsedFilters, dimension, value);
      const serialized = serializeSearchQuery(next);
      applyQueryImmediate(serialized, serialized ? null : "preset:all");
    },
    [parsedFilters, applyQueryImmediate],
  );

  const handleRemovePill = useCallback(
    (pill: ActiveFilterPill) => {
      const next = removeFilterPill(parsedFilters, pill);
      const serialized = serializeSearchQuery(next);
      applyQueryImmediate(serialized, serialized ? null : "preset:all");
    },
    [parsedFilters, applyQueryImmediate],
  );

  const handleResetAll = useCallback(() => {
    applyQueryImmediate("", "preset:all", "updated_desc");
  }, [applyQueryImmediate]);

  const handleClearTimeRange = useCallback(() => {
    const next = { ...parsedFilters, updated: null };
    const serialized = serializeSearchQuery(next);
    applyQueryImmediate(serialized, serialized ? null : "preset:all");
  }, [parsedFilters, applyQueryImmediate]);

  const handleInsertSyntaxSnippet = useCallback(
    (snippet: string) => {
      const trimmed = rawQuery.trim();
      const next = trimmed ? `${trimmed} ${snippet}` : snippet;
      setRawQuery(next);
      setActiveViewId(null);
      setPendingViewParam(null);
      setRefreshError(null);
    },
    [rawQuery],
  );

  const handleSelectItem = useCallback(
    (item: SearchResultItem) => {
      if (!navigation) {
        toast.error("当前 Paseo 客户端版本不支持从搜索工作台直接跳转。");
        return;
      }
      const target = resolveNavigationTarget(item);
      const focusOpt =
        navigation.supportsFocusHost === false ? {} : { focusHost: true as const };

      try {
        if (target.kind === "agent") {
          if (typeof navigation.openAgent !== "function") {
            toast.error("当前 Paseo 客户端版本不支持直接打开会话。");
            return;
          }
          navigation.openAgent({ agentId: target.agentId, serverId: hostId, ...focusOpt });
        } else {
          if (typeof navigation.openWorkspace !== "function") {
            toast.error("当前 Paseo 客户端版本不支持直接打开工作区。");
            return;
          }
          navigation.openWorkspace({
            workspaceId: target.workspaceId,
            serverId: hostId,
            ...focusOpt,
          });
        }
      } catch (err) {
        toast.error(`跳转失败：${formatErrorMessage(err)}`);
      }
    },
    [navigation, hostId, toast],
  );

  const hasError = searchQuery.isError || Boolean(refreshError);
  const errorMessage =
    refreshError ?? (searchQuery.isError ? formatErrorMessage(searchQuery.error) : null);
  const effectiveViewError =
    viewError ?? (viewsQuery.isError ? formatErrorMessage(viewsQuery.error) : null);

  // Never expose stale items, facets, stats, or preset counts while an error is active.
  const responseData = hasError ? undefined : searchQuery.data;
  const page0Items = responseData?.items ?? [];
  const visibleItems = useMemo(() => {
    if (extraItems.length === 0) return page0Items;
    const seen = new Set(page0Items.map((i) => `${i.entityType}:${i.id}`));
    const merged = [...page0Items];
    for (const item of extraItems) {
      const key = `${item.entityType}:${item.id}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(item);
      }
    }
    return merged;
  }, [page0Items, extraItems]);

  const hasMore = extraHasMore ?? responseData?.hasMore ?? false;
  const totalMatches = responseData?.totalMatches ?? 0;

  const handleLoadMore = useCallback(async () => {
    if (loadingMore || !hasMore || searchQuery.isPlaceholderData || hasError) return;
    const gen = loadMoreGenRef.current;
    setLoadingMore(true);
    try {
      const nextPage = await runSearchQuery({
        query: debouncedQuery,
        sort,
        offset: visibleItems.length,
        limit: DEFAULT_PAGE_SIZE,
      });
      if (!mountedRef.current || loadMoreGenRef.current !== gen) return;
      setExtraItems((prev) => [...prev, ...nextPage.items]);
      setExtraHasMore(nextPage.hasMore);
    } catch (err) {
      if (!mountedRef.current || loadMoreGenRef.current !== gen) return;
      toast.error(`加载更多失败：${formatErrorMessage(err)}`);
    } finally {
      if (mountedRef.current && loadMoreGenRef.current === gen) {
        setLoadingMore(false);
      }
    }
  }, [
    loadingMore,
    hasMore,
    searchQuery.isPlaceholderData,
    hasError,
    runSearchQuery,
    debouncedQuery,
    sort,
    visibleItems.length,
    toast,
  ]);

  const isInitialLoading = searchQuery.isLoading && !responseData && !hasError;
  const isIndexRefreshing = !hasError && Boolean(responseData) && refreshMutation.isPending;
  const isQueryUpdating =
    !hasError && Boolean(responseData) && !refreshMutation.isPending && searchQuery.isFetching;

  // Use client-side parsedFilters immediately so placeholder data never flashes an outdated banner.
  const showArchivedNotice = shouldShowArchivedWorkspaceNotice(parsedFilters);

  const nowMs = Date.now();
  const fontSm = theme.fontSize?.sm ?? 12;
  const fontSub = Math.max(11, fontSm - 1);
  const fontBase = theme.fontSize?.base ?? 14;
  const fontLg = theme.fontSize?.lg ?? 16;
  const solidSuccess = useMemo(() => resolveSolidBadgeColors(theme, "success"), [theme]);

  const renderPresetButtons = () => (
    <>
      {BUILTIN_PRESET_VIEWS.map((preset) => {
        const isActive =
          activeViewId === preset.id ||
          (activeViewId === null && rawQuery.trim() === preset.query && sort === preset.sort);
        const rawCount = responseData?.presetCounts[preset.countKey];
        const countStr =
          rawCount === undefined
            ? ""
            : compact
              ? ` ${formatCompactNumber(rawCount)}`
              : ` ${formatCountWithCommas(rawCount)}`;

        return (
          <Pressable
            key={preset.id}
            accessibilityRole="button"
            accessibilityState={{ selected: isActive }}
            accessibilityLabel={`预设视图 ${preset.name}`}
            hitSlop={compact ? undefined : COMPACT_HIT_SLOP}
            onPress={() => applyQueryImmediate(preset.query, preset.id, preset.sort)}
            style={{
              minHeight: compact ? 40 : undefined,
              paddingVertical: compact ? 8 : 6,
              paddingHorizontal: compact ? 11 : 12,
              borderRadius: 7,
              backgroundColor: isActive ? solidSuccess.backgroundColor : theme.colors.surface2,
              borderWidth: 1,
              borderColor: isActive ? solidSuccess.backgroundColor : theme.colors.border,
              justifyContent: "center",
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                color: isActive ? solidSuccess.color : theme.colors.foreground,
                fontSize: fontSm,
                fontWeight: isActive ? "700" : "500",
              }}
            >
              {compact ? preset.compactName : preset.name}
              {countStr}
            </Text>
          </Pressable>
        );
      })}

      {customViews.length > 0 ? (
        <View
          style={{
            width: 1,
            height: 18,
            backgroundColor: theme.colors.border,
            alignSelf: "center",
            marginHorizontal: 2,
          }}
        />
      ) : null}

      {customViews.map((view) => {
        const isActive = activeViewId === view.id;
        return (
          <Pressable
            key={view.id}
            accessibilityRole="button"
            accessibilityState={{ selected: isActive }}
            accessibilityLabel={`自定义视图 ${view.name}`}
            hitSlop={compact ? undefined : COMPACT_HIT_SLOP}
            onPress={() => applyQueryImmediate(view.query, view.id, view.sort)}
            style={{
              minHeight: compact ? 40 : undefined,
              maxWidth: compact ? 150 : 220,
              paddingVertical: compact ? 8 : 6,
              paddingHorizontal: compact ? 11 : 12,
              borderRadius: 7,
              backgroundColor: isActive
                ? withAlpha(theme.colors.accent, 0.22)
                : theme.colors.surface2,
              borderWidth: 1,
              borderColor: isActive ? theme.colors.accent : theme.colors.border,
              justifyContent: "center",
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                color: theme.colors.foreground,
                fontSize: fontSm,
                fontWeight: isActive ? "700" : "500",
              }}
            >
              <Text style={{ color: theme.colors.statusWarning }}>★ </Text>
              {view.name}
            </Text>
          </Pressable>
        );
      })}
    </>
  );

  const renderResultsArea = () => (
    <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
      {/* Results Summary Header */}
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: compact ? 12 : 14,
          paddingVertical: 8,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          gap: 6,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
          {responseData && !hasError
            ? `共命中 ${formatCountWithCommas(responseData.totalMatches)} 条结果 (Agent ${formatCountWithCommas(responseData.matchedAgents)} · Workspace ${formatCountWithCommas(responseData.matchedWorkspaces)})`
            : hasError
              ? "索引查询失败"
              : "正在加载索引..."}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSub }}>
          {compact ? "点击直达" : "点击条目直达目标会话或工作区 (本机单机检索 · 不扫描对话正文)"}
        </Text>
      </View>

      {/* Non-blocking Refresh / Query Indicator */}
      {isIndexRefreshing || isQueryUpdating ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingVertical: 6,
            paddingHorizontal: compact ? 12 : 14,
            backgroundColor: withAlpha(theme.colors.statusSuccess, 0.12),
            borderBottomWidth: 1,
            borderColor: withAlpha(theme.colors.statusSuccess, 0.3),
          }}
        >
          <Text style={{ color: theme.colors.statusSuccess, fontSize: fontSm, fontWeight: "600" }}>
            {isIndexRefreshing ? "↻ 正在增量刷新索引..." : "正在更新筛选结果..."}
          </Text>
        </View>
      ) : null}

      <ScrollView
        keyboardShouldPersistTaps="handled"
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingBottom: 24 }}
      >
        {/* Honest Archived-Workspace Boundary Banner */}
        {!hasError && showArchivedNotice ? (
          <View
            style={{
              marginHorizontal: compact ? 12 : 14,
              marginTop: 10,
              marginBottom: compact ? 6 : 4,
              paddingVertical: 8,
              paddingHorizontal: 11,
              borderRadius: 8,
              backgroundColor: withAlpha(theme.colors.statusWarning, 0.12),
              borderWidth: 1,
              borderColor: withAlpha(theme.colors.statusWarning, 0.36),
            }}
          >
            <Text
              style={{
                color: theme.colors.statusWarning,
                fontSize: fontSm,
                lineHeight: 18,
              }}
            >
              {compact
                ? "ⓘ 含会话及安装后新归档 Workspace；安装前无会话空归档受公开 SDK 限制无法枚举。"
                : "ⓘ 已归档 Workspace 覆盖边界：已覆盖全部已归档 Agent、含会话的已归档 Workspace 及插件安装后新归档的 Workspace；安装本插件前已归档且从未创建过任何会话的空 Workspace 受 Paseo 公开 SDK 限制无法枚举。"}
            </Text>
          </View>
        ) : null}

        {/* Error State (never masks failure with stale list) */}
        {hasError ? (
          <View
            style={{
              margin: compact ? 12 : 18,
              padding: 16,
              borderRadius: 10,
              backgroundColor: withAlpha(theme.colors.statusDanger, 0.1),
              borderWidth: 1,
              borderColor: withAlpha(theme.colors.statusDanger, 0.4),
              gap: 10,
            }}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: fontBase, fontWeight: "700" }}>
              RPC 读取失败 / 宿主机异常
            </Text>
            <Text style={{ color: theme.colors.foreground, fontSize: fontSm, lineHeight: 19 }}>
              {errorMessage}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重新拉取索引"
              disabled={refreshMutation.isPending || searchQuery.isFetching}
              onPress={() => {
                if (refreshError) {
                  refreshMutation.mutate({ targetHostId: hostId });
                } else {
                  void searchQuery.refetch();
                }
              }}
              style={{
                alignSelf: "flex-start",
                minHeight: compact ? 44 : 40,
                paddingVertical: 8,
                paddingHorizontal: 14,
                borderRadius: 8,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                {refreshMutation.isPending || searchQuery.isFetching
                  ? "正在重试..."
                  : "↻ 重新拉取索引"}
              </Text>
            </Pressable>
          </View>
        ) : isInitialLoading ? (
          <SkeletonList theme={theme} compact={compact} />
        ) : visibleItems.length === 0 ? (
          /* Empty State */
          <View
            style={{
              margin: compact ? 12 : 20,
              padding: 22,
              borderRadius: 10,
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.border,
              alignItems: "center",
              gap: 10,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: fontLg, fontWeight: "700" }}>
              无匹配结果
            </Text>
            <Text
              style={{
                color: theme.colors.foregroundMuted,
                fontSize: fontSm,
                textAlign: "center",
                lineHeight: 18,
              }}
            >
              {rawQuery.trim()
                ? `当前组合条件（${rawQuery.trim()}）下未找到匹配的 Agent 或 Workspace。`
                : "当前宿主机暂无可检索的 Agent 或 Workspace 记录。"}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4 }}>
              {hasFilters ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={handleResetAll}
                  style={{
                    minHeight: compact ? 44 : 40,
                    paddingVertical: 8,
                    paddingHorizontal: 14,
                    borderRadius: 8,
                    backgroundColor: solidSuccess.backgroundColor,
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      color: solidSuccess.color,
                      fontSize: fontSm,
                      fontWeight: "700",
                    }}
                  >
                    一键重置条件
                  </Text>
                </Pressable>
              ) : null}
              {parsedFilters.updated ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={handleClearTimeRange}
                  style={{
                    minHeight: compact ? 44 : 40,
                    paddingVertical: 8,
                    paddingHorizontal: 14,
                    borderRadius: 8,
                    backgroundColor: theme.colors.surface2,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                    放宽至全部时间
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : (
          /* Result Rows */
          <View style={compact ? { paddingHorizontal: 12, paddingTop: 6, gap: 8 } : undefined}>
            {visibleItems.map((item) => (
              <SearchResultRow
                key={`${item.entityType}:${item.id}`}
                item={item}
                keywords={parsedFilters.keywords}
                theme={theme}
                compact={compact}
                nowMs={nowMs}
                onPress={handleSelectItem}
              />
            ))}

            {/* Pagination Footer */}
            <View
              style={{
                flexDirection: compact ? "column" : "row",
                alignItems: compact ? "stretch" : "center",
                justifyContent: "space-between",
                paddingHorizontal: compact ? 0 : 14,
                paddingVertical: 12,
                gap: 8,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: fontSm,
                  textAlign: compact ? "center" : "left",
                }}
              >
                已显示 {formatCountWithCommas(visibleItems.length)} /{" "}
                {formatCountWithCommas(totalMatches)} 条 (服务端单页 {DEFAULT_PAGE_SIZE} 条分页)
              </Text>
              {hasMore ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="加载更多结果"
                  disabled={loadingMore}
                  onPress={() => void handleLoadMore()}
                  style={{
                    minHeight: compact ? 44 : 34,
                    paddingVertical: 8,
                    paddingHorizontal: 16,
                    borderRadius: 8,
                    backgroundColor: theme.colors.surface2,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                    {loadingMore
                      ? "加载中..."
                      : compact
                        ? `加载更多 (已显示 ${visibleItems.length} / ${totalMatches}) ▾`
                        : `加载更多 ${DEFAULT_PAGE_SIZE} 条 ▾`}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        )}
      </ScrollView>
    </View>
  );

  return (
    <View
      style={{
        flex: 1,
        minHeight: 0,
        overflow: "hidden",
        backgroundColor: theme.colors.surface0,
        position: "relative",
      }}
    >
      {/* Top Status Bar */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: compact ? 12 : 16,
          paddingVertical: compact ? 8 : 10,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
          <Icon name="SlidersHorizontal" size={16} color={theme.colors.statusSuccess} />
          <Text
            numberOfLines={1}
            style={{ color: theme.colors.foreground, fontSize: fontLg, fontWeight: "700", flexShrink: 1 }}
          >
            多条件搜索工作台
          </Text>
          <View
            style={{
              paddingVertical: 2,
              paddingHorizontal: 8,
              borderRadius: 999,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.border,
              flexShrink: 1,
              minWidth: 0,
              maxWidth: compact ? 110 : 200,
            }}
          >
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foregroundMuted, fontSize: fontSub }}
            >
              {host.label}
            </Text>
          </View>
        </View>

        {!compact ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
            {responseData ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                单机索引 {formatCountWithCommas(responseData.indexStats.totalCount)} 条 (Agent{" "}
                {formatCountWithCommas(responseData.indexStats.agentCount)} / WS{" "}
                {formatCountWithCommas(responseData.indexStats.workspaceCount)} 含归档) ·{" "}
                {formatRelativeTime(responseData.indexStats.indexedAt, nowMs)}
              </Text>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="刷新索引"
              disabled={refreshMutation.isPending}
              onPress={() => refreshMutation.mutate({ targetHostId: hostId })}
              style={{
                paddingVertical: 5,
                paddingHorizontal: 10,
                borderRadius: 7,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                {refreshMutation.isPending ? "刷新中..." : "↻ 刷新索引"}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </View>

      {/* Top 3-Layer Workbench Controls */}
      <View
        style={{
          paddingHorizontal: compact ? 12 : 16,
          paddingVertical: compact ? 8 : 10,
          gap: 8,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        }}
      >
        {/* Layer 1: Saved Views & Presets Bar */}
        {compact ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              style={{ flex: 1, minWidth: 0 }}
              contentContainerStyle={{ gap: 6, paddingRight: 6, alignItems: "center" }}
            >
              {renderPresetButtons()}
            </ScrollView>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="管理常用筛选视图"
              hitSlop={COMPACT_HIT_SLOP}
              onPress={() => {
                setViewError(null);
                setManageModalOpen(true);
              }}
              style={{
                minWidth: 40,
                minHeight: 40,
                paddingHorizontal: 10,
                borderRadius: 7,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                ⋯
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="保存当前筛选视图"
              hitSlop={COMPACT_HIT_SLOP}
              onPress={() => {
                setViewError(null);
                setSaveModalOpen(true);
              }}
              style={{
                minHeight: 40,
                paddingHorizontal: 11,
                borderRadius: 7,
                backgroundColor: solidSuccess.backgroundColor,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: solidSuccess.color, fontSize: fontSm, fontWeight: "700" }}>
                + 保存
              </Text>
            </Pressable>
          </View>
        ) : (
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, flex: 1 }}>
              {renderPresetButtons()}
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="管理视图"
                onPress={() => {
                  setViewError(null);
                  setManageModalOpen(true);
                }}
                style={{
                  paddingVertical: 6,
                  paddingHorizontal: 11,
                  borderRadius: 7,
                  backgroundColor: theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                  管理视图 ⋯
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="保存当前视图"
                onPress={() => {
                  setViewError(null);
                  setSaveModalOpen(true);
                }}
                style={{
                  paddingVertical: 6,
                  paddingHorizontal: 12,
                  borderRadius: 7,
                  backgroundColor: solidSuccess.backgroundColor,
                }}
              >
                <Text style={{ color: solidSuccess.color, fontSize: fontSm, fontWeight: "700" }}>
                  + 保存当前视图
                </Text>
              </Pressable>
            </View>
          </View>
        )}

        {/* Layer 2: Structured Query Input + Sort/Syntax Controls */}
        <View style={{ flexDirection: compact ? "column" : "row", alignItems: "stretch", gap: 8 }}>
          <View
            style={{
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "center",
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderRadius: 8,
              paddingHorizontal: 10,
              minHeight: compact ? 44 : 38,
              gap: 8,
            }}
          >
            <Icon name="Search" size={15} color={theme.colors.foregroundMuted} />
            <TextInput
              value={rawQuery}
              onChangeText={handleQueryInputChange}
              maxLength={500}
              placeholder="输入关键词或语法，如 type:agent state:archived project:folio updated:7d paseo搜索"
              placeholderTextColor={theme.colors.foregroundMuted}
              accessibilityLabel="结构化搜索查询框"
              style={{
                flex: 1,
                minWidth: 0,
                color: theme.colors.foreground,
                fontSize: theme.fontSize?.code ?? 13,
                paddingVertical: compact ? 10 : 6,
              }}
            />
            {rawQuery.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="清除查询框"
                hitSlop={COMPACT_HIT_SLOP}
                onPress={() => applyQueryImmediate("", "preset:all")}
                style={{
                  minWidth: compact ? 32 : undefined,
                  minHeight: compact ? 32 : undefined,
                  paddingVertical: 3,
                  paddingHorizontal: 7,
                  borderRadius: 5,
                  backgroundColor: theme.colors.surface2,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                  {compact ? "✕" : "✕ 清除"}
                </Text>
              </Pressable>
            ) : null}
            {!compact ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="切换语法提示"
                accessibilityState={{ expanded: syntaxHelpOpen }}
                onPress={() => setSyntaxHelpOpen((v) => !v)}
                style={{
                  paddingVertical: 3,
                  paddingHorizontal: 8,
                  borderRadius: 5,
                  backgroundColor: syntaxHelpOpen
                    ? withAlpha(theme.colors.accent, 0.2)
                    : theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: syntaxHelpOpen ? theme.colors.accent : theme.colors.border,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: fontSm }}>
                  {syntaxHelpOpen ? "? 语法提示 (已展开)" : "? 语法提示"}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {compact ? (
            /* Compact 44px Action Row */
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`打开筛选分面，已选 ${activeDimCount} 维`}
                onPress={() => setFacetOverlayOpen(true)}
                style={{
                  minHeight: 44,
                  paddingHorizontal: 12,
                  borderRadius: 8,
                  backgroundColor:
                    activeDimCount > 0
                      ? withAlpha(theme.colors.statusSuccess, 0.16)
                      : theme.colors.surface2,
                  borderWidth: 1,
                  borderColor:
                    activeDimCount > 0 ? theme.colors.statusSuccess : theme.colors.border,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <Icon
                  name="SlidersHorizontal"
                  size={14}
                  color={activeDimCount > 0 ? theme.colors.statusSuccess : theme.colors.foreground}
                />
                <Text
                  style={{
                    color: activeDimCount > 0 ? theme.colors.statusSuccess : theme.colors.foreground,
                    fontSize: fontSm,
                    fontWeight: "700",
                  }}
                >
                  {activeDimCount > 0 ? `筛选 (${activeDimCount} 维)` : "筛选"}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`切换排序方式，当前 ${sortOrderLabel(sort)}`}
                onPress={() => setSortMenuOpen((v) => !v)}
                style={{
                  flex: 1,
                  minHeight: 44,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  backgroundColor: theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                  {sortOrderLabel(sort)} ▾
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="刷新索引"
                disabled={refreshMutation.isPending}
                onPress={() => refreshMutation.mutate({ targetHostId: hostId })}
                style={{
                  minWidth: 44,
                  minHeight: 44,
                  borderRadius: 8,
                  backgroundColor: theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: fontBase }}>↻</Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="切换语法提示"
                onPress={() => setSyntaxHelpOpen((v) => !v)}
                style={{
                  minWidth: 44,
                  minHeight: 44,
                  borderRadius: 8,
                  backgroundColor: syntaxHelpOpen
                    ? withAlpha(theme.colors.accent, 0.2)
                    : theme.colors.surface2,
                  borderWidth: 1,
                  borderColor: syntaxHelpOpen ? theme.colors.accent : theme.colors.border,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: fontBase, fontWeight: "700" }}>
                  ?
                </Text>
              </Pressable>
            </View>
          ) : (
            /* Desktop Sort Button */
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`排序方式 ${sortOrderLabel(sort)}`}
              onPress={() => setSortMenuOpen((v) => !v)}
              style={{
                minHeight: 38,
                paddingHorizontal: 12,
                borderRadius: 8,
                backgroundColor: theme.colors.surface1,
                borderWidth: 1,
                borderColor: sortMenuOpen ? theme.colors.accent : theme.colors.border,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                排序: {sortOrderLabel(sort)} ▾
              </Text>
            </Pressable>
          )}
        </View>

        {/* Inline Sort Selector Row */}
        {sortMenuOpen ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>排序方式:</Text>
            {SORT_OPTIONS.map((opt) => {
              const selected = sort === opt;
              return (
                <Pressable
                  key={opt}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  hitSlop={COMPACT_HIT_SLOP}
                  onPress={() => {
                    setSort(opt);
                    setSortMenuOpen(false);
                    setRefreshError(null);
                  }}
                  style={{
                    minHeight: compact ? 36 : undefined,
                    paddingVertical: 5,
                    paddingHorizontal: 10,
                    borderRadius: 6,
                    backgroundColor: selected ? theme.colors.accent : theme.colors.surface2,
                    borderWidth: 1,
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      color: selected ? theme.colors.accentForeground : theme.colors.foreground,
                      fontSize: fontSm,
                      fontWeight: selected ? "700" : "500",
                    }}
                  >
                    {sortOrderLabel(opt)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        {/* Views Load Error Banner */}
        {viewsQuery.isError ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingVertical: 5,
              paddingHorizontal: 10,
              borderRadius: 6,
              backgroundColor: withAlpha(theme.colors.statusDanger, 0.1),
              borderWidth: 1,
              borderColor: withAlpha(theme.colors.statusDanger, 0.35),
            }}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: fontSm, flex: 1 }}>
              常用视图读取失败：{formatErrorMessage(viewsQuery.error)}
            </Text>
            <Pressable
              accessibilityRole="button"
              hitSlop={COMPACT_HIT_SLOP}
              onPress={() => void viewsQuery.refetch()}
              style={{ minHeight: compact ? 36 : undefined, justifyContent: "center", paddingHorizontal: 6 }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "600" }}>
                重试
              </Text>
            </Pressable>
          </View>
        ) : null}

        {/* Layer 3: Active Filter Pills + One-click Reset */}
        {activePills.length > 0 ? (
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: compact ? "flex-start" : "space-between",
              gap: 6,
              minWidth: 0,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 6,
                flex: compact ? undefined : 1,
                minWidth: 0,
              }}
            >
              {!compact ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                  已选条件 ({activePills.length}):
                </Text>
              ) : null}
              {activePills.map((pill) => (
                <Pressable
                  key={pill.id}
                  accessibilityRole="button"
                  accessibilityLabel={`移除条件 ${pill.label}`}
                  hitSlop={COMPACT_HIT_SLOP}
                  onPress={() => handleRemovePill(pill)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingVertical: 4,
                    paddingHorizontal: 9,
                    borderRadius: 999,
                    maxWidth: "100%",
                    backgroundColor: pill.accent
                      ? withAlpha(theme.colors.statusSuccess, 0.16)
                      : theme.colors.surface2,
                    borderWidth: 1,
                    borderColor: pill.accent
                      ? withAlpha(theme.colors.statusSuccess, 0.45)
                      : theme.colors.border,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      color: pill.accent ? theme.colors.statusSuccess : theme.colors.foreground,
                      fontSize: fontSm,
                      fontWeight: "500",
                      flexShrink: 1,
                    }}
                  >
                    {compact ? pill.compactLabel : pill.label}
                  </Text>
                  <Text
                    style={{
                      color: pill.accent ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
                      fontSize: fontSm,
                      fontWeight: "600",
                    }}
                  >
                    ×
                  </Text>
                </Pressable>
              ))}
              {compact ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="一键重置所有筛选条件"
                  hitSlop={COMPACT_HIT_SLOP}
                  onPress={handleResetAll}
                  style={{
                    paddingVertical: 4,
                    paddingHorizontal: 9,
                    borderRadius: 999,
                    backgroundColor: withAlpha(theme.colors.statusSuccess, 0.16),
                    borderWidth: 1,
                    borderColor: withAlpha(theme.colors.statusSuccess, 0.4),
                  }}
                >
                  <Text
                    style={{
                      color: theme.colors.statusSuccess,
                      fontSize: fontSm,
                      fontWeight: "600",
                    }}
                  >
                    重置
                  </Text>
                </Pressable>
              ) : null}
            </View>
            {!compact ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="一键重置所有筛选条件"
                hitSlop={COMPACT_HIT_SLOP}
                onPress={handleResetAll}
                style={{
                  paddingVertical: 4,
                  paddingHorizontal: 8,
                  borderRadius: 6,
                }}
              >
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: fontSm,
                    fontWeight: "600",
                  }}
                >
                  一键重置
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Syntax Help Strip */}
        {syntaxHelpOpen ? (
          <SyntaxHelpBar theme={theme} onInsertSnippet={handleInsertSyntaxSnippet} />
        ) : null}
      </View>

      {/* Main Content Area: Desktop 2-Column vs Compact Single Column */}
      {compact ? (
        renderResultsArea()
      ) : (
        <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
          {sidebarCollapsed ? (
            <View
              style={{
                width: 44,
                borderRightWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                alignItems: "center",
                paddingTop: 12,
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="展开筛选分面栏"
                onPress={() => setSidebarCollapsed(false)}
                style={{
                  padding: 8,
                  borderRadius: 6,
                  backgroundColor: theme.colors.surface2,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: fontSm, fontWeight: "700" }}>
                  ▸
                </Text>
              </Pressable>
              {activeDimCount > 0 ? (
                <View
                  style={{
                    marginTop: 8,
                    paddingVertical: 2,
                    paddingHorizontal: 6,
                    borderRadius: 999,
                    backgroundColor: solidSuccess.backgroundColor,
                  }}
                >
                  <Text style={{ color: solidSuccess.color, fontSize: fontSub, fontWeight: "700" }}>
                    {activeDimCount}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : (
            <View
              style={{
                width: 268,
                borderRightWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                minHeight: 0,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: 12,
                  paddingVertical: 9,
                  borderBottomWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm, fontWeight: "600" }}>
                  筛选分面 (同维 OR / 跨维 AND)
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="收起筛选分面栏"
                  hitSlop={COMPACT_HIT_SLOP}
                  onPress={() => setSidebarCollapsed(true)}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>收起 ◂</Text>
                </Pressable>
              </View>
              <ScrollView
                keyboardShouldPersistTaps="handled"
                style={{ flex: 1 }}
                contentContainerStyle={{ padding: 12, paddingBottom: 24 }}
              >
                {responseData ? (
                  <FacetPanelContent
                    facets={responseData.facets}
                    filters={parsedFilters}
                    theme={theme}
                    compact={false}
                    onToggleFacet={handleToggleFacet}
                  />
                ) : (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSm }}>
                    {hasError ? "分面不可用" : "正在加载分面..."}
                  </Text>
                )}
              </ScrollView>
            </View>
          )}
          {renderResultsArea()}
        </View>
      )}

      {/* Compact Full-Height Facet Overlay (Pure RN) */}
      {compact && facetOverlayOpen ? (
        <View
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            minHeight: 0,
            zIndex: 50,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 14,
              paddingVertical: 10,
              borderBottomWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: fontLg, fontWeight: "700" }}>
              筛选分面 (已选 {activeDimCount} 维)
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="重置全部分面条件"
                onPress={handleResetAll}
                style={{
                  minHeight: 44,
                  paddingHorizontal: 8,
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: theme.colors.statusSuccess, fontSize: fontSm, fontWeight: "600" }}>
                  重置全部
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="关闭筛选分面"
                onPress={() => setFacetOverlayOpen(false)}
                style={{
                  minWidth: 44,
                  minHeight: 44,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: fontLg }}>✕</Text>
              </Pressable>
            </View>
          </View>

          <ScrollView
            keyboardShouldPersistTaps="handled"
            style={{ flex: 1 }}
            contentContainerStyle={{ padding: 14, paddingBottom: 24 }}
          >
            {responseData ? (
              <FacetPanelContent
                facets={responseData.facets}
                filters={parsedFilters}
                theme={theme}
                compact
                onToggleFacet={handleToggleFacet}
              />
            ) : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontBase }}>
                {hasError ? "分面不可用" : "正在加载分面..."}
              </Text>
            )}
          </ScrollView>

          <View
            style={{
              paddingTop: 12,
              paddingHorizontal: 12,
              paddingBottom: 20,
              borderTopWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`查看 ${totalMatches} 条匹配结果`}
              onPress={() => setFacetOverlayOpen(false)}
              style={{
                minHeight: 46,
                borderRadius: 10,
                backgroundColor: solidSuccess.backgroundColor,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: solidSuccess.color, fontSize: fontBase, fontWeight: "700" }}>
                查看 {formatCountWithCommas(totalMatches)} 条匹配结果
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Save View Modal */}
      <SaveViewOverlay
        open={saveModalOpen}
        querySnapshot={rawQuery}
        theme={theme}
        compact={compact}
        saving={saveViewMutation.isPending}
        error={viewError}
        onClose={() => {
          setViewError(null);
          setSaveModalOpen(false);
        }}
        onSubmit={(name) => {
          saveViewMutation.mutate({ targetHostId: hostId, name, query: rawQuery, sort });
        }}
      />

      {/* Manage Views Modal */}
      <ManageViewsOverlay
        open={manageModalOpen}
        views={customViews}
        theme={theme}
        compact={compact}
        busy={saveViewMutation.isPending || deleteViewMutation.isPending}
        error={effectiveViewError}
        onClose={() => {
          setViewError(null);
          setManageModalOpen(false);
        }}
        onRename={async (view, nextName) => {
          try {
            await saveViewMutation.mutateAsync({
              targetHostId: hostId,
              id: view.id,
              name: nextName,
              query: view.query,
              sort: view.sort,
            });
            return true;
          } catch {
            return false;
          }
        }}
        onDelete={(viewId) => {
          deleteViewMutation.mutate({ targetHostId: hostId, id: viewId });
        }}
      />
    </View>
  );
}
