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
} from "../shared/contract.js";
import {
  buildHunkReviewAttachment,
  formatHunkLineRange,
  type DiffFileEntry,
  type DiffHunk,
} from "../shared/diff-parser.js";
import {
  attachPatchHunkToComposer,
  openVisualLensExplorer,
  resolveAgentComposer,
  shouldRefetchOnWatchStatus,
} from "./logic.js";
import { DiffLineRow, statusBadgeMeta } from "./patch-tab.js";

const INLINE_DIFF_LINE_LIMIT = 14;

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
  const extraHunkCount = Math.max(0, file.hunks.length - 1);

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
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: smFont - 1,
            fontWeight: "600",
            flexShrink: 1,
          }}
        >
          {hunk ? `${file.displayPath} · ${formatHunkLineRange(hunk)}` : file.displayPath}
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
          {hiddenLineCount > 0 || extraHunkCount > 0 ? (
            <View style={{ paddingHorizontal: 10, paddingVertical: 4, backgroundColor: theme.colors.surface1 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }}>
                {hiddenLineCount > 0 ? `已折叠其余 ${hiddenLineCount} 行` : ""}
                {hiddenLineCount > 0 && extraHunkCount > 0 ? "，" : ""}
                {extraHunkCount > 0 ? `另有 ${extraHunkCount} 个改动块` : ""}
                ，点击右上角「右侧精看 →」查看完整改动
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
  latestTurnPatch,
  theme,
  layout,
}: {
  workspaceId: string;
  agentId: string;
  latestTurnPatch: VisualLensInspectOutput["latestTurnPatch"];
  theme: PluginTheme;
  layout: PluginChatFooterItemProps["layout"];
}) {
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const [expandedFileIds, setExpandedFileIds] = useState<Set<string>>(() => new Set());

  const smFont = theme.fontSize?.sm ?? 12;
  const { files, totalAdditions, totalDeletions } = latestTurnPatch;

  const toggleFile = (fileId: string) => {
    setExpandedFileIds((prev) => {
      const next = new Set(prev);
      if (next.has(fileId)) {
        next.delete(fileId);
      } else {
        next.add(fileId);
      }
      return next;
    });
  };

  return (
    <View
      style={{
        marginTop: 8,
        gap: 6,
      }}
    >
      {/* Compact header row */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
          paddingHorizontal: 2,
        }}
      >
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: smFont - 1,
            fontWeight: "600",
            flexShrink: 1,
          }}
        >
          {`本轮改动 · ${files.length} 个文件 (+${totalAdditions} / -${totalDeletions})`}
        </Text>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="右侧精看"
          onPress={() =>
            openVisualLensExplorer(workspaceLayout, {
              agentId,
              tab: "patch",
              compact: layout.compact,
            })
          }
          style={{
            minHeight: layout.compact ? 32 : 24,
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

      {/* Individually spread-out file rows */}
      <View style={{ gap: 6 }}>
        {files.map((file) => {
          const isExpanded = expandedFileIds.has(file.id);
          const badge = statusBadgeMeta(file.status, theme);

          return (
            <View
              key={file.id}
              style={{
                borderRadius: 8,
                borderWidth: 1,
                borderColor: isExpanded ? theme.colors.accent : theme.colors.border,
                backgroundColor: theme.colors.surface1,
                overflow: "hidden",
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${isExpanded ? "收起" : "展开"}改动 ${file.displayPath}`}
                accessibilityState={{ expanded: isExpanded }}
                onPress={() => toggleFile(file.id)}
                style={{
                  minHeight: layout.compact ? 40 : 32,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    flex: 1,
                    minWidth: 0,
                  }}
                >
                  <View
                    style={{
                      paddingHorizontal: 6,
                      paddingVertical: 2,
                      borderRadius: 4,
                      borderWidth: 1,
                      borderColor: badge.color,
                      backgroundColor: theme.colors.surface0,
                    }}
                  >
                    <Text
                      style={{
                        color: badge.color,
                        fontSize: smFont - 2,
                        fontWeight: "700",
                      }}
                    >
                      {badge.label}
                    </Text>
                  </View>

                  <Text
                    style={{
                      color: theme.colors.foreground,
                      fontSize: smFont,
                      fontWeight: "600",
                      flex: 1,
                      minWidth: 0,
                    }}
                  >
                    {file.displayPath}
                  </Text>
                </View>

                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text style={{ color: theme.colors.statusSuccess, fontSize: smFont - 1, fontWeight: "600" }}>
                    {`+${file.additions}`}
                  </Text>
                  <Text style={{ color: theme.colors.statusDanger, fontSize: smFont - 1, fontWeight: "600" }}>
                    {`-${file.deletions}`}
                  </Text>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1, fontWeight: "600" }}>
                    {isExpanded ? "收起" : "展开"}
                  </Text>
                </View>
              </Pressable>

              {isExpanded ? (
                <View
                  style={{
                    borderTopWidth: 1,
                    borderTopColor: theme.colors.border,
                    paddingHorizontal: 10,
                    paddingVertical: 9,
                    backgroundColor: theme.colors.surface0,
                  }}
                >
                  <FooterPatchInlinePreview
                    agentId={agentId}
                    file={file}
                    theme={theme}
                    compact={layout.compact}
                  />
                </View>
              ) : null}
            </View>
          );
        })}
      </View>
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
  if (!workspaceId || !data || data.latestTurnPatch.files.length === 0) {
    return null;
  }

  return (
    <VisualLensChatFooterContent
      workspaceId={workspaceId}
      agentId={agentId}
      latestTurnPatch={data.latestTurnPatch}
      theme={theme}
      layout={layout}
    />
  );
}
