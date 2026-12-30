import {
  type PluginTimelineItemProps,
  useRpc,
  useSubscription,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { HtmlFrame } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  CANVAS_REVIEW_PANEL_ID,
  canvasAddAnnotationRpc,
  canvasDeleteAnnotationRpc,
  canvasGetCardRpc,
  canvasUpdateAnnotationRpc,
  canvasWatchCardSub,
  type AnnotationTarget,
  type CanvasMode,
  type CanvasTimelineCardData,
  type DecisionChoice,
} from "../../shared/canvas/contract.js";
import { AnnotationComposer, type AnnotationDraftSubmission } from "./annotation-composer.js";
import { InlineAnnotationList } from "./annotation-list.js";
import { CanvasStage, type CanvasScrollSignal, type CanvasSelectionMeta } from "./canvas-stage.js";
import { FeedbackBar } from "./feedback-bar.js";
import { FolioExportBanner, FolioExportButton, useFolioExport } from "./folio-export-control.js";
import { CanvasHandoffButton } from "./handoff-button.js";
import { useCanvasReady, useCanvasStorageGeneration } from "./storage-generation.js";
import {
  countAnnotationsByStatus,
  hasHtmlMediaElements,
  extractReferencedAssetIds,
  isHtmlFrameSupported,
  nextAnnotationDraftNumber,
  shouldRefetchOnSubscriptionStatus,
  subscriptionStatusNotice,
  toSandboxBadges,
} from "./logic.js";
import { FallbackPreviewBadge, ModeSegmentedControl, VersionSwitcher } from "./mode-controls.js";

interface PendingAnnotationDraft {
  target: AnnotationTarget;
  timecodeSec?: number;
  timecodeLabel?: string;
  decisionChoice?: DecisionChoice;
}

export function CanvasTimelineCard({
  agentId,
  item,
  theme,
  layout,
  host,
}: PluginTimelineItemProps<CanvasTimelineCardData>) {
  const { cardId, workspaceId, title: initialTitle, initialVersion } = item.data;
  const storage = useCanvasStorageGeneration();
  const canvasReady = useCanvasReady();
  const storageRef = useRef(storage);
  storageRef.current = storage;
  const queryClient = useQueryClient();
  const getCard = useRpc(canvasGetCardRpc);
  const addAnnotation = useRpc(canvasAddAnnotationRpc);
  const updateAnnotation = useRpc(canvasUpdateAnnotationRpc);
  const deleteAnnotation = useRpc(canvasDeleteAnnotationRpc);
  const workspaceLayout = useWorkspaceLayout(workspaceId);

  const [selectedVersionState, setSelectedVersionState] = useState<{
    storage: string;
    version: number;
  } | null>(null);
  const selectedVersion =
    selectedVersionState?.storage === storage ? selectedVersionState.version : null;
  const selectVersion = useCallback(
    (version: number | null) =>
      setSelectedVersionState(version === null ? null : { storage, version }),
    [storage],
  );
  const [mode, setMode] = useState<CanvasMode>("interact");
  const [pendingDraft, setPendingDraft] = useState<PendingAnnotationDraft | null>(null);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [scrollToSignal, setScrollToSignal] = useState<CanvasScrollSignal | null>(null);
  const [clearDraftNonce, setClearDraftNonce] = useState(0);
  const [pinTimecodeNonce, setPinTimecodeNonce] = useState(0);
  const [assetRetryNonce, setAssetRetryNonce] = useState(0);
  const [frameHasMedia, setFrameHasMedia] = useState(false);
  const [actionError, setActionError] = useState("");

  const queryKey = useMemo(
    () => ["canvas", "card", workspaceId, cardId, selectedVersion ?? "latest", host.id, storage] as const,
    [workspaceId, cardId, selectedVersion, host.id, storage],
  );

  const cardQuery = useQuery({
    queryKey,
    enabled: canvasReady,
    queryFn: () =>
      getCard({
        workspaceId,
        cardId,
        storageGeneration: storage,
        ...(selectedVersion !== null ? { version: selectedVersion } : {}),
      }),
  });

  const subState = useSubscription(
    canvasWatchCardSub,
    { workspaceId, cardId, storageGeneration: storage },
    (event) => {
      if (event.storageGeneration !== storageRef.current) return;
      void queryClient.invalidateQueries({ queryKey: ["canvas", "card", workspaceId, cardId] });
    },
  );

  const previousStorageRef = useRef(storage);
  useEffect(() => {
    if (previousStorageRef.current === storage) return;
    previousStorageRef.current = storage;
    setSelectedVersionState(null);
    setPendingDraft(null);
    setSelectedAnnotationId(null);
    setScrollToSignal(null);
    setClearDraftNonce((n) => n + 1);
    setPinTimecodeNonce(0);
    setAssetRetryNonce(0);
    setFrameHasMedia(false);
    setActionError("");
  }, [storage]);

  const prevSubStatusRef = useRef<string | null>(null);
  useEffect(() => {
    if (shouldRefetchOnSubscriptionStatus(prevSubStatusRef.current, subState.status)) {
      void queryClient.invalidateQueries({ queryKey: ["canvas", "card", workspaceId, cardId] });
      setAssetRetryNonce((n) => n + 1);
    }
    prevSubStatusRef.current = subState.status;
  }, [subState.status, queryClient, workspaceId, cardId]);

  const subNotice = subscriptionStatusNotice(
    subState.status,
    subState.status === "error" ? subState.error.message : null,
  );

  const card = cardQuery.data?.card ?? null;
  const effectiveAgentId = agentId || card?.agentId || "";
  const referencedAssets = useMemo(() => {
    if (!card?.assets?.length) return undefined;
    const referenced = new Set(extractReferencedAssetIds(card.html));
    return card.assets.filter((asset) => referenced.has(asset.assetId));
  }, [card]);
  const folioExport = useFolioExport({
    workspaceId,
    hostId: host.id,
    cardId: card?.cardId,
    agentId: effectiveAgentId,
    activeVersion: card?.activeVersion ?? initialVersion,
    assets: referencedAssets,
    folioTaskId: card?.folioTaskId,
    pinVersion: selectVersion,
  });

  const addMutation = useMutation({
    mutationFn: ({
      submission,
      storageGeneration,
    }: {
      submission: AnnotationDraftSubmission;
      storageGeneration: string;
    }) => {
      if (!pendingDraft || !card) throw new Error("未选择标注目标。");
      return addAnnotation({
        workspaceId,
        cardId,
        version: card.activeVersion,
        comment: submission.comment,
        target: pendingDraft.target,
        storageGeneration,
        ...(submission.timecodeSec !== undefined ? { timecodeSec: submission.timecodeSec } : {}),
        ...(submission.timecodeLabel ? { timecodeLabel: submission.timecodeLabel } : {}),
        ...(submission.tag ? { tag: submission.tag } : {}),
        ...(submission.decisionChoice ? { decisionChoice: submission.decisionChoice } : {}),
      });
    },
    onSuccess: (res, variables) => {
      if (variables.storageGeneration !== storageRef.current) return;
      setPendingDraft(null);
      setClearDraftNonce((n) => n + 1);
      setSelectedAnnotationId(res.annotation.id);
      setActionError("");
      void queryClient.invalidateQueries({ queryKey: ["canvas", "card", workspaceId, cardId] });
    },
    onError: (err, variables) => {
      if (variables.storageGeneration !== storageRef.current) return;
      setActionError(err instanceof Error ? err.message : "保存批注失败。");
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({
      annotationId,
      comment,
      storageGeneration,
    }: {
      annotationId: string;
      comment: string;
      storageGeneration: string;
    }) => updateAnnotation({ workspaceId, cardId, annotationId, comment, storageGeneration }),
    onSuccess: (_res, variables) => {
      if (variables.storageGeneration !== storageRef.current) return;
      setActionError("");
      void queryClient.invalidateQueries({ queryKey: ["canvas", "card", workspaceId, cardId] });
    },
    onError: (err, variables) => {
      if (variables.storageGeneration !== storageRef.current) return;
      setActionError(err instanceof Error ? err.message : "更新批注失败。");
    },
  });

  const deleteMutation = useMutation({
    mutationFn: ({
      annotationId,
      storageGeneration,
    }: {
      annotationId: string;
      storageGeneration: string;
    }) => deleteAnnotation({ workspaceId, cardId, annotationId, storageGeneration }),
    onSuccess: (_res, variables) => {
      if (variables.storageGeneration !== storageRef.current) return;
      const annotationId = variables.annotationId;
      if (selectedAnnotationId === annotationId) setSelectedAnnotationId(null);
      setActionError("");
      void queryClient.invalidateQueries({ queryKey: ["canvas", "card", workspaceId, cardId] });
    },
    onError: (err, variables) => {
      if (variables.storageGeneration !== storageRef.current) return;
      setActionError(err instanceof Error ? err.message : "删除批注失败。");
    },
  });

  const handleOpenReview = () => {
    try {
      workspaceLayout.open(
        {
          panelId: CANVAS_REVIEW_PANEL_ID,
          params: {
            cardId,
            version: card?.activeVersion ?? initialVersion,
            agentId,
          },
        },
        { placement: { type: "beside" } },
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "无法打开审阅面板。");
    }
  };

  const handleSelectAnnotation = useCallback(
    (annotationId: string) => {
      setSelectedAnnotationId(annotationId);
      if (!card) return;
      const timecodeSec = card.annotations.find((ann) => ann.id === annotationId)?.timecodeSec;
      setScrollToSignal({ cardId: card.cardId, version: card.activeVersion, storage, html: card.html, annotationId, timecodeSec });
    },
    [card, storage],
  );
  const handleScrollHandled = useCallback((signal: CanvasScrollSignal) => {
    setScrollToSignal((current) => current === signal ? null : current);
  }, []);

  const handleSelectTarget = useCallback((target: AnnotationTarget, meta?: CanvasSelectionMeta) => {
    setPendingDraft({
      target,
      ...(meta?.timecodeSec !== undefined ? { timecodeSec: meta.timecodeSec } : {}),
      ...(meta?.timecodeLabel ? { timecodeLabel: meta.timecodeLabel } : {}),
      ...(meta?.decisionChoice ? { decisionChoice: meta.decisionChoice } : {}),
    });
    setActionError("");
  }, []);

  const handleMediaStateChange = useCallback((state: { hasMedia: boolean; mediaCount: number }) => {
    setFrameHasMedia(state.hasMedia);
  }, []);

  const handleCancelDraft = () => {
    setPendingDraft(null);
    setActionError("");
    setClearDraftNonce((n) => n + 1);
  };

  const badges = useMemo(
    () => (card ? toSandboxBadges(card.annotations, card.activeVersion) : []),
    [card],
  );
  const counts = card ? countAnnotationsByStatus(card) : { open: 0, resolved: 0, total: 0 };
  const busy = addMutation.isPending || updateMutation.isPending || deleteMutation.isPending;
  const htmlFrameReady = isHtmlFrameSupported(HtmlFrame);
  const showPinTimecode = htmlFrameReady && Boolean(card) && (frameHasMedia || hasHtmlMediaElements(card!.html));

  return (
    <View style={{ paddingVertical: 6 }}>
      <View
        style={{
          borderRadius: 12,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          padding: layout.compact ? 10 : 12,
          gap: 10,
        }}
      >
        {/* Header: single row on desktop, two rows on compact */}
        <View style={{ gap: 8 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
              <View
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 999,
                  backgroundColor: theme.colors.accent,
                }}
              />
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: layout.compact ? 14 : 15,
                  fontWeight: "700",
                  flexShrink: 1,
                }}
                numberOfLines={1}
              >
                {card?.title ?? initialTitle}
              </Text>
              {card ? (
                <VersionSwitcher
                  versions={card.versions}
                  activeVersion={card.activeVersion}
                  latestVersion={card.latestVersion}
                  theme={theme}
                  compact={layout.compact}
                  onChange={(ver) => {
                    if (folioExport.isPending) return;
                    selectVersion(ver);
                    setPendingDraft(null);
                    setScrollToSignal(null);
                    setPinTimecodeNonce(0);
                  }}
                />
              ) : (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                  v{initialVersion}
                </Text>
              )}
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              {!layout.compact && showPinTimecode ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="打点当前时间码"
                  onPress={() => setPinTimecodeNonce((n) => n + 1)}
                  style={{
                    minHeight: 28,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.accent,
                    backgroundColor: theme.colors.surface2,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                    ⏱ 打点当前时间码
                  </Text>
                </Pressable>
              ) : null}

              {!layout.compact ? (
                htmlFrameReady ? (
                  <ModeSegmentedControl
                    mode={mode}
                    theme={theme}
                    compact={false}
                    onChange={(next) => {
                      setMode(next);
                      if (next === "interact") handleCancelDraft();
                    }}
                  />
                ) : (
                  <FallbackPreviewBadge theme={theme} />
                )
              ) : null}

              {!layout.compact ? (
                <>
                  <FolioExportButton controller={folioExport} theme={theme} compact={false} />
                  <CanvasHandoffButton card={card} agentId={effectiveAgentId} hostId={host.id} storageGeneration={storage} theme={theme} compact={false} />
                </>
              ) : null}

              <Pressable
                accessibilityRole="button"
                accessibilityLabel={layout.compact ? "全屏审阅" : "展开审阅"}
                onPress={handleOpenReview}
                style={{
                  minHeight: layout.compact ? 44 : 28,
                  paddingHorizontal: 10,
                  paddingVertical: 5,
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface2,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: 12, fontWeight: "600" }}>
                  {layout.compact ? "↗ 全屏审阅" : "↗ 展开审阅"}
                </Text>
              </Pressable>
            </View>
          </View>

          {layout.compact ? (
            <View style={{ gap: 6 }}>
              {htmlFrameReady ? (
                <>
                  <ModeSegmentedControl
                    mode={mode}
                    theme={theme}
                    compact={true}
                    onChange={(next) => {
                      setMode(next);
                      if (next === "interact") handleCancelDraft();
                    }}
                  />
                  {showPinTimecode ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel="打点当前时间码"
                      onPress={() => setPinTimecodeNonce((n) => n + 1)}
                      style={{
                        minHeight: 40,
                        paddingHorizontal: 12,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: theme.colors.accent,
                        backgroundColor: theme.colors.surface2,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
                        ⏱ 打点当前时间码
                      </Text>
                    </Pressable>
                  ) : null}
                </>
              ) : (
                <View style={{ alignSelf: "flex-start" }}>
                  <FallbackPreviewBadge theme={theme} />
                </View>
              )}
              <FolioExportButton controller={folioExport} theme={theme} compact={true} />
              <CanvasHandoffButton card={card} agentId={effectiveAgentId} hostId={host.id} storageGeneration={storage} theme={theme} compact />
            </View>
          ) : null}

          <FolioExportBanner controller={folioExport} theme={theme} compact={layout.compact} />
        </View>

        {/* Stage */}
        {cardQuery.isLoading ? (
          <View
            style={{
              padding: 20,
              borderRadius: 8,
              backgroundColor: theme.colors.surface0,
              alignItems: "center",
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              正在加载画布内容…
            </Text>
          </View>
        ) : cardQuery.isError ? (
          <View
            style={{
              padding: 12,
              borderRadius: 8,
              backgroundColor: theme.colors.surface0,
              borderWidth: 1,
              borderColor: theme.colors.statusDanger,
            }}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: 13 }}>
              加载画布失败：{cardQuery.error instanceof Error ? cardQuery.error.message : String(cardQuery.error)}
            </Text>
          </View>
        ) : !card ? (
          <View
            style={{
              padding: 12,
              borderRadius: 8,
              backgroundColor: theme.colors.surface0,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
              未找到画布 {cardId} 的本地数据，可能已被清理或切换了存储目录。
            </Text>
          </View>
        ) : (
          <>
            <CanvasStage
              cardId={card.cardId}
              workspaceId={workspaceId}
              activeVersion={card.activeVersion}
              totalVersions={card.versions.length}
              html={card.html}
              assets={card.assets}
              mode={mode}
              theme={theme}
              badges={badges}
              selectedAnnotationId={selectedAnnotationId}
              draftRect={pendingDraft?.target.rect ?? null}
              viewportWidth={null}
              openCount={counts.open}
              resolvedCount={counts.resolved}
              scrollToSignal={scrollToSignal}
              onScrollHandled={handleScrollHandled}
              clearDraftNonce={clearDraftNonce}
              pinTimecodeNonce={pinTimecodeNonce}
              retryAssetNonce={assetRetryNonce}
              minHeight={layout.compact ? 180 : 220}
              maxHeight={layout.compact ? 420 : 540}
              onSelectTarget={handleSelectTarget}
              onBadgeClick={handleSelectAnnotation}
              onMediaStateChange={handleMediaStateChange}
            />

            {/* Confirmed Option A: native RN quick-input bar below canvas */}
            {pendingDraft ? (
              <AnnotationComposer
                target={pendingDraft.target}
                nextNumber={nextAnnotationDraftNumber(card.annotations)}
                theme={theme}
                compact={layout.compact}
                submitting={addMutation.isPending}
                timecodeSec={pendingDraft.timecodeSec}
                timecodeLabel={pendingDraft.timecodeLabel}
                decisionChoice={pendingDraft.decisionChoice}
                error={actionError}
                onCancel={handleCancelDraft}
                onSubmit={async (submission) => {
                  await addMutation.mutateAsync({ submission, storageGeneration: storage });
                }}
              />
            ) : null}

            {/* Confirmed Option A: concise inline annotation list (hidden when empty) */}
            <InlineAnnotationList
              annotations={card.annotations}
              selectedAnnotationId={selectedAnnotationId}
              theme={theme}
              compact={layout.compact}
              busy={busy}
              onSelect={handleSelectAnnotation}
              onSaveEdit={async (annotationId, comment) => {
                await updateMutation.mutateAsync({
                  annotationId,
                  comment,
                  storageGeneration: storage,
                });
              }}
              onDelete={async (annotationId) => {
                await deleteMutation.mutateAsync({ annotationId, storageGeneration: storage });
              }}
            />

            {actionError && !pendingDraft ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{actionError}</Text>
            ) : null}

            {subNotice ? (
              <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>{subNotice}</Text>
            ) : null}

            <View
              style={{
                borderTopWidth: 1,
                borderTopColor: theme.colors.border,
                paddingTop: 10,
              }}
            >
              <FeedbackBar
                cardId={card.cardId}
                title={card.title}
                version={card.activeVersion}
                agentId={agentId || card.agentId}
                annotations={card.annotations}
                theme={theme}
                compact={layout.compact}
              />
            </View>
          </>
        )}
      </View>
    </View>
  );
}
