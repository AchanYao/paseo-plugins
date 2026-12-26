import type { PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { useAgent, useRpc } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { FOLIO_TASK_ID_LABEL } from "../shared/task-agents.js";
import { folioTaskWorkbenchRpc } from "../shared/task-detail.js";
import { closeTopActiveLightbox } from "./lightbox-logic.js";
import { FolioOrdinaryTaskActionCard } from "./ordinary-task-panel.js";
import {
  FolioDecisionReceiptBanner,
} from "./review-brief-card.js";
import {
  type ReviewDecisionReceipt,
  supportsReviewBriefs,
} from "./review-brief-logic.js";
import {
  type ReviewPanelOpenFailureReason,
  type ReviewPanelOpenOptions,
  type ReviewPanelOpenResult,
  openReviewBriefPanel,
} from "./review-brief-panel-logic.js";

export interface FolioChatFooterItemProps extends PluginChatFooterItemProps {
  onOpenReviewPanel?: (
    workspaceId: string,
    taskId: string,
    options?: ReviewPanelOpenOptions,
  ) => ReviewPanelOpenResult | void | unknown;
}

/**
 * Compact single-line pending review / acceptance footer bar mounted ONLY inside Folio task
 * sessions (`folio.task_id` label). Non-Folio conversations return `null` with ZERO RPCs.
 *
 * Pending review briefs (`activeBrief`) open in the resizable `review-brief` beside workspace
 * panel (never a modal and never pausing timeline inline HTML frames). Ordinary non-brief
 * `acceptanceAction` items keep their existing direct-action `Modal`.
 */
export function FolioChatFooterItem({
  agentId,
  theme,
  layout,
  openScreen,
  onOpenReviewPanel,
}: FolioChatFooterItemProps) {
  const agentMeta = useAgent(agentId, (agent) => ({
    taskId: agent.labels?.[FOLIO_TASK_ID_LABEL]?.trim() ?? "",
    workspaceId: agent.workspaceId?.trim() ?? "",
  }));
  const loadWorkbench = useRpc(folioTaskWorkbenchRpc);
  const [modalOpen, setModalOpen] = useState(false);
  const [footerReceipt, setFooterReceipt] = useState<ReviewDecisionReceipt | null>(null);
  const [panelError, setPanelError] = useState<{
    reason: ReviewPanelOpenFailureReason;
    message: string;
  } | null>(null);

  const normalizedTaskId = (agentMeta?.taskId ?? "").trim();
  const normalizedWorkspaceId = (agentMeta?.workspaceId ?? "").trim();

  const query = useQuery({
    queryKey: ["folio", "task-workbench", normalizedTaskId],
    queryFn: () => loadWorkbench({ taskId: normalizedTaskId }),
    enabled: Boolean(normalizedTaskId),
    staleTime: 5_000,
    refetchInterval: normalizedTaskId ? 15_000 : false,
    retry: false,
  });

  const detail = normalizedTaskId ? query.data : undefined;
  const isReady = detail?.folioState === "ready";
  const hasBriefCap = isReady && supportsReviewBriefs(detail.capabilities);
  const activeBrief =
    hasBriefCap && detail.activeBrief?.status === "pending_review"
      ? detail.activeBrief
      : null;
  const acceptanceAction = isReady && !activeBrief ? detail.acceptanceAction ?? null : null;
  const modalVisible = modalOpen && Boolean(acceptanceAction);

  useEffect(() => {
    setFooterReceipt(null);
    setModalOpen(false);
    setPanelError(null);
  }, [normalizedTaskId]);

  // Reset modalOpen whenever the ordinary acceptance target disappears.
  useEffect(() => {
    if (modalOpen && !acceptanceAction) {
      setModalOpen(false);
    }
  }, [modalOpen, acceptanceAction]);

  // Clear stale panel-open fallback once the pending brief disappears.
  useEffect(() => {
    if (panelError && !activeBrief) {
      setPanelError(null);
    }
  }, [panelError, activeBrief]);

  const handleOpenReview = useCallback(() => {
    const result = openReviewBriefPanel({
      workspaceId: normalizedWorkspaceId,
      taskId: normalizedTaskId,
      sourceAgentId: agentId,
      compact: layout.compact,
      openPanel: onOpenReviewPanel,
    });
    if (result.ok) {
      setPanelError(null);
    } else {
      setPanelError({ reason: result.reason, message: result.message });
    }
  }, [normalizedWorkspaceId, normalizedTaskId, agentId, layout.compact, onOpenReviewPanel]);

  if (!normalizedTaskId) return null;
  if (!activeBrief && !acceptanceAction && !footerReceipt) return null;

  const smFont = theme.fontSize?.sm ?? 12;
  const btnMinH = layout.compact ? 44 : 28;
  const stageName = activeBrief?.stageName || detail?.task?.currentStageName || "";
  const taskLabel = detail?.task?.title || activeBrief?.title || normalizedTaskId;
  const titleText = activeBrief
    ? `待审简报 v${activeBrief.latestRev}`
    : acceptanceAction?.kind === "accept_task"
      ? "待最终验收"
      : "待人工审批";
  const detailParts = [
    stageName,
    activeBrief && activeBrief.decisionCount > 0 ? `${activeBrief.decisionCount} 项待拍板` : "",
  ].filter(Boolean);

  return (
    <View style={{ marginTop: 6, gap: 6 }}>
      {footerReceipt ? (
        <FolioDecisionReceiptBanner
          receipt={footerReceipt}
          theme={theme}
          compact={layout.compact}
          onDismiss={() => setFooterReceipt(null)}
        />
      ) : null}

      {panelError && activeBrief ? (
        <View
          style={{
            gap: 8,
            paddingHorizontal: 12,
            paddingVertical: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            borderLeftWidth: 3,
            borderLeftColor: theme.colors.statusWarning,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <View style={{ gap: 3 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: smFont + 1, fontWeight: "700" }}>
              {panelError.reason === "missing_workspace" ? "当前工作区不可用" : "无法打开审阅面板"}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, lineHeight: 18 }}>
              {panelError.reason === "missing_workspace"
                ? `无法打开审阅面板。请在 Folio 页继续审阅「${taskLabel}」。`
                : `${panelError.message} 可在 Folio 页继续审阅「${taskLabel}」。`}
            </Text>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重试打开审阅面板"
              onPress={handleOpenReview}
              style={{
                minHeight: btnMinH,
                paddingHorizontal: 12,
                justifyContent: "center",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500" }}>
                重试
              </Text>
            </Pressable>
            {typeof openScreen === "function" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="打开本任务的 Folio 页"
                onPress={() => openScreen({ screenId: "folio", params: { taskId: normalizedTaskId } })}
                style={{
                  minHeight: btnMinH,
                  paddingHorizontal: 10,
                  justifyContent: "center",
                  borderRadius: 6,
                }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: smFont, fontWeight: "600" }}>
                  打开本任务的 Folio 页 ↗
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {activeBrief || acceptanceAction ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 160 }}>
            <View
              style={{
                width: 7,
                height: 7,
                borderRadius: 4,
                backgroundColor: theme.colors.statusWarning,
                flexShrink: 0,
              }}
            />
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600", flex: 1 }}
            >
              {titleText}
              {detailParts.length > 0 ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontWeight: "400" }}>
                  {" "}
                  · {detailParts.join(" · ")}
                </Text>
              ) : null}
            </Text>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={activeBrief ? "立即审阅待审简报" : "立即处理待验收任务"}
              onPress={activeBrief ? handleOpenReview : () => setModalOpen(true)}
              style={{
                minHeight: btnMinH,
                paddingHorizontal: 12,
                justifyContent: "center",
                borderRadius: 6,
                backgroundColor: theme.colors.accent,
              }}
            >
              <Text style={{ color: theme.colors.accentForeground, fontSize: smFont, fontWeight: "600" }}>
                {activeBrief ? "立即审阅" : "立即处理"}
              </Text>
            </Pressable>
            {typeof openScreen === "function" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="打开 Folio 审阅台"
                onPress={() => openScreen({ screenId: "folio", params: { taskId: normalizedTaskId } })}
                style={{
                  minHeight: btnMinH,
                  paddingHorizontal: 10,
                  justifyContent: "center",
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500" }}>
                  Folio 页 ↗
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      <Modal
        title={`任务直办 · ${detail?.task?.title || normalizedTaskId}`}
        open={modalVisible}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            // If a native RN image lightbox is open above this Modal, Escape hits AdaptiveModalSheet's
            // capture-phase listener first; close only the lightbox and keep the parent modal open.
            if (closeTopActiveLightbox()) return;
          }
          setModalOpen(nextOpen);
        }}
      >
        <Modal.Content style={{ padding: layout.compact ? 12 : 16 }}>
          {acceptanceAction ? (
            <FolioOrdinaryTaskActionCard
              taskId={normalizedTaskId}
              detail={detail}
              boardTask={null}
              capabilities={detail?.capabilities}
              siteUrl={detail?.folioUrl ?? ""}
              theme={theme}
              compact={layout.compact}
            />
          ) : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}
