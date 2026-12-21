import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { cosAgentPeekRpc } from "../shared/contract.js";
import { formatContextUsage, formatDurationCompact, formatTokenCount } from "../shared/triage.js";
import { activityKindLabel, formatClockTime, resolveTypography } from "./presentation.js";

export interface AgentPeekDetailProps {
  agentId: string;
  theme: PluginTheme;
  compact: boolean;
}

export function AgentPeekDetail({ agentId, theme, compact }: AgentPeekDetailProps) {
  const peekRpc = useRpc(cosAgentPeekRpc);
  const typo = useMemo(() => resolveTypography(theme, compact), [theme, compact]);

  const query = useQuery({
    queryKey: ["chief-of-staff", "peek", agentId],
    queryFn: () => peekRpc({ agentId, maxChars: 520 }),
    retry: false,
    staleTime: 4_000,
  });

  const styles = useMemo(
    () =>
      StyleSheet.create({
        box: {
          marginTop: 8,
          padding: compact ? 10 : 12,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 6,
        },
        header: {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        },
        headerMeta: {
          color: theme.colors.foregroundMuted,
          fontSize: typo.sm,
          fontWeight: "600",
          flex: 1,
        },
        refreshBtn: {
          paddingVertical: 3,
          paddingHorizontal: 8,
          borderRadius: 6,
          backgroundColor: theme.colors.surface2,
        },
        refreshText: {
          color: theme.colors.foreground,
          fontSize: typo.sm,
        },
        summary: {
          color: theme.colors.foreground,
          fontSize: typo.base,
          lineHeight: Math.round(typo.base * 1.45),
        },
        usageRow: {
          flexDirection: "row",
          flexWrap: "wrap",
          gap: 10,
        },
        usageText: {
          color: theme.colors.foregroundMuted,
          fontSize: typo.sm,
        },
        permBox: {
          padding: 8,
          borderRadius: 6,
          backgroundColor: theme.colors.surface2,
          borderLeftWidth: 3,
          borderLeftColor: theme.colors.statusDanger,
          gap: 2,
        },
        permTitle: {
          color: theme.colors.statusDanger,
          fontSize: typo.sm,
          fontWeight: "600",
        },
        permDesc: {
          color: theme.colors.foreground,
          fontSize: typo.sm,
        },
        warning: {
          color: theme.colors.statusWarning,
          fontSize: typo.sm,
        },
        error: {
          color: theme.colors.statusDanger,
          fontSize: typo.sm,
        },
      }),
    [theme, compact, typo],
  );

  if (query.isPending) {
    return (
      <View style={styles.box}>
        <Text style={styles.headerMeta}>正在窥视最新回合进展…</Text>
      </View>
    );
  }

  if (query.isError) {
    return (
      <View style={styles.box}>
        <Text style={styles.error}>
          窥视失败：{query.error instanceof Error ? query.error.message : String(query.error)}
        </Text>
      </View>
    );
  }

  const data = query.data;
  if (!data) return null;

  return (
    <View style={styles.box}>
      <View style={styles.header}>
        <Text style={styles.headerMeta} numberOfLines={1}>
          {activityKindLabel(data.latestActivityKind)}
          {data.latestToolName ? ` · ${data.latestToolName}` : ""}
          {data.latestTimestamp ? ` · ${formatClockTime(data.latestTimestamp)}` : ""}
        </Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`刷新窥视 ${data.title}`}
          onPress={() => void query.refetch()}
          style={styles.refreshBtn}
        >
          <Text style={styles.refreshText}>{query.isFetching ? "刷新中…" : "刷新"}</Text>
        </Pressable>
      </View>

      <Text style={styles.summary} selectable>
        {data.latestTurnSummary}
      </Text>

      <View style={styles.usageRow}>
        <Text style={styles.usageText}>上下文 {formatContextUsage(data.tokenUsage)}</Text>
        <Text style={styles.usageText}>
          输入 {formatTokenCount(data.tokenUsage.inputTokens)} / 输出{" "}
          {formatTokenCount(data.tokenUsage.outputTokens)}
        </Text>
        <Text style={styles.usageText}>耗时 {formatDurationCompact(data.elapsedMs)}</Text>
      </View>

      {data.pendingPermissions.length > 0 ? (
        <View style={styles.permBox}>
          <Text style={styles.permTitle}>
            待审批权限 ({data.pendingPermissions.length})
          </Text>
          {data.pendingPermissions.slice(0, 3).map((perm) => (
            <Text key={perm.id} style={styles.permDesc}>
              • {perm.title}
              {perm.description ? ` — ${perm.description}` : ""}
            </Text>
          ))}
        </View>
      ) : null}

      {data.warning ? <Text style={styles.warning}>提示：{data.warning}</Text> : null}
    </View>
  );
}
