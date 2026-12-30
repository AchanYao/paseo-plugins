import {
  type PluginWorkspacePanelProps,
  useRpc,
  useSubscription,
} from "@getpaseo/plugin/client";
import { HtmlFrame } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  canvasAddAnnotationRpc,
  canvasDeleteAnnotationRpc,
  canvasGetCardRpc,
  canvasListCardsRpc,
  canvasStorageInfoRpc,
  canvasUpdateAnnotationRpc,
  canvasWatchCardSub,
  type AnnotationTarget,
  type CanvasMode,
  type CanvasReviewPanelParams,
  type DecisionChoice,
} from "../../shared/canvas/contract.js";
import { DEFAULT_HTML_VIEWPORT_PRESET_ID, htmlViewportPresetWidth, type HtmlViewportPresetId } from "../../shared/html-sandbox.js";
import { AnnotationComposer, type AnnotationDraftSubmission } from "./annotation-composer.js";
import { ReviewAnnotationQueue } from "./annotation-list.js";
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
  resolveReviewAgentId,
  resolvedNumbersInVersion,
  shouldRefetchOnSubscriptionStatus,
  subscriptionStatusNotice,
  toSandboxBadges,
} from "./logic.js";
import {
  FallbackPreviewBadge,
  ModeSegmentedControl,
  VersionSwitcher,
  ViewportPresetControl,
} from "./mode-controls.js";

interface PendingAnnotationDraft {
  target: AnnotationTarget;
  timecodeSec?: number;
  timecodeLabel?: string;
  decisionChoice?: DecisionChoice;
}

export function CanvasReviewPanel({
  workspaceId,
  params,
  revision,
  tab,
  theme,
  layout,
  host,
}: PluginWorkspacePanelProps<CanvasReviewPanelParams>) {
  const storage = useCanvasStorageGeneration();
  const canvasReady = useCanvasReady();
  const storageRef = useRef(storage);
  storageRef.current = storage;
  const queryClient = useQueryClient();
  const listCards = useRpc(canvasListCardsRpc);
  const getCard = useRpc(canvasGetCardRpc);
  const fetchStorageInfo = useRpc(canvasStorageInfoRpc);
  const addAnnotation = useRpc(canvasAddAnnotationRpc);
  const updateAnnotation = useRpc(canvasUpdateAnnotationRpc);
  const deleteAnnotation = useRpc(canvasDeleteAnnotationRpc);

  const [selectedCardState, setSelectedCardState] = useState<{
    storage: string;
    cardId: string | null;
  }>(() => ({ storage, cardId: params.cardId ?? null }));
  const [selectedVersionState, setSelectedVersionState] = useState<{
    storage: string;
    version: number | null;
  }>(() => ({ storage, version: params.version ?? null }));
  const selectedCardId =
    selectedCardState.storage === storage ? selectedCardState.cardId : (params.cardId ?? null);
  const selectedVersion =
    selectedVersionState.storage === storage
      ? selectedVersionState.version
      : (params.version ?? null);
  const selectCardId = useCallback(
    (cardId: string | null) => setSelectedCardState({ storage, cardId }),
    [storage],
  );
  const selectVersion = useCallback(
    (version: number | null) => setSelectedVersionState({ storage, version }),
    [storage],
  );
  const [mode, setMode] = useState<CanvasMode>("annotate");
  const [viewportPreset, setViewportPreset] = useState<HtmlViewportPresetId>(DEFAULT_HTML_VIEWPORT_PRESET_ID);
  const [compactTab, setCompactTab] = useState<"preview" | "annotations">("preview");
  const [pendingDraft, setPendingDraft] = useState<PendingAnnotationDraft | null>(null);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [scrollToSignal, setScrollToSignal] = useState<CanvasScrollSignal | null>(null);
  const [clearDraftNonce, setClearDraftNonce] = useState(0);
  const [pinTimecodeNonce, setPinTimecodeNonce] = useState(0);
  const [assetRetryNonce, setAssetRetryNonce] = useState(0);
  const [frameHasMedia, setFrameHasMedia] = useState(false);
  const [actionError, setActionError] = useState("");

  const focusedRevision = useRef(revision);
  const previousStorageRef = useRef(storage);
  useEffect(() => {
    if (previousStorageRef.current === storage) return;
    previousStorageRef.current = storage;
    selectCardId(params.cardId ?? null);
    selectVersion(params.version ?? null);
    setPendingDraft(null);
    setSelectedAnnotationId(null);
    setScrollToSignal(null);
    setClearDraftNonce((n) => n + 1);
    setPinTimecodeNonce(0);
    setAssetRetryNonce(0);
    setFrameHasMedia(false);
    setActionError("");
    setCompactTab("preview");
  }, [storage, params.cardId, params.version, selectCardId, selectVersion]);

  const listQuery = useQuery({
    queryKey: ["canvas", "list", workspaceId, host.id, storage, params.agentId ?? ""] as const,
    enabled: canvasReady,
    queryFn: () =>
      listCards({ workspaceId, agentId: params.agentId, storageGeneration: storage }),
  });

  const storageInfoQuery = useQuery({
    queryKey: ["canvas", "storage-info", workspaceId, host.id, storage] as const,
    enabled: canvasReady,
    queryFn: () => fetchStorageInfo({ workspaceId, storageGeneration: storage }),
  });

  const activeCardId = selectedCardId ?? listQuery.data?.cards[0]?.cardId ?? null;

  const cardQuery = useQuery({
    queryKey: ["canvas", "card", workspaceId, activeCardId, selectedVersion ?? "latest", host.id, storage, params.agentId ?? ""] as const,
    enabled: canvasReady && Boolean(activeCardId),
    queryFn: () =>
      getCard({
        workspaceId,
        cardId: activeCardId!,
        storageGeneration: storage,
        ...(selectedVersion !== null ? { version: selectedVersion } : {}),
      }),
  });

  const subState = useSubscription(
    canvasWatchCardSub,
    { workspaceId, storageGeneration: storage },
    (event) => {
      if (event.storageGeneration !== storageRef.current) return;
      void queryClient.invalidateQueries({ queryKey: ["canvas", "list", workspaceId] });
      if (activeCardId && event.cardId === activeCardId) {
        void queryClient.invalidateQueries({ queryKey: ["canvas", "card", workspaceId, activeCardId] });
      }
    },
  );

  const prevSubStatusRef = useRef<string | null>(null);
  useEffect(() => {
    if (shouldRefetchOnSubscriptionStatus(prevSubStatusRef.current, subState.status)) {
      void queryClient.invalidateQueries({ queryKey: ["canvas", "list", workspaceId] });
      if (activeCardId) {
        void queryClient.invalidateQueries({ queryKey: ["canvas", "card", workspaceId, activeCardId] });
      }
      setAssetRetryNonce((n) => n + 1);
    }
    prevSubStatusRef.current = subState.status;
  }, [subState.status, queryClient, workspaceId, activeCardId]);

  const subNotice = subscriptionStatusNotice(
    subState.status,
    subState.status === "error" ? subState.error.message : null,
  );

  const loadedCard = cardQuery.data?.card;
  const card = loadedCard && (!params.agentId || loadedCard.agentId === params.agentId) ? loadedCard : null;
  const { setTitle } = tab;

  useEffect(() => {
    if (card) {
      setTitle?.(`画布审阅 · ${card.title}`);
    } else {
      setTitle?.("画布审阅面板");
    }
  }, [card?.cardId, card?.title, card?.latestVersion, setTitle]);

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
        cardId: card.cardId,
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
      void queryClient.invalidateQueries({ queryKey: ["canvas", "card", workspaceId, res.card.cardId] });
      void queryClient.invalidateQueries({ queryKey: ["canvas", "list", workspaceId] });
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
    }) => {
      if (!card) throw new Error("未加载画布。");
      return updateAnnotation({
        workspaceId,
        cardId: card.cardId,
        annotationId,
        comment,
        storageGeneration,
      });
    },
    onSuccess: (res, variables) => {
      if (variables.storageGeneration !== storageRef.current) return;
      setActionError("");
      void queryClient.invalidateQueries({ queryKey: ["canvas", "card", workspaceId, res.card.cardId] });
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
    }) => {
      if (!card) throw new Error("未加载画布。");
      return deleteAnnotation({
        workspaceId,
        cardId: card.cardId,
        annotationId,
        storageGeneration,
      });
    },
    onSuccess: (res, variables) => {
      if (variables.storageGeneration !== storageRef.current) return;
      const annotationId = variables.annotationId;
      if (selectedAnnotationId === annotationId) setSelectedAnnotationId(null);
      setActionError("");
      void queryClient.invalidateQueries({ queryKey: ["canvas", "card", workspaceId, res.card.cardId] });
      void queryClient.invalidateQueries({ queryKey: ["canvas", "list", workspaceId] });
    },
    onError: (err, variables) => {
      if (variables.storageGeneration !== storageRef.current) return;
      setActionError(err instanceof Error ? err.message : "删除批注失败。");
    },
  });

  const handleSelectAnnotation = useCallback(
    (annotationId: string) => {
      setSelectedAnnotationId(annotationId);
      if (layout.compact) setCompactTab("preview");
      if (!card) return;
      const timecodeSec = card.annotations.find((ann) => ann.id === annotationId)?.timecodeSec;
      setScrollToSignal({ cardId: card.cardId, version: card.activeVersion, storage, html: card.html, annotationId, timecodeSec });
    },
    [card, layout.compact, storage],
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
  const resolvedHere = card ? resolvedNumbersInVersion(card.annotations, card.activeVersion) : [];
  const busy = addMutation.isPending || updateMutation.isPending || deleteMutation.isPending;
  const effectiveAgentId = resolveReviewAgentId({
    cardAgentId: card?.agentId,
    paramsCardId: params.cardId,
    activeCardId,
    paramsAgentId: params.agentId,
  });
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
    activeVersion: card?.activeVersion ?? 1,
    assets: referencedAssets,
    folioTaskId: card?.folioTaskId,
    pinVersion: selectVersion,
  });
  useEffect(() => {
    if (focusedRevision.current === revision || folioExport.isPending) return;
    focusedRevision.current = revision;
    selectCardId(params.cardId ?? null);
    selectVersion(params.version ?? null);
    setSelectedAnnotationId(null);
    setPendingDraft(null);
    setScrollToSignal(null);
    setPinTimecodeNonce(0);
    setActionError("");
  }, [params.cardId, params.version, revision, folioExport.isPending, selectCardId, selectVersion]);
  const htmlFrameReady = isHtmlFrameSupported(HtmlFrame);
  const showPinTimecode = htmlFrameReady && Boolean(card) && (frameHasMedia || hasHtmlMediaElements(card!.html));

  if (listQuery.isLoading) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: theme.colors.surface0,
          padding: 20,
        }}
      >
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
          正在读取工作区画布列表…
        </Text>
      </View>
    );
  }

  if (listQuery.isError) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: theme.colors.surface0,
          padding: 24,
          gap: 8,
        }}
      >
        <Text style={{ color: theme.colors.statusDanger, fontSize: 14, fontWeight: "600" }}>
          读取工作区画布列表失败
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, textAlign: "center" }}>
          {listQuery.error instanceof Error ? listQuery.error.message : String(listQuery.error)}
        </Text>
      </View>
    );
  }

  if (!activeCardId) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: theme.colors.surface0,
          padding: 24,
          gap: 8,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>
          当前工作区暂无画布卡片
        </Text>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 13,
            textAlign: "center",
            lineHeight: 20,
          }}
        >
          在交互式对话中让 Agent 生成可视化原型、卡片或图表后，即可在这里展开大图审阅并集中管理批注队列。
        </Text>
      </View>
    );
  }

  const cards = listQuery.data?.cards ?? [];

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      {/* Top toolbar */}
      <View
        style={{
          paddingHorizontal: layout.compact ? 12 : 16,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          gap: 8,
        }}
      >
        {cards.length > 1 ? (
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={{ flexDirection: "row", gap: 6 }}>
              {cards.map((summary) => {
                const active = summary.cardId === activeCardId;
                return (
                  <Pressable
                    key={summary.cardId}
                    accessibilityRole="button"
                    disabled={folioExport.isPending}
                    onPress={() => {
                      selectCardId(summary.cardId);
                      selectVersion(null);
                      setSelectedAnnotationId(null);
                      setPendingDraft(null);
                      setScrollToSignal(null);
                      setPinTimecodeNonce(0);
                      setActionError("");
                    }}
                    style={{
                      minHeight: layout.compact ? 44 : 28,
                      paddingHorizontal: 10,
                      paddingVertical: 4,
                      borderRadius: 999,
                      borderWidth: 1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: 12,
                        fontWeight: active ? "600" : "500",
                      }}
                    >
                      {summary.title} (v{summary.latestVersion})
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </ScrollView>
        ) : null}

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 8,
          }}
        >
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
          ) : null}

          {!layout.compact ? (
            <>
              {htmlFrameReady ? (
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
              )}
              {htmlFrameReady ? (
                <ViewportPresetControl
                  preset={viewportPreset}
                  theme={theme}
                  onChange={setViewportPreset}
                />
              ) : null}
              {showPinTimecode ? (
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
              <FolioExportButton controller={folioExport} theme={theme} compact={false} />
              <CanvasHandoffButton card={card} agentId={effectiveAgentId} hostId={host.id} storageGeneration={storage} theme={theme} compact={false} />
            </>
          ) : (
            <View
              style={{
                flexDirection: "row",
                padding: 2,
                borderRadius: 8,
                backgroundColor: theme.colors.surface0,
                borderWidth: 1,
                borderColor: theme.colors.border,
              }}
            >
              <Pressable
                accessibilityRole="button"
                onPress={() => setCompactTab("preview")}
                style={{
                  minHeight: 44,
                  paddingHorizontal: 12,
                  borderRadius: 6,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: compactTab === "preview" ? theme.colors.accent : "transparent",
                }}
              >
                <Text
                  style={{
                    color:
                      compactTab === "preview"
                        ? theme.colors.accentForeground
                        : theme.colors.foregroundMuted,
                    fontSize: 12,
                    fontWeight: "600",
                  }}
                >
                  画布预览
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                onPress={() => setCompactTab("annotations")}
                style={{
                  minHeight: 44,
                  paddingHorizontal: 12,
                  borderRadius: 6,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: compactTab === "annotations" ? theme.colors.accent : "transparent",
                }}
              >
                <Text
                  style={{
                    color:
                      compactTab === "annotations"
                        ? theme.colors.accentForeground
                        : theme.colors.foregroundMuted,
                    fontSize: 12,
                    fontWeight: "600",
                  }}
                >
                  批注 ({counts.total})
                </Text>
              </Pressable>
            </View>
          )}
        </View>

        {layout.compact && compactTab === "preview" ? (
          <View style={{ gap: 6 }}>
            <ViewportPresetControl preset={viewportPreset} theme={theme} onChange={setViewportPreset} />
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

      {/* Main body */}
      {cardQuery.isLoading ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 20 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>正在加载画布…</Text>
        </View>
      ) : cardQuery.isError ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 8 }}>
          <Text style={{ color: theme.colors.statusDanger, fontSize: 14, fontWeight: "600" }}>
            加载画布失败
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13, textAlign: "center" }}>
            {cardQuery.error instanceof Error ? cardQuery.error.message : String(cardQuery.error)}
          </Text>
        </View>
      ) : !card ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 20 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 13 }}>
            未找到画布 {activeCardId}。
          </Text>
        </View>
      ) : layout.compact ? (
        /* Compact single-column tabbed layout: keep CanvasStage mounted so switching tabs preserves state */
        <View style={{ flex: 1 }}>
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{ padding: 12, gap: 10 }}
            keyboardShouldPersistTaps="handled"
          >
            {subNotice ? (
              <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>{subNotice}</Text>
            ) : null}

            <View style={{ display: compactTab === "preview" ? "flex" : "none", gap: 10 }}>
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
                minHeight={260}
                maxHeight={760}
                onSelectTarget={handleSelectTarget}
                onBadgeClick={handleSelectAnnotation}
                onMediaStateChange={handleMediaStateChange}
              />
              {pendingDraft ? (
                <AnnotationComposer
                  target={pendingDraft.target}
                  nextNumber={nextAnnotationDraftNumber(card.annotations)}
                  theme={theme}
                  compact={true}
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
            </View>

            <View style={{ display: compactTab === "annotations" ? "flex" : "none", gap: 8 }}>
              {actionError && !pendingDraft ? (
                <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{actionError}</Text>
              ) : null}
              <ReviewAnnotationQueue
                annotations={card.annotations}
                selectedAnnotationId={selectedAnnotationId}
                theme={theme}
                compact={true}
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
                onCompareVersion={(ver) => {
                  if (folioExport.isPending) return;
                  selectVersion(ver);
                  setCompactTab("preview");
                }}
              />
            </View>
          </ScrollView>

          <View
            style={{
              padding: 12,
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <FeedbackBar
              cardId={card.cardId}
              title={card.title}
              version={card.activeVersion}
              agentId={effectiveAgentId}
              annotations={card.annotations}
              theme={theme}
              compact={true}
              showSummaryHint={false}
            />
          </View>
        </View>
      ) : (
        /* Wide desktop split layout */
        <View style={{ flex: 1, flexDirection: "row" }}>
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{ padding: 16, gap: 12 }}
            keyboardShouldPersistTaps="handled"
          >
            {subNotice ? (
              <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>{subNotice}</Text>
            ) : null}

            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
                画布编号 {card.cardId} · v{card.activeVersion}
              </Text>
              {resolvedHere.length > 0 ? (
                <View
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.statusSuccess,
                    backgroundColor: theme.colors.surface1,
                  }}
                >
                  <Text style={{ color: theme.colors.statusSuccess, fontSize: 12, fontWeight: "600" }}>
                    ✓ v{card.activeVersion} 已处理 {resolvedHere.map((n) => `#${n}`).join(", ")}
                  </Text>
                </View>
              ) : null}
            </View>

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
              viewportWidth={htmlViewportPresetWidth(viewportPreset)}
              openCount={counts.open}
              resolvedCount={counts.resolved}
              scrollToSignal={scrollToSignal}
              onScrollHandled={handleScrollHandled}
              clearDraftNonce={clearDraftNonce}
              pinTimecodeNonce={pinTimecodeNonce}
              retryAssetNonce={assetRetryNonce}
              minHeight={360}
              maxHeight={1100}
              onSelectTarget={handleSelectTarget}
              onBadgeClick={handleSelectAnnotation}
              onMediaStateChange={handleMediaStateChange}
            />

            {pendingDraft ? (
              <AnnotationComposer
                target={pendingDraft.target}
                nextNumber={nextAnnotationDraftNumber(card.annotations)}
                theme={theme}
                compact={false}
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

            <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, textAlign: "center" }}>
              数据隔离保存于宿主机私有目录（{storageInfoQuery.data?.resolvedWorkspaceDir ?? "守护进程私有目录"}） · 项目 Git 仓库零写入
            </Text>
          </ScrollView>

          <View
            style={{
              width: 280,
              borderLeftWidth: 1,
              borderLeftColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <ScrollView
              style={{ flex: 1 }}
              contentContainerStyle={{ padding: 12, gap: 10 }}
              keyboardShouldPersistTaps="handled"
            >
              {actionError && !pendingDraft ? (
                <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{actionError}</Text>
              ) : null}
              <ReviewAnnotationQueue
                annotations={card.annotations}
                selectedAnnotationId={selectedAnnotationId}
                theme={theme}
                compact={false}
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
                onCompareVersion={(ver) => { if (!folioExport.isPending) selectVersion(ver); }}
              />
            </ScrollView>

            <View
              style={{
                padding: 12,
                borderTopWidth: 1,
                borderTopColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <FeedbackBar
                cardId={card.cardId}
                title={card.title}
                version={card.activeVersion}
                agentId={effectiveAgentId}
                annotations={card.annotations}
                theme={theme}
                compact={false}
                showSummaryHint={false}
                fillActions={true}
              />
            </View>
          </View>
        </View>
      )}
    </View>
  );
}
