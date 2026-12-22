import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginAgentPanelProps,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginHostNavigationActions,
  type PluginOpenScreenInput,
  useRpc,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  COS_PEEK_PANEL_ID,
  COS_SCREEN_ID,
  cosFleetSnapshotRpc,
} from "../shared/contract.js";
import {
  type AgentTreeNode,
  buildSubagentSubtree,
  formatContextUsage,
  formatDurationCompact,
} from "../shared/triage.js";
import { AgentPeekDetail } from "./peek-card.js";
import {
  bucketAccentColor,
  bucketShortLabel,
  formatSubagentPillLabel,
  resolveTypography,
} from "./presentation.js";

interface SubagentPeekViewProps {
  coordinatorAgentId: string;
  theme: PluginTheme;
  compact: boolean;
  inPopover: boolean;
  navigation?: PluginHostNavigationActions;
  openScreen?: (input: PluginOpenScreenInput) => void;
  onDockPanel?: () => void;
  onClose?: () => void;
}

export function SubagentPeekView({
  coordinatorAgentId,
  theme,
  compact,
  inPopover,
  navigation,
  openScreen,
  onDockPanel,
  onClose,
}: SubagentPeekViewProps) {
  const loadSnapshot = useRpc(cosFleetSnapshotRpc);
  const [peekedIds, setPeekedIds] = useState<ReadonlySet<string>>(() => new Set());
  const typo = useMemo(() => resolveTypography(theme, compact), [theme, compact]);

  const query = useQuery({
    queryKey: ["chief-of-staff", "subtree", coordinatorAgentId],
    queryFn: () => loadSnapshot({ rootAgentId: coordinatorAgentId, includeIdle: true }),
    retry: false,
    refetchInterval: 6_000,
  });

  const subtree = useMemo(
    () => buildSubagentSubtree(query.data?.agents ?? [], coordinatorAgentId),
    [query.data?.agents, coordinatorAgentId],
  );

  const togglePeek = useCallback((id: string) => {
    setPeekedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const styles = useMemo(
    () =>
      StyleSheet.create({
        container: {
          flex: 1,
          minHeight: 0,
          backgroundColor: theme.colors.surface0,
        },
        header: {
          paddingHorizontal: inPopover ? 12 : compact ? 14 : 18,
          paddingTop: inPopover ? 12 : 14,
          paddingBottom: 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          gap: 6,
        },
        headerTop: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        title: {
          color: theme.colors.foreground,
          fontSize: inPopover ? typo.base : typo.lg,
          fontWeight: "700",
          flex: 1,
        },
        headerActions: {
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        },
        smallBtn: {
          paddingVertical: 4,
          paddingHorizontal: 8,
          borderRadius: 6,
          backgroundColor: theme.colors.surface2,
        },
        smallBtnText: {
          color: theme.colors.foreground,
          fontSize: typo.sm,
          fontWeight: "600",
        },
        summaryLine: {
          color: theme.colors.foregroundMuted,
          fontSize: typo.sm,
        },
        scroll: {
          flex: 1,
        },
        scrollContent: {
          padding: inPopover ? 12 : compact ? 14 : 18,
          gap: 10,
        },
        card: {
          padding: 10,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          gap: 5,
        },
        rowTop: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
        },
        badge: {
          paddingVertical: 2,
          paddingHorizontal: 7,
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
          fontWeight: "600",
          flex: 1,
        },
        metaText: {
          color: theme.colors.foregroundMuted,
          fontSize: typo.sm,
          lineHeight: Math.round(typo.sm * 1.4),
        },
        reasonText: {
          color: theme.colors.foreground,
          fontSize: typo.sm,
        },
        cardActions: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 8,
          marginTop: 4,
        },
        peekBtn: {
          paddingVertical: 5,
          paddingHorizontal: 10,
          borderRadius: 6,
          backgroundColor: theme.colors.accent,
        },
        peekBtnActive: {
          backgroundColor: theme.colors.surface1,
          borderWidth: 1,
          borderColor: theme.colors.border,
        },
        peekBtnText: {
          color: theme.colors.accentForeground,
          fontSize: typo.sm,
          fontWeight: "600",
        },
        peekBtnActiveText: {
          color: theme.colors.foreground,
          fontSize: typo.sm,
          fontWeight: "600",
        },
        emptyText: {
          color: theme.colors.foregroundMuted,
          fontSize: typo.base,
          lineHeight: Math.round(typo.base * 1.5),
        },
        errorText: {
          color: theme.colors.statusDanger,
          fontSize: typo.sm,
        },
      }),
    [theme, compact, inPopover, typo],
  );

  const renderNode = (node: AgentTreeNode, depth: number) => {
    const { agent } = node;
    const isPeeked = peekedIds.has(agent.id);
    const accent = bucketAccentColor(theme, agent.bucket);
    const indentPx = Math.min(depth, 4) * (compact ? 10 : 14);

    return (
      <View key={agent.id} style={{ marginLeft: indentPx, gap: 8 }}>
        <View style={styles.card}>
          <View style={styles.rowTop}>
            <View style={[styles.badge, { borderColor: accent }]}>
              <Text style={[styles.badgeText, { color: accent }]}>
                {bucketShortLabel(agent.bucket)}
              </Text>
            </View>
            <Text style={styles.agentTitle} numberOfLines={1}>
              {depth > 0 ? "↳ " : ""}
              {agent.title}
            </Text>
          </View>

          <Text style={styles.reasonText} numberOfLines={2}>
            {agent.bucketReason}
          </Text>

          <Text style={styles.metaText} numberOfLines={2}>
            {[
              agent.model ?? agent.provider,
              `上下文 ${formatContextUsage(agent.tokenUsage)}`,
              `耗时 ${formatDurationCompact(agent.elapsedMs)}`,
              agent.descendantCount > 0 ? `下级 ${agent.descendantCount}` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>

          <View style={styles.cardActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${isPeeked ? "收起窥视" : "窥视最新进展"} ${agent.title}`}
              onPress={() => togglePeek(agent.id)}
              style={[styles.peekBtn, isPeeked ? styles.peekBtnActive : null]}
            >
              <Text style={isPeeked ? styles.peekBtnActiveText : styles.peekBtnText}>
                {isPeeked ? "收起进展" : "窥视最新进展"}
              </Text>
            </Pressable>

            {navigation ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`跳转到 ${agent.title}`}
                onPress={() => {
                  onClose?.();
                  navigation.openAgent({ agentId: agent.id });
                }}
                style={styles.smallBtn}
              >
                <Text style={styles.smallBtnText}>跳转会话</Text>
              </Pressable>
            ) : null}
          </View>

          {isPeeked ? (
            <AgentPeekDetail agentId={agent.id} theme={theme} compact={compact} />
          ) : null}
        </View>

        {node.children.map((child) => renderNode(child, depth + 1))}
      </View>
    );
  };

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <View style={styles.headerTop}>
          <Text style={styles.title} numberOfLines={1}>
            子代理窥视 ({subtree.descendants.length})
          </Text>
          <View style={styles.headerActions}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="刷新子代理列表"
              onPress={() => void query.refetch()}
              style={styles.smallBtn}
            >
              <Text style={styles.smallBtnText}>{query.isFetching ? "刷新中" : "刷新"}</Text>
            </Pressable>
            {onDockPanel ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="停靠到侧栏面板"
                onPress={onDockPanel}
                style={styles.smallBtn}
              >
                <Text style={styles.smallBtnText}>停靠侧栏</Text>
              </Pressable>
            ) : null}
            {typeof openScreen === "function" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="打开幕僚长全局简报"
                onPress={() => {
                  onClose?.();
                  openScreen({ screenId: COS_SCREEN_ID });
                }}
                style={styles.smallBtn}
              >
                <Text style={styles.smallBtnText}>全局简报</Text>
              </Pressable>
            ) : null}
          </View>
        </View>

        <Text style={styles.summaryLine}>
          待批 {subtree.counts.needs_permission} · 待审 {subtree.counts.needs_review} · 阻塞{" "}
          {subtree.counts.errored} · 运行 {subtree.counts.running} · 空闲 {subtree.counts.idle}
        </Text>
      </View>

      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
        {query.isPending ? <Text style={styles.emptyText}>正在加载子代理状态…</Text> : null}
        {query.isError ? (
          <Text style={styles.errorText}>
            加载失败：{query.error instanceof Error ? query.error.message : String(query.error)}
          </Text>
        ) : null}
        {!query.isPending && !query.isError && subtree.forest.length === 0 ? (
          <Text style={styles.emptyText}>
            当前会话尚未派生子代理，或所有子代理均已归档隐藏。
          </Text>
        ) : null}
        {subtree.forest.map((node) => renderNode(node, 0))}
      </ScrollView>
    </View>
  );
}

export function SubagentPeekPopover({
  workspaceId,
  agentId,
  theme,
  layout,
  close,
  openScreen,
}: PluginComposerPillPopoverProps) {
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const handleDockPanel = useCallback(() => {
    close();
    try {
      workspaceLayout.open(
        { panelId: COS_PEEK_PANEL_ID, params: { agentId } },
        { placement: { type: "beside" } },
      );
    } catch {
      openScreen({ screenId: COS_SCREEN_ID });
    }
  }, [agentId, close, openScreen, workspaceLayout]);

  return (
    <SubagentPeekView
      coordinatorAgentId={agentId}
      theme={theme}
      compact={layout.compact}
      inPopover={true}
      openScreen={openScreen}
      onClose={close}
      onDockPanel={handleDockPanel}
    />
  );
}

export function SubagentPeekPill({ agentId, openPopover }: PluginComposerPillItemProps) {
  const loadSnapshot = useRpc(cosFleetSnapshotRpc);

  const query = useQuery({
    queryKey: ["chief-of-staff", "subtree", agentId],
    queryFn: () => loadSnapshot({ rootAgentId: agentId, includeIdle: true }),
    retry: false,
    refetchInterval: 6_000,
    enabled: Boolean(agentId),
  });

  const subtree = useMemo(
    () => buildSubagentSubtree(query.data?.agents ?? [], agentId),
    [query.data?.agents, agentId],
  );

  if (subtree.descendants.length === 0) {
    return null;
  }

  const label = formatSubagentPillLabel(subtree.counts, subtree.descendants.length);

  return (
    <ComposerPill
      icon="GitFork"
      label={label}
      title={`查看并窥视 ${subtree.descendants.length} 个子代理进展`}
      onPress={() => openPopover(SubagentPeekPopover)}
    />
  );
}

export function SubagentPeekPanel({
  params,
  theme,
  layout,
  tab,
  navigation,
  openScreen,
}: PluginAgentPanelProps) {
  const { setTitle } = tab;
  const loadSnapshot = useRpc(cosFleetSnapshotRpc);

  const query = useQuery({
    queryKey: ["chief-of-staff", "subtree", params.agentId],
    queryFn: () => loadSnapshot({ rootAgentId: params.agentId, includeIdle: true }),
    retry: false,
    refetchInterval: 6_000,
  });

  const descendantCount = useMemo(
    () => buildSubagentSubtree(query.data?.agents ?? [], params.agentId).descendants.length,
    [query.data?.agents, params.agentId],
  );

  useEffect(() => {
    setTitle(descendantCount > 0 ? `子代理窥视 (${descendantCount})` : "子代理窥视");
  }, [descendantCount, setTitle]);

  return (
    <SubagentPeekView
      coordinatorAgentId={params.agentId}
      theme={theme}
      compact={layout.compact}
      inPopover={false}
      navigation={navigation}
      openScreen={openScreen}
    />
  );
}
