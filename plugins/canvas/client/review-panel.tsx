import {
  type PluginWorkspacePanelProps,
  useAgent,
  useRpc,
  useSubscription,
} from "@getpaseo/plugin/client";
import { HtmlFrame } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  FOLIO_TASK_ID_LABEL,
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
  type ViewportPreset,
} from "../shared/contract.js";
import { viewportPresetWidth } from "../shared/format.js";
import { AnnotationComposer, type AnnotationDraftSubmission } from "./annotation-composer.js";
import { ReviewAnnotationQueue } from "./annotation-list.js";
import { CanvasStage, type CanvasSelectionMeta } from "./canvas-stage.js";
import { FeedbackBar } from "./feedback-bar.js";
import { FolioExportBanner, FolioExportButton, useFolioExport } from "./folio-export-control.js";
import {
  countAnnotationsByStatus,
  hasHtmlMediaElements,
  isHtmlFrameSupported,
  nextAnnotationDraftNumber,
  resolveFollowVersion,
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
}: PluginWorkspacePanelProps<CanvasReviewPanelParams>) {
  const queryClient = useQueryClient();
  const listCards = useRpc(canvasListCardsRpc);
  const getCard = useRpc(canvasGetCardRpc);
  const fetchStorageInfo = useRpc(canvasStorageInfoRpc);
  const addAnnotation = useRpc(canvasAddAnnotationRpc);
  const updateAnnotation = useRpc(canvasUpdateAnnotationRpc);
  const deleteAnnotation = useRpc(canvasDeleteAnnotationRpc);

  const [selectedCardId, setSelectedCardId] = useState<string | null>(params.cardId ?? null);
  const [selectedVersion, setSelectedVersion] = useState<number | null>(params.version ?? null);
  const [mode, setMode] = useState<CanvasMode>("annotate");
  const [viewportPreset, setViewportPreset] = useState<ViewportPreset>("desktop");
  const [compactTab, setCompactTab] = useState<"preview" | "annotations">("preview");
  const [pendingDraft, setPendingDraft] = useState<PendingAnnotationDraft | null>(null);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [scrollToSignal, setScrollToSignal] = useState<{
    annotationId: string;
    timecodeSec?: number;
    nonce: number;
  } | null>(null);
  const [clearDraftNonce, setClearDraftNonce] = useState(0);
  const [pinTimecodeNonce, setPinTimecodeNonce] = useState(0);
  const [assetRetryNonce, setAssetRetryNonce] = useState(0);
  const [frameHasMedia, setFrameHasMedia] = useState(false);
  const [actionError, setActionError] = useState("");
  const previousLatestRef = useRef<number | null>(null);

  // Sync retargeting params when opened from an inline card.
  useEffect(() => {
    if (params.cardId) {
      previousLatestRef.current = null;
      setSelectedCardId(params.cardId);
      setSelectedVersion(params.version ?? null);
      setSelectedAnnotationId(null);
      setPendingDraft(null);
      setScrollToSignal(null);
      setPinTimecodeNonce(0);
      setActionError("");
    }
  }, [params.cardId, params.version, revision]);

  const listQuery = useQuery({
    queryKey: ["canvas", "list", workspaceId] as const,
    queryFn: () => listCards({ workspaceId }),
  });

  const storageInfoQuery = useQuery({
    queryKey: ["canvas", "storage-info", workspaceId] as const,
    queryFn: () => fetchStorageInfo({ workspaceId }),
  });

  const activeCardId = selectedCardId ?? listQuery.data?.cards[0]?.cardId ?? null;

  const cardQuery = useQuery({
    queryKey: ["canvas", "card", workspaceId, activeCardId, selectedVersion ?? "latest"] as const,
    enabled: Boolean(activeCardId),
    queryFn: () =>
      getCard({
        workspaceId,
        cardId: activeCardId!,
        ...(selectedVersion !== null ? { version: selectedVersion } : {}),
      }),
  });

  const subState = useSubscription(canvasWatchCardSub, { workspaceId }, (event) => {
    void queryClient.invalidateQueries({ queryKey: ["canvas", "list", workspaceId] });
    if (activeCardId && event.cardId === activeCardId) {
      const nextSelected = resolveFollowVersion({
        previousLatestVersion: previousLatestRef.current,
        currentSelectedVersion: selectedVersion,
        nextLatestVersion: event.latestVersion,
      });
      previousLatestRef.current = event.latestVersion;
      if (selectedVersion !== null && nextSelected === event.latestVersion && selectedVersion !== nextSelected) {
        setSelectedVersion(nextSelected);
      }
      void queryClient.invalidateQueries({ queryKey: ["canvas", "card", workspaceId, activeCardId] });
    }
  });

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

  const card = cardQuery.data?.card ?? null;
  const { setTitle } = tab;

  useEffect(() => {
    if (card) {
      previousLatestRef.current = card.latestVersion;
      setTitle?.(`画布审阅 · ${card.title}`);
    } else {
      setTitle?.("画布审阅面板");
    }
  }, [card?.cardId, card?.title, card?.latestVersion, setTitle]);

  const addMutation = useMutation({
    mutationFn: (submission: AnnotationDraftSubmission) => {
      if (!pendingDraft || !card) throw new Error("未选择标注目标。");
      return addAnnotation({
        workspaceId,
        cardId: card.cardId,
        version: card.activeVersion,
        comment: submission.comment,
        target: pendingDraft.target,
        ...(submission.timecodeSec !== undefined ? { timecodeSec: submission.timecodeSec } : {}),
        ...(submission.timecodeLabel ? { timecodeLabel: submission.timecodeLabel } : {}),
        ...(submission.tag ? { tag: submission.tag } : {}),
        ...(submission.decisionChoice ? { decisionChoice: submission.decisionChoice } : {}),
      });
    },
    onSuccess: (res) => {
      setPendingDraft(null);
      setClearDraftNonce((n) => n + 1);
      setSelectedAnnotationId(res.annotation.id);
      setActionError("");
      void queryClient.invalidateQueries({ queryKey: ["canvas", "card", workspaceId, res.card.cardId] });
      void queryClient.invalidateQueries({ queryKey: ["canvas", "list", workspaceId] });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "保存批注失败。");
    },
  });

  const updateMutation = useMutation({
    mutationFn: ({ annotationId, comment }: { annotationId: string; comment: string }) => {
      if (!card) throw new Error("未加载画布。");
      return updateAnnotation({ workspaceId, cardId: card.cardId, annotationId, comment });
    },
    onSuccess: (res) => {
      setActionError("");
      void queryClient.invalidateQueries({ queryKey: ["canvas", "card", workspaceId, res.card.cardId] });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "更新批注失败。");
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (annotationId: string) => {
      if (!card) throw new Error("未加载画布。");
      return deleteAnnotation({ workspaceId, cardId: card.cardId, annotationId });
    },
    onSuccess: (res, annotationId) => {
      if (selectedAnnotationId === annotationId) setSelectedAnnotationId(null);
      setActionError("");
      void queryClient.invalidateQueries({ queryKey: ["canvas", "card", workspaceId, res.card.cardId] });
      void queryClient.invalidateQueries({ queryKey: ["canvas", "list", workspaceId] });
    },
    onError: (err) => {
      setActionError(err instanceof Error ? err.message : "删除批注失败。");
    },
  });

  const handleSelectAnnotation = useCallback(
    (annotationId: string) => {
      setSelectedAnnotationId(annotationId);
      if (layout.compact) setCompactTab("preview");
      const matched = card?.annotations.find((ann) => ann.id === annotationId);
      setScrollToSignal((prev) => ({
        annotationId,
        ...(matched?.timecodeSec !== undefined ? { timecodeSec: matched.timecodeSec } : {}),
        nonce: (prev?.nonce ?? 0) + 1,
      }));
    },
    [card?.annotations, layout.compact],
  );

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
  const agentFolioTaskId = useAgent(effectiveAgentId, (agent) => agent?.labels?.[FOLIO_TASK_ID_LABEL] ?? null);
  const folioTaskId =
    (typeof agentFolioTaskId === "string" && agentFolioTaskId.trim()) || card?.folioTaskId || null;
  const folioExport = useFolioExport({
    workspaceId,
    cardId: card?.cardId,
    activeVersion: card?.activeVersion ?? 1,
    assets: card?.assets,
    folioTaskId,
  });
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
                    onPress={() => {
                      previousLatestRef.current = null;
                      setSelectedCardId(summary.cardId);
                      setSelectedVersion(null);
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
                setSelectedVersion(ver);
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
                    await addMutation.mutateAsync(submission);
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
                  await updateMutation.mutateAsync({ annotationId, comment });
                }}
                onDelete={async (annotationId) => {
                  await deleteMutation.mutateAsync(annotationId);
                }}
                onCompareVersion={(ver) => {
                  setSelectedVersion(ver);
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
              viewportWidth={viewportPresetWidth(viewportPreset)}
              openCount={counts.open}
              resolvedCount={counts.resolved}
              scrollToSignal={scrollToSignal}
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
                  await addMutation.mutateAsync(submission);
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
                  await updateMutation.mutateAsync({ annotationId, comment });
                }}
                onDelete={async (annotationId) => {
                  await deleteMutation.mutateAsync(annotationId);
                }}
                onCompareVersion={(ver) => setSelectedVersion(ver)}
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
