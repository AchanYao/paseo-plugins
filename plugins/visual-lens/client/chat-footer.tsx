import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginChatFooterItemProps,
  useAgent,
  useComposers,
  useRpc,
  useSubscription,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  visualLensInspectRpc,
  visualLensRememberAttachmentRpc,
  visualLensWatchAgentSub,
  type VisualLensInspectOutput,
  type VisualLensTab,
} from "../shared/contract.js";
import {
  buildHunkReviewAttachment,
  formatHunkLineRange,
  type DiffFileEntry,
  type DiffHunk,
} from "../shared/diff-parser.js";
import { formatDurationBadge } from "../shared/tool-lens.js";
import { DiagramSandboxView } from "./diagram-tab.js";
import {
  attachPatchHunkToComposer,
  isQuietVisualLensData,
  openVisualLensExplorer,
  resolveAgentComposer,
  shouldRefetchOnWatchStatus,
} from "./logic.js";
import { DiffLineRow } from "./patch-tab.js";

const INLINE_DIFF_LINE_LIMIT = 14;
const INLINE_TOOL_ROW_LIMIT = 5;

function FooterPatchInlinePreview({
  agentId,
  file,
  theme,
  compact,
}: {
  agentId: string;
  file: DiffFileEntry;
  theme: PluginTheme;
  compact: boolean;
}) {
  const byAgentComposers = useComposers({ agentId });
  const focusedComposers = useComposers({ focused: true });
  const rememberAttachment = useRpc(visualLensRememberAttachmentRpc);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const smFont = theme.fontSize?.sm ?? 12;
  const codeFont = theme.fontSize?.code ?? 12;
  const hunk: DiffHunk | undefined = file.hunks[0];
  const visibleLines = hunk ? hunk.lines.slice(0, INLINE_DIFF_LINE_LIMIT) : [];
  const hiddenLineCount = hunk ? Math.max(0, hunk.lines.length - visibleLines.length) : 0;

  const handleReviewHunk = async () => {
    if (!hunk) return;
    setNotice("");
    setError("");
    const targetComposer = resolveAgentComposer({
      agentId,
      byAgent: byAgentComposers,
      focused: focusedComposers,
    });
    if (!targetComposer) {
      setError("未找到当前会话对应的输入框，请先切回会话输入框后再试。");
      return;
    }
    const item = buildHunkReviewAttachment({ file, hunk });
    const result = await attachPatchHunkToComposer({
      composer: targetComposer,
      item,
      rememberRpc: rememberAttachment,
    });
    if (result.ok) {
      setNotice(result.notice);
    } else {
      setError(result.error);
    }
  };

  return (
    <View style={{ gap: 8 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 6,
        }}
      >
        <Text
          numberOfLines={1}
          style={{
            color: theme.colors.foreground,
            fontSize: smFont,
            fontWeight: "700",
            flexShrink: 1,
          }}
        >
          {file.displayPath}
          {hunk ? ` · ${formatHunkLineRange(hunk)}` : ""}
        </Text>
        {hunk ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`针对此改动提意见 ${file.displayPath} ${formatHunkLineRange(hunk)}`}
            onPress={() => void handleReviewHunk()}
            style={{
              minHeight: compact ? 36 : 26,
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: 6,
              backgroundColor: theme.colors.accent,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: theme.colors.accentForeground, fontSize: smFont - 1, fontWeight: "600" }}>
              针对此改动提意见
            </Text>
          </Pressable>
        ) : null}
      </View>

      {hunk ? (
        <View
          style={{
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderBottomWidth: 1,
              borderBottomColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foregroundMuted, fontSize: codeFont - 1 }}
            >
              {hunk.header}
            </Text>
          </View>
          {visibleLines.map((line, index) => (
            <DiffLineRow key={`${hunk.id}-${index}`} line={line} theme={theme} codeFont={codeFont} />
          ))}
          {hiddenLineCount > 0 ? (
            <View style={{ paddingHorizontal: 10, paddingVertical: 4, backgroundColor: theme.colors.surface1 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }}>
                已折叠其余 {hiddenLineCount} 行，点击右上角「右侧精看 →」查看完整改动
              </Text>
            </View>
          ) : null}
        </View>
      ) : (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
          {file.isBinary ? "二进制文件改动" : "暂无可展示的 diff hunk"}
        </Text>
      )}

      {notice ? (
        <Text style={{ color: theme.colors.statusSuccess, fontSize: smFont - 1 }}>{notice}</Text>
      ) : null}
      {error ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: smFont - 1 }}>{error}</Text>
      ) : null}
    </View>
  );
}

function VisualLensChatFooterContent({
  workspaceId,
  agentId,
  data,
  theme,
  layout,
}: {
  workspaceId: string;
  agentId: string;
  data: VisualLensInspectOutput;
  theme: PluginTheme;
  layout: PluginChatFooterItemProps["layout"];
}) {
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const [expandedTab, setExpandedTab] = useState<VisualLensTab | null>(null);

  const smFont = theme.fontSize?.sm ?? 12;
  const hasPatch = data.patch.totalFiles > 0;
  const hasDiagrams = data.diagrams.length > 0;
  const hasTools =
    data.toolLens.failedCalls > 0 ||
    data.toolLens.slowCalls > 0 ||
    data.toolLens.totalCalls > 0;

  const toggleChip = (tab: VisualLensTab) => {
    setExpandedTab((prev) => (prev === tab ? null : tab));
  };

  const statusDotColor =
    data.toolLens.failedCalls > 0
      ? theme.colors.statusDanger
      : data.toolLens.slowCalls > 0
        ? theme.colors.statusWarning
        : theme.colors.statusSuccess;

  const toolChipLabel = `${
    data.toolLens.failedCalls > 0 ? `失败 ${data.toolLens.failedCalls} · ` : ""
  }${data.toolLens.slowCalls > 0 ? `慢 ${data.toolLens.slowCalls} · ` : ""}工具 ${data.toolLens.totalCalls}`;

  const topFile = data.patch.files[0];
  const topDiagram = data.diagrams[0];
  const prioritizedTools = [
    ...data.toolLens.calls.filter((call) => call.status === "failed"),
    ...data.toolLens.calls.filter((call) => call.status !== "failed" && call.isSlow),
  ];
  const toolRows = (prioritizedTools.length > 0 ? prioritizedTools : data.toolLens.calls).slice(
    0,
    INLINE_TOOL_ROW_LIMIT,
  );

  return (
    <View
      style={{
        marginTop: 8,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden",
      }}
    >
      {/* Compact live summary row */}
      <View
        style={{
          paddingHorizontal: 10,
          paddingVertical: 7,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 6,
            flexShrink: 1,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingRight: 2 }}>
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 999,
                backgroundColor: statusDotColor,
              }}
            />
            <Text style={{ color: theme.colors.foreground, fontSize: smFont - 1, fontWeight: "700" }}>
              实时透视
            </Text>
          </View>

          {hasPatch ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="展开代码改动摘要"
              accessibilityState={{ expanded: expandedTab === "patch" }}
              onPress={() => toggleChip("patch")}
              style={{
                minHeight: layout.compact ? 34 : 24,
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: expandedTab === "patch" ? theme.colors.accent : theme.colors.border,
                backgroundColor:
                  expandedTab === "patch" ? theme.colors.accent : theme.colors.surface0,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  color:
                    expandedTab === "patch"
                      ? theme.colors.accentForeground
                      : theme.colors.foreground,
                  fontSize: smFont - 1,
                  fontWeight: "600",
                }}
              >
                改动 {data.patch.totalFiles} 文件 (+{data.patch.totalAdditions}/-{data.patch.totalDeletions})
              </Text>
            </Pressable>
          ) : null}

          {hasDiagrams ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="展开架构图摘要"
              accessibilityState={{ expanded: expandedTab === "diagrams" }}
              onPress={() => toggleChip("diagrams")}
              style={{
                minHeight: layout.compact ? 34 : 24,
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: expandedTab === "diagrams" ? theme.colors.accent : theme.colors.border,
                backgroundColor:
                  expandedTab === "diagrams" ? theme.colors.accent : theme.colors.surface0,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  color:
                    expandedTab === "diagrams"
                      ? theme.colors.accentForeground
                      : theme.colors.foreground,
                  fontSize: smFont - 1,
                  fontWeight: "600",
                }}
              >
                架构图 {data.diagrams.length} 幅
              </Text>
            </Pressable>
          ) : null}

          {hasTools ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="展开工具调用摘要"
              accessibilityState={{ expanded: expandedTab === "tools" }}
              onPress={() => toggleChip("tools")}
              style={{
                minHeight: layout.compact ? 34 : 24,
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: 999,
                borderWidth: 1,
                borderColor:
                  expandedTab === "tools"
                    ? theme.colors.accent
                    : data.toolLens.failedCalls > 0
                      ? theme.colors.statusDanger
                      : data.toolLens.slowCalls > 0
                        ? theme.colors.statusWarning
                        : theme.colors.border,
                backgroundColor:
                  expandedTab === "tools" ? theme.colors.accent : theme.colors.surface0,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  color:
                    expandedTab === "tools"
                      ? theme.colors.accentForeground
                      : data.toolLens.failedCalls > 0
                        ? theme.colors.statusDanger
                        : data.toolLens.slowCalls > 0
                          ? theme.colors.statusWarning
                          : theme.colors.foreground,
                  fontSize: smFont - 1,
                  fontWeight: "600",
                }}
              >
                {toolChipLabel}
              </Text>
            </Pressable>
          ) : null}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="右侧精看"
          onPress={() =>
            openVisualLensExplorer(workspaceLayout, {
              agentId,
              ...(expandedTab ? { tab: expandedTab } : {}),
              compact: layout.compact,
            })
          }
          style={{
            minHeight: layout.compact ? 34 : 24,
            paddingHorizontal: 9,
            paddingVertical: 3,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: smFont - 1, fontWeight: "600" }}>
            右侧精看 →
          </Text>
        </Pressable>
      </View>

      {/* Inline Expanded Preview */}
      {expandedTab ? (
        <View
          style={{
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
            paddingHorizontal: 10,
            paddingVertical: 9,
            backgroundColor: theme.colors.surface0,
            gap: 8,
          }}
        >
          {expandedTab === "patch" && topFile ? (
            <FooterPatchInlinePreview
              agentId={agentId}
              file={topFile}
              theme={theme}
              compact={layout.compact}
            />
          ) : expandedTab === "diagrams" && topDiagram ? (
            <View style={{ gap: 6 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: 6,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "700" }}>
                  {topDiagram.title}
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }}>
                  {topDiagram.summary.diagramType}
                  {topDiagram.summary.nodes.length > 0
                    ? ` · ${topDiagram.summary.nodes.length} 节点 / ${topDiagram.summary.edges.length} 连线`
                    : ""}
                </Text>
              </View>
              <DiagramSandboxView
                diagram={topDiagram}
                theme={theme}
                minHeight={160}
                maxHeight={320}
              />
            </View>
          ) : expandedTab === "tools" ? (
            <View style={{ gap: 6 }}>
              {toolRows.map((call) => {
                const durationLabel = formatDurationBadge(call.durationMs);
                const rowColor =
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
                      borderColor: rowColor,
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
                            慢 {durationLabel}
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
        </View>
      ) : null}
    </View>
  );
}

export function VisualLensChatFooter({
  agentId,
  theme,
  layout,
}: PluginChatFooterItemProps) {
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
        timelineLimit: 120,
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

  if (!workspaceId || isQuietVisualLensData(inspectQuery.data)) {
    return null;
  }

  return (
    <VisualLensChatFooterContent
      workspaceId={workspaceId}
      agentId={agentId}
      data={inspectQuery.data!}
      theme={theme}
      layout={layout}
    />
  );
}
