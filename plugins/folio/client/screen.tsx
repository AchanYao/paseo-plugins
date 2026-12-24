import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginScreenProps,
  type PluginSidebarItemProps,
  openExternalUrl,
  useRpc,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { type FolioBoardTask, folioBoardRpc } from "../shared/contract.js";
import { openEnabledForStatus } from "./presentation.js";
import { FolioTaskDetailPane } from "./screen-detail.js";
import {
  type RailDotTone,
  type TaskGroupBy,
  emptyFilteredMessage,
  filterBoardTasks,
  formatCompactRelativeTime,
  groupBoardTasks,
  hasActiveFilters,
  projectOptions,
  resolveInlineSiteFormOpen,
  resolveSelectedTaskId,
  shouldShowDetailDrill,
  taskDotTone,
  taskMetaSummary,
} from "./screen-logic.js";
import { ScreenToolbar } from "./screen-toolbar.js";
import { SiteForm } from "./site-form.js";
import { type TaskView, boardView, emptyTasksMessage } from "./tasks.js";

function railToneColor(theme: PluginTheme, tone: RailDotTone): string {
  if (tone === "danger") return theme.colors.statusDanger;
  if (tone === "warning") return theme.colors.statusWarning;
  if (tone === "accent") return theme.colors.accent;
  if (tone === "success") return theme.colors.statusSuccess;
  return theme.colors.foregroundMuted;
}

function TaskRailRow({
  task,
  selected,
  compact,
  theme,
  onPress,
}: {
  task: FolioBoardTask;
  selected: boolean;
  compact: boolean;
  theme: PluginTheme;
  onPress: () => void;
}) {
  const dotColor = railToneColor(theme, taskDotTone(task));
  const meta = taskMetaSummary(task);
  const highlightColor = railToneColor(theme, meta.highlightTone);
  const rel = formatCompactRelativeTime(task.updatedAt);
  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${task.title}，${meta.project}，${meta.highlight}`}
      accessibilityState={{ selected }}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: selected ? 10 : 12,
        paddingRight: 12,
        paddingVertical: compact ? 11 : 9,
        minHeight: compact ? 52 : undefined,
        backgroundColor: selected
          ? theme.colors.surface2
          : pressed
            ? theme.colors.surface2
            : "transparent",
        borderLeftWidth: 2,
        borderLeftColor: selected ? theme.colors.accent : "transparent",
        borderBottomWidth: 1,
        borderBottomColor: theme.colors.border,
      })}
    >
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        {/* Row 1: status dot + single-line title + compact relative time */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: dotColor,
              flexShrink: 0,
            }}
          />
          <Text
            numberOfLines={1}
            style={{
              flex: 1,
              color: theme.colors.foreground,
              fontSize: compact ? baseFont : baseFont - 1,
              fontWeight: selected ? "600" : "500",
            }}
          >
            {task.title}
          </Text>
          {rel ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1), flexShrink: 0 }}>
              {rel}
            </Text>
          ) : null}
        </View>

        {/* Row 2: pure typography meta line */}
        <Text
          numberOfLines={1}
          style={{
            paddingLeft: 12,
            fontSize: smFont - 0.5,
            color: theme.colors.foregroundMuted,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted }}>{meta.project}</Text>
          <Text style={{ color: theme.colors.foregroundMuted }}> · </Text>
          <Text style={{ color: highlightColor, fontWeight: task.attention ? "500" : "400" }}>
            {meta.highlight}
          </Text>
          {meta.trailing ? (
            <Text style={{ color: theme.colors.foregroundMuted }}> · {meta.trailing}</Text>
          ) : null}
        </Text>
      </View>

      {compact ? <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} /> : null}
    </Pressable>
  );
}

export function FolioScreen({
  theme,
  host,
  layout,
  navigation,
  params,
  openSettings,
  reviewSlot,
}: PluginScreenProps & {
  openSettings?: () => void;
  /** Reserved extension slot passed into the right detail pane (renders nothing when omitted). */
  reviewSlot?: ReactNode;
}) {
  const loadBoard = useRpc(folioBoardRpc);
  const queryClient = useQueryClient();
  const [view, setView] = useState<TaskView>("active");
  const [projectKey, setProjectKey] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [groupBy, setGroupBy] = useState<TaskGroupBy>("priority");
  const [selectedTaskId, setSelectedTaskId] = useState(() => params?.taskId?.trim() ?? "");
  const [compactInDetail, setCompactInDetail] = useState(() => Boolean(layout.compact && params?.taskId?.trim()));
  const [siteFormOpen, setSiteFormOpen] = useState(false);
  const [siteFormDismissed, setSiteFormDismissed] = useState(false);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const [compactMenuOpen, setCompactMenuOpen] = useState(false);
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
  const [openError, setOpenError] = useState("");

  const query = useQuery({
    queryKey: ["folio", "board"],
    queryFn: () => loadBoard({}),
    retry: false,
    refetchInterval: 8_000,
  });

  const presented = useMemo(
    () => boardView({ data: query.data, failed: query.isError, view }),
    [query.data, query.isError, view],
  );
  const allItems = useMemo(
    () => (query.data && !query.isError && query.data.tasks.state === "ready" ? query.data.tasks.items : []),
    [query.data, query.isError],
  );
  const projects = useMemo(() => projectOptions(allItems), [allItems]);
  const activeProject = useMemo(
    () => projects.find((item) => item.key === projectKey) ?? null,
    [projects, projectKey],
  );
  const filteredTasks = useMemo(
    () => filterBoardTasks(allItems, { view, projectKey, query: searchQuery }),
    [allItems, view, projectKey, searchQuery],
  );
  const groups = useMemo(() => groupBoardTasks(filteredTasks, groupBy), [filteredTasks, groupBy]);

  const effectiveSelectedId = useMemo(
    () =>
      resolveSelectedTaskId({
        tasks: filteredTasks,
        selectedTaskId,
        compact: layout.compact,
      }),
    [filteredTasks, selectedTaskId, layout.compact],
  );
  const selectedTask = useMemo(
    () => filteredTasks.find((task) => task.id === effectiveSelectedId) ?? null,
    [filteredTasks, effectiveSelectedId],
  );

  const site = presented.site;
  const canOpenSite = site ? openEnabledForStatus(site) : false;
  const autoShowSiteForm = Boolean(
    site?.urlSource === "default" && (site.state !== "online" || !presented.showTasks),
  );
  const showInlineSiteForm = resolveInlineSiteFormOpen({
    compact: layout.compact,
    siteFormOpen,
    autoShowSiteForm,
    siteFormDismissed,
  });
  const showCompactSiteModal = layout.compact && siteFormOpen;

  const openSiteForm = useCallback(() => {
    setSiteFormOpen(true);
    setSiteFormDismissed(false);
  }, []);

  const closeSiteForm = useCallback(() => {
    setSiteFormOpen(false);
    setSiteFormDismissed(true);
  }, []);

  const toggleSiteForm = useCallback(() => {
    if (showInlineSiteForm) {
      closeSiteForm();
    } else {
      openSiteForm();
    }
  }, [showInlineSiteForm, closeSiteForm, openSiteForm]);

  const handleSiteSaved = useCallback(() => {
    setSiteFormOpen(false);
    setSiteFormDismissed(false);
    void queryClient.invalidateQueries({ queryKey: ["folio", "task-workbench"] });
    void queryClient.invalidateQueries({ queryKey: ["folio", "task-detail"] });
    void query.refetch();
  }, [queryClient, query]);

  const handleOpenSite = useCallback(() => {
    if (!site || !canOpenSite) return;
    setOpenError("");
    openExternalUrl(site.url).catch((error: unknown) => {
      setOpenError(error instanceof Error ? error.message : "无法打开 Folio。");
    });
  }, [site, canOpenSite]);

  const handleClearFilters = useCallback(() => {
    setView("active");
    setProjectKey("");
    setSearchQuery("");
  }, []);

  const handleSelectTask = useCallback(
    (taskId: string) => {
      setSelectedTaskId(taskId);
      if (layout.compact) setCompactInDetail(true);
    },
    [layout.compact],
  );

  const handleToggleProjectGroup = useCallback((key: string) => {
    setCollapsedProjects((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;
  const lgFont = theme.fontSize?.lg ?? 16;

  const boardErrorMessage = query.isError
    ? `无法读取 Folio 状态：${query.error instanceof Error ? query.error.message : String(query.error)}`
    : presented.tasksMessage || site?.message || "";
  const isBoardProblem = query.isError || Boolean(site && !presented.showTasks);
  // On compact drill-down, keep the list mounted (hidden) so scroll position & filters survive return.
  // If board becomes unavailable/errored, exit drill-down chrome so persistent top toolbar remains reachable.
  const showDetailDrill = shouldShowDetailDrill({
    compact: layout.compact,
    compactInDetail,
    selectedTaskId,
    showTasks: presented.showTasks,
    isBoardProblem,
  });
  const filtersApplied = hasActiveFilters({ view, projectKey, query: searchQuery });

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {/* Top persistent toolbar (hidden only inside compact detail drill-down) */}
      {!showDetailDrill ? (
        <ScreenToolbar
          theme={theme}
          compact={layout.compact}
          site={site}
          canOpenSite={canOpenSite}
          isFetching={query.isFetching}
          showControls={presented.showTasks}
          counts={presented.counts}
          view={view}
          onChangeView={setView}
          query={searchQuery}
          onChangeQuery={setSearchQuery}
          projects={projects}
          projectKey={projectKey}
          onOpenProjectPicker={() => setProjectPickerOpen(true)}
          groupBy={groupBy}
          onChangeGroupBy={setGroupBy}
          siteFormOpen={showInlineSiteForm}
          onToggleSiteForm={toggleSiteForm}
          onRefresh={() => void query.refetch()}
          onOpenSite={handleOpenSite}
          onOpenSettings={openSettings}
          onOpenCompactMenu={() => setCompactMenuOpen(true)}
        />
      ) : null}

      {/* Inline collapsible site config bar right below toolbar on wide layouts */}
      {showInlineSiteForm ? (
        <SiteForm
          theme={theme}
          layout={layout}
          variant="inline"
          onClose={closeSiteForm}
          onSaved={handleSiteSaved}
        />
      ) : null}

      {openError ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 16,
            paddingVertical: 8,
            backgroundColor: theme.colors.surface1,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
          }}
        >
          <Text style={{ flex: 1, color: theme.colors.statusDanger, fontSize: smFont + 0.5 }}>
            {openError}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭错误提示"
            onPress={() => setOpenError("")}
          >
            <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : null}

      {/* Loading state before first response */}
      {!site && !query.isError ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 8 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: baseFont }}>
            正在连接 Folio 站点…
          </Text>
        </View>
      ) : null}

      {/* State B: Offline / missing token / unauthorized / forbidden / RPC error — zero stale list */}
      {isBoardProblem ? (
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            padding: 24,
            gap: 12,
          }}
        >
          <View
            style={{
              width: 44,
              height: 44,
              borderRadius: 10,
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.border,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="AlertTriangle" size={20} color={theme.colors.statusWarning} />
          </View>
          <Text style={{ color: theme.colors.foreground, fontSize: lgFont, fontWeight: "700" }}>
            无法读取任务列表
          </Text>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: baseFont - 0.5,
              textAlign: "center",
              maxWidth: 420,
              lineHeight: 20,
            }}
          >
            {boardErrorMessage || "请检查 Folio 站点地址与访问令牌。"}
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 4, justifyContent: "center" }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="指定站点与令牌"
              onPress={openSiteForm}
              style={{
                paddingHorizontal: 14,
                minHeight: layout.compact ? 44 : 34,
                justifyContent: "center",
                borderRadius: 6,
                backgroundColor: theme.colors.accent,
              }}
            >
              <Text style={{ color: theme.colors.accentForeground, fontSize: smFont + 1, fontWeight: "600" }}>
                指定站点与令牌
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重试读取"
              onPress={() => void query.refetch()}
              style={{
                paddingHorizontal: 14,
                minHeight: layout.compact ? 44 : 34,
                justifyContent: "center",
                borderRadius: 6,
                backgroundColor: theme.colors.surface1,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smFont + 1, fontWeight: "600" }}>
                重试
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Main dual-pane (wide) or list/detail drill-down (compact) workspace */}
      {presented.showTasks && !isBoardProblem ? (
        <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
          {/* Left compact task rail */}
          <View
            style={{
              display: showDetailDrill ? "none" : "flex",
              width: layout.compact ? "100%" : 320,
              minHeight: 0,
              backgroundColor: theme.colors.surface1,
              borderRightWidth: layout.compact ? 0 : 1,
              borderRightColor: theme.colors.border,
            }}
          >
            {filteredTasks.length === 0 ? (
              /* State A: Empty / no match */
              <View
                style={{
                  flex: 1,
                  alignItems: "center",
                  justifyContent: "center",
                  padding: 24,
                  gap: 10,
                }}
              >
                <View
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: 10,
                    backgroundColor: theme.colors.surface0,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Icon name="Search" size={18} color={theme.colors.foregroundMuted} />
                </View>
                <Text style={{ color: theme.colors.foreground, fontSize: baseFont + 1, fontWeight: "600" }}>
                  没有匹配的任务
                </Text>
                <Text
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: smFont + 0.5,
                    textAlign: "center",
                    lineHeight: 19,
                  }}
                >
                  {filtersApplied
                    ? emptyFilteredMessage({
                        view,
                        projectLabel: activeProject?.label ?? "",
                        query: searchQuery,
                      })
                    : emptyTasksMessage(view)}
                </Text>
                {filtersApplied ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="清空筛选条件"
                    onPress={handleClearFilters}
                    style={{
                      marginTop: 4,
                      paddingHorizontal: 14,
                      minHeight: layout.compact ? 44 : 32,
                      justifyContent: "center",
                      borderRadius: 6,
                      backgroundColor: theme.colors.surface0,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                    }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: smFont + 0.5, fontWeight: "600" }}>
                      清空筛选条件
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : (
              <ScrollView style={{ flex: 1, minHeight: 0 }}>
                {groups.map((group) => {
                  const isCollapsible = groupBy === "project";
                  const isCollapsed = isCollapsible && Boolean(collapsedProjects[group.key]);
                  return (
                    <View key={group.key}>
                      <Pressable
                        disabled={!isCollapsible}
                        accessibilityRole={isCollapsible ? "button" : undefined}
                        accessibilityLabel={isCollapsible ? `${group.label}，${group.items.length} 个任务` : undefined}
                        onPress={isCollapsible ? () => handleToggleProjectGroup(group.key) : undefined}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          paddingHorizontal: 12,
                          paddingVertical: 7,
                          backgroundColor: theme.colors.surface1,
                          borderBottomWidth: 1,
                          borderBottomColor: theme.colors.border,
                        }}
                      >
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flex: 1, minWidth: 0 }}>
                          {isCollapsible ? (
                            <Icon
                              name={isCollapsed ? "ChevronRight" : "ChevronDown"}
                              size={12}
                              color={theme.colors.foregroundMuted}
                            />
                          ) : null}
                          <Text
                            numberOfLines={1}
                            style={{
                              color:
                                groupBy === "priority" && group.tone === "warning"
                                  ? theme.colors.foreground
                                  : theme.colors.foregroundMuted,
                              fontSize: smFont,
                              fontWeight: "600",
                            }}
                          >
                            {group.label}
                          </Text>
                        </View>
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
                          {group.items.length}
                        </Text>
                      </Pressable>

                      {!isCollapsed
                        ? group.items.map((task) => (
                            <TaskRailRow
                              key={task.id}
                              task={task}
                              selected={!layout.compact && task.id === effectiveSelectedId}
                              compact={layout.compact}
                              theme={theme}
                              onPress={() => handleSelectTask(task.id)}
                            />
                          ))
                        : null}
                    </View>
                  );
                })}
              </ScrollView>
            )}
          </View>

          {/* Right detail pane (wide) or drill-down detail view (compact) */}
          {!layout.compact || showDetailDrill ? (
            <FolioTaskDetailPane
              theme={theme}
              compact={layout.compact}
              platform={layout.platform}
              hostId={host.id}
              siteUrl={site?.url ?? ""}
              boardTask={selectedTask}
              taskId={layout.compact ? selectedTaskId : effectiveSelectedId}
              navigation={navigation}
              onBack={layout.compact ? () => setCompactInDetail(false) : undefined}
              reviewSlot={reviewSlot}
            />
          ) : null}
        </View>
      ) : null}

      {/* Desktop project picker Modal */}
      <Modal
        title="按项目筛选"
        open={projectPickerOpen}
        onOpenChange={setProjectPickerOpen}
      >
        <Modal.Content>
          <View style={{ gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`全部项目 (${allItems.length})`}
              onPress={() => {
                setProjectKey("");
                setProjectPickerOpen(false);
              }}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 12,
                paddingVertical: 10,
                borderRadius: 6,
                backgroundColor: !projectKey ? theme.colors.surface2 : theme.colors.surface1,
                borderWidth: 1,
                borderColor: !projectKey ? theme.colors.accent : theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: baseFont, fontWeight: !projectKey ? "600" : "500" }}>
                全部项目
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                {allItems.length}
              </Text>
            </Pressable>
            {projects.map((proj) => {
              const selected = proj.key === projectKey;
              return (
                <Pressable
                  key={proj.key}
                  accessibilityRole="button"
                  accessibilityLabel={`${proj.label} (${proj.count})`}
                  onPress={() => {
                    setProjectKey(proj.key);
                    setProjectPickerOpen(false);
                  }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    paddingHorizontal: 12,
                    paddingVertical: 10,
                    borderRadius: 6,
                    backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                    borderWidth: 1,
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: baseFont, fontWeight: selected ? "600" : "500" }}>
                    {proj.label}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                    {proj.count}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </Modal.Content>
      </Modal>

      {/* Compact filter & site actions Modal (matches 03/03 mockup) */}
      <Modal
        title="筛选与站点操作"
        open={compactMenuOpen}
        onOpenChange={setCompactMenuOpen}
      >
        <Modal.Content>
          <View style={{ gap: 16 }}>
            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, fontWeight: "600" }}>
                分组方式
              </Text>
              <View style={{ flexDirection: "row", gap: 8 }}>
                {(
                  [
                    { id: "priority", label: "按状态优先级" },
                    { id: "project", label: "按项目分组" },
                  ] as const
                ).map((opt) => {
                  const selected = groupBy === opt.id;
                  return (
                    <Pressable
                      key={opt.id}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => setGroupBy(opt.id)}
                      style={{
                        flex: 1,
                        minHeight: 44,
                        paddingHorizontal: 12,
                        borderRadius: 8,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                        borderWidth: 1,
                        borderColor: selected ? theme.colors.accent : theme.colors.border,
                      }}
                    >
                      <Text
                        style={{
                          color: selected ? theme.colors.accent : theme.colors.foreground,
                          fontSize: smFont + 1,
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

            <View style={{ gap: 8 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, fontWeight: "600" }}>
                按项目筛选
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected: !projectKey }}
                  onPress={() => setProjectKey("")}
                  style={{
                    minHeight: 44,
                    paddingHorizontal: 12,
                    borderRadius: 8,
                    justifyContent: "center",
                    backgroundColor: !projectKey ? theme.colors.surface2 : theme.colors.surface1,
                    borderWidth: 1,
                    borderColor: !projectKey ? theme.colors.accent : theme.colors.border,
                  }}
                >
                  <Text
                    style={{
                      color: !projectKey ? theme.colors.accent : theme.colors.foreground,
                      fontSize: smFont + 0.5,
                      fontWeight: !projectKey ? "600" : "500",
                    }}
                  >
                    全部项目 ({projects.length})
                  </Text>
                </Pressable>
                {projects.map((proj) => {
                  const selected = proj.key === projectKey;
                  return (
                    <Pressable
                      key={proj.key}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => setProjectKey(proj.key)}
                      style={{
                        minHeight: 44,
                        paddingHorizontal: 12,
                        borderRadius: 8,
                        justifyContent: "center",
                        backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                        borderWidth: 1,
                        borderColor: selected ? theme.colors.accent : theme.colors.border,
                      }}
                    >
                      <Text
                        style={{
                          color: selected ? theme.colors.accent : theme.colors.foreground,
                          fontSize: smFont + 0.5,
                          fontWeight: selected ? "600" : "500",
                        }}
                      >
                        {proj.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, fontWeight: "600" }}>
                站点快捷操作{site?.url ? ` (${site.url.replace(/^https?:\/\//i, "")})` : ""}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="打开 Folio 站点"
                disabled={!canOpenSite}
                onPress={() => {
                  setCompactMenuOpen(false);
                  handleOpenSite();
                }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  minHeight: 44,
                  paddingHorizontal: 12,
                  borderRadius: 8,
                  backgroundColor: theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  opacity: canOpenSite ? 1 : 0.45,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: baseFont }}>打开 Folio 站点</Text>
                <Icon name="ExternalLink" size={14} color={theme.colors.foregroundMuted} />
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="指定站点与访问令牌"
                onPress={() => {
                  setCompactMenuOpen(false);
                  openSiteForm();
                }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  minHeight: 44,
                  paddingHorizontal: 12,
                  borderRadius: 8,
                  backgroundColor: theme.colors.surface1,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: baseFont }}>指定站点与访问令牌</Text>
                <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
              </Pressable>
              {openSettings ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="打开插件设置"
                  onPress={() => {
                    setCompactMenuOpen(false);
                    openSettings();
                  }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    minHeight: 44,
                    paddingHorizontal: 12,
                    borderRadius: 8,
                    backgroundColor: theme.colors.surface1,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: baseFont }}>打开插件设置</Text>
                  <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
                </Pressable>
              ) : null}
            </View>
          </View>
        </Modal.Content>
      </Modal>

      {/* Compact site configuration Modal */}
      <Modal
        title="指定站点与访问令牌"
        open={showCompactSiteModal}
        onOpenChange={(open) => {
          if (open) openSiteForm();
          else closeSiteForm();
        }}
      >
        <Modal.Content>
          <SiteForm
            theme={theme}
            layout={layout}
            onClose={closeSiteForm}
            onSaved={handleSiteSaved}
          />
        </Modal.Content>
      </Modal>
    </View>
  );
}

export function FolioSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="NotebookPen"
      label="Folio"
      active={currentScreen?.screenId === "folio"}
      onPress={() => openScreen({ screenId: "folio" })}
    />
  );
}
