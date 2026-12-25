import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { FolioBoardTask, FolioCapabilities } from "../shared/contract.js";
import {
  folioOrdinaryTaskActionRpc,
  folioReviewBriefDetailRpc,
  type FolioReviewBriefAction,
  type FolioReviewBriefAttachment,
  type FolioReviewBriefSummary,
} from "../shared/review-brief.js";
import type { FolioTaskDetailOutput } from "../shared/task-detail.js";
import { buildFolioTaskUrl } from "../shared/url.js";
import { FolioReviewBriefCard } from "./review-brief-card.js";
import {
  type ReviewDecisionReceipt,
  briefStatusBadgeMeta,
  invalidateFolioReviewQueries,
  resolveOrdinaryTaskActions,
} from "./review-brief-logic.js";
import { FolioVisualAttachments } from "./visual-preview.js";

function HistoricalBriefExpanded({
  taskId,
  summary,
  taskCurrentStageId,
  taskCurrentRunId,
  siteUrl,
  theme,
  compact,
  onReceipt,
}: {
  taskId: string;
  summary: FolioReviewBriefSummary;
  taskCurrentStageId?: string | null;
  taskCurrentRunId?: string | null;
  siteUrl: string;
  theme: PluginTheme;
  compact: boolean;
  onReceipt?: (receipt: ReviewDecisionReceipt, action: FolioReviewBriefAction) => void;
}) {
  const fetchDetail = useRpc(folioReviewBriefDetailRpc);
  const query = useQuery({
    queryKey: ["folio", "review-brief", taskId, summary.id, summary.latestRev],
    queryFn: () => fetchDetail({ taskId, briefId: summary.id }),
    staleTime: 60_000,
    retry: false,
  });
  const smFont = theme.fontSize?.sm ?? 12;

  if (query.isPending) {
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, padding: 10 }}>
        <ActivityIndicator size="small" color={theme.colors.accent} />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>加载历史简报…</Text>
      </View>
    );
  }
  if (query.isError || !query.data || query.data.result.state !== "ready") {
    return (
      <Text style={{ color: theme.colors.statusWarning, fontSize: smFont, padding: 10 }}>
        {query.data && query.data.result.state !== "ready"
          ? query.data.result.message
          : "暂时无法读取该历史简报详情。"}
      </Text>
    );
  }

  return (
    <FolioReviewBriefCard
      taskId={taskId}
      brief={query.data.result.brief}
      taskCurrentStageId={taskCurrentStageId}
      taskCurrentRunId={taskCurrentRunId}
      siteUrl={siteUrl}
      theme={theme}
      compact={compact}
      surface="workbench"
      readOnly={query.data.result.brief.status === "superseded"}
      defaultHtmlExpanded={false}
      onReceipt={onReceipt}
    />
  );
}

/**
 * Single collapsed Disclosure below the active review/action area and above the stage timeline
 * holding approved / informational / superseded briefs.
 */
export function FolioBriefHistoryAccordion({
  taskId,
  briefs,
  excludeBriefId,
  taskCurrentStageId,
  taskCurrentRunId,
  siteUrl,
  theme,
  compact,
  onReceipt,
}: {
  taskId: string;
  briefs: readonly FolioReviewBriefSummary[];
  excludeBriefId?: string | null;
  taskCurrentStageId?: string | null;
  taskCurrentRunId?: string | null;
  siteUrl: string;
  theme: PluginTheme;
  compact: boolean;
  onReceipt?: (receipt: ReviewDecisionReceipt, action: FolioReviewBriefAction) => void;
}) {
  const [open, setOpen] = useState(false);
  const [expandedBriefId, setExpandedBriefId] = useState<string | null>(null);

  const items = useMemo(
    () => briefs.filter((b) => b.id !== excludeBriefId),
    [briefs, excludeBriefId],
  );
  if (items.length === 0) return null;

  const latest = items[0]!;
  const latestMeta = briefStatusBadgeMeta(latest.status);
  const smFont = theme.fontSize?.sm ?? 12;

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        overflow: "hidden",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 12,
          paddingVertical: compact ? 10 : 9,
          minHeight: compact ? 44 : 36,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: smFont + 0.5, fontWeight: "600", flex: 1 }} numberOfLines={1}>
          历史简报（{items.length}）
          <Text style={{ color: theme.colors.foregroundMuted, fontWeight: "400" }}>
            {" "}
            · {latest.stageName || latest.title} · v{latest.latestRev} {latestMeta.label}
            {latest.attachmentCount && latest.attachmentCount > 0 ? ` · ${latest.attachmentCount} 个附件` : ""}
          </Text>
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
          {open ? "收起 ▴" : "展开回看 ▸"}
        </Text>
      </Pressable>

      {open ? (
        <View style={{ borderTopWidth: 1, borderTopColor: theme.colors.border, padding: 10, gap: 8 }}>
          {items.map((item) => {
            const isItemOpen = expandedBriefId === item.id;
            const meta = briefStatusBadgeMeta(item.status);
            return (
              <View
                key={item.id}
                style={{
                  borderRadius: 7,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  overflow: "hidden",
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setExpandedBriefId((prev) => (prev === item.id ? null : item.id))}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    paddingHorizontal: 10,
                    paddingVertical: compact ? 10 : 8,
                    minHeight: compact ? 44 : 34,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }} numberOfLines={1}>
                      {item.stageName || item.title} · v{item.latestRev} · {meta.label}
                    </Text>
                    {item.bottomLine ? (
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }} numberOfLines={1}>
                        {item.bottomLine}
                      </Text>
                    ) : null}
                  </View>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
                    {isItemOpen ? "收起 ▴" : "查看 ▸"}
                  </Text>
                </Pressable>
                {isItemOpen ? (
                  <View style={{ padding: 8, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
                    <HistoricalBriefExpanded
                      taskId={taskId}
                      summary={item}
                      taskCurrentStageId={taskCurrentStageId}
                      taskCurrentRunId={taskCurrentRunId}
                      siteUrl={siteUrl}
                      theme={theme}
                      compact={compact}
                      onReceipt={onReceipt}
                    />
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

/**
 * Neutral read-only section for task-level attachments not already shown in an active review brief.
 * Renders zero placeholder when attachments are empty.
 */
export function FolioTaskAttachmentsCard({
  taskId,
  attachments,
  title = "任务附件",
  siteUrl,
  theme,
  compact,
}: {
  taskId: string;
  attachments: readonly FolioReviewBriefAttachment[];
  title?: string;
  siteUrl: string;
  theme: PluginTheme;
  compact: boolean;
}) {
  const handleOpenFolio = useCallback(() => {
    const link = buildFolioTaskUrl(siteUrl, taskId);
    if (link.ok) void openExternalUrl(link.url).catch(() => {});
  }, [siteUrl, taskId]);

  if (attachments.length === 0) return null;

  const smFont = theme.fontSize?.sm ?? 12;

  return (
    <View
      style={{
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: compact ? 12 : 14,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ color: theme.colors.foreground, fontSize: smFont + 0.5, fontWeight: "600" }}>
          {title}（{attachments.length}）
        </Text>
      </View>

      <FolioVisualAttachments
        taskId={taskId}
        attachmentIds={attachments.map((a) => a.id)}
        attachments={attachments}
        defaultHtmlExpanded={false}
        surface="workbench"
        theme={theme}
        compact={compact}
        onOpenFolio={handleOpenFolio}
      />
    </View>
  );
}

/**
 * Direct-action card for ordinary non-brief tasks needing attention or final acceptance
 * (zero review-brief placeholder).
 */
export function FolioOrdinaryTaskActionCard({
  taskId,
  detail,
  boardTask,
  capabilities,
  siteUrl,
  theme,
  compact,
  showAttachments = true,
}: {
  taskId: string;
  detail: FolioTaskDetailOutput | undefined;
  boardTask: FolioBoardTask | null;
  capabilities: FolioCapabilities | undefined;
  siteUrl: string;
  theme: PluginTheme;
  compact: boolean;
  showAttachments?: boolean;
}) {
  const queryClient = useQueryClient();
  const runAction = useRpc(folioOrdinaryTaskActionRpc);
  const [note, setNote] = useState("");
  const [targetStageId, setTargetStageId] = useState("");
  const [feedback, setFeedback] = useState<{ tone: "success" | "danger"; message: string } | null>(
    null,
  );

  const plan = useMemo(
    () => resolveOrdinaryTaskActions({ detail, boardTask, capabilities }),
    [detail, boardTask, capabilities],
  );

  const mutation = useMutation({
    mutationFn: async (
      action: "approve_stage" | "reject_stage" | "accept_task" | "reject_unstaged" | "ask_comment",
    ) => {
      return runAction({
        taskId,
        action,
        ...(action === "approve_stage" || action === "reject_stage"
          ? { stageId: plan.approveStageId }
          : {}),
        expectedRunId: plan.expectedRunId,
        ...(action === "reject_stage" && targetStageId ? { targetStageId } : {}),
        note: note.trim() || undefined,
      });
    },
    onSuccess: (res) => {
      if (res.result.state === "ok") {
        setNote("");
        setFeedback({ tone: "success", message: res.result.message });
        void invalidateFolioReviewQueries(queryClient, taskId);
      } else {
        setFeedback({ tone: "danger", message: res.result.message });
      }
    },
    onError: (err: unknown) => {
      setFeedback({
        tone: "danger",
        message: err instanceof Error ? err.message : "操作失败，请重试。",
      });
    },
  });

  const handleOpenFolio = useCallback(() => {
    const link = buildFolioTaskUrl(siteUrl, taskId);
    if (link.ok) void openExternalUrl(link.url).catch(() => {});
  }, [siteUrl, taskId]);

  if (!plan.showCard) return null;

  const smFont = theme.fontSize?.sm ?? 12;
  const btnMinH = compact ? 44 : 34;
  const accentColor =
    plan.reasonTone === "danger" ? theme.colors.statusDanger : theme.colors.statusWarning;
  const taskAttachments = detail?.attachments ?? [];
  const hasInteractiveButtons = plan.approveKind !== null || plan.canReject || plan.canAsk;

  return (
    <View
      style={{
        borderRadius: 10,
        borderWidth: 1,
        borderColor: accentColor,
        borderLeftWidth: 3,
        borderLeftColor: accentColor,
        backgroundColor: theme.colors.surface1,
        padding: compact ? 12 : 14,
        gap: 10,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <Text style={{ color: accentColor, fontSize: smFont + 0.5, fontWeight: "700" }}>
          {plan.reasonLabel ? `需关注：${plan.reasonLabel}` : showAttachments ? "任务直办与附件" : "任务直办"}
        </Text>
        {plan.detailHint ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
            {plan.detailHint}
          </Text>
        ) : null}
      </View>

      {detail?.stageStopReason ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, lineHeight: 18 }}>
          {detail.stageStopReason}
        </Text>
      ) : null}

      {/* Task attachments preview (HTML defaults collapsed so user expands on demand) */}
      {showAttachments && taskAttachments.length > 0 ? (
        <FolioVisualAttachments
          taskId={taskId}
          attachmentIds={taskAttachments.map((a) => a.id)}
          attachments={taskAttachments}
          defaultHtmlExpanded={false}
          theme={theme}
          compact={compact}
          onOpenFolio={handleOpenFolio}
        />
      ) : null}

      {hasInteractiveButtons ? (
        <View style={{ gap: 8 }}>
          <TextInput
            value={note}
            onChangeText={setNote}
            placeholder="可选留言 / 打回原因（选择「打回修改」或「仅追问」时必填）…"
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            style={{
              color: theme.colors.foreground,
              fontSize: smFont,
              minHeight: compact ? 44 : 38,
              paddingHorizontal: 10,
              paddingVertical: 8,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
              textAlignVertical: "top",
            }}
          />

          {plan.canReject && plan.rejectKind === "stage" && plan.rejectStageTargets.length > 1 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
                打回目标：
              </Text>
              {plan.rejectStageTargets.map((t) => {
                const active = (targetStageId || plan.rejectStageTargets[0]?.id) === t.id;
                return (
                  <Pressable
                    key={t.id}
                    accessibilityRole="button"
                    onPress={() => setTargetStageId(t.id)}
                    style={{
                      minHeight: compact ? 44 : 26,
                      paddingHorizontal: 8,
                      justifyContent: "center",
                      borderRadius: 5,
                      borderWidth: 1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                    }}
                  >
                    <Text style={{ color: active ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
                      {t.name}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
            {plan.approveKind ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={plan.approveLabel}
                disabled={mutation.isPending}
                onPress={() => {
                  setFeedback(null);
                  mutation.mutate(plan.approveKind!);
                }}
                style={({ pressed }) => ({
                  minHeight: btnMinH,
                  paddingHorizontal: 14,
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: 7,
                  backgroundColor: theme.colors.accent,
                  opacity: mutation.isPending ? 0.55 : pressed ? 0.88 : 1,
                })}
              >
                <Text style={{ color: theme.colors.accentForeground, fontSize: smFont + 0.5, fontWeight: "700" }}>
                  {mutation.isPending ? "提交中…" : plan.approveLabel}
                </Text>
              </Pressable>
            ) : null}

            {plan.canReject ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="打回修改"
                disabled={mutation.isPending}
                onPress={() => {
                  setFeedback(null);
                  if (!note.trim()) {
                    setFeedback({ tone: "danger", message: "请先填写打回修改原因。" });
                    return;
                  }
                  mutation.mutate(plan.rejectKind === "stage" ? "reject_stage" : "reject_unstaged");
                }}
                style={({ pressed }) => ({
                  minHeight: btnMinH,
                  paddingHorizontal: 12,
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: 7,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                  opacity: mutation.isPending ? 0.55 : 1,
                })}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smFont + 0.5, fontWeight: "600" }}>
                  打回修改
                </Text>
              </Pressable>
            ) : null}

            {plan.canAsk ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="仅追问"
                disabled={mutation.isPending}
                onPress={() => {
                  setFeedback(null);
                  if (!note.trim()) {
                    setFeedback({ tone: "danger", message: "请先填写追问内容。" });
                    return;
                  }
                  mutation.mutate("ask_comment");
                }}
                style={({ pressed }) => ({
                  minHeight: btnMinH,
                  paddingHorizontal: 12,
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: 7,
                  backgroundColor: pressed ? theme.colors.surface2 : "transparent",
                  opacity: mutation.isPending ? 0.55 : 1,
                })}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont + 0.5, fontWeight: "500" }}>
                  仅追问
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {feedback ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            padding: 8,
            borderRadius: 6,
            borderWidth: 1,
            borderColor:
              feedback.tone === "success" ? theme.colors.statusSuccess : theme.colors.statusDanger,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Icon
            name={feedback.tone === "success" ? "CheckCircle2" : "AlertTriangle"}
            size={14}
            color={
              feedback.tone === "success" ? theme.colors.statusSuccess : theme.colors.statusDanger
            }
          />
          <Text
            style={{
              color:
                feedback.tone === "success" ? theme.colors.statusSuccess : theme.colors.statusDanger,
              fontSize: smFont,
              flex: 1,
            }}
          >
            {feedback.message}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

/** Graceful read-only compatibility notice when connected to an older Folio site without reviewBriefs capability. */
export function FolioLegacyCompatBanner({
  theme,
  compact,
}: {
  theme: PluginTheme;
  compact: boolean;
}) {
  const smFont = theme.fontSize?.sm ?? 12;
  return (
    <View
      style={{
        paddingHorizontal: compact ? 10 : 12,
        paddingVertical: 9,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface1,
        gap: 3,
      }}
    >
      <Text style={{ color: theme.colors.statusWarning, fontSize: smFont, fontWeight: "600" }}>
        旧版 Folio 站点兼容模式
      </Text>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 0.5), lineHeight: 17 }}>
        当前 Folio 站点尚未升级结构化决策简报接口，已自动降级为既有任务浏览、阶段脉络、关联会话与基础评论/编辑能力。
      </Text>
    </View>
  );
}
