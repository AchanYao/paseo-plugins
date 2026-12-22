import type { PluginTheme } from "@getpaseo/plugin";
import { useComposers, useRpc, useWorkspaceLayout } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  visualLensRememberAttachmentRpc,
  type ActiveDiffSource,
  type DiffSourceMode,
} from "../shared/contract.js";
import {
  buildHunkReviewAttachment,
  formatHunkLineRange,
  type DiffFileEntry,
  type DiffFileStatus,
  type DiffHunk,
  type DiffLine,
  type ParsedUnifiedDiff,
} from "../shared/diff-parser.js";
import { attachPatchHunkToComposer, resolveAgentComposer } from "./logic.js";

export interface PatchPreviewTabProps {
  workspaceId: string;
  agentId: string;
  patch: ParsedUnifiedDiff;
  isGitRepo: boolean;
  diffSource: DiffSourceMode;
  activeDiffSource: ActiveDiffSource;
  gitFileCount: number;
  stagedFileCount: number;
  turnFileCount: number;
  gitError?: string;
  preferredFilePath?: string;
  theme: PluginTheme;
  compact: boolean;
  onChangeDiffSource: (mode: DiffSourceMode) => void;
}

export function statusBadgeMeta(
  status: DiffFileStatus,
  theme: PluginTheme,
): { label: string; color: string } {
  switch (status) {
    case "added":
      return { label: "新增", color: theme.colors.statusSuccess };
    case "deleted":
      return { label: "删除", color: theme.colors.statusDanger };
    case "renamed":
      return { label: "重命名", color: theme.colors.statusWarning };
    case "binary":
      return { label: "二进制", color: theme.colors.foregroundMuted };
    case "modified":
      return { label: "修改", color: theme.colors.accent };
  }
}

export function DiffLineRow({
  line,
  theme,
  codeFont,
}: {
  line: DiffLine;
  theme: PluginTheme;
  codeFont: number;
}) {
  const isAdd = line.kind === "add";
  const isDel = line.kind === "del";
  const isMeta = line.kind === "meta";

  const indicatorColor = isAdd
    ? theme.colors.statusSuccess
    : isDel
      ? theme.colors.statusDanger
      : "transparent";
  const rowBg = isAdd
    ? theme.colors.surface2
    : isDel
      ? theme.colors.surface1
      : theme.colors.surface0;
  const sign = isAdd ? "+" : isDel ? "-" : isMeta ? "·" : " ";
  const signColor = isAdd
    ? theme.colors.statusSuccess
    : isDel
      ? theme.colors.statusDanger
      : theme.colors.foregroundMuted;
  const textColor = isAdd
    ? theme.colors.statusSuccess
    : isDel
      ? theme.colors.statusDanger
      : isMeta
        ? theme.colors.foregroundMuted
        : theme.colors.foreground;

  const oldNum = line.oldLineNumber !== null ? String(line.oldLineNumber) : "";
  const newNum = line.newLineNumber !== null ? String(line.newLineNumber) : "";

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        backgroundColor: rowBg,
        borderLeftWidth: 3,
        borderLeftColor: indicatorColor,
        paddingVertical: 2,
        paddingRight: 8,
      }}
    >
      <Text
        style={{
          width: 38,
          textAlign: "right",
          paddingRight: 5,
          color: theme.colors.foregroundMuted,
          fontSize: codeFont - 1,
          lineHeight: codeFont + 5,
        }}
      >
        {oldNum}
      </Text>
      <Text
        style={{
          width: 38,
          textAlign: "right",
          paddingRight: 6,
          color: theme.colors.foregroundMuted,
          fontSize: codeFont - 1,
          lineHeight: codeFont + 5,
        }}
      >
        {newNum}
      </Text>
      <Text
        style={{
          width: 14,
          color: signColor,
          fontSize: codeFont,
          fontWeight: "700",
          lineHeight: codeFont + 5,
        }}
      >
        {sign}
      </Text>
      <Text
        selectable
        style={{
          flex: 1,
          color: textColor,
          fontSize: codeFont,
          lineHeight: codeFont + 5,
        }}
      >
        {line.content || " "}
      </Text>
    </View>
  );
}

export function PatchPreviewTab({
  workspaceId,
  agentId,
  patch,
  isGitRepo,
  diffSource,
  activeDiffSource,
  gitFileCount,
  stagedFileCount,
  turnFileCount,
  gitError,
  preferredFilePath,
  theme,
  compact,
  onChangeDiffSource,
}: PatchPreviewTabProps) {
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const rememberAttachment = useRpc(visualLensRememberAttachmentRpc);
  const byAgent = useComposers({ agentId });
  const focused = useComposers({ focused: true });
  const targetComposer = resolveAgentComposer({ agentId, byAgent, focused });

  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const [collapsedHunks, setCollapsedHunks] = useState<Record<string, boolean>>({});
  const [feedbackNotice, setFeedbackNotice] = useState("");
  const [feedbackError, setFeedbackError] = useState("");

  useEffect(() => {
    if (!preferredFilePath) return;
    const match = patch.files.find(
      (f) => f.displayPath === preferredFilePath || f.displayPath.endsWith(`/${preferredFilePath}`),
    );
    if (match) {
      setSelectedFileId(match.id);
    }
  }, [preferredFilePath, patch.files]);

  const activeFile: DiffFileEntry | null =
    patch.files.find((f) => f.id === selectedFileId) ?? patch.files[0] ?? null;

  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;
  const codeFont = theme.fontSize?.code ?? 12;

  const handleReviewHunk = async (file: DiffFileEntry, hunk: DiffHunk) => {
    setFeedbackNotice("");
    setFeedbackError("");
    if (!targetComposer) {
      setFeedbackError(
        agentId.trim()
          ? "未找到当前会话对应的输入框，请先切回会话标签页后再试。"
          : "未找到可用的输入框，请先聚焦一个会话。",
      );
      return;
    }
    const item = buildHunkReviewAttachment({ file, hunk });
    const result = await attachPatchHunkToComposer({
      composer: targetComposer,
      item,
      rememberRpc: rememberAttachment,
    });
    if (result.ok) {
      setFeedbackNotice(result.notice);
    } else {
      setFeedbackError(result.error);
    }
  };

  const handleOpenFileAtHunk = (file: DiffFileEntry, hunk: DiffHunk) => {
    try {
      const start = hunk.newStart > 0 ? hunk.newStart : Math.max(1, hunk.oldStart);
      workspaceLayout.open(
        {
          panelId: "paseo/file",
          params: { path: file.displayPath, lineStart: start },
        },
        { placement: { type: "beside" } },
      );
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : "无法在工作区打开该文件。");
    }
  };

  const sourceModes: Array<{ mode: DiffSourceMode; label: string }> = [
    { mode: "auto", label: "智能优先" },
    ...(isGitRepo
      ? [
          { mode: "git" as const, label: `工作区 Git (${gitFileCount})` },
          { mode: "staged" as const, label: `已暂存 (${stagedFileCount})` },
        ]
      : []),
    { mode: "turns", label: `会话近期改动 (${turnFileCount})` },
  ];

  const activeSourceLabel =
    activeDiffSource === "git"
      ? "工作区 Git 改动"
      : activeDiffSource === "staged"
        ? "Git 暂存区改动"
        : "会话近期补丁记录";

  return (
    <View style={{ flex: 1, gap: 10 }}>
      {/* Source mode selector & summary bar */}
      <View
        style={{
          padding: compact ? 10 : 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 8,
        }}
      >
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {sourceModes.map((entry) => {
              const selected = diffSource === entry.mode;
              return (
                <Pressable
                  key={entry.mode}
                  accessibilityRole="button"
                  accessibilityLabel={`切换补丁来源 ${entry.label}`}
                  onPress={() => onChangeDiffSource(entry.mode)}
                  style={{
                    minHeight: compact ? 38 : 28,
                    paddingHorizontal: 10,
                    paddingVertical: 4,
                    borderRadius: 999,
                    borderWidth: 1,
                    borderColor: selected ? theme.colors.accent : theme.colors.border,
                    backgroundColor: selected ? theme.colors.accent : theme.colors.surface0,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      color: selected ? theme.colors.accentForeground : theme.colors.foregroundMuted,
                      fontSize: smFont,
                      fontWeight: "600",
                    }}
                  >
                    {entry.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </ScrollView>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
            当前视图：{activeSourceLabel} · 共 {patch.totalFiles} 个文件
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text style={{ color: theme.colors.statusSuccess, fontSize: smFont, fontWeight: "700" }}>
              +{patch.totalAdditions}
            </Text>
            <Text style={{ color: theme.colors.statusDanger, fontSize: smFont, fontWeight: "700" }}>
              -{patch.totalDeletions}
            </Text>
          </View>
        </View>

        {patch.truncated ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: smFont }}>
            提示：改动体积较大，已自动截断展示前部核心片段以保证流畅度。
          </Text>
        ) : null}

        {gitError ? (
          <Text style={{ color: theme.colors.statusWarning, fontSize: smFont }}>
            Git 提示：{gitError}
          </Text>
        ) : null}

        {feedbackNotice ? (
          <Text style={{ color: theme.colors.statusSuccess, fontSize: smFont, fontWeight: "600" }}>
            {feedbackNotice}
          </Text>
        ) : null}

        {feedbackError ? (
          <Text style={{ color: theme.colors.statusDanger, fontSize: smFont, fontWeight: "600" }}>
            {feedbackError}
          </Text>
        ) : null}
      </View>

      {patch.files.length === 0 ? (
        <View
          style={{
            padding: 24,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            alignItems: "center",
            gap: 6,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: baseFont, fontWeight: "600" }}>
            暂无代码改动片段
          </Text>
          <Text
            style={{
              color: theme.colors.foregroundMuted,
              fontSize: smFont,
              textAlign: "center",
              lineHeight: smFont + 6,
            }}
          >
            当工作区存在未提交的 Git 修改，或 Agent 在近期对话中产生编辑与 diff 代码块时，将在此处展示行级变更与一键提意见入口。
          </Text>
        </View>
      ) : (
        <View style={{ gap: 10 }}>
          {/* File selector pills */}
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={{ flexDirection: "row", gap: 6 }}>
              {patch.files.map((file) => {
                const selected = activeFile?.id === file.id;
                const badge = statusBadgeMeta(file.status, theme);
                return (
                  <Pressable
                    key={file.id}
                    accessibilityRole="button"
                    accessibilityLabel={`查看文件改动 ${file.displayPath}`}
                    onPress={() => setSelectedFileId(file.id)}
                    style={{
                      minHeight: compact ? 40 : 32,
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                      backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    <Text style={{ color: badge.color, fontSize: smFont - 1, fontWeight: "700" }}>
                      {badge.label}
                    </Text>
                    <Text
                      style={{
                        color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: smFont,
                        fontWeight: selected ? "600" : "500",
                        maxWidth: 220,
                      }}
                      numberOfLines={1}
                    >
                      {file.displayPath}
                    </Text>
                    <Text style={{ color: theme.colors.statusSuccess, fontSize: smFont - 1, fontWeight: "600" }}>
                      +{file.additions}
                    </Text>
                    <Text style={{ color: theme.colors.statusDanger, fontSize: smFont - 1, fontWeight: "600" }}>
                      -{file.deletions}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>

          {/* Active file hunk viewer */}
          {activeFile ? (
            <View style={{ gap: 10 }}>
              <View
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: 8,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
                  <Text
                    style={{
                      color: statusBadgeMeta(activeFile.status, theme).color,
                      fontSize: smFont,
                      fontWeight: "700",
                    }}
                  >
                    {statusBadgeMeta(activeFile.status, theme).label}
                  </Text>
                  <Text
                    selectable
                    style={{
                      color: theme.colors.foreground,
                      fontSize: baseFont,
                      fontWeight: "600",
                      flexShrink: 1,
                    }}
                  >
                    {activeFile.displayPath}
                  </Text>
                </View>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                  {activeFile.hunks.length} 个改动块 · +{activeFile.additions} / -{activeFile.deletions}
                </Text>
              </View>

              {activeFile.isBinary ? (
                <View
                  style={{
                    padding: 16,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  }}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                    二进制文件已变更，暂不展示文本行差异。
                  </Text>
                </View>
              ) : null}

              {activeFile.hunks.map((hunk) => {
                const isCollapsed = collapsedHunks[hunk.id] === true;
                const lineRange = formatHunkLineRange(hunk);
                return (
                  <View
                    key={hunk.id}
                    style={{
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                      overflow: "hidden",
                    }}
                  >
                    <View
                      style={{
                        paddingHorizontal: compact ? 10 : 12,
                        paddingVertical: 8,
                        backgroundColor: theme.colors.surface1,
                        borderBottomWidth: isCollapsed ? 0 : 1,
                        borderBottomColor: theme.colors.border,
                        flexDirection: compact ? "column" : "row",
                        alignItems: compact ? "stretch" : "center",
                        justifyContent: "space-between",
                        gap: 8,
                      }}
                    >
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`展开或收起改动块 ${lineRange}`}
                        onPress={() =>
                          setCollapsedHunks((prev) => ({
                            ...prev,
                            [hunk.id]: !prev[hunk.id],
                          }))
                        }
                        style={{
                          flex: 1,
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 8,
                          minHeight: compact ? 36 : 28,
                        }}
                      >
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                          {isCollapsed ? "▸" : "▾"}
                        </Text>
                        <View
                          style={{
                            paddingHorizontal: 7,
                            paddingVertical: 2,
                            borderRadius: 6,
                            backgroundColor: theme.colors.surface2,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                          }}
                        >
                          <Text style={{ color: theme.colors.foreground, fontSize: smFont - 1, fontWeight: "700" }}>
                            {lineRange}
                          </Text>
                        </View>
                        <Text
                          style={{
                            color: theme.colors.foregroundMuted,
                            fontSize: codeFont,
                            flexShrink: 1,
                          }}
                          numberOfLines={1}
                        >
                          {hunk.header}
                        </Text>
                      </Pressable>

                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`定位文件 ${activeFile.displayPath} ${lineRange}`}
                          onPress={() => handleOpenFileAtHunk(activeFile, hunk)}
                          style={{
                            minHeight: compact ? 40 : 28,
                            paddingHorizontal: 10,
                            paddingVertical: 4,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface2,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500" }}>
                            定位文件
                          </Text>
                        </Pressable>

                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`针对此改动提意见 ${activeFile.displayPath} ${lineRange}`}
                          onPress={() => void handleReviewHunk(activeFile, hunk)}
                          style={{
                            flex: compact ? 1 : undefined,
                            minHeight: compact ? 40 : 28,
                            paddingHorizontal: 10,
                            paddingVertical: 4,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: theme.colors.accent,
                            backgroundColor: theme.colors.accent,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Text
                            style={{
                              color: theme.colors.accentForeground,
                              fontSize: smFont,
                              fontWeight: "600",
                            }}
                          >
                            针对此改动提意见
                          </Text>
                        </Pressable>
                      </View>
                    </View>

                    {!isCollapsed ? (
                      <View>
                        {hunk.lines.map((line, idx) => (
                          <DiffLineRow
                            key={`${hunk.id}-line-${idx}`}
                            line={line}
                            theme={theme}
                            codeFont={codeFont}
                          />
                        ))}
                        {hunk.truncatedLines > 0 ? (
                          <View
                            style={{
                              paddingHorizontal: 12,
                              paddingVertical: 6,
                              backgroundColor: theme.colors.surface1,
                            }}
                          >
                            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                              … 其余 {hunk.truncatedLines} 行已省略
                            </Text>
                          </View>
                        ) : null}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}
