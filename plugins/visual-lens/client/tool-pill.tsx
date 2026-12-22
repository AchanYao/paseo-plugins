import {
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  useAgent,
  useRpc,
  useSubscription,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView as PaseoScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  visualLensInspectRpc,
  visualLensWatchAgentSub,
} from "../shared/contract.js";
import { formatDurationBadge, type ToolLensCallEntry } from "../shared/tool-lens.js";
import {
  formatSessionToolPillLabel,
  openVisualLensExplorer,
  shouldRefetchOnWatchStatus,
  toneColor,
} from "./logic.js";

const POPOVER_TOOL_ROW_LIMIT = 8;

function pickPopoverToolCalls(calls: readonly ToolLensCallEntry[]): ToolLensCallEntry[] {
  const failed = calls.filter((call) => call.status === "failed");
  const slow = calls.filter((call) => call.status !== "failed" && call.isSlow);
  const rest = calls.filter((call) => call.status !== "failed" && !call.isSlow).reverse();
  return [...failed, ...slow, ...rest].slice(0, POPOVER_TOOL_ROW_LIMIT);
}

export function VisualLensToolPopover({
  workspaceId: propWorkspaceId,
  agentId,
  close,
  theme,
  layout,
}: PluginComposerPillPopoverProps) {
  const fallbackWorkspaceId = useAgent(agentId, (agent) => agent.workspaceId);
  const workspaceId = propWorkspaceId || fallbackWorkspaceId || "";
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const inspect = useRpc(visualLensInspectRpc);

  const inspectQuery = useQuery({
    queryKey: ["visual-lens", "inspect", workspaceId, agentId, "auto"] as const,
    enabled: Boolean(workspaceId && agentId),
    queryFn: () =>
      inspect({
        workspaceId,
        agentId,
        diffSource: "auto",
        timelineLimit: 200,
      }),
  });

  const PopoverScroller = PaseoScrollView ?? ScrollView;
  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;
  const toolLens = inspectQuery.data?.toolLens;
  const displayedCalls = toolLens ? pickPopoverToolCalls(toolLens.calls) : [];

  const handleOpenExplorer = () => {
    if (workspaceId) {
      openVisualLensExplorer(workspaceLayout, {
        agentId,
        tab: "tools",
        compact: layout.compact,
      });
    }
    close();
  };

  return (
    <View
      style={{
        minWidth: layout.compact ? undefined : 300,
        maxWidth: layout.compact ? undefined : 380,
        maxHeight: layout.compact ? 420 : 380,
        backgroundColor: theme.colors.surface0,
      }}
    >
      <PopoverScroller>
        <View style={{ padding: 12, gap: 10 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: baseFont, fontWeight: "700" }}>
              本会话工具调用
            </Text>
            {toolLens ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }}>
                {`共 ${toolLens.totalCalls} 次`}
                {toolLens.totalDurationMs > 0
                  ? ` · ${formatDurationBadge(toolLens.totalDurationMs)}`
                  : ""}
              </Text>
            ) : null}
          </View>

          {inspectQuery.isLoading ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
              正在读取工具调用汇总…
            </Text>
          ) : inspectQuery.isError ? (
            <Text style={{ color: theme.colors.statusDanger, fontSize: smFont }}>
              {inspectQuery.error instanceof Error
                ? inspectQuery.error.message
                : "读取工具调用汇总失败"}
            </Text>
          ) : toolLens && toolLens.totalCalls > 0 ? (
            <>
              {toolLens.pills.length > 0 ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {toolLens.pills.map((pill) => (
                    <View
                      key={pill.id}
                      style={{
                        paddingHorizontal: 8,
                        paddingVertical: 4,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: theme.colors.border,
                        backgroundColor: theme.colors.surface1,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                      }}
                    >
                      <View
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: 999,
                          backgroundColor: toneColor(pill.tone, theme),
                        }}
                      />
                      <Text style={{ color: theme.colors.foreground, fontSize: smFont - 1 }}>
                        {pill.label}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}

              {displayedCalls.length > 0 ? (
                <View style={{ gap: 6 }}>
                  {displayedCalls.map((call) => {
                    const durationLabel = formatDurationBadge(call.durationMs);
                    const borderColor =
                      call.status === "failed"
                        ? theme.colors.statusDanger
                        : call.isSlow
                          ? theme.colors.statusWarning
                          : theme.colors.border;
                    return (
                      <View
                        key={call.callId}
                        style={{
                          paddingHorizontal: 9,
                          paddingVertical: 6,
                          borderRadius: 7,
                          borderWidth: 1,
                          borderColor,
                          backgroundColor: theme.colors.surface1,
                          gap: 3,
                        }}
                      >
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                          }}
                        >
                          <Text
                            numberOfLines={1}
                            style={{
                              color: theme.colors.foreground,
                              fontSize: smFont - 1,
                              fontWeight: "600",
                              flex: 1,
                            }}
                          >
                            {call.title}
                          </Text>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            {call.isSlow && durationLabel ? (
                              <Text
                                style={{
                                  color: theme.colors.statusWarning,
                                  fontSize: smFont - 1,
                                  fontWeight: "700",
                                }}
                              >
                                {`慢 ${durationLabel}`}
                              </Text>
                            ) : durationLabel ? (
                              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }}>
                                {durationLabel}
                              </Text>
                            ) : null}
                            {call.status === "failed" ? (
                              <Text
                                style={{
                                  color: theme.colors.statusDanger,
                                  fontSize: smFont - 1,
                                  fontWeight: "700",
                                }}
                              >
                                失败
                              </Text>
                            ) : null}
                          </View>
                        </View>
                        {call.errorMessage ? (
                          <Text
                            numberOfLines={2}
                            style={{ color: theme.colors.statusDanger, fontSize: smFont - 1 }}
                          >
                            {call.errorMessage}
                          </Text>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </>
          ) : (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
              当前会话暂无工具调用记录
            </Text>
          )}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel="在右侧打开工具透视"
            onPress={handleOpenExplorer}
            style={{
              minHeight: layout.compact ? 40 : 32,
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 7,
              backgroundColor: theme.colors.accent,
              alignItems: "center",
              justifyContent: "center",
              marginTop: 2,
            }}
          >
            <Text
              style={{
                color: theme.colors.accentForeground,
                fontSize: smFont,
                fontWeight: "600",
              }}
            >
              在右侧打开工具透视 →
            </Text>
          </Pressable>
        </View>
      </PopoverScroller>
    </View>
  );
}

export function VisualLensToolComposerPill({
  agentId,
  openPopover,
}: PluginComposerPillItemProps) {
  const workspaceId = useAgent(agentId, (agent) => agent.workspaceId);
  const queryClient = useQueryClient();
  const inspect = useRpc(visualLensInspectRpc);
  const enabled = Boolean(workspaceId && agentId);

  const inspectQuery = useQuery({
    queryKey: ["visual-lens", "inspect", workspaceId, agentId, "auto"] as const,
    enabled,
    queryFn: () =>
      inspect({
        workspaceId: workspaceId as string,
        agentId,
        diffSource: "auto",
        timelineLimit: 200,
      }),
  });

  const subState = useSubscription(
    visualLensWatchAgentSub,
    { agentId },
    () => {
      if (!workspaceId) return;
      void queryClient.invalidateQueries({
        queryKey: ["visual-lens", "inspect", workspaceId, agentId],
      });
    },
  );

  const prevSubStatusRef = useRef<string | null>(null);
  useEffect(() => {
    if (workspaceId && shouldRefetchOnWatchStatus(prevSubStatusRef.current, subState.status)) {
      void queryClient.invalidateQueries({
        queryKey: ["visual-lens", "inspect", workspaceId, agentId],
      });
    }
    prevSubStatusRef.current = subState.status;
  }, [subState.status, queryClient, workspaceId, agentId]);

  const data = inspectQuery.data;
  if (!ComposerPill || !workspaceId || !data || data.toolLens.totalCalls === 0) {
    return null;
  }

  const label = formatSessionToolPillLabel(data.toolLens);
  if (!label) {
    return null;
  }

  return (
    <ComposerPill
      icon="Wrench"
      label={label}
      title="查看本会话工具调用汇总"
      onPress={() => openPopover(VisualLensToolPopover)}
    />
  );
}
