import {
  type PluginScreenProps,
  type PluginSidebarItemProps,
  openExternalUrl,
  useRpc,
} from "@getpaseo/plugin/client";
import { SidebarRow, copyText } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { folioBoardRpc } from "../shared/contract.js";
import { buildFolioTaskUrl } from "../shared/url.js";
import { openEnabledForStatus, siteModeLabel, statusColor, statusLabel, urlSourceLabel } from "./presentation.js";
import { SiteForm } from "./site-form.js";
import { TaskActionsPanel } from "./task-actions-panel.js";
import {
  type TaskView,
  attentionText,
  boardView,
  emptyTasksMessage,
  formatUpdatedAt,
  statusText,
  workflowText,
} from "./tasks.js";

const VIEWS: { id: TaskView; label: string }[] = [
  { id: "active", label: "活跃" },
  { id: "attention", label: "需关注" },
  { id: "all", label: "全部" },
];

export function FolioScreen({ theme, layout, openSettings }: PluginScreenProps & { openSettings?: () => void }) {
  const loadBoard = useRpc(folioBoardRpc);
  const [view, setView] = useState<TaskView>("active");
  const [formOpen, setFormOpen] = useState(false);
  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [openError, setOpenError] = useState("");
  const [copyError, setCopyError] = useState("");
  const query = useQuery({
    queryKey: ["folio", "board"],
    queryFn: () => loadBoard({}),
    retry: false,
    refetchInterval: 8_000,
  });
  const presented = boardView({ data: query.data, failed: query.isError, view });
  const styles = useMemo(
    () => ({
      screen: { flex: 1, backgroundColor: theme.colors.surface0 },
      content: { padding: layout.compact ? 16 : 24, gap: layout.compact ? 12 : 16 },
      title: { color: theme.colors.foreground, fontSize: layout.compact ? 20 : 24, fontWeight: "600" as const },
      row: { gap: 2 },
      label: { color: theme.colors.foregroundMuted, fontSize: 12 },
      value: { color: theme.colors.foreground, fontSize: 14 },
      counts: { color: theme.colors.foreground, fontSize: 14 },
      filters: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8 },
      filter: {
        paddingVertical: 6,
        paddingHorizontal: 12,
        borderRadius: 8,
        backgroundColor: theme.colors.surface2,
      },
      filterOn: { backgroundColor: theme.colors.accent },
      filterText: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const },
      filterOnText: { color: theme.colors.accentForeground, fontSize: 14, fontWeight: "600" as const },
      card: { gap: 4, padding: 12, borderRadius: 8, backgroundColor: theme.colors.surface2 },
      taskTitle: { color: theme.colors.foreground, fontSize: layout.compact ? 15 : 16, fontWeight: "600" as const },
      meta: { color: theme.colors.foregroundMuted, fontSize: 13, lineHeight: 18 },
      attention: { color: theme.colors.statusWarning, fontSize: 13, lineHeight: 18 },
      actions: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, marginTop: 8 },
      button: {
        alignSelf: "flex-start" as const,
        paddingVertical: 8,
        paddingHorizontal: 14,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      secondary: { backgroundColor: theme.colors.surface2 },
      buttonText: { color: theme.colors.accentForeground, fontSize: 14, fontWeight: "600" as const },
      secondaryText: { color: theme.colors.foreground, fontSize: 14, fontWeight: "600" as const },
      error: { color: theme.colors.statusDanger, fontSize: 14 },
      hint: { color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 },
    }),
    [theme, layout.compact],
  );

  const site = presented.site;
  const canOpen = site ? openEnabledForStatus(site) : false;
  const showForm = formOpen || (site?.urlSource === "default" && (site.state !== "online" || !presented.showTasks));
  const open = () => {
    if (!site || !canOpen) return;
    setOpenError("");
    openExternalUrl(site.url).catch((error: unknown) => {
      setOpenError(error instanceof Error ? error.message : "无法打开 Folio。");
    });
  };
  const openTask = (taskId: string) => {
    if (!site) return;
    const target = buildFolioTaskUrl(site.url, taskId);
    if (!target.ok) {
      setOpenError(`无法打开任务：${target.message}`);
      return;
    }
    setOpenError("");
    openExternalUrl(target.url).catch((error: unknown) => {
      setOpenError(error instanceof Error ? error.message : "无法打开 Folio 任务。");
    });
  };
  const copy = () => {
    if (!site || !canOpen) return;
    setCopyError("");
    copyText(site.url).catch((error: unknown) => {
      setCopyError(error instanceof Error ? error.message : "无法复制地址。");
    });
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <Text style={styles.title}>Folio</Text>
      {query.isError ? <Text style={styles.error}>无法读取 Folio 状态：{String(query.error)}</Text> : null}
      {!site && !query.isError ? <Text style={styles.hint}>正在读取状态…</Text> : null}
      {site ? (
        <>
          <View style={styles.row}>
            <Text style={styles.label}>状态</Text>
            <Text style={[styles.value, { color: theme.colors[statusColor(site.state)] }]}>{statusLabel(site.state)}</Text>
          </View>
          {site.message ? <Text style={styles.error}>{site.message}</Text> : null}
          {presented.tasksMessage && presented.tasksMessage !== site.message ? (
            <Text style={[styles.error, { color: theme.colors[presented.tasksTone ?? "statusDanger"] }]}>{presented.tasksMessage}</Text>
          ) : null}
          {presented.counts ? (
            <Text style={styles.counts}>
              活跃 {presented.counts.active} · 需关注 {presented.counts.attention} · 全部 {presented.counts.all}
            </Text>
          ) : null}
          {presented.showTasks ? (
            <View style={styles.filters}>
              {VIEWS.map((item) => {
                const selected = view === item.id;
                return (
                  <Pressable
                    key={item.id}
                    accessibilityRole="button"
                    accessibilityLabel={item.label}
                    accessibilityState={{ selected }}
                    onPress={() => setView(item.id)}
                    style={[styles.filter, selected ? styles.filterOn : null]}
                  >
                    <Text style={selected ? styles.filterOnText : styles.filterText}>{item.label}</Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          {query.isFetching && presented.showTasks ? <Text style={styles.hint}>正在刷新…</Text> : null}
          {presented.showTasks && presented.tasks.length === 0 ? (
            <Text style={styles.hint}>{emptyTasksMessage(view)}</Text>
          ) : null}
          {presented.tasks.map((task) => {
            const taskTarget = buildFolioTaskUrl(site.url, task.id);
            const expanded = expandedTaskId === task.id;
            return (
              <View key={task.id} style={styles.card}>
                <Text style={styles.taskTitle} selectable>{task.title}</Text>
                <Text style={styles.meta}>{task.projectName || "未命名项目"}</Text>
                <Text style={styles.meta}>任务状态 {statusText(task.status)} · 流程 {workflowText(task.workflowState)}</Text>
                {task.attention ? (
                  <Text style={styles.attention}>
                    关注 {attentionText(task.attention)} · 当前阶段 {task.attention.stageName || "—"}
                  </Text>
                ) : null}
                <Text style={styles.meta} selectable>下一步 {task.nextAction || "—"}</Text>
                <Text style={styles.meta}>更新 {formatUpdatedAt(task.updatedAt)}</Text>
                <View style={styles.actions}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`打开任务 ${task.title}`}
                    disabled={!taskTarget.ok}
                    onPress={() => openTask(task.id)}
                    style={[styles.button, !taskTarget.ok ? { opacity: 0.5 } : null]}
                  >
                    <Text style={styles.buttonText}>打开任务</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={expanded ? `收起操作 ${task.title}` : `展开操作 ${task.title}`}
                    accessibilityState={{ expanded }}
                    onPress={() => setExpandedTaskId(expanded ? null : task.id)}
                    style={[styles.button, styles.secondary]}
                  >
                    <Text style={styles.secondaryText}>{expanded ? "收起操作" : "评论 / 编辑 / 关闭"}</Text>
                  </Pressable>
                </View>
                {expanded ? (
                  <TaskActionsPanel taskId={task.id} taskStatus={task.status} theme={theme} layout={layout} />
                ) : null}
              </View>
            );
          })}
          <View style={styles.row}>
            <Text style={styles.label}>Folio 地址</Text>
            <Text style={styles.value} selectable>
              {site.url || "地址无效"}
            </Text>
          </View>
          <View style={styles.row}>
            <Text style={styles.label}>站点来源</Text>
            <Text style={styles.value}>{urlSourceLabel(site.urlSource)}</Text>
          </View>
          {site.healthUrl && site.healthUrl !== site.url ? (
            <View style={styles.row}>
              <Text style={styles.label}>探测地址</Text>
              <Text style={styles.value} selectable>
                {site.healthUrl}
              </Text>
            </View>
          ) : null}
          {site.state === "online" && site.demo !== null ? (
            <View style={styles.row}>
              <Text style={styles.label}>站点模式</Text>
              <Text style={styles.value}>{siteModeLabel(site.demo)}</Text>
            </View>
          ) : null}
          {site.state === "online" && site.sdk ? (
            <View style={styles.row}>
              <Text style={styles.label}>SDK</Text>
              <Text style={styles.value}>{site.sdk}</Text>
            </View>
          ) : null}
          <View style={styles.actions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="打开 Folio"
              disabled={!canOpen}
              onPress={open}
              style={[styles.button, !canOpen ? { opacity: 0.5 } : null]}
            >
              <Text style={styles.buttonText}>打开 Folio</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="复制地址"
              disabled={!canOpen}
              onPress={copy}
              style={[styles.button, styles.secondary, !canOpen ? { opacity: 0.5 } : null]}
            >
              <Text style={styles.secondaryText}>复制地址</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="刷新"
              onPress={() => void query.refetch()}
              style={[styles.button, styles.secondary]}
            >
              <Text style={styles.secondaryText}>刷新</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="指定站点"
              onPress={() => setFormOpen(true)}
              style={[styles.button, styles.secondary]}
            >
              <Text style={styles.secondaryText}>指定站点</Text>
            </Pressable>
            {openSettings ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="插件设置"
                onPress={openSettings}
                style={[styles.button, styles.secondary]}
              >
                <Text style={styles.secondaryText}>插件设置</Text>
              </Pressable>
            ) : null}
          </View>
          {showForm ? <SiteForm theme={theme} layout={layout} onSaved={() => void query.refetch()} /> : null}
          {openError ? <Text style={styles.error}>{openError}</Text> : null}
          {copyError ? <Text style={styles.error}>{copyError}</Text> : null}
          <Text style={styles.hint}>
            任务状态来自 Folio 的任务列表和收件箱。可在卡片内展开评论、编辑基础信息或关闭任务（阶段审批/打回请到 Folio 网页处理）；新建任务可在对话输入栏输入 /folio，或用命令面板打开“新建 Folio 任务”。
          </Text>
          <Text style={styles.hint}>
            未保存站点时，会先用 FOLIO_PLUGIN_URL、FOLIO_BASE_URL 或本机 Folio 配置里的地址。远程站点由你自己的服务提供；这个插件不启动、不停止、也不托管 Folio。
          </Text>
        </>
      ) : null}
    </ScrollView>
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
