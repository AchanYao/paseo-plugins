import {
  type PluginScreenProps,
  type PluginSidebarItemProps,
  useComposers,
  useRpc,
} from "@getpaseo/plugin/client";
import { ScrollView, SidebarRow, copyText } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  COS_ATTACHMENT_SOURCE_ID,
  COS_SCREEN_ID,
  TRIAGE_BUCKETS,
  TRIAGE_BUCKET_LABELS,
  type ExecutiveBriefResult,
  type TriageBucket,
  type TriagedAgent,
  cosBriefGenerateRpc,
  cosFleetSnapshotRpc,
} from "../shared/contract.js";
import {
  type AgentTreeNode,
  buildAgentForest,
  formatContextUsage,
  formatDurationCompact,
} from "../shared/triage.js";
import { AgentPeekDetail } from "./peek-card.js";
import {
  type FleetFilter,
  type FleetViewMode,
  bucketAccentColor,
  bucketBadgeText,
  bucketShortLabel,
  formatClockTime,
  matchesFleetFilter,
  resolveTypography,
} from "./presentation.js";

const FILTER_CHIPS: readonly { id: FleetFilter; label: string }[] = [
  { id: "attention", label: "全部需关注" },
  { id: "needs_permission", label: TRIAGE_BUCKET_LABELS.needs_permission.zh },
  { id: "needs_review", label: TRIAGE_BUCKET_LABELS.needs_review.zh },
  { id: "errored", label: TRIAGE_BUCKET_LABELS.errored.zh },
  { id: "running", label: TRIAGE_BUCKET_LABELS.running.zh },
  { id: "idle", label: TRIAGE_BUCKET_LABELS.idle.zh },
  { id: "all", label: "全部会话" },
];

export function ChiefOfStaffSidebarItem({
  currentScreen,
  openScreen,
  theme,
}: PluginSidebarItemProps) {
  const loadSnapshot = useRpc(cosFleetSnapshotRpc);
  const query = useQuery({
    queryKey: ["chief-of-staff", "fleet", "sidebar"],
    queryFn: () => loadSnapshot({ includeIdle: true }),
    retry: false,
    refetchInterval: 10_000,
  });

  const attentionTotal = query.data?.attentionTotal ?? 0;
  const urgentCount =
    (query.data?.counts.needs_permission ?? 0) + (query.data?.counts.errored ?? 0);
  const runningCount = query.data?.counts.running ?? 0;

  const trailing = useMemo(() => {
    if (attentionTotal > 0) {
      const bg = urgentCount > 0 ? theme.colors.statusDanger : theme.colors.statusWarning;
      return (
        <View
          style={{
            minWidth: 20,
            paddingHorizontal: 6,
            paddingVertical: 2,
            borderRadius: 999,
            backgroundColor: bg,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text
            style={{
              color: theme.colors.accentForeground,
              fontSize: theme.fontSize?.sm ? Math.max(10, theme.fontSize.sm - 1) : 11,
              fontWeight: "700",
            }}
          >
            {attentionTotal > 99 ? "99+" : String(attentionTotal)}
          </Text>
        </View>
      );
    }
    if (runningCount > 0) {
      return (
        <View
          style={{
            minWidth: 20,
            paddingHorizontal: 6,
            paddingVertical: 2,
            borderRadius: 999,
            backgroundColor: theme.colors.surface2,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text
            style={{
              color: theme.colors.statusSuccess,
              fontSize: theme.fontSize?.sm ? Math.max(10, theme.fontSize.sm - 1) : 11,
              fontWeight: "600",
            }}
          >
            {runningCount}
          </Text>
        </View>
      );
    }
    return undefined;
  }, [attentionTotal, urgentCount, runningCount, theme]);

  return (
    <SidebarRow
      icon="Radar"
      label="幕僚长 Chief of Staff"
      active={currentScreen?.screenId === COS_SCREEN_ID}
      onPress={() => openScreen({ screenId: COS_SCREEN_ID })}
      trailing={trailing}
    />
  );
}

export function ChiefOfStaffScreen({
  theme,
  layout,
  navigation,
  openSettings,
}: PluginScreenProps & { openSettings?: () => void }) {
  const loadSnapshot = useRpc(cosFleetSnapshotRpc);
  const generateBriefRpc = useRpc(cosBriefGenerateRpc);
  const focusedComposers = useComposers({ focused: true });

  const [filter, setFilter] = useState<FleetFilter>("all");
  const [viewMode, setViewMode] = useState<FleetViewMode>("tree");
  const [idleExpanded, setIdleExpanded] = useState(false);
  const [collapsedTrees, setCollapsedTrees] = useState<ReadonlySet<string>>(() => new Set());
  const [peekedIds, setPeekedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [briefNotice, setBriefNotice] = useState<{ tone: "info" | "error"; text: string } | null>(
    null,
  );

  const typo = useMemo(() => resolveTypography(theme, layout.compact), [theme, layout.compact]);

  const snapshotQuery = useQuery({
    queryKey: ["chief-of-staff", "fleet", "main"],
    queryFn: () => loadSnapshot({ includeIdle: true }),
    retry: false,
    refetchInterval: 8_000,
  });

  const briefMutation = useMutation({
    mutationFn: () => generateBriefRpc({ includeIdle: idleExpanded, attentionOnly: false }),
    onSuccess: () => {
      setBriefNotice(null);
    },
    onError: (err) => {
      setBriefNotice({
        tone: "error",
        text: `简报生成失败：${err instanceof Error ? err.message : String(err)}`,
      });
    },
  });

  const togglePeek = useCallback((agentId: string) => {
    setPeekedIds((prev) => {
      const next = new Set(prev);
      if (next.has(agentId)) next.delete(agentId);
      else next.add(agentId);
      return next;
    });
  }, []);

  const toggleTreeCollapse = useCallback((rootId: string) => {
    setCollapsedTrees((prev) => {
      const next = new Set(prev);
      if (next.has(rootId)) next.delete(rootId);
      else next.add(rootId);
      return next;
    });
  }, []);

  const handleCopyBrief = useCallback(async (brief: ExecutiveBriefResult) => {
    try {
      await copyText(brief.markdown);
      setBriefNotice({ tone: "info", text: "已复制 Markdown 全局简报到剪贴板。" });
    } catch (err) {
      setBriefNotice({
        tone: "error",
        text: `复制失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }, []);

  const handleAttachBrief = useCallback(
    async (brief: ExecutiveBriefResult) => {
      const target = focusedComposers[0];
      if (!target) {
        setBriefNotice({
          tone: "error",
          text: "当前没有聚焦的对话输入框。请先打开任意 Agent 会话，或在输入框附件菜单中选择「幕僚长全局简报」。",
        });
        return;
      }
      try {
        target.addAttachment({
          sourceId: COS_ATTACHMENT_SOURCE_ID,
          item: {
            id: `brief-${Date.now()}`,
            identifier: "COS-BRIEF",
            title: brief.title,
            subtitle: `生成于 ${formatClockTime(brief.generatedAt)}`,
            url: "paseo://chief-of-staff/brief/all",
            text: brief.markdown,
            resourceType: "chief-of-staff-brief",
          },
        });
        await target.focus();
        setBriefNotice({ tone: "info", text: "已将此刻全局简报附加到当前聚焦的对话输入框。" });
      } catch (err) {
        setBriefNotice({
          tone: "error",
          text: `附加失败：${err instanceof Error ? err.message : String(err)}`,
        });
      }
    },
    [focusedComposers],
  );

  const snapshot = snapshotQuery.data;

  const filteredAgents = useMemo(() => {
    const all = snapshot?.agents ?? [];
    return all.filter((agent) => matchesFleetFilter(agent, filter));
  }, [snapshot?.agents, filter]);

  const forest = useMemo(() => buildAgentForest(filteredAgents), [filteredAgents]);

  const activeForest = useMemo(
    () => (filter === "idle" ? forest : forest.filter((root) => root.activeCount > 0)),
    [forest, filter],
  );
  const idleForest = useMemo(
    () => (filter === "idle" ? [] : forest.filter((root) => root.activeCount === 0)),
    [forest, filter],
  );
  const idleTreeAgentCount = useMemo(() => {
    const countNodes = (node: AgentTreeNode): number =>
      1 + node.children.reduce((sum, child) => sum + countNodes(child), 0);
    return idleForest.reduce((sum, root) => sum + countNodes(root), 0);
  }, [idleForest]);

  const agentsByBucket = useMemo(() => {
    const map = new Map<TriageBucket, TriagedAgent[]>();
    for (const bucket of TRIAGE_BUCKETS) map.set(bucket, []);
    for (const agent of filteredAgents) {
      map.get(agent.bucket)!.push(agent);
    }
    return map;
  }, [filteredAgents]);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        screen: { flex: 1, backgroundColor: theme.colors.surface0 },
        content: {
          padding: layout.compact ? 14 : 22,
          gap: layout.compact ? 12 : 16,
        },
        headerRow: {
          flexDirection: layout.compact ? "column" : "row",
          alignItems: layout.compact ? "flex-start" : "center",
          justifyContent: "space-between",
          gap: 10,
        },
        titleGroup: { gap: 4 },
        title: {
          color: theme.colors.foreground,
          fontSize: typo.xl,
          fontWeight: "700",
        },
        subtitle: {
          color: theme.colors.foregroundMuted,
          fontSize: typo.sm,
        },
        topActions: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
        },
        primaryBtn: {
          paddingVertical: 8,
          paddingHorizontal: 14,
          borderRadius: 8,
          backgroundColor: theme.colors.accent,
        },
        primaryBtnText: {
          color: theme.colors.accentForeground,
          fontSize: typo.base,
          fontWeight: "600",
        },
        secondaryBtn: {
          paddingVertical: 8,
          paddingHorizontal: 12,
          borderRadius: 8,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        secondaryBtnText: {
          color: theme.colors.foreground,
          fontSize: typo.base,
          fontWeight: "600",
        },
        kpiGrid: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
        },
        kpiCard: {
          minWidth: layout.compact ? 92 : 112,
          flexGrow: 1,
          paddingVertical: 10,
          paddingHorizontal: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 2,
        },
        kpiCount: {
          fontSize: typo.xl,
          fontWeight: "700",
        },
        kpiLabel: {
          color: theme.colors.foregroundMuted,
          fontSize: typo.sm,
        },
        toolbar: {
          gap: 8,
        },
        chipRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 6,
        },
        chip: {
          paddingVertical: 6,
          paddingHorizontal: 10,
          borderRadius: 999,
          backgroundColor: theme.colors.surface2,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        chipSelected: {
          backgroundColor: theme.colors.accent,
          borderColor: theme.colors.accent,
        },
        chipText: {
          color: theme.colors.foreground,
          fontSize: typo.sm,
          fontWeight: "600",
        },
        chipSelectedText: {
          color: theme.colors.accentForeground,
          fontSize: typo.sm,
          fontWeight: "600",
        },
        briefCard: {
          padding: layout.compact ? 12 : 16,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.accent,
          backgroundColor: theme.colors.surface1,
          gap: 10,
        },
        briefHeader: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
        },
        briefTitle: {
          color: theme.colors.foreground,
          fontSize: typo.lg,
          fontWeight: "700",
        },
        briefBody: {
          padding: 12,
          borderRadius: 8,
          backgroundColor: theme.colors.surface0,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        briefMarkdown: {
          color: theme.colors.foreground,
          fontSize: typo.code,
          lineHeight: Math.round(typo.code * 1.55),
        },
        sectionHeader: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingVertical: 6,
          gap: 8,
        },
        sectionTitle: {
          color: theme.colors.foreground,
          fontSize: typo.lg,
          fontWeight: "700",
        },
        agentCard: {
          padding: layout.compact ? 10 : 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          gap: 6,
        },
        cardTop: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
        },
        badge: {
          paddingVertical: 2,
          paddingHorizontal: 8,
          borderRadius: 999,
          borderWidth: 1,
        },
        badgeText: {
          fontSize: typo.sm,
          fontWeight: "700",
        },
        agentTitle: {
          color: theme.colors.foreground,
          fontSize: typo.base,
          fontWeight: "700",
          flex: 1,
        },
        reason: {
          color: theme.colors.foreground,
          fontSize: typo.sm,
        },
        meta: {
          color: theme.colors.foregroundMuted,
          fontSize: typo.sm,
          lineHeight: Math.round(typo.sm * 1.45),
        },
        cardActions: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          marginTop: 2,
        },
        smallBtn: {
          paddingVertical: 5,
          paddingHorizontal: 10,
          borderRadius: 6,
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        smallBtnText: {
          color: theme.colors.foreground,
          fontSize: typo.sm,
          fontWeight: "600",
        },
        peekBtn: {
          paddingVertical: 5,
          paddingHorizontal: 10,
          borderRadius: 6,
          backgroundColor: theme.colors.accent,
        },
        peekBtnText: {
          color: theme.colors.accentForeground,
          fontSize: typo.sm,
          fontWeight: "600",
        },
        noticeInfo: {
          color: theme.colors.statusSuccess,
          fontSize: typo.sm,
        },
        noticeError: {
          color: theme.colors.statusDanger,
          fontSize: typo.sm,
        },
        hint: {
          color: theme.colors.foregroundMuted,
          fontSize: typo.sm,
          lineHeight: Math.round(typo.sm * 1.45),
        },
      }),
    [theme, layout.compact, typo],
  );

  const chipCount = (id: FleetFilter): number => {
    if (!snapshot) return 0;
    if (id === "all") return snapshot.totalAgents;
    if (id === "attention") return snapshot.attentionTotal;
    return snapshot.counts[id];
  };

  const renderAgentCard = (
    agent: TriagedAgent,
    options: { depth?: number; childCount?: number; collapsed?: boolean; onToggleCollapse?: () => void } = {},
  ) => {
    const depth = options.depth ?? 0;
    const isPeeked = peekedIds.has(agent.id);
    const accent = bucketAccentColor(theme, agent.bucket);
    const indentPx = Math.min(depth, 4) * (layout.compact ? 12 : 18);

    return (
      <View key={agent.id} style={[styles.agentCard, indentPx > 0 ? { marginLeft: indentPx } : null]}>
        <View style={styles.cardTop}>
          <View style={[styles.badge, { borderColor: accent }]}>
            <Text style={[styles.badgeText, { color: accent }]}>
              {bucketBadgeText(agent.bucket)}
            </Text>
          </View>
          <Text style={styles.agentTitle} numberOfLines={1} selectable>
            {depth > 0 ? "↳ " : ""}
            {agent.title}
          </Text>
          {agent.cycleBroken ? (
            <Text style={[styles.meta, { color: theme.colors.statusWarning }]}>已断开循环父链</Text>
          ) : null}
        </View>

        <Text style={styles.reason} numberOfLines={2}>
          {agent.bucketReason}
        </Text>

        <Text style={styles.meta} numberOfLines={2}>
          {[
            agent.workspaceName
              ? agent.workspaceBranch
                ? `${agent.workspaceName} (${agent.workspaceBranch})`
                : agent.workspaceName
              : null,
            agent.model ?? agent.provider,
            `上下文 ${formatContextUsage(agent.tokenUsage)}`,
            `耗时 ${formatDurationCompact(agent.elapsedMs)}`,
            agent.descendantCount > 0 ? `子代理 ${agent.descendantCount}` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>

        <View style={styles.cardActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${isPeeked ? "收起进展" : "窥视最新进展"} ${agent.title}`}
            onPress={() => togglePeek(agent.id)}
            style={isPeeked ? styles.smallBtn : styles.peekBtn}
          >
            <Text style={isPeeked ? styles.smallBtnText : styles.peekBtnText}>
              {isPeeked ? "收起进展" : "窥视最新进展"}
            </Text>
          </Pressable>

          {options.onToggleCollapse && (options.childCount ?? 0) > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${options.collapsed ? "展开" : "折叠"} ${agent.title} 的子代理`}
              onPress={options.onToggleCollapse}
              style={styles.smallBtn}
            >
              <Text style={styles.smallBtnText}>
                {options.collapsed
                  ? `展开子代理 (${options.childCount})`
                  : `折叠子代理 (${options.childCount})`}
              </Text>
            </Pressable>
          ) : null}

          {navigation ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`打开会话 ${agent.title}`}
              onPress={() => navigation.openAgent({ agentId: agent.id })}
              style={styles.smallBtn}
            >
              <Text style={styles.smallBtnText}>跳转会话</Text>
            </Pressable>
          ) : null}
        </View>

        {isPeeked ? (
          <AgentPeekDetail agentId={agent.id} theme={theme} compact={layout.compact} />
        ) : null}
      </View>
    );
  };

  const renderTree = (node: AgentTreeNode, depth: number) => {
    const isCollapsed = collapsedTrees.has(node.agent.id);
    return (
      <View key={node.agent.id} style={{ gap: 8 }}>
        {renderAgentCard(node.agent, {
          depth,
          childCount: node.children.length,
          collapsed: isCollapsed,
          onToggleCollapse:
            node.children.length > 0 ? () => toggleTreeCollapse(node.agent.id) : undefined,
        })}
        {!isCollapsed ? node.children.map((child) => renderTree(child, depth + 1)) : null}
      </View>
    );
  };

  return (
    <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
      <View style={styles.headerRow}>
        <View style={styles.titleGroup}>
          <Text style={styles.title}>幕僚长 Chief of Staff</Text>
          <Text style={styles.subtitle}>
            多 Agent 注意力分诊 · 多级子代理树 · 战情简报
            {snapshot ? ` · 更新于 ${formatClockTime(snapshot.generatedAt)}` : ""}
          </Text>
        </View>

        <View style={styles.topActions}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="生成此刻全局简报"
            disabled={briefMutation.isPending}
            onPress={() => briefMutation.mutate()}
            style={[styles.primaryBtn, briefMutation.isPending ? { opacity: 0.6 } : null]}
          >
            <Text style={styles.primaryBtnText}>
              {briefMutation.isPending ? "生成简报中…" : "生成此刻全局简报"}
            </Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="刷新舰队态势"
            onPress={() => void snapshotQuery.refetch()}
            style={styles.secondaryBtn}
          >
            <Text style={styles.secondaryBtnText}>
              {snapshotQuery.isFetching ? "刷新中…" : "刷新"}
            </Text>
          </Pressable>

          {openSettings ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="幕僚长设置"
              onPress={openSettings}
              style={styles.secondaryBtn}
            >
              <Text style={styles.secondaryBtnText}>设置</Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {snapshotQuery.isError ? (
        <Text style={styles.noticeError}>
          无法读取舰队态势：
          {snapshotQuery.error instanceof Error
            ? snapshotQuery.error.message
            : String(snapshotQuery.error)}
        </Text>
      ) : null}

      {snapshot ? (
        <View style={styles.kpiGrid}>
          {TRIAGE_BUCKETS.map((bucket) => {
            const count = snapshot.counts[bucket];
            const accent = bucketAccentColor(theme, bucket);
            return (
              <Pressable
                key={bucket}
                accessibilityRole="button"
                accessibilityLabel={`筛选 ${bucketBadgeText(bucket)}，当前 ${count} 个`}
                onPress={() => {
                  setFilter(bucket);
                  if (bucket === "idle") setIdleExpanded(true);
                }}
                style={styles.kpiCard}
              >
                <Text style={[styles.kpiCount, { color: count > 0 ? accent : theme.colors.foregroundMuted }]}>
                  {count}
                </Text>
                <Text style={styles.kpiLabel}>{bucketBadgeText(bucket)}</Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {briefMutation.data ? (
        <View style={styles.briefCard}>
          <View style={styles.briefHeader}>
            <Text style={styles.briefTitle}>{briefMutation.data.title}</Text>
            <View style={styles.topActions}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="复制简报 Markdown"
                onPress={() => void handleCopyBrief(briefMutation.data!)}
                style={styles.secondaryBtn}
              >
                <Text style={styles.secondaryBtnText}>复制 Markdown</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="附加简报到当前对话"
                onPress={() => void handleAttachBrief(briefMutation.data!)}
                style={styles.primaryBtn}
              >
                <Text style={styles.primaryBtnText}>附加到当前对话</Text>
              </Pressable>
            </View>
          </View>

          {briefNotice ? (
            <Text style={briefNotice.tone === "error" ? styles.noticeError : styles.noticeInfo}>
              {briefNotice.text}
            </Text>
          ) : null}

          <View style={styles.briefBody}>
            <Text style={styles.briefMarkdown} selectable>
              {briefMutation.data.markdown}
            </Text>
          </View>
        </View>
      ) : briefNotice ? (
        <Text style={briefNotice.tone === "error" ? styles.noticeError : styles.noticeInfo}>
          {briefNotice.text}
        </Text>
      ) : null}

      <View style={styles.toolbar}>
        <View style={styles.chipRow}>
          {FILTER_CHIPS.map((chip) => {
            const selected = filter === chip.id;
            return (
              <Pressable
                key={chip.id}
                accessibilityRole="button"
                accessibilityLabel={`${chip.label} ${chipCount(chip.id)}`}
                accessibilityState={{ selected }}
                onPress={() => {
                  setFilter(chip.id);
                  if (chip.id === "idle") setIdleExpanded(true);
                }}
                style={[styles.chip, selected ? styles.chipSelected : null]}
              >
                <Text style={selected ? styles.chipSelectedText : styles.chipText}>
                  {chip.label} ({chipCount(chip.id)})
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={styles.chipRow}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="切换到委派树视图"
            accessibilityState={{ selected: viewMode === "tree" }}
            onPress={() => setViewMode("tree")}
            style={[styles.chip, viewMode === "tree" ? styles.chipSelected : null]}
          >
            <Text style={viewMode === "tree" ? styles.chipSelectedText : styles.chipText}>
              委派树视图
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="切换到优先级分桶视图"
            accessibilityState={{ selected: viewMode === "buckets" }}
            onPress={() => setViewMode("buckets")}
            style={[styles.chip, viewMode === "buckets" ? styles.chipSelected : null]}
          >
            <Text style={viewMode === "buckets" ? styles.chipSelectedText : styles.chipText}>
              优先级分桶视图
            </Text>
          </Pressable>
        </View>
      </View>

      {snapshotQuery.isPending ? <Text style={styles.hint}>正在采集实时会话舰队…</Text> : null}

      {snapshot && viewMode === "tree" ? (
        <View style={{ gap: 10 }}>
          {activeForest.length === 0 && idleForest.length === 0 ? (
            <Text style={styles.hint}>当前筛选条件下没有匹配的会话。</Text>
          ) : null}

          {activeForest.map((root) => renderTree(root, 0))}

          {idleForest.length > 0 ? (
            <View style={{ gap: 8, marginTop: 4 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  idleExpanded
                    ? `折叠空闲归档会话 (${idleTreeAgentCount})`
                    : `展开空闲归档会话 (${idleTreeAgentCount})`
                }
                onPress={() => setIdleExpanded((v) => !v)}
                style={styles.sectionHeader}
              >
                <Text style={styles.sectionTitle}>
                  {idleExpanded ? "▾" : "▸"} 空闲归档 ({idleTreeAgentCount})
                </Text>
                <Text style={styles.hint}>{idleExpanded ? "点击折叠" : "默认折叠 · 点击展开"}</Text>
              </Pressable>
              {idleExpanded ? idleForest.map((root) => renderTree(root, 0)) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      {snapshot && viewMode === "buckets" ? (
        <View style={{ gap: 12 }}>
          {filteredAgents.length === 0 ? (
            <Text style={styles.hint}>当前筛选条件下没有匹配的会话。</Text>
          ) : null}
          {TRIAGE_BUCKETS.map((bucket) => {
            const list = agentsByBucket.get(bucket) ?? [];
            if (list.length === 0) return null;
            const isIdleBucket = bucket === "idle" && filter !== "idle";
            const collapsed = isIdleBucket && !idleExpanded;

            return (
              <View key={bucket} style={{ gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${bucketBadgeText(bucket)} ${list.length} 个`}
                  disabled={!isIdleBucket}
                  onPress={() => {
                    if (isIdleBucket) setIdleExpanded((v) => !v);
                  }}
                  style={styles.sectionHeader}
                >
                  <Text
                    style={[
                      styles.sectionTitle,
                      { color: bucketAccentColor(theme, bucket) },
                    ]}
                  >
                    {isIdleBucket ? (collapsed ? "▸ " : "▾ ") : ""}
                    {bucketBadgeText(bucket)} ({list.length})
                  </Text>
                  {isIdleBucket ? (
                    <Text style={styles.hint}>{collapsed ? "默认折叠 · 点击展开" : "点击折叠"}</Text>
                  ) : (
                    <Text style={styles.hint}>{bucketShortLabel(bucket)}</Text>
                  )}
                </Pressable>

                {!collapsed ? list.map((agent) => renderAgentCard(agent, { depth: 0 })) : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </ScrollView>
  );
}
