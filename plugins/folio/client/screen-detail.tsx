import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useAgent, useRpc } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView, copyText } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { FolioBoardTask, FolioCapabilities } from "../shared/contract.js";
import type { FolioTaskAgentItem } from "../shared/task-agents.js";
import {
  type FolioTaskDetailRun,
  type FolioTaskDetailStage,
  folioTaskWorkbenchRpc,
} from "../shared/task-detail.js";
import {
  FolioBriefHistoryAccordion,
  FolioLegacyCompatBanner,
  FolioOrdinaryTaskActionCard,
  FolioTaskAttachmentsCard,
} from "./ordinary-task-panel.js";
import {
  FolioDecisionReceiptBanner,
  FolioReviewBriefCard,
} from "./review-brief-card.js";
import {
  type ReviewDecisionReceipt,
  type UnsavedDraftSummary,
  resolveOrdinaryTaskActions,
  selectStandaloneTaskAttachments,
  supportsReviewBriefs,
} from "./review-brief-logic.js";
import { TaskActionsPanel } from "./task-actions-panel.js";
import { buildFolioTaskUrl } from "../shared/url.js";
import {
  type ScreenNavigationLike,
  type StageVisualTone,
  executeScreenOpenAction,
  formatCompactRelativeTime,
  formatDetailCountsLine,
  formatStageNumber,
  nonAgentRunStatusLabel,
  partitionPendingStages,
  resolveScreenAgentOpenAction,
  resolveScreenWorkspaceOpenAction,
  runDisplayTitle,
  stageDisplayStatusLabel,
  stageTone,
  taskProjectLabel,
} from "./screen-logic.js";
import {
  type StatusTone,
  itemSecondaryLine,
  itemStatusMeta,
  overlayLiveAgentSnapshot,
  providerIconId,
} from "./task-agents-logic.js";
import { attentionText, formatUpdatedAt, statusText, workflowText } from "./tasks.js";

function statusToneColor(theme: PluginTheme, tone: StatusTone): string {
  if (tone === "success") return theme.colors.statusSuccess;
  if (tone === "warning") return theme.colors.statusWarning;
  if (tone === "danger") return theme.colors.statusDanger;
  if (tone === "accent") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

function stageToneColor(theme: PluginTheme, tone: StageVisualTone): string {
  if (tone === "delivered") return theme.colors.statusSuccess;
  if (tone === "running") return theme.colors.accent;
  if (tone === "attention") return theme.colors.statusWarning;
  if (tone === "failed") return theme.colors.statusDanger;
  return theme.colors.foregroundMuted;
}

function SessionRow({
  item,
  titleOverride,
  theme,
  compact,
  onOpenAgent,
  onOpenWorkspace,
}: {
  item: FolioTaskAgentItem;
  titleOverride?: string;
  theme: PluginTheme;
  compact: boolean;
  onOpenAgent: (resolved: FolioTaskAgentItem) => void;
  onOpenWorkspace: (workspaceId: string) => void;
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

  const resolved = useMemo(() => overlayLiveAgentSnapshot(item, live), [item, live]);
  const status = itemStatusMeta(resolved);
  const dotColor = statusToneColor(theme, status.tone);
  const primaryTitle = titleOverride || resolved.title || resolved.agentId.slice(0, 8);
  const secondary = itemSecondaryLine(resolved, "");
  const isLocal = resolved.availability === "local";
  const hasWorkspace = isLocal && resolved.workspaceId.trim().length > 0;
  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingRight: 12,
        minHeight: compact ? 48 : 42,
        borderRadius: 6,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor:
          resolved.requiresAttention
            ? theme.colors.statusWarning
            : resolved.paseoStatus === "running"
              ? theme.colors.accent
              : theme.colors.border,
        opacity: isLocal ? 1 : 0.72,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${primaryTitle}，${status.label}`}
        onPress={() => onOpenAgent(resolved)}
        style={({ pressed }) => ({
          flex: 1,
          minWidth: 0,
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
          paddingLeft: 12,
          paddingVertical: compact ? 10 : 8,
          borderRadius: 5,
          backgroundColor: pressed ? theme.colors.surface2 : "transparent",
        })}
      >
        <View style={{ width: 22, height: 22, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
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
              borderColor: theme.colors.surface1,
            }}
          />
        </View>

        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            numberOfLines={1}
            style={{
              color: theme.colors.foreground,
              fontSize: compact ? baseFont - 0.5 : baseFont - 1,
              fontWeight: "500",
            }}
          >
            {primaryTitle}
          </Text>
          <Text
            numberOfLines={1}
            style={{
              color:
                status.tone === "danger"
                  ? theme.colors.statusDanger
                  : status.tone === "warning"
                    ? theme.colors.statusWarning
                    : status.tone === "accent"
                      ? theme.colors.accent
                      : theme.colors.foregroundMuted,
              fontSize: smFont - 0.5,
            }}
          >
            {isLocal ? secondary : resolved.unavailableReason || secondary}
          </Text>
        </View>
      </Pressable>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0 }}>
        {hasWorkspace && !compact ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="打开关联工作区"
            onPress={() => onOpenWorkspace(resolved.workspaceId)}
            style={({ pressed }) => ({
              paddingHorizontal: 8,
              paddingVertical: 3,
              borderRadius: 5,
              backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
              borderWidth: 1,
              borderColor: theme.colors.border,
            })}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
              工作区
            </Text>
          </Pressable>
        ) : null}

        {isLocal ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`直达会话 ${primaryTitle}`}
            onPress={() => onOpenAgent(resolved)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 2,
              minHeight: compact ? 44 : undefined,
              paddingVertical: 4,
              opacity: pressed ? 0.7 : 1,
            })}
          >
            <Text
              style={{
                color: resolved.paseoStatus === "running" ? theme.colors.accent : theme.colors.foregroundMuted,
                fontSize: smFont - 0.5,
                fontWeight: resolved.paseoStatus === "running" ? "600" : "500",
              }}
            >
              {compact ? "直达" : "直达会话"}
            </Text>
            <Icon
              name="ChevronRight"
              size={13}
              color={resolved.paseoStatus === "running" ? theme.colors.accent : theme.colors.foregroundMuted}
            />
          </Pressable>
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
            {resolved.availability === "remote" ? "其他主机" : "不可用"}
          </Text>
        )}
      </View>
    </View>
  );
}

function StageRunNonAgentRow({
  run,
  stage,
  theme,
}: {
  run: FolioTaskDetailRun;
  stage: FolioTaskDetailStage;
  theme: PluginTheme;
}) {
  const smFont = theme.fontSize?.sm ?? 12;
  const label = runDisplayTitle(stage, run);
  const rel = formatCompactRelativeTime(run.finishedAt || run.startedAt);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 6,
        backgroundColor: theme.colors.surface1,
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smFont, flex: 1 }}>
        {label}
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
        {[nonAgentRunStatusLabel(run.runStatus), rel].filter(Boolean).join(" · ")}
      </Text>
    </View>
  );
}

export type FolioTaskDetailPaneProps = {
  theme: PluginTheme;
  compact: boolean;
  platform?: "ios" | "android" | "web";
  hostId: string;
  siteUrl: string;
  siteCapabilities?: FolioCapabilities;
  boardTask: FolioBoardTask | null;
  taskId: string;
  navigation?: ScreenNavigationLike;
  onBack?: () => void;
  onDraftChange?: (summary: UnsavedDraftSummary | null) => void;
  /** Zero-height extension slot reserved between summary and stage timeline for future review cards. */
  reviewSlot?: ReactNode;
};

export function FolioTaskDetailPane({
  theme,
  compact,
  platform = "web",
  hostId,
  siteUrl,
  siteCapabilities,
  boardTask,
  taskId,
  navigation,
  onBack,
  onDraftChange,
  reviewSlot,
}: FolioTaskDetailPaneProps) {
  const loadDetail = useRpc(folioTaskWorkbenchRpc);
  const [notice, setNotice] = useState("");
  const [copyFeedback, setCopyFeedback] = useState("");
  const [pendingExpanded, setPendingExpanded] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [reviewReceipt, setReviewReceipt] = useState<ReviewDecisionReceipt | null>(null);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearCopyTimer = useCallback(() => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearCopyTimer();
    };
  }, [clearCopyTimer]);

  useEffect(() => {
    clearCopyTimer();
    setNotice("");
    setCopyFeedback("");
    setPendingExpanded(false);
    setActionsOpen(false);
    setReviewReceipt(null);
  }, [taskId, clearCopyTimer]);

  const query = useQuery({
    queryKey: ["folio", "task-workbench", taskId],
    queryFn: () => loadDetail({ taskId }),
    enabled: Boolean(taskId),
    retry: false,
    refetchInterval: 10_000,
    staleTime: 3_000,
  });

  const detail = query.data;
  const effectiveSiteUrl = detail?.folioUrl || siteUrl;
  const taskLink = buildFolioTaskUrl(effectiveSiteUrl, taskId);

  const handleOpenExternalTask = useCallback(() => {
    if (!taskLink.ok) {
      setNotice(`无法打开任务：${taskLink.message}`);
      return;
    }
    setNotice("");
    openExternalUrl(taskLink.url).catch((error: unknown) => {
      if (mountedRef.current) {
        setNotice(error instanceof Error ? error.message : "无法打开 Folio 任务。");
      }
    });
  }, [taskLink]);

  const handleCopyTaskLink = useCallback(() => {
    if (!taskLink.ok) {
      setNotice(`无法复制链接：${taskLink.message}`);
      return;
    }
    setNotice("");
    copyText(taskLink.url)
      .then(() => {
        if (mountedRef.current) {
          clearCopyTimer();
          setCopyFeedback("已复制");
          copyTimerRef.current = setTimeout(() => {
            copyTimerRef.current = null;
            if (mountedRef.current) setCopyFeedback("");
          }, 1500);
        }
      })
      .catch((error: unknown) => {
        if (mountedRef.current) {
          setNotice(error instanceof Error ? error.message : "无法复制任务链接。");
        }
      });
  }, [taskLink, clearCopyTimer]);

  const handleOpenAgent = useCallback(
    (item: FolioTaskAgentItem) => {
      const action = resolveScreenAgentOpenAction({ item, hostId, navigation });
      void executeScreenOpenAction({
        action,
        navigation,
        openUrl: (url) => openExternalUrl(url),
        setNotice,
        isMounted: () => mountedRef.current,
      });
    },
    [hostId, navigation],
  );

  const handleOpenWorkspace = useCallback(
    (workspaceId: string) => {
      const action = resolveScreenWorkspaceOpenAction({ workspaceId, hostId, navigation });
      void executeScreenOpenAction({
        action,
        navigation,
        openUrl: (url) => openExternalUrl(url),
        setNotice,
        isMounted: () => mountedRef.current,
      });
    },
    [hostId, navigation],
  );

  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;
  const xlFont = theme.fontSize?.xl ?? 20;

  const effectiveCapabilities = detail?.capabilities ?? siteCapabilities;
  const hasReviewBriefCap = supportsReviewBriefs(effectiveCapabilities);
  const activePendingBrief =
    taskId && hasReviewBriefCap && detail?.activeBrief?.status === "pending_review"
      ? detail.activeBrief
      : null;
  const ordinaryPlan = useMemo(
    () =>
      !taskId || activePendingBrief
        ? null
        : resolveOrdinaryTaskActions({ detail, boardTask, capabilities: effectiveCapabilities }),
    [taskId, activePendingBrief, detail, boardTask, effectiveCapabilities],
  );
  const standaloneAttachments = useMemo(
    () =>
      !taskId
        ? []
        : selectStandaloneTaskAttachments({
            detail,
            activePendingBrief,
            ordinaryCardShowsAttachments: false,
          }),
    [taskId, detail, activePendingBrief],
  );

  if (!taskId) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: 24,
          backgroundColor: theme.colors.surface0,
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: baseFont }}>
          从左侧选择一个任务查看阶段脉络与关联会话
        </Text>
      </View>
    );
  }

  const title = detail?.task?.title || boardTask?.title || taskId;
  const projectName = detail?.task?.projectName || (boardTask ? taskProjectLabel(boardTask) : "");
  const taskStatus = detail?.task?.status || boardTask?.status || "";
  const wfState = detail?.task?.workflowState || boardTask?.workflowState || "";
  const updatedAt = detail?.task?.updatedAt || boardTask?.updatedAt || "";
  const nextAction = detail?.task?.nextAction || boardTask?.nextAction || "";
  const descriptionSummary = detail?.task?.descriptionSummary || "";
  const attention = boardTask?.attention ?? null;
  const stages = detail?.stages ?? [];
  const stageBuckets = partitionPendingStages(stages, attention);
  const currentStageName = detail?.task?.currentStageName || boardTask?.currentStageName || "";
  const extraSessions = [
    ...(detail?.sourceAgent ? [detail.sourceAgent] : []),
    ...(detail?.relatedAgents ?? []),
  ];
  const isDegraded = detail?.folioState === "degraded";
  const hasDetailFetchError = query.isError;
  const hasPrimaryReviewCta = Boolean(activePendingBrief || ordinaryPlan?.approveKind);
  const isLegacySiteWithoutBriefs =
    detail?.folioState === "ready" && !hasReviewBriefCap && Boolean(attention);
  const calloutBorderColor = attention ? theme.colors.statusWarning : theme.colors.accent;
  const calloutTitle = attention
    ? `需关注：${attentionText(attention)}${attention.stageName ? `（当前阶段：${attention.stageName}）` : ""}`
    : "下一步指引";

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
      {/* Compact drill-down back header */}
      {compact && onBack ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            gap: 8,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="返回任务列表"
            onPress={onBack}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              minHeight: 44,
              paddingHorizontal: 8,
              borderRadius: 6,
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Icon name="ChevronLeft" size={18} color={theme.colors.foreground} />
            <Text style={{ color: theme.colors.foreground, fontSize: baseFont, fontWeight: "600" }}>
              任务列表
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`打开任务 ${title}`}
            disabled={!taskLink.ok}
            onPress={handleOpenExternalTask}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              minHeight: 44,
              paddingHorizontal: 14,
              borderRadius: 6,
              backgroundColor: hasPrimaryReviewCta ? theme.colors.surface1 : theme.colors.accent,
              borderWidth: hasPrimaryReviewCta ? 1 : 0,
              borderColor: hasPrimaryReviewCta ? theme.colors.accent : "transparent",
              opacity: taskLink.ok ? 1 : 0.45,
            }}
          >
            <Text
              style={{
                color: hasPrimaryReviewCta ? theme.colors.accent : theme.colors.accentForeground,
                fontSize: smFont + 0.5,
                fontWeight: "600",
              }}
            >
              打开任务 ↗
            </Text>
          </Pressable>
        </View>
      ) : null}

      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={{
          padding: compact ? 14 : 24,
          gap: compact ? 14 : 18,
          paddingBottom: 32,
        }}
      >
        {/* Header block: eyebrow + title + single primary accent CTA */}
        <View style={{ gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 16 }}>
            <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
              <Text
                numberOfLines={2}
                style={{
                  color: attention ? theme.colors.statusWarning : theme.colors.foregroundMuted,
                  fontSize: smFont,
                }}
              >
                {[
                  projectName,
                  taskId,
                  taskStatus ? statusText(taskStatus) : "",
                  wfState ? workflowText(wfState) : "",
                  updatedAt ? `更新于 ${formatUpdatedAt(updatedAt)}` : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
              <Text
                selectable
                style={{
                  color: theme.colors.foreground,
                  fontSize: compact ? xlFont - 1 : xlFont + 1,
                  fontWeight: "700",
                  lineHeight: compact ? 26 : 30,
                }}
              >
                {title}
              </Text>
            </View>

            {!compact ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 0, paddingTop: 2 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={actionsOpen ? `收起操作 ${title}` : `展开操作 ${title}`}
                  accessibilityState={{ expanded: actionsOpen }}
                  onPress={() => setActionsOpen((prev) => !prev)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingHorizontal: 10,
                    minHeight: 32,
                    justifyContent: "center",
                    borderRadius: 6,
                    backgroundColor: actionsOpen || pressed ? theme.colors.surface2 : theme.colors.surface1,
                    borderWidth: 1,
                    borderColor: actionsOpen ? theme.colors.accent : theme.colors.border,
                  })}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: smFont + 0.5, fontWeight: "500" }}>
                    {actionsOpen ? "收起操作" : "评论 / 编辑 / 关闭"}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={copyFeedback ? "已复制任务链接" : "复制任务链接"}
                  disabled={!taskLink.ok}
                  onPress={handleCopyTaskLink}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingHorizontal: copyFeedback ? 8 : 0,
                    minWidth: 32,
                    minHeight: 32,
                    justifyContent: "center",
                    borderRadius: 6,
                    backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    opacity: taskLink.ok ? 1 : 0.45,
                  })}
                >
                  <Icon name={copyFeedback ? "Check" : "Copy"} size={14} color={theme.colors.foregroundMuted} />
                  {copyFeedback ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }}>
                      {copyFeedback}
                    </Text>
                  ) : null}
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`打开任务 ${title}`}
                  disabled={!taskLink.ok}
                  onPress={handleOpenExternalTask}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingHorizontal: 14,
                    minHeight: 32,
                    justifyContent: "center",
                    borderRadius: 6,
                    backgroundColor: hasPrimaryReviewCta ? theme.colors.surface1 : theme.colors.accent,
                    borderWidth: hasPrimaryReviewCta ? 1 : 0,
                    borderColor: hasPrimaryReviewCta ? theme.colors.accent : "transparent",
                    opacity: !taskLink.ok ? 0.45 : pressed ? 0.88 : 1,
                  })}
                >
                  <Text
                    style={{
                      color: hasPrimaryReviewCta ? theme.colors.accent : theme.colors.accentForeground,
                      fontSize: smFont + 1,
                      fontWeight: "600",
                    }}
                  >
                    打开任务 ↗
                  </Text>
                </Pressable>
              </View>
            ) : null}
          </View>
        </View>

        {/* Next action / attention callout (suppressed when replaced in-place by active review brief or ordinary action card) */}
        {!activePendingBrief && !ordinaryPlan?.showCard && (nextAction || descriptionSummary || attention) ? (
          <View
            style={{
              backgroundColor: theme.colors.surface1,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              borderLeftWidth: 3,
              borderLeftColor: calloutBorderColor,
              paddingHorizontal: 14,
              paddingVertical: 12,
              gap: 6,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text
                style={{
                  color: attention ? theme.colors.statusWarning : theme.colors.foregroundMuted,
                  fontSize: smFont,
                  fontWeight: "600",
                }}
              >
                {calloutTitle}
              </Text>
              {currentStageName && !attention ? (
                <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
                  当前：{currentStageName}
                </Text>
              ) : null}
            </View>
            {nextAction ? (
              <Text selectable style={{ color: theme.colors.foreground, fontSize: baseFont - 0.5, lineHeight: 20 }}>
                {nextAction}
              </Text>
            ) : null}
            {descriptionSummary && descriptionSummary !== nextAction ? (
              <Text
                selectable
                numberOfLines={compact ? 3 : 4}
                style={{ color: theme.colors.foregroundMuted, fontSize: smFont + 0.5, lineHeight: 19 }}
              >
                {descriptionSummary}
              </Text>
            ) : null}
          </View>
        ) : null}

        {/* Compact toggle for human-initiated comment / edit / close drawer */}
        {compact ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={actionsOpen ? `收起操作 ${title}` : `展开操作 ${title}`}
            accessibilityState={{ expanded: actionsOpen }}
            onPress={() => setActionsOpen((prev) => !prev)}
            style={({ pressed }) => ({
              minHeight: 44,
              paddingHorizontal: 14,
              borderRadius: 8,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: actionsOpen || pressed ? theme.colors.surface2 : theme.colors.surface1,
              borderWidth: 1,
              borderColor: actionsOpen ? theme.colors.accent : theme.colors.border,
            })}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smFont + 1, fontWeight: "600" }}>
              {actionsOpen ? "收起操作" : "评论 / 编辑 / 关闭"}
            </Text>
          </Pressable>
        ) : null}

        {/* Human-initiated inline task actions drawer (UI-only, from e31537a) */}
        {actionsOpen ? (
          <TaskActionsPanel
            taskId={taskId}
            taskStatus={taskStatus}
            theme={theme}
            layout={{ compact, platform }}
          />
        ) : null}

        {/* Lifted honest decision receipt that survives active-brief unmount after refetch */}
        {reviewReceipt ? (
          <FolioDecisionReceiptBanner
            receipt={reviewReceipt}
            theme={theme}
            compact={compact}
            onDismiss={() => setReviewReceipt(null)}
          />
        ) : null}

        {/* Review brief / ordinary task direct-action slot */}
        {reviewSlot ? <View>{reviewSlot}</View> : null}
        {!reviewSlot && activePendingBrief ? (
          <FolioReviewBriefCard
            taskId={taskId}
            brief={activePendingBrief}
            stages={stages}
            taskCurrentStageId={detail?.task?.currentStageId ?? null}
            taskCurrentRunId={detail?.task?.currentRunId ?? null}
            siteUrl={effectiveSiteUrl}
            theme={theme}
            compact={compact}
            surface="workbench"
            onDraftChange={onDraftChange}
            onReceipt={(next) => setReviewReceipt(next)}
          />
        ) : !reviewSlot ? (
          <View style={{ gap: 10 }}>
            {isLegacySiteWithoutBriefs ? (
              <FolioLegacyCompatBanner theme={theme} compact={compact} />
            ) : null}
            {ordinaryPlan?.showCard ? (
              <FolioOrdinaryTaskActionCard
                taskId={taskId}
                detail={detail}
                boardTask={boardTask}
                capabilities={effectiveCapabilities}
                siteUrl={effectiveSiteUrl}
                theme={theme}
                compact={compact}
                showAttachments={false}
              />
            ) : null}
          </View>
        ) : null}

        {/* Neutral standalone section for task-level attachments across all task statuses, deduplicated against active brief */}
        {!reviewSlot && standaloneAttachments.length > 0 ? (
          <FolioTaskAttachmentsCard
            taskId={taskId}
            attachments={standaloneAttachments}
            title={activePendingBrief ? "其他任务附件" : "任务附件"}
            siteUrl={effectiveSiteUrl}
            theme={theme}
            compact={compact}
          />
        ) : null}

        {/* Collapsed historical / approved / informational review briefs above stage timeline */}
        {hasReviewBriefCap && (detail?.briefs?.length ?? 0) > 0 ? (
          <FolioBriefHistoryAccordion
            taskId={taskId}
            briefs={detail?.briefs ?? []}
            excludeBriefId={activePendingBrief?.id ?? null}
            taskCurrentStageId={detail?.task?.currentStageId ?? null}
            taskCurrentRunId={detail?.task?.currentRunId ?? null}
            siteUrl={effectiveSiteUrl}
            theme={theme}
            compact={compact}
            onReceipt={(next) => setReviewReceipt(next)}
          />
        ) : null}

        {/* Degraded / error banner (State C) */}
        {isDegraded ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              paddingHorizontal: 12,
              paddingVertical: 10,
              borderRadius: 8,
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.statusWarning,
            }}
          >
            <Text style={{ flex: 1, color: theme.colors.statusWarning, fontSize: smFont + 0.5, lineHeight: 18 }}>
              暂时无法拉取完整阶段，已降级展示本机扫描到的关联会话。
              {detail?.folioMessage ? `（${detail.folioMessage}）` : ""}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重试读取任务详情"
              onPress={() => void query.refetch()}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 6,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                重试
              </Text>
            </Pressable>
          </View>
        ) : null}

        {hasDetailFetchError ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
              paddingHorizontal: 12,
              paddingVertical: 10,
              borderRadius: 8,
              backgroundColor: theme.colors.surface1,
              borderWidth: 1,
              borderColor: theme.colors.statusDanger,
            }}
          >
            <Text style={{ flex: 1, color: theme.colors.statusDanger, fontSize: smFont + 0.5 }}>
              读取任务详情失败：{query.error instanceof Error ? query.error.message : String(query.error)}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重试读取任务详情"
              onPress={() => void query.refetch()}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 6,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                重试
              </Text>
            </Pressable>
          </View>
        ) : null}

        {/* Stage Timeline */}
        <View style={{ gap: 10 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: baseFont - 0.5, fontWeight: "700" }}>
              阶段脉络与关联会话
            </Text>
            {detail ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                {formatDetailCountsLine(detail.counts)}
              </Text>
            ) : null}
          </View>

          {query.isPending ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont + 0.5, paddingVertical: 8 }}>
              正在读取阶段脉络与关联会话…
            </Text>
          ) : null}

          {!query.isPending && !isDegraded && !hasDetailFetchError && stages.length === 0 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont + 0.5, paddingVertical: 6 }}>
              当前任务尚无流程阶段记录。
            </Text>
          ) : null}

          {stageBuckets.length > 0 ? (
            <View style={{ gap: 0 }}>
              {stageBuckets.map((entry, bucketIdx) => {
                const isLast = bucketIdx === stageBuckets.length - 1;
                if (entry.kind === "collapsed") {
                  const firstNum = formatStageNumber(entry.stages[0]?.position ?? null, entry.startIndex);
                  const lastNum = formatStageNumber(
                    entry.stages[entry.stages.length - 1]?.position ?? null,
                    entry.endIndex,
                  );
                  const names = entry.stages
                    .map((s, offset) => `${formatStageNumber(s.position, entry.startIndex + offset)} ${s.name}`)
                    .join(" · ");
                  return (
                    <View key={`collapsed-${entry.startIndex}`} style={{ flexDirection: "row", gap: 12 }}>
                      <View style={{ width: 16, alignItems: "center" }}>
                        <View
                          style={{
                            width: 10,
                            height: 10,
                            marginTop: 5,
                            borderRadius: 5,
                            borderWidth: 1.5,
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface0,
                          }}
                        />
                        {!isLast || pendingExpanded ? (
                          <View style={{ width: 1, flex: 1, backgroundColor: theme.colors.border, marginTop: 4 }} />
                        ) : null}
                      </View>
                      <View style={{ flex: 1, minWidth: 0, paddingBottom: 14, gap: 6 }}>
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={pendingExpanded ? "收起后续待开始阶段" : "展开后续待开始阶段"}
                          onPress={() => setPendingExpanded((prev) => !prev)}
                          style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}
                        >
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont + 0.5, fontWeight: "500" }}>
                            {firstNum}–{lastNum} 后续待开始阶段 ({entry.stages.length})
                          </Text>
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                            {pendingExpanded ? "收起" : "待开始"}
                          </Text>
                        </Pressable>
                        {!pendingExpanded ? (
                          <Text
                            numberOfLines={2}
                            style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5, lineHeight: 17 }}
                          >
                            {names}
                          </Text>
                        ) : (
                          <View style={{ gap: 6, marginTop: 2 }}>
                            {entry.stages.map((sub, subOffset) => (
                              <View
                                key={sub.id}
                                style={{
                                  flexDirection: "row",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  paddingHorizontal: 10,
                                  paddingVertical: 7,
                                  borderRadius: 6,
                                  backgroundColor: theme.colors.surface1,
                                  borderWidth: 1,
                                  borderColor: theme.colors.border,
                                }}
                              >
                                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                                  {formatStageNumber(sub.position, entry.startIndex + subOffset)} {sub.name || "未命名阶段"}
                                </Text>
                                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
                                  待开始
                                </Text>
                              </View>
                            ))}
                          </View>
                        )}
                      </View>
                    </View>
                  );
                }

                const stage = entry.stage;
                const tone = stageTone(stage, attention);
                const nodeColor = stageToneColor(theme, tone);
                const numLabel = formatStageNumber(stage.position, entry.index);
                const statusLabelText = stageDisplayStatusLabel(stage, tone, attention);

                return (
                  <View key={stage.id} style={{ flexDirection: "row", gap: 12 }}>
                    {/* Timeline node & vertical connector */}
                    <View style={{ width: 16, alignItems: "center" }}>
                      {tone === "delivered" ? (
                        <View style={{ marginTop: 2 }}>
                          <Icon name="CheckCircle2" size={14} color={nodeColor} />
                        </View>
                      ) : tone === "pending" || tone === "archived" ? (
                        <View
                          style={{
                            width: 10,
                            height: 10,
                            marginTop: 5,
                            borderRadius: 5,
                            borderWidth: 1.5,
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface0,
                          }}
                        />
                      ) : (
                        <View
                          style={{
                            width: 10,
                            height: 10,
                            marginTop: 5,
                            borderRadius: 5,
                            backgroundColor: nodeColor,
                          }}
                        />
                      )}
                      {!isLast ? (
                        <View style={{ width: 1, flex: 1, backgroundColor: theme.colors.border, marginTop: 4 }} />
                      ) : null}
                    </View>

                    {/* Stage header + grouped runs */}
                    <View style={{ flex: 1, minWidth: 0, paddingBottom: 14, gap: 6 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, fontWeight: "500" }}>
                            {numLabel}
                          </Text>
                          <Text
                            numberOfLines={1}
                            style={{
                              color: tone === "pending" || tone === "archived" ? theme.colors.foregroundMuted : theme.colors.foreground,
                              fontSize: baseFont - 0.5,
                              fontWeight: stage.isCurrent ? "700" : "600",
                              flexShrink: 1,
                            }}
                          >
                            {stage.name || "未命名阶段"}
                          </Text>
                        </View>
                        <Text
                          numberOfLines={1}
                          style={{
                            color: nodeColor,
                            fontSize: smFont,
                            fontWeight: tone === "running" || tone === "attention" || tone === "failed" ? "600" : "500",
                            flexShrink: 0,
                          }}
                        >
                          {statusLabelText}
                        </Text>
                      </View>

                      {stage.runs.length > 0 ? (
                        <View style={{ gap: 6 }}>
                          {stage.runs.map((run) =>
                            run.agent ? (
                              <SessionRow
                                key={run.runId || run.agent.agentId}
                                item={run.agent}
                                titleOverride={runDisplayTitle(stage, run)}
                                theme={theme}
                                compact={compact}
                                onOpenAgent={handleOpenAgent}
                                onOpenWorkspace={handleOpenWorkspace}
                              />
                            ) : (
                              <StageRunNonAgentRow
                                key={run.runId}
                                run={run}
                                stage={stage}
                                theme={theme}
                              />
                            ),
                          )}
                        </View>
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>

        {/* Source & other local matched sessions */}
        {extraSessions.length > 0 ? (
          <View style={{ gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ color: theme.colors.foreground, fontSize: baseFont - 0.5, fontWeight: "700" }}>
                {isDegraded ? `本机关联会话 (${extraSessions.length})` : "来源会话与其他本机关联"}
              </Text>
              {!compact ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                  点击本机条目直接聚焦会话
                </Text>
              ) : null}
            </View>
            <View style={{ gap: 6 }}>
              {extraSessions.map((item) => (
                <SessionRow
                  key={item.agentId}
                  item={item}
                  titleOverride={item.kind === "source" ? `来源 · ${item.title}` : undefined}
                  theme={theme}
                  compact={compact}
                  onOpenAgent={handleOpenAgent}
                  onOpenWorkspace={handleOpenWorkspace}
                />
              ))}
            </View>
          </View>
        ) : null}

      </ScrollView>

      {/* Pinned inline dismissible feedback banner for remote / unavailable / failed jumps */}
      {notice ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            paddingHorizontal: compact ? 14 : 24,
            paddingVertical: 10,
            backgroundColor: theme.colors.surface1,
            borderTopWidth: 1,
            borderTopColor: theme.colors.statusWarning,
          }}
        >
          <Text style={{ flex: 1, color: theme.colors.statusWarning, fontSize: smFont + 0.5, lineHeight: 18 }}>
            {notice}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭提示"
            onPress={() => setNotice("")}
            style={{
              minWidth: compact ? 44 : 28,
              minHeight: compact ? 44 : 28,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
