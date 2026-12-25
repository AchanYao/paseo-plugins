import type { PluginChatFooterItemProps } from "@getpaseo/plugin/client";
import { useAgent, useRpc } from "@getpaseo/plugin/client";
import { Modal } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { FOLIO_TASK_ID_LABEL } from "../shared/task-agents.js";
import { folioTaskWorkbenchRpc } from "../shared/task-detail.js";
import { enterModalHtmlFrame } from "./html-sandbox.js";
import { closeTopActiveLightbox } from "./lightbox-logic.js";
import { FolioOrdinaryTaskActionCard } from "./ordinary-task-panel.js";
import {
  FolioDecisionReceiptBanner,
  FolioReviewBriefCard,
} from "./review-brief-card.js";
import {
  type ReviewDecisionReceipt,
  supportsReviewBriefs,
} from "./review-brief-logic.js";

/**
 * Compact single-line pending review / acceptance footer bar mounted ONLY inside Folio task
 * sessions (`folio.task_id` label). Non-Folio conversations return `null` with ZERO RPCs.
 * Never mounts an inline `HtmlFrame` in the footer itself; when the review Modal is actually
 * visible, it signals `enterModalHtmlFrame()` so background timeline inline frames pause cleanly.
 */
export function FolioChatFooterItem({
  agentId,
  theme,
  layout,
  openScreen,
}: PluginChatFooterItemProps) {
  const taskId = useAgent(
    agentId,
    (agent) => agent.labels?.[FOLIO_TASK_ID_LABEL]?.trim() ?? "",
  );
  const loadWorkbench = useRpc(folioTaskWorkbenchRpc);
  const [modalOpen, setModalOpen] = useState(false);
  const [footerReceipt, setFooterReceipt] = useState<ReviewDecisionReceipt | null>(null);

  const normalizedTaskId = (taskId ?? "").trim();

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
  const hasModalTarget = Boolean(activeBrief || acceptanceAction);
  const modalVisible = modalOpen && hasModalTarget;

  useEffect(() => {
    setFooterReceipt(null);
    setModalOpen(false);
  }, [normalizedTaskId]);

  // Reset modalOpen whenever the review target disappears (e.g. refetch after warning receipt,
  // ordinary task direct action, or approval in another tab) to prevent ghost popups later.
  useEffect(() => {
    if (modalOpen && !hasModalTarget) {
      setModalOpen(false);
    }
  }, [modalOpen, hasModalTarget]);

  // Coordinate single active HtmlFrame discipline strictly while the modal is visibly mounted.
  useEffect(() => {
    if (!modalVisible) return;
    return enterModalHtmlFrame();
  }, [modalVisible]);

  if (!normalizedTaskId) return null;
  if (!activeBrief && !acceptanceAction && !footerReceipt) return null;

  const smFont = theme.fontSize?.sm ?? 12;
  const btnMinH = layout.compact ? 44 : 28;
  const stageName = activeBrief?.stageName || detail?.task?.currentStageName || "";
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
      {/* Lifted honest decision receipt that persists after modal close or brief refetch */}
      {footerReceipt ? (
        <FolioDecisionReceiptBanner
          receipt={footerReceipt}
          theme={theme}
          compact={layout.compact}
          onDismiss={() => setFooterReceipt(null)}
        />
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
              onPress={() => setModalOpen(true)}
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
        title={
          activeBrief
            ? `审阅简报 · ${detail?.task?.title || normalizedTaskId}`
            : `任务直办 · ${detail?.task?.title || normalizedTaskId}`
        }
        open={modalVisible}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            // If a native RN image lightbox is open above this Modal, Escape hits AdaptiveModalSheet's
            // capture-phase listener first; close only the lightbox and keep the review modal open.
            if (closeTopActiveLightbox()) return;
          }
          setModalOpen(nextOpen);
        }}
      >
        <Modal.Content style={{ padding: layout.compact ? 12 : 16 }}>
          {activeBrief ? (
            <FolioReviewBriefCard
              taskId={normalizedTaskId}
              brief={activeBrief}
              stages={detail?.stages ?? []}
              taskCurrentStageId={detail?.task?.currentStageId ?? null}
              taskCurrentRunId={detail?.task?.currentRunId ?? null}
              siteUrl={detail?.folioUrl ?? ""}
              theme={theme}
              compact={layout.compact}
              surface="modal"
              onReceipt={(nextReceipt) => setFooterReceipt(nextReceipt)}
              onDecided={(nextReceipt, action) => {
                setFooterReceipt(nextReceipt);
                // Keep modal open for "ask" or warning receipts (e.g. continuation skipped/failed)
                // so the user never misses the honest status notice.
                if (action !== "ask" && nextReceipt.tone === "success") {
                  setModalOpen(false);
                }
              }}
            />
          ) : acceptanceAction ? (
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
