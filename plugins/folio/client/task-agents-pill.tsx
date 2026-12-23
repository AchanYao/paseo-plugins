import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  openExternalUrl,
  useAgent,
  useAgents,
  useRpc,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon, ProviderIcon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  FOLIO_TASK_ID_LABEL,
  folioTaskAgentsRpc,
  type FolioTaskAgentItem,
} from "../shared/task-agents.js";
import { buildFolioTaskUrl } from "../shared/url.js";
import {
  type LiveGroupCounts,
  type StatusTone,
  canOpenTaskAgent,
  computeEffectiveCounts,
  executeTaskAgentOpenAction,
  formatPillAccessibilityTitle,
  formatPopoverSummaryLine,
  formatTaskAgentsPillLabel,
  itemPrimaryTitle,
  itemSecondaryLine,
  itemStatusMeta,
  overlayLiveAgentSnapshot,
  providerIconId,
} from "./task-agents-logic.js";

function toneColor(theme: PluginTheme, tone: StatusTone): string {
  if (tone === "success") return theme.colors.statusSuccess;
  if (tone === "warning") return theme.colors.statusWarning;
  if (tone === "danger") return theme.colors.statusDanger;
  if (tone === "accent") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

function summarizeLiveGroups(
  groups: ReadonlyArray<{ key: string; items: readonly unknown[] }>,
): LiveGroupCounts {
  let running = 0;
  let attention = 0;
  let error = 0;
  let liveTotal = 0;
  for (const group of groups) {
    const count = group.items.length;
    liveTotal += count;
    if (group.key === "attention") attention += count;
    else if (group.key === "running" || group.key === "initializing") running += count;
    else if (group.key === "error") error += count;
  }
  return { running, attention, error, liveTotal };
}

function TaskAgentRow({
  item,
  currentWorkspaceId,
  theme,
  onPress,
}: {
  item: FolioTaskAgentItem;
  currentWorkspaceId: string;
  theme: PluginTheme;
  onPress: (resolved: FolioTaskAgentItem) => void;
}) {
  const live = useAgent(item.agentId, (agent) => ({
    status: agent.status,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    backgroundWorkCount: agent.backgroundWork.count,
    title: agent.title,
    model: agent.model,
    provider: agent.provider,
    workspaceId: agent.workspaceId,
    lastActivityAt: agent.lastActivityAt,
  }));

  const resolved = useMemo(
    () => overlayLiveAgentSnapshot(item, live),
    [item, live],
  );
  const status = itemStatusMeta(resolved);
  const dotColor = toneColor(theme, status.tone);
  const primary = itemPrimaryTitle(resolved);
  const secondary = itemSecondaryLine(resolved, currentWorkspaceId);
  const openable = canOpenTaskAgent(resolved);
  const baseFont = theme.fontSize?.base ?? 14;
  const smFont = theme.fontSize?.sm ?? 12;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${primary}，${status.label}${resolved.isCurrent ? "，当前会话" : ""}`}
      onPress={() => onPress(resolved)}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 6,
        marginHorizontal: 4,
        backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        opacity: resolved.availability === "local" ? 1 : 0.72,
      })}
    >
      <View style={{ width: 20, height: 20, alignItems: "center", justifyContent: "center" }}>
        <ProviderIcon
          provider={providerIconId(resolved.provider)}
          size={16}
          color={theme.colors.foregroundMuted}
        />
        <View
          style={{
            position: "absolute",
            right: -1,
            bottom: -1,
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: dotColor,
            borderWidth: 1.5,
            borderColor: theme.colors.surface0,
          }}
        />
      </View>

      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
          <Text
            numberOfLines={1}
            style={{
              flexShrink: 1,
              color: theme.colors.foreground,
              fontSize: baseFont - 1,
              fontWeight: resolved.isCurrent ? "600" : "500",
            }}
          >
            {primary}
          </Text>
          {resolved.isCurrent ? (
            <View
              style={{
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: theme.colors.accent,
              }}
            >
              <Text
                style={{
                  color: theme.colors.accentForeground,
                  fontSize: Math.max(10, smFont - 2),
                  fontWeight: "600",
                }}
              >
                当前
              </Text>
            </View>
          ) : null}
          {resolved.kind === "source" ? (
            <View
              style={{
                paddingHorizontal: 5,
                paddingVertical: 1,
                borderRadius: 4,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: Math.max(10, smFont - 2),
                  fontWeight: "500",
                }}
              >
                来源
              </Text>
            </View>
          ) : null}
        </View>
        <Text
          numberOfLines={1}
          style={{
            color:
              status.tone === "danger"
                ? theme.colors.statusDanger
                : status.tone === "warning"
                  ? theme.colors.statusWarning
                  : theme.colors.foregroundMuted,
            fontSize: smFont - 0.5,
          }}
        >
          {secondary}
        </Text>
      </View>

      <View style={{ flexShrink: 0, alignItems: "flex-end", justifyContent: "center" }}>
        {openable ? (
          <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
        ) : resolved.availability === "remote" ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
            其他主机
          </Text>
        ) : resolved.availability === "unavailable" ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
            不可用
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

function ActiveFolioTaskAgentsPopover({
  workspaceId,
  agentId,
  taskId,
  host,
  close,
  theme,
  layout,
}: PluginComposerPillPopoverProps & { taskId: string }) {
  const loadTaskAgents = useRpc(folioTaskAgentsRpc);
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const [notice, setNotice] = useState("");
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const baseFont = theme.fontSize?.base ?? 14;
  const smFont = theme.fontSize?.sm ?? 12;

  const query = useQuery({
    queryKey: ["folio", "task-agents", taskId, agentId],
    queryFn: () => loadTaskAgents({ taskId, currentAgentId: agentId }),
    retry: false,
    refetchInterval: 10_000,
    staleTime: 3_000,
  });

  const liveGroups = useAgents({
    where: (agent) => agent.labels?.[FOLIO_TASK_ID_LABEL]?.trim() === taskId,
    groupBy: (agent) => (agent.requiresAttention ? "attention" : agent.status),
  });
  const effectiveCounts = useMemo(
    () => computeEffectiveCounts(query.data?.counts ?? null, summarizeLiveGroups(liveGroups)),
    [query.data?.counts, liveGroups],
  );

  const handleRowPress = useCallback(
    (item: FolioTaskAgentItem) => {
      void executeTaskAgentOpenAction({
        item,
        currentWorkspaceId: workspaceId,
        hostId: host.id,
        openWorkspaceAgent: (targetAgentId) => {
          workspaceLayout.open({ panelId: "paseo/agent", params: { agentId: targetAgentId } });
        },
        openUrl: (url) => openExternalUrl(url),
        close,
        setNotice,
        isMounted: () => mountedRef.current,
      });
    },
    [close, host.id, workspaceId, workspaceLayout],
  );

  const data = query.data;
  const items = data?.items ?? [];
  const taskLink = buildFolioTaskUrl(data?.folioUrl ?? "", taskId);
  const handleOpenTask = useCallback(() => {
    if (!taskLink.ok) {
      setNotice(
        !query.isPending
          ? `未配置或非法 Folio 站点地址：${taskLink.message}`
          : "正在读取 Folio 站点地址…",
      );
      return;
    }
    setNotice("");
    openExternalUrl(taskLink.url).catch((error: unknown) => {
      setNotice(error instanceof Error ? error.message : "无法打开 Folio 任务详情。");
    });
  }, [query.isPending, taskLink]);

  return (
    <View
      style={{
        flex: 1,
        minHeight: 0,
        minWidth: layout.compact ? undefined : 300,
        backgroundColor: theme.colors.surface0,
      }}
    >
      <View
        style={{
          paddingHorizontal: 12,
          paddingTop: 10,
          paddingBottom: 8,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          gap: 3,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
            <Icon name="Workflow" size={14} color={theme.colors.foregroundMuted} />
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                color: theme.colors.foreground,
                fontSize: baseFont,
                fontWeight: "600",
              }}
            >
              {data?.taskTitle || `任务 ${taskId}`}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="在浏览器打开 Folio 任务"
              disabled={!taskLink.ok && !query.isPending}
              onPress={handleOpenTask}
              style={({ pressed }) => ({
                padding: 4,
                borderRadius: 6,
                backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                opacity: taskLink.ok ? 1 : 0.45,
              })}
            >
              <Icon name="ExternalLink" size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="刷新同任务会话"
              disabled={query.isFetching}
              onPress={() => {
                setNotice("");
                void query.refetch();
              }}
              style={({ pressed }) => ({
                padding: 4,
                borderRadius: 6,
                backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                opacity: query.isFetching ? 0.5 : 1,
              })}
            >
              <Icon name="RefreshCw" size={13} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        </View>
        <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
          {effectiveCounts
            ? formatPopoverSummaryLine(effectiveCounts)
            : `任务编号 ${taskId}`}
        </Text>
      </View>

      {data?.folioState === "degraded" ? (
        <View
          style={{
            paddingHorizontal: 12,
            paddingVertical: 6,
            backgroundColor: theme.colors.surface2,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
          }}
        >
          <Text numberOfLines={2} style={{ color: theme.colors.statusWarning, fontSize: smFont - 0.5 }}>
            已降级为本主机视图：{data.folioMessage || "暂时无法读取 Folio 任务详情。"}
          </Text>
        </View>
      ) : null}

      {notice ? (
        <View
          style={{
            paddingHorizontal: 12,
            paddingVertical: 6,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            backgroundColor: theme.colors.surface2,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
          }}
        >
          <Text numberOfLines={2} style={{ flex: 1, color: theme.colors.statusWarning, fontSize: smFont - 0.5 }}>
            {notice}
          </Text>
          <Pressable accessibilityRole="button" accessibilityLabel="关闭提示" onPress={() => setNotice("")}>
            <Icon name="X" size={13} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : null}

      <ScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ paddingVertical: 4 }}>
        {query.isPending ? (
          <Text style={{ padding: 12, color: theme.colors.foregroundMuted, fontSize: smFont }}>
            正在读取同任务会话…
          </Text>
        ) : null}
        {query.isError ? (
          <Text style={{ padding: 12, color: theme.colors.statusDanger, fontSize: smFont }}>
            读取失败：{query.error instanceof Error ? query.error.message : String(query.error)}
          </Text>
        ) : null}
        {!query.isPending && !query.isError && items.length === 0 ? (
          <Text style={{ padding: 12, color: theme.colors.foregroundMuted, fontSize: smFont }}>
            暂未发现其他关联会话。
          </Text>
        ) : null}
        {items.map((item) => (
          <TaskAgentRow
            key={item.agentId}
            item={item}
            currentWorkspaceId={workspaceId}
            theme={theme}
            onPress={handleRowPress}
          />
        ))}
      </ScrollView>
    </View>
  );
}

export function FolioTaskAgentsPopover(props: PluginComposerPillPopoverProps) {
  const taskId = useAgent(props.agentId, (agent) => agent.labels?.[FOLIO_TASK_ID_LABEL]?.trim() ?? "") ?? "";
  if (!taskId) {
    return (
      <View style={{ padding: 12, backgroundColor: props.theme.colors.surface0 }}>
        <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: props.theme.fontSize?.sm ?? 12 }}>
          当前会话未关联 Folio 任务。
        </Text>
      </View>
    );
  }
  return <ActiveFolioTaskAgentsPopover {...props} taskId={taskId} />;
}

function ActiveFolioTaskAgentsPill({
  agentId,
  taskId,
  openPopover,
}: PluginComposerPillItemProps & { taskId: string }) {
  const loadTaskAgents = useRpc(folioTaskAgentsRpc);
  const query = useQuery({
    queryKey: ["folio", "task-agents", taskId, agentId],
    queryFn: () => loadTaskAgents({ taskId, currentAgentId: agentId }),
    retry: false,
    refetchInterval: 10_000,
    staleTime: 3_000,
  });

  const liveGroups = useAgents({
    where: (agent) => agent.labels?.[FOLIO_TASK_ID_LABEL]?.trim() === taskId,
    groupBy: (agent) => (agent.requiresAttention ? "attention" : agent.status),
  });
  const effectiveCounts = useMemo(
    () => computeEffectiveCounts(query.data?.counts ?? null, summarizeLiveGroups(liveGroups)),
    [query.data?.counts, liveGroups],
  );

  if (!ComposerPill) return null;

  const label = formatTaskAgentsPillLabel(effectiveCounts);
  const title = formatPillAccessibilityTitle({
    taskId,
    counts: effectiveCounts,
    folioState: query.data?.folioState ?? null,
  });

  return (
    <ComposerPill
      icon="Workflow"
      label={label}
      title={title}
      onPress={() => openPopover(FolioTaskAgentsPopover)}
    />
  );
}

/** Renders a composer pill only for agents carrying `folio.task_id`; non-Folio sessions run no queries. */
export function FolioTaskAgentsPill(props: PluginComposerPillItemProps) {
  const taskId = useAgent(props.agentId, (agent) => agent.labels?.[FOLIO_TASK_ID_LABEL]?.trim() ?? "") ?? "";
  if (!taskId) return null;
  return <ActiveFolioTaskAgentsPill {...props} taskId={taskId} />;
}
