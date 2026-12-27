import {
  type PluginWorkspacePanelProps,
  useRpc,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { FolioReviewBriefPanelParams } from "../shared/contract.js";
import type { FolioReviewBriefAction, FolioReviewBriefDetail } from "../shared/review-brief.js";
import { folioTaskWorkbenchRpc } from "../shared/task-detail.js";
import {
  FolioDecisionReceiptBanner,
  FolioReviewBriefCard,
  type ReviewBriefActiveRevisionMeta,
  type ReviewBriefReceiptMeta,
  type ReviewBriefTerminalOutcome,
} from "./review-brief-card.js";
import {
  type ReviewDecisionReceipt,
  type UnsavedDraftSummary,
  briefStatusBadgeMeta,
  supportsReviewBriefs,
} from "./review-brief-logic.js";
import {
  type ReviewBriefDraftSnapshot,
  type ReviewPanelLocalResolution,
  type ReviewPanelReceiptRecord,
  type ReviewPanelSeenBrief,
  type ReviewTerminalLock,
  claimActiveReviewPanelMount,
  clearAllReviewDraftsForTab,
  clearAuthDeniedRecord,
  clearQuarantinedReviewDraft,
  clearReviewTerminalLockIfMatches,
  findConversationTabId,
  formatReviewPanelTitle,
  getAuthDeniedRecord,
  getEffectiveSiteKey,
  getPanelLiveMeta,
  getQuarantinedReviewDraft,
  getReviewPanelSessionResolution,
  getReviewTabSessionEpoch,
  getReviewTerminalLock,
  getStoredReviewDraft,
  isActiveReviewPanelMount,
  isAuthDeniedDetail,
  isFreshReadyAfterAuthDenial,
  isRecordMatchingBrief,
  nextAuthGeneration,
  nextReviewPanelMountId,
  quarantineReviewDraft,
  releaseActiveReviewPanelMount,
  resolveReviewPanelBodyState,
  resolveReviewPanelLayout,
  restoreQuarantinedReviewDraft,
  setAuthDeniedRecord,
  setPanelLiveMeta,
  setReviewPanelSessionResolution,
  setReviewTerminalLock,
  setStoredReviewDraft,
  shouldShowPanelReceipt,
  subscribeReviewPanelSession,
} from "./review-brief-panel-logic.js";

/**
 * Full-height, resizable beside workspace panel for reviewing a Folio task's pending brief
 * alongside the conversation. Intentionally NEVER calls `enterModalHtmlFrame()` so timeline
 * inline HTML frames stay unaffected while reading side by side.
 *
 * Keeps active unsaved drafts in a pure in-memory session store keyed by
 * `(workspaceId, taskId, effectiveSiteKey)` so cross-pane `move()` remounts preserve drafts
 * WITHOUT writing user text into Paseo's persisted `workspace-layout-state` disk storage.
 * On site switch or 401/403/missing_token from any RPC, protected content is hidden immediately
 * and drafts are strictly isolated or quarantined until the same site re-authenticates.
 */
export function FolioReviewBriefPanel({
  workspaceId,
  params,
  tab,
  theme,
  layout,
  navigation,
  openScreen,
}: PluginWorkspacePanelProps<FolioReviewBriefPanelParams>) {
  const normalizedTaskId = (params.taskId ?? "").trim();
  const sourceAgentId = (params.sourceAgentId ?? "").trim();
  const { setModified, setTitle } = tab;
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const loadWorkbench = useRpc(folioTaskWorkbenchRpc);
  const scrollRef = useRef<{ scrollTo?: (options: { y?: number; animated?: boolean }) => void } | null>(null);
  const mountIdRef = useRef<number>(0);
  if (mountIdRef.current === 0) {
    mountIdRef.current = nextReviewPanelMountId();
  }
  const wasTabInLayoutRef = useRef(false);
  const wasAuthDeniedRef = useRef(false);

  const [panelWidth, setPanelWidth] = useState<number | null>(null);
  const [retainedBrief, setRetainedBrief] = useState<FolioReviewBriefDetail | null>(null);
  const [retainedSiteKey, setRetainedSiteKey] = useState("");
  const [retainedStageName, setRetainedStageName] = useState("");
  const [panelReceipt, setPanelReceipt] = useState<ReviewPanelReceiptRecord | null>(null);
  const [localResolution, setLocalResolution] = useState<ReviewPanelLocalResolution | null>(null);
  const [closeGuardOpen, setCloseGuardOpen] = useState(false);
  const [viewedRevision, setViewedRevision] = useState<ReviewBriefActiveRevisionMeta | null>(null);
  const [cardEpoch, setCardEpoch] = useState(0);
  const [sessionTick, setSessionTick] = useState(0);
  const [quarantineVersion, setQuarantineVersion] = useState(0);
  const [postDecideDraftVersion, setPostDecideDraftVersion] = useState(0);

  const query = useQuery({
    queryKey: ["folio", "task-workbench", normalizedTaskId],
    queryFn: () => loadWorkbench({ taskId: normalizedTaskId }),
    enabled: Boolean(normalizedTaskId),
    staleTime: 5_000,
    refetchInterval: normalizedTaskId ? 15_000 : false,
    retry: false,
  });

  const detail = normalizedTaskId ? query.data : undefined;
  const dataUpdatedAt = typeof query.dataUpdatedAt === "number" ? query.dataUpdatedAt : 0;
  const nextSiteKey = getEffectiveSiteKey(detail);
  const isSiteChanged = Boolean(retainedSiteKey && nextSiteKey && nextSiteKey !== retainedSiteKey);
  const effectiveSiteKey = isSiteChanged ? nextSiteKey : (nextSiteKey || retainedSiteKey);
  const activeSiteKeyRef = useRef(effectiveSiteKey);
  activeSiteKeyRef.current = effectiveSiteKey;
  const tabSessionEpoch = getReviewTabSessionEpoch(workspaceId, normalizedTaskId);

  const storedAuthDenied = getAuthDeniedRecord(workspaceId, normalizedTaskId);
  const activeStoredAuthDenied =
    storedAuthDenied &&
    !isSiteChanged &&
    (!effectiveSiteKey || storedAuthDenied.siteKey === effectiveSiteKey)
      ? storedAuthDenied
      : null;
  const hasFreshReadyAfterDenial = activeStoredAuthDenied
    ? isFreshReadyAfterAuthDenial(activeStoredAuthDenied, detail, dataUpdatedAt, {
        isError: query.isError,
      })
    : true;
  const isStoredAuthDenied = Boolean(activeStoredAuthDenied && !hasFreshReadyAfterDenial);

  const isReady = detail?.folioState === "ready";
  const isDegraded = detail?.folioState === "degraded";
  const isDetailAuthDenied = isAuthDeniedDetail(detail);
  const isAuthDenied = isDetailAuthDenied || isStoredAuthDenied;
  const isTransientFailure = Boolean((isDegraded && !isAuthDenied) || query.isError);
  const hasBriefCap = isReady && supportsReviewBriefs(detail.capabilities);
  const livePendingBrief =
    hasBriefCap && detail.activeBrief?.status === "pending_review"
      ? detail.activeBrief
      : null;

  const sessionResolution = useMemo(
    () =>
      !isSiteChanged && effectiveSiteKey
        ? getReviewPanelSessionResolution(workspaceId, normalizedTaskId, effectiveSiteKey)
        : null,
    [isSiteChanged, effectiveSiteKey, workspaceId, normalizedTaskId, sessionTick],
  );
  const activeTerminalLock = useMemo(
    () =>
      !isSiteChanged && effectiveSiteKey
        ? getReviewTerminalLock(workspaceId, normalizedTaskId, effectiveSiteKey)
        : null,
    [isSiteChanged, effectiveSiteKey, workspaceId, normalizedTaskId, sessionTick],
  );

  const initialDraft = useMemo(
    () => getStoredReviewDraft(workspaceId, normalizedTaskId, effectiveSiteKey),
    [workspaceId, normalizedTaskId, effectiveSiteKey, sessionTick],
  );
  const hasDraftRef = useRef(Boolean(initialDraft));

  const livePendingBriefRef = useRef<FolioReviewBriefDetail | null>(livePendingBrief);
  livePendingBriefRef.current = livePendingBrief;
  const prevTaskIdRef = useRef(normalizedTaskId);
  const previousMeta = getPanelLiveMeta(workspaceId, normalizedTaskId);
  const sameSite = previousMeta?.siteKey === effectiveSiteKey;
  const scopeEpoch = (previousMeta?.scopeEpoch ?? 0) + (previousMeta && !sameSite ? 1 : 0);
  const previousSeenBrief = !livePendingBrief && sameSite ? previousMeta.lastSeenBrief : null;
  const superseded = Boolean(previousSeenBrief && (previousMeta?.superseded ||
    (isReady && detail.briefs?.some((brief) => brief.id === previousSeenBrief.id && brief.latestRev > previousSeenBrief.rev))));
  const activeLastSeenBrief = useMemo<ReviewPanelSeenBrief | null>(() => {
    if (isAuthDenied) return null;
    if (!livePendingBrief) return previousSeenBrief;
    return {
      id: livePendingBrief.id,
      title: livePendingBrief.revision.title || livePendingBrief.title,
      rev: livePendingBrief.latestRev,
      stageName: livePendingBrief.stageName ?? detail?.task?.currentStageName ?? "",
    };
  }, [isAuthDenied, livePendingBrief, previousSeenBrief, detail?.task?.currentStageName]);
  const externallyHandled = Boolean(activeLastSeenBrief && !livePendingBrief &&
    (isReady || (sameSite && previousMeta.externallyHandled)));

  // Publish live brief & workbench timestamp into the tab-level store so unmounted in-flight
  // callbacks from prior panes can check the CURRENT brief/site/timestamp instead of stale refs.
  useEffect(() => {
    setPanelLiveMeta(workspaceId, normalizedTaskId, {
      briefId: livePendingBrief?.id ?? null,
      latestRev: livePendingBrief?.latestRev ?? null,
      lastSeenBrief: activeLastSeenBrief,
      siteKey: effectiveSiteKey,
      scopeEpoch,
      authDenied: isAuthDenied,
      externallyHandled,
      superseded,
      detail,
      dataUpdatedAt,
    });
  }, [workspaceId, normalizedTaskId, livePendingBrief, activeLastSeenBrief, effectiveSiteKey, scopeEpoch, isAuthDenied, externallyHandled, superseded, detail, dataUpdatedAt]);

  // Immediately hide ALL protected brief content on explicit auth denial (401/403/missing_token)
  // OR whenever the effective API site changes. Retain the last live pending brief ONLY across
  // transient offline/5xx/timeout errors on the exact same verified siteKey.
  const effectiveActiveBrief = isAuthDenied
    ? null
    : livePendingBrief ?? (isTransientFailure && !isSiteChanged ? retainedBrief : null);

  // Subscribe to tab-level session updates so cross-pane `move()` remounts react to
  // in-flight terminal request completions or auth denials from prior mounts.
  useEffect(() => {
    return subscribeReviewPanelSession(workspaceId, normalizedTaskId, () => {
      setSessionTick((t) => t + 1);
    });
  }, [workspaceId, normalizedTaskId]);

  // Claim mount ownership synchronously on mount/key switch and distinguish cross-pane `move()`
  // from a true tab close on unmount.
  useEffect(() => {
    const currentMountId = mountIdRef.current;
    claimActiveReviewPanelMount(workspaceId, normalizedTaskId, currentMountId);
    try {
      const tabs = workspaceLayout.get()?.tabs;
      if (Array.isArray(tabs) && tabs.some((t) => t.id === tab.id)) {
        wasTabInLayoutRef.current = true;
      }
    } catch {
      // Ignore unavailable workspace layout during mount.
    }
    return () => {
      const isCurrentOwner = isActiveReviewPanelMount(workspaceId, normalizedTaskId, currentMountId);
      let isTrueTabClose = false;
      try {
        const tabs = workspaceLayout.get()?.tabs;
        if (wasTabInLayoutRef.current && Array.isArray(tabs) && !tabs.some((t) => t.id === tab.id)) {
          isTrueTabClose = true;
        }
      } catch {
        // Ignore unavailable workspace layout during unmount.
      }
      releaseActiveReviewPanelMount(workspaceId, normalizedTaskId, currentMountId);
      if (isTrueTabClose) {
        clearAllReviewDraftsForTab(workspaceId, normalizedTaskId);
        setModified(false);
      } else if (isCurrentOwner && !hasDraftRef.current) {
        // Preserve `modified` when unmounting with an in-memory draft so cross-pane `move()`
        // remounts never lose the unsaved dot or close confirmation guard.
        setModified(false);
      }
      if (isCurrentOwner) {
        setTitle(null);
      }
    };
  }, [workspaceId, normalizedTaskId, tab.id, workspaceLayout, setModified, setTitle]);

  // Reset per-task state only when taskId actually changes (never on mount or `revision` bumps).
  useEffect(() => {
    if (prevTaskIdRef.current === normalizedTaskId) return;
    prevTaskIdRef.current = normalizedTaskId;
    nextAuthGeneration();
    wasAuthDeniedRef.current = false;
    setRetainedBrief(null);
    setRetainedSiteKey("");
    setRetainedStageName("");
    setPanelReceipt(null);
    setLocalResolution(null);
    setCloseGuardOpen(false);
    setViewedRevision(null);
    setCardEpoch((e) => e + 1);
    const nextStored = getStoredReviewDraft(workspaceId, normalizedTaskId, effectiveSiteKey);
    hasDraftRef.current = Boolean(nextStored);
    setModified(Boolean(nextStored));
  }, [workspaceId, normalizedTaskId, effectiveSiteKey, setModified]);

  // Immediately clear cached protected brief & state when switching to a different API site.
  useEffect(() => {
    if (!isSiteChanged) return;
    nextAuthGeneration();
    wasAuthDeniedRef.current = false;
    setRetainedSiteKey(nextSiteKey);
    setRetainedBrief(null);
    setRetainedStageName("");
    setPanelReceipt(null);
    setLocalResolution(null);
    setCloseGuardOpen(false);
    setViewedRevision(null);
    clearAuthDeniedRecord(workspaceId, normalizedTaskId);
    setCardEpoch((e) => e + 1);
    const nextStored = getStoredReviewDraft(workspaceId, normalizedTaskId, nextSiteKey);
    hasDraftRef.current = Boolean(nextStored);
    setModified(Boolean(nextStored));
  }, [isSiteChanged, nextSiteKey, workspaceId, normalizedTaskId, setModified]);

  // Restore dirty dot immediately on mount if in-memory store carries an unsaved draft
  // (e.g. immediately after a cross-pane `move()` remount).
  useEffect(() => {
    if (!isAuthDenied && initialDraft) {
      hasDraftRef.current = true;
      setModified(true);
    }
  }, [initialDraft !== null, isAuthDenied, setModified]);

  // On auth denial: persist denial barrier in the tab session store, clear cached protected brief,
  // and quarantine any local draft bound to siteKey so cross-pane `move()` cannot bypass it.
  useEffect(() => {
    if (!isAuthDenied) {
      wasAuthDeniedRef.current = false;
      return;
    }
    const siteToQuarantine = isDetailAuthDenied
      ? (effectiveSiteKey || retainedSiteKey)
      : (activeStoredAuthDenied?.siteKey || retainedSiteKey || effectiveSiteKey);
    if (!wasAuthDeniedRef.current) {
      wasAuthDeniedRef.current = true;
      setCardEpoch((e) => e + 1);
      if (isDetailAuthDenied && !activeStoredAuthDenied && siteToQuarantine) {
        setAuthDeniedRecord(workspaceId, normalizedTaskId, {
          siteKey: siteToQuarantine,
          message: detail?.folioMessage || "访问令牌无效、已吊销或缺少权限。",
          deniedAtDetail: detail,
          deniedAtDataUpdatedAt: dataUpdatedAt,
          generation: nextAuthGeneration(),
        });
      }
    }
    if (siteToQuarantine) {
      quarantineReviewDraft(workspaceId, normalizedTaskId, siteToQuarantine);
    }
    hasDraftRef.current = false;
    setRetainedBrief(null);
    setPanelReceipt(null);
    setLocalResolution(null);
    setCloseGuardOpen(false);
    setViewedRevision(null);
    setModified(false);
    setQuarantineVersion((v) => v + 1);
  }, [
    isAuthDenied,
    isDetailAuthDenied,
    activeStoredAuthDenied,
    effectiveSiteKey,
    retainedSiteKey,
    detail,
    dataUpdatedAt,
    workspaceId,
    normalizedTaskId,
    setModified,
  ]);

  useEffect(() => {
    if (!isReady || isStoredAuthDenied) return;
    if (activeStoredAuthDenied && hasFreshReadyAfterDenial) {
      clearAuthDeniedRecord(workspaceId, normalizedTaskId);
    }
    const liveSiteKey = nextSiteKey;
    if (liveSiteKey) setRetainedSiteKey(liveSiteKey);

    if (livePendingBrief) {
      const restored = restoreQuarantinedReviewDraft(
        workspaceId,
        normalizedTaskId,
        liveSiteKey,
        livePendingBrief.id,
        livePendingBrief.latestRev,
      );
      if (restored) {
        hasDraftRef.current = true;
        setModified(true);
        setQuarantineVersion((v) => v + 1);
      }
      setRetainedBrief(livePendingBrief);
      setRetainedStageName(livePendingBrief.stageName ?? detail?.task?.currentStageName ?? "");
    } else if (!activeTerminalLock) {
      clearQuarantinedReviewDraft(workspaceId, normalizedTaskId, liveSiteKey);
      setRetainedBrief(null);
      setQuarantineVersion((v) => v + 1);
    }
  }, [
    isReady,
    isStoredAuthDenied,
    activeStoredAuthDenied,
    hasFreshReadyAfterDenial,
    detail,
    livePendingBrief,
    nextSiteKey,
    activeTerminalLock,
    detail?.task?.currentStageName,
    workspaceId,
    normalizedTaskId,
    setModified,
  ]);

  // Clear obsolete receipts/resolutions when a genuinely different brief or newer revision arrives.
  useEffect(() => {
    if (!livePendingBrief) return;
    if (panelReceipt && !isRecordMatchingBrief(panelReceipt, livePendingBrief)) {
      setPanelReceipt(null);
    }
    if (localResolution && !isRecordMatchingBrief(localResolution, livePendingBrief)) {
      setLocalResolution(null);
    }
    if (
      sessionResolution &&
      ((sessionResolution.receiptRecord && !isRecordMatchingBrief(sessionResolution.receiptRecord, livePendingBrief)) ||
        (sessionResolution.localResolution && !isRecordMatchingBrief(sessionResolution.localResolution, livePendingBrief)))
    ) {
      setReviewPanelSessionResolution(workspaceId, normalizedTaskId, effectiveSiteKey, null);
    }
  }, [
    livePendingBrief?.id,
    livePendingBrief?.latestRev,
    panelReceipt,
    localResolution,
    sessionResolution,
    workspaceId,
    normalizedTaskId,
    effectiveSiteKey,
  ]);

  const activeLocalResolution = isSiteChanged
    ? null
    : localResolution ?? sessionResolution?.localResolution ?? null;
  const activePanelReceipt = isSiteChanged
    ? null
    : effectiveActiveBrief
      ? panelReceipt ?? sessionResolution?.receiptRecord ?? null
      : sessionResolution?.receiptRecord ?? panelReceipt;
  const activeBriefMatchesLocalResolution = isRecordMatchingBrief(
    activeLocalResolution,
    effectiveActiveBrief,
  );

  const bodyKind = resolveReviewPanelBodyState({
    isLoading: Boolean(normalizedTaskId) && query.isPending,
    isAuthDenied,
    isError: query.isError,
    isDegraded,
    hasActiveBrief: Boolean(effectiveActiveBrief),
    activeBriefMatchesLocalResolution,
    receipt: activePanelReceipt?.receipt ?? null,
    localResolution: activeLocalResolution,
    lastSeenBrief: activeLastSeenBrief,
  });

  const viewedTitle =
    effectiveActiveBrief && viewedRevision?.briefId === effectiveActiveBrief.id
      ? viewedRevision.title
      : "";
  const isViewingHistorical = Boolean(
    effectiveActiveBrief && viewedRevision?.briefId === effectiveActiveBrief.id && viewedRevision.isHistorical,
  );
  const displayedRev = isViewingHistorical && viewedRevision
    ? viewedRevision.rev
    : effectiveActiveBrief?.latestRev ?? null;

  const showReceiptBanner = shouldShowPanelReceipt({
    receiptRecord: activePanelReceipt,
    bodyKind,
    activeBrief: effectiveActiveBrief,
    lastSeenBrief: superseded ? null : activeLastSeenBrief,
    viewedRev: displayedRev,
  });

  useEffect(() => {
    if (panelReceipt?.action === "ask" && bodyKind !== "active_brief") {
      setPanelReceipt(null);
    }
  }, [panelReceipt?.action, bodyKind]);

  // External handling only removes write controls, not local text. A delayed successful ask
  // can still settle its submitted fields; remaining text stays available read-only.
  useEffect(() => {
    if (bodyKind === "empty" && !activeTerminalLock) {
      hasDraftRef.current = false;
      setStoredReviewDraft(workspaceId, normalizedTaskId, null, effectiveSiteKey);
      setModified(false);
    } else if (bodyKind === "decided" || bodyKind === "stale") {
      const remaining = getStoredReviewDraft(workspaceId, normalizedTaskId, effectiveSiteKey);
      if (!remaining) {
        hasDraftRef.current = false;
        setModified(false);
      } else {
        hasDraftRef.current = true;
        setModified(true);
      }
    }
  }, [
    bodyKind,
    activeTerminalLock,
    workspaceId,
    normalizedTaskId,
    effectiveSiteKey,
    setModified,
    postDecideDraftVersion,
    sessionTick,
  ]);

  const quarantinedDraft = useMemo(
    () =>
      isAuthDenied
        ? getQuarantinedReviewDraft(workspaceId, normalizedTaskId, effectiveSiteKey)
        : null,
    [isAuthDenied, workspaceId, normalizedTaskId, effectiveSiteKey, quarantineVersion],
  );
  const postDecideRemainingDraft = useMemo(
    () =>
      (bodyKind === "decided" || bodyKind === "stale") && !activeTerminalLock
        ? getStoredReviewDraft(workspaceId, normalizedTaskId, effectiveSiteKey)
        : null,
    [bodyKind, activeTerminalLock, workspaceId, normalizedTaskId, effectiveSiteKey, postDecideDraftVersion, sessionTick],
  );

  // Never expose private brief/task title while access is explicitly denied (401/403/missing_token)
  // or after switching to a different offline API site.
  const headingTitle =
    bodyKind === "auth_denied"
      ? "需要重新验证 Folio 访问权限"
      : bodyKind === "active_brief"
        ? (isViewingHistorical ? viewedTitle : "") ||
          effectiveActiveBrief?.title ||
          detail?.task?.title ||
          normalizedTaskId
        : bodyKind === "decided"
          ? activeLocalResolution?.briefTitle || activeLastSeenBrief?.title || detail?.task?.title || normalizedTaskId
          : bodyKind === "stale"
            ? activeLastSeenBrief?.title || detail?.task?.title || normalizedTaskId
            : detail?.task?.title || activeLastSeenBrief?.title || normalizedTaskId;

  const stageLabel =
    bodyKind === "auth_denied"
      ? ""
      : bodyKind === "decided"
        ? activeLocalResolution?.stageName || (isSiteChanged ? "" : retainedStageName) || activeLastSeenBrief?.stageName || ""
        : bodyKind === "stale"
          ? activeLastSeenBrief?.stageName || (isSiteChanged ? "" : retainedStageName) || ""
          : effectiveActiveBrief?.stageName || (isSiteChanged ? "" : retainedStageName) || detail?.task?.currentStageName || "";

  const tabTitle = useMemo(
    () =>
      bodyKind === "auth_denied"
        ? "Folio 审阅"
        : formatReviewPanelTitle({
            taskTitle: detail?.task?.title,
            briefTitle: headingTitle,
            taskId: normalizedTaskId,
          }),
    [bodyKind, detail?.task?.title, headingTitle, normalizedTaskId],
  );

  useEffect(() => {
    setTitle(tabTitle);
  }, [setTitle, tabTitle]);

  const handleDraftChange = useCallback(
    (summary: UnsavedDraftSummary | null) => {
      if (!isActiveReviewPanelMount(workspaceId, normalizedTaskId, mountIdRef.current)) return;
      const hasDraft = Boolean(summary?.hasDraft);
      hasDraftRef.current = hasDraft;
      setModified(hasDraft);
    },
    [workspaceId, normalizedTaskId, setModified],
  );

  const callbackGeneration = activeStoredAuthDenied?.generation ?? 0;
  const callbackTabEpoch = tabSessionEpoch;
  const callbackSiteKey = effectiveSiteKey;
  const handleDraftSnapshotChange = useCallback(
    (snapshot: ReviewBriefDraftSnapshot | null) => {
      if (!isActiveReviewPanelMount(workspaceId, normalizedTaskId, mountIdRef.current)) return;
      if (getReviewTabSessionEpoch(workspaceId, normalizedTaskId) !== callbackTabEpoch) return;
      const latestAuthDenial = getAuthDeniedRecord(workspaceId, normalizedTaskId);
      if (latestAuthDenial && latestAuthDenial.generation !== callbackGeneration) return;
      if (callbackSiteKey && activeSiteKeyRef.current && callbackSiteKey !== activeSiteKeyRef.current) {
        return;
      }
      hasDraftRef.current = Boolean(snapshot);
      setStoredReviewDraft(workspaceId, normalizedTaskId, snapshot, callbackSiteKey);
      setPostDecideDraftVersion((v) => v + 1);
    },
    [workspaceId, normalizedTaskId, callbackTabEpoch, callbackGeneration, callbackSiteKey],
  );

  const handleActiveRevisionChange = useCallback((meta: ReviewBriefActiveRevisionMeta) => {
    if (!isActiveReviewPanelMount(workspaceId, normalizedTaskId, mountIdRef.current)) return;
    setViewedRevision(meta);
  }, [workspaceId, normalizedTaskId]);

  const handleTabAuthDenied = useCallback(
    (message: string, targetSiteOverride?: string) => {
      if (getReviewTabSessionEpoch(workspaceId, normalizedTaskId) !== callbackTabEpoch) return;
      const targetSite = targetSiteOverride || callbackSiteKey;
      if (!targetSite) return;
      const liveMeta = getPanelLiveMeta(workspaceId, normalizedTaskId);
      const currentActiveSite = getEffectiveSiteKey(
        liveMeta?.detail as { folioApiUrl?: string; folioUrl?: string } | null | undefined,
      ) || activeSiteKeyRef.current || callbackSiteKey;
      if (currentActiveSite && targetSite !== currentActiveSite) {
        return;
      }
      quarantineReviewDraft(workspaceId, normalizedTaskId, targetSite);
      setAuthDeniedRecord(workspaceId, normalizedTaskId, {
        siteKey: targetSite,
        message: message || "访问令牌无效、已吊销或缺少权限。",
        deniedAtDetail: liveMeta?.detail ?? detail,
        deniedAtDataUpdatedAt: liveMeta?.dataUpdatedAt ?? dataUpdatedAt,
        generation: nextAuthGeneration(),
      });
      setReviewPanelSessionResolution(workspaceId, normalizedTaskId, targetSite, null);
      if (isActiveReviewPanelMount(workspaceId, normalizedTaskId, mountIdRef.current)) {
        wasAuthDeniedRef.current = true;
        setCardEpoch((e) => e + 1);
        hasDraftRef.current = false;
        setRetainedBrief(null);
        setPanelReceipt(null);
        setLocalResolution(null);
        setCloseGuardOpen(false);
        setViewedRevision(null);
        setModified(false);
        setQuarantineVersion((v) => v + 1);
      }
    },
    [workspaceId, normalizedTaskId, callbackTabEpoch, callbackSiteKey, detail, dataUpdatedAt, setModified],
  );

  const handleAuthDenied = useCallback(
    (message: string) => {
      if (!isActiveReviewPanelMount(workspaceId, normalizedTaskId, mountIdRef.current)) return;
      handleTabAuthDenied(message, activeSiteKeyRef.current || callbackSiteKey);
    },
    [workspaceId, normalizedTaskId, handleTabAuthDenied, callbackSiteKey],
  );

  const handleTerminalLockChange = useCallback(
    (lock: ReviewTerminalLock | null) => {
      if (getReviewTabSessionEpoch(workspaceId, normalizedTaskId) !== callbackTabEpoch) return;
      const targetSite = activeSiteKeyRef.current || callbackSiteKey;
      if (!targetSite) return;
      setReviewTerminalLock(workspaceId, normalizedTaskId, targetSite, lock);
    },
    [workspaceId, normalizedTaskId, callbackTabEpoch, callbackSiteKey],
  );

  const handleTerminalComplete = useCallback(
    (outcome: ReviewBriefTerminalOutcome) => {
      if (getReviewTabSessionEpoch(workspaceId, normalizedTaskId) !== callbackTabEpoch) return;
      const targetSite = outcome.siteKey || callbackSiteKey;
      if (!targetSite) return;
      const liveMeta = getPanelLiveMeta(workspaceId, normalizedTaskId);
      const currentActiveSite = getEffectiveSiteKey(
        liveMeta?.detail as { folioApiUrl?: string; folioUrl?: string } | null | undefined,
      ) || activeSiteKeyRef.current || callbackSiteKey;
      if (currentActiveSite && targetSite !== currentActiveSite) {
        clearReviewTerminalLockIfMatches(
          workspaceId,
          normalizedTaskId,
          targetSite,
          outcome.briefId,
          outcome.rev,
        );
        return;
      }
      clearReviewTerminalLockIfMatches(
        workspaceId,
        normalizedTaskId,
        targetSite,
        outcome.briefId,
        outcome.rev,
      );
      if (outcome.authDeniedMessage !== undefined) {
        handleTabAuthDenied(outcome.authDeniedMessage, targetSite);
        return;
      }
      if (outcome.ok && outcome.receipt) {
        const isSameAsActive =
          !liveMeta?.briefId ||
          (liveMeta.briefId === outcome.briefId && liveMeta.latestRev === outcome.rev);
        const currentDraft = getStoredReviewDraft(workspaceId, normalizedTaskId, targetSite);
        if (
          currentDraft &&
          currentDraft.briefId === outcome.briefId &&
          currentDraft.baseRev === outcome.rev
        ) {
          setStoredReviewDraft(
            workspaceId,
            normalizedTaskId,
            outcome.remainingDraft ?? null,
            targetSite,
          );
        }
        if (isSameAsActive) {
          const boundStage = outcome.stageName || retainedStageName || detail?.task?.currentStageName || "";
          const boundTitle = outcome.title || effectiveActiveBrief?.title || detail?.task?.title || normalizedTaskId;
          const receiptRec: ReviewPanelReceiptRecord = {
            briefId: outcome.briefId,
            rev: outcome.rev,
            action: outcome.action,
            stageName: boundStage,
            briefTitle: boundTitle,
            receipt: outcome.receipt,
          };
          const localRes: ReviewPanelLocalResolution = {
            briefId: outcome.briefId,
            rev: outcome.rev,
            action: outcome.action,
            stageName: boundStage,
            briefTitle: boundTitle,
          };
          setReviewPanelSessionResolution(workspaceId, normalizedTaskId, targetSite, {
            siteKey: targetSite,
            receiptRecord: receiptRec,
            localResolution: localRes,
          });
        }
      }
    },
    [
      workspaceId,
      normalizedTaskId,
      callbackTabEpoch,
      callbackSiteKey,
      handleTabAuthDenied,
      retainedStageName,
      detail?.task?.currentStageName,
      detail?.task?.title,
      effectiveActiveBrief?.title,
    ],
  );

  const handleReceipt = useCallback(
    (
      nextReceipt: ReviewDecisionReceipt,
      action: FolioReviewBriefAction,
      meta: ReviewBriefReceiptMeta,
    ) => {
      if (!isActiveReviewPanelMount(workspaceId, normalizedTaskId, mountIdRef.current)) return;
      if (getReviewTabSessionEpoch(workspaceId, normalizedTaskId) !== callbackTabEpoch) return;
      if (callbackSiteKey && activeSiteKeyRef.current && callbackSiteKey !== activeSiteKeyRef.current) {
        return;
      }
      const currentLive = livePendingBriefRef.current;
      // Ignore late responses for an older brief/revision once a newer pending brief is displayed!
      if (currentLive && !isRecordMatchingBrief(meta, currentLive)) {
        return;
      }
      const boundStage = meta.stageName || retainedStageName || detail?.task?.currentStageName || "";
      const boundTitle = meta.title || effectiveActiveBrief?.title || detail?.task?.title || normalizedTaskId;
      setPanelReceipt({
        briefId: meta.briefId,
        rev: meta.rev,
        action,
        stageName: boundStage,
        briefTitle: boundTitle,
        receipt: nextReceipt,
      });
      if (action === "approve" || action === "reject") {
        setLocalResolution({
          briefId: meta.briefId,
          rev: meta.rev,
          action,
          stageName: boundStage,
          briefTitle: boundTitle,
        });
      }
      setPostDecideDraftVersion((v) => v + 1);
      scrollRef.current?.scrollTo?.({ y: 0, animated: true });
    },
    [
      workspaceId,
      normalizedTaskId,
      callbackTabEpoch,
      callbackSiteKey,
      retainedStageName,
      detail?.task?.currentStageName,
      detail?.task?.title,
      effectiveActiveBrief?.title,
    ],
  );

  const handleConfirmedAsk = useCallback((
    meta: ReviewBriefReceiptMeta,
    receipt: ReviewDecisionReceipt,
    settleDraft: (draft: ReviewBriefDraftSnapshot) => ReviewBriefDraftSnapshot | null,
  ): "settled" | "ignored" | undefined => {
    const current = getPanelLiveMeta(workspaceId, normalizedTaskId);
    if (
      getReviewTabSessionEpoch(workspaceId, normalizedTaskId) !== callbackTabEpoch ||
      !current || current.siteKey !== callbackSiteKey || current.scopeEpoch !== scopeEpoch ||
      current.authDenied || getAuthDeniedRecord(workspaceId, normalizedTaskId)?.siteKey === callbackSiteKey
    ) return "ignored";
    if (current.briefId) {
      return current.briefId === meta.briefId && current.latestRev === meta.rev ? undefined : "ignored";
    }
    if (current.superseded || current.lastSeenBrief?.id !== meta.briefId || current.lastSeenBrief.rev !== meta.rev) return "ignored";
    if (!current.externallyHandled) return undefined;
    if (getReviewPanelSessionResolution(workspaceId, normalizedTaskId, callbackSiteKey)?.localResolution) {
      return "ignored";
    }

    const draft = getStoredReviewDraft(workspaceId, normalizedTaskId, callbackSiteKey);
    if (draft?.briefId === meta.briefId && draft.baseRev === meta.rev) {
      setStoredReviewDraft(workspaceId, normalizedTaskId, settleDraft(draft), callbackSiteKey);
    }
    setReviewPanelSessionResolution(workspaceId, normalizedTaskId, callbackSiteKey, {
      siteKey: callbackSiteKey,
      receiptRecord: { ...meta, briefTitle: meta.title, action: "ask", receipt },
      localResolution: null,
    });
    return "settled";
  }, [workspaceId, normalizedTaskId, callbackTabEpoch, callbackSiteKey, scopeEpoch]);

  const handleOpenFolio = useCallback(() => {
    if (typeof openScreen === "function" && normalizedTaskId) {
      openScreen({ screenId: "folio", params: { taskId: normalizedTaskId } });
    }
  }, [openScreen, normalizedTaskId]);

  const handleBackToConversation = useCallback(() => {
    try {
      const targetTabId = findConversationTabId(workspaceLayout.get(), tab.id, sourceAgentId);
      if (targetTabId) {
        workspaceLayout.focus(targetTabId);
        return;
      }
      // If origin tab vanished (e.g. a narrow subagent sheet closed when opening this panel),
      // restore the EXACT origin agent instead of jumping to an unrelated conversation!
      if (sourceAgentId && typeof navigation?.openAgent === "function") {
        navigation.openAgent({ agentId: sourceAgentId });
        return;
      }
      workspaceLayout.close(tab.id);
    } catch {
      // Ignore unavailable workspace errors when closing/focusing.
    }
  }, [workspaceLayout, tab.id, sourceAgentId, navigation]);

  const handleRequestBack = useCallback(() => {
    if (postDecideRemainingDraft) setCloseGuardOpen(true);
    else handleBackToConversation();
  }, [postDecideRemainingDraft, handleBackToConversation]);

  const discardRemainingDraft = () => {
    setStoredReviewDraft(workspaceId, normalizedTaskId, null, effectiveSiteKey);
    hasDraftRef.current = false;
    setModified(false);
    setPostDecideDraftVersion((v) => v + 1);
    setCloseGuardOpen(false);
  };

  const panelLayout = useMemo(
    () => resolveReviewPanelLayout(panelWidth, layout.compact),
    [panelWidth, layout.compact],
  );

  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;
  const lgFont = theme.fontSize?.lg ?? 18;
  const btnMinH = layout.compact ? 44 : 30;
  const statusMeta = effectiveActiveBrief ? briefStatusBadgeMeta(effectiveActiveBrief.status) : null;
  const offlineBlockReason =
    isTransientFailure && effectiveActiveBrief
      ? "暂时无法连接 Folio，恢复连接并核对最新版本前暂不可提交。"
      : "";
  const statusLineText =
    bodyKind === "auth_denied"
      ? "访问被拒绝"
      : bodyKind === "active_brief"
        ? `${statusMeta?.label ?? "待审简报"}${isViewingHistorical && viewedRevision ? ` · 历史快照 v${viewedRevision.rev}` : ""}`
        : bodyKind === "stale" || bodyKind === "decided"
          ? "已处理"
          : "Folio 审阅";
  const resolvedRev = activeLocalResolution?.rev ?? activeLastSeenBrief?.rev;
  // Synchronously surface a matching quarantined draft on the very first re-authenticated render
  // so <FolioReviewBriefCard> mounts with the restored values directly inside its TextInputs.
  const quarantinedForLive =
    isReady && livePendingBrief && !isAuthDenied && effectiveSiteKey
      ? getQuarantinedReviewDraft(workspaceId, normalizedTaskId, effectiveSiteKey)
      : null;
  const matchingQuarantinedSnapshot =
    quarantinedForLive && quarantinedForLive.snapshot.briefId === livePendingBrief?.id &&
      quarantinedForLive.snapshot.baseRev === livePendingBrief.latestRev
      ? quarantinedForLive.snapshot
      : null;
  const cardInitialDraft = !isAuthDenied
    ? getStoredReviewDraft(workspaceId, normalizedTaskId, effectiveSiteKey) ?? matchingQuarantinedSnapshot
    : null;

  return (
    <View
      onLayout={(event) => {
        const nextWidth = event?.nativeEvent?.layout?.width;
        if (typeof nextWidth === "number" && Number.isFinite(nextWidth) && nextWidth > 0) {
          setPanelWidth((prev) =>
            prev !== null && Math.abs(prev - nextWidth) < 4 ? prev : nextWidth,
          );
        }
      }}
      style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}
    >
      {/* Compact top navigation bar */}
      <View
        style={{
          flexDirection: "row",
          flexWrap: panelLayout.headerWrap ? "wrap" : "nowrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: panelLayout.padding,
          paddingVertical: layout.compact ? 8 : 10,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 140 }}>
          {layout.compact ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="返回会话"
              onPress={handleRequestBack}
              style={{
                minHeight: btnMinH,
                paddingHorizontal: 8,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                borderRadius: 6,
              }}
            >
              <Icon name="ArrowLeft" size={16} color={theme.colors.foreground} />
              <Text style={{ color: theme.colors.foreground, fontSize: smFont + 1, fontWeight: "600" }}>
                返回会话
              </Text>
            </Pressable>
          ) : (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
              <View
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: 4,
                  backgroundColor:
                    bodyKind === "auth_denied"
                      ? theme.colors.statusDanger
                      : bodyKind === "active_brief"
                        ? theme.colors.statusWarning
                        : bodyKind === "decided"
                          ? theme.colors.statusSuccess
                          : theme.colors.foregroundMuted,
                  flexShrink: 0,
                }}
              />
              <Text
                numberOfLines={1}
                style={{
                  color:
                    bodyKind === "auth_denied"
                      ? theme.colors.statusDanger
                      : bodyKind === "active_brief"
                        ? theme.colors.statusWarning
                        : theme.colors.foregroundMuted,
                  fontSize: smFont,
                  fontWeight: "600",
                  flexShrink: 1,
                }}
              >
                {statusLineText}
                {stageLabel ? ` · ${stageLabel}` : ""}
              </Text>
            </View>
          )}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="刷新简报"
            onPress={() => void query.refetch()}
            style={({ pressed }) => ({
              minHeight: btnMinH,
              minWidth: btnMinH,
              paddingHorizontal: layout.compact ? 10 : 6,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: 6,
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            })}
          >
            <Icon name="RefreshCw" size={15} color={theme.colors.foregroundMuted} />
          </Pressable>
          {typeof openScreen === "function" ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="打开 Folio 页"
              onPress={handleOpenFolio}
              style={({ pressed }) => ({
                minHeight: btnMinH,
                paddingHorizontal: 10,
                justifyContent: "center",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1,
              })}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500" }}>
                Folio 页 ↗
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Scrollable full-height review body */}
      <ScrollView
        ref={scrollRef as never}
        style={{ flex: 1, minHeight: 0 }}
        contentContainerStyle={{
          padding: panelLayout.padding,
          gap: panelLayout.isNarrow ? 12 : 14,
          paddingBottom: layout.compact ? 36 : 28,
        }}
      >
        {/* Title block synced with Folio page and currently viewed revision */}
        {headingTitle && bodyKind !== "loading" ? (
          <View style={{ gap: 4 }}>
            {layout.compact ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                {statusLineText}
                {stageLabel ? ` · ${stageLabel}` : ""}
              </Text>
            ) : null}
            <Text
              selectable
              style={{
                color: theme.colors.foreground,
                fontSize: lgFont,
                fontWeight: "700",
                lineHeight: lgFont + 6,
              }}
            >
              {headingTitle}
            </Text>
          </View>
        ) : null}

        {/* Lifted honest decision receipt bound to its exact (briefId, rev, action, stage) */}
        {showReceiptBanner && activePanelReceipt ? (
          <FolioDecisionReceiptBanner
            receipt={activePanelReceipt.receipt}
            theme={theme}
            compact={panelLayout.isNarrow}
            onDismiss={() => {
              setPanelReceipt(null);
              if (effectiveSiteKey && sessionResolution?.receiptRecord) {
                setReviewPanelSessionResolution(workspaceId, normalizedTaskId, effectiveSiteKey, {
                  siteKey: effectiveSiteKey,
                  receiptRecord: null,
                  localResolution: sessionResolution.localResolution,
                });
              }
            }}
          />
        ) : null}

        {/* Transient disconnect banner while keeping retained card & drafts mounted */}
        {offlineBlockReason ? (
          <View
            style={{
              padding: 10,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.statusWarning,
              borderLeftWidth: 3,
              borderLeftColor: theme.colors.statusWarning,
              backgroundColor: theme.colors.surface1,
              gap: 6,
            }}
          >
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
                <Text style={{ color: theme.colors.statusWarning, fontSize: smFont, fontWeight: "700" }}>
                  暂时无法连接 Folio（草稿已保留）
                </Text>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5, lineHeight: 18 }}>
                  {detail?.folioMessage ||
                    (query.error instanceof Error ? query.error.message : "连接中断")}
                  {" · "}恢复连接并核对最新版本前暂不可提交。
                </Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="重试连接 Folio"
                onPress={() => void query.refetch()}
                style={{
                  minHeight: btnMinH,
                  paddingHorizontal: 12,
                  justifyContent: "center",
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.statusWarning,
                  backgroundColor: theme.colors.surface0,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500" }}>
                  重试
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {bodyKind === "loading" ? (
          <View
            style={{
              paddingVertical: 48,
              alignItems: "center",
              justifyContent: "center",
              gap: 10,
            }}
          >
            <ActivityIndicator size="small" color={theme.colors.accent} />
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
              正在加载待审简报…
            </Text>
          </View>
        ) : null}

        {bodyKind === "auth_denied" ? (
          <View
            style={{
              padding: 16,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.statusDanger,
              borderLeftWidth: 3,
              borderLeftColor: theme.colors.statusDanger,
              backgroundColor: theme.colors.surface1,
              gap: 10,
            }}
          >
            <Text style={{ color: theme.colors.statusDanger, fontSize: baseFont, fontWeight: "700" }}>
              无法验证 Folio 访问权限
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, lineHeight: 19 }}>
              {activeStoredAuthDenied?.message || detail?.folioMessage || "访问令牌无效、已吊销或缺少权限。"}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5, lineHeight: 18 }}>
              受保护的简报内容、图片与批注已隐藏；{quarantinedDraft ? "本地草稿已暂存在内存中隔离，仅在同一站点重新通过鉴权后可恢复。" : "请检查凭据或前往 Folio 页确认权限。"}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="重试鉴权"
                onPress={() => {
                  const denialAtRetry = getAuthDeniedRecord(workspaceId, normalizedTaskId);
                  void Promise.resolve(query.refetch()).then((res) => {
                    if (
                      isFreshReadyAfterAuthDenial(
                        denialAtRetry,
                        res?.data,
                        typeof res?.dataUpdatedAt === "number" ? res.dataUpdatedAt : 0,
                        { isError: Boolean(res?.isError) },
                      )
                    ) {
                      clearAuthDeniedRecord(workspaceId, normalizedTaskId);
                    }
                  });
                }}
                style={{
                  minHeight: btnMinH,
                  paddingHorizontal: 14,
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
              {quarantinedDraft ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="丢弃已隔离草稿"
                  onPress={() => {
                    clearQuarantinedReviewDraft(workspaceId, normalizedTaskId, effectiveSiteKey);
                    setQuarantineVersion((v) => v + 1);
                  }}
                  style={{
                    minHeight: btnMinH,
                    paddingHorizontal: 14,
                    justifyContent: "center",
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.statusDanger,
                    backgroundColor: theme.colors.surface0,
                  }}
                >
                  <Text style={{ color: theme.colors.statusDanger, fontSize: smFont, fontWeight: "500" }}>
                    丢弃已隔离草稿
                  </Text>
                </Pressable>
              ) : null}
              {typeof openScreen === "function" ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={handleOpenFolio}
                  style={{
                    minHeight: btnMinH,
                    paddingHorizontal: 14,
                    justifyContent: "center",
                    borderRadius: 6,
                    backgroundColor: theme.colors.accent,
                  }}
                >
                  <Text style={{ color: theme.colors.accentForeground, fontSize: smFont, fontWeight: "600" }}>
                    打开 Folio 页 ↗
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}

        {bodyKind === "active_brief" && effectiveActiveBrief ? (
          <FolioReviewBriefCard
            key={`${normalizedTaskId}:${effectiveSiteKey}:${cardEpoch}`}
            taskId={normalizedTaskId}
            brief={effectiveActiveBrief}
            stages={detail?.stages ?? []}
            taskCurrentStageId={detail?.task?.currentStageId ?? null}
            taskCurrentRunId={detail?.task?.currentRunId ?? null}
            siteUrl={detail?.folioUrl ?? ""}
            siteKey={effectiveSiteKey}
            theme={theme}
            compact={panelLayout.isNarrow}
            lightboxCompact={layout.compact}
            surface="panel"
            submitBlockedReason={offlineBlockReason}
            initialDraft={cardInitialDraft}
            externalTerminalLock={activeTerminalLock}
            preserveDraftOnUnmount
            onDraftChange={handleDraftChange}
            onDraftSnapshotChange={handleDraftSnapshotChange}
            onActiveRevisionChange={handleActiveRevisionChange}
            onAuthDenied={handleAuthDenied}
            onAuthDeniedResult={handleTabAuthDenied}
            onTerminalLockChange={handleTerminalLockChange}
            onTerminalComplete={handleTerminalComplete}
            onConfirmedAsk={handleConfirmedAsk}
            onReceipt={handleReceipt}
          />
        ) : null}

        {bodyKind === "error" ? (
          <View
            style={{
              padding: 16,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.statusWarning,
              backgroundColor: theme.colors.surface1,
              gap: 10,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: baseFont, fontWeight: "600" }}>
              无法读取最新简报
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, lineHeight: 19 }}>
              {detail?.folioMessage ||
                (query.error instanceof Error ? query.error.message : "连接 Folio 失败，请稍后重试。")}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <Pressable
                accessibilityRole="button"
                onPress={() => void query.refetch()}
                style={{
                  minHeight: btnMinH,
                  paddingHorizontal: 14,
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
                  onPress={handleOpenFolio}
                  style={{
                    minHeight: btnMinH,
                    paddingHorizontal: 14,
                    justifyContent: "center",
                    borderRadius: 6,
                    backgroundColor: theme.colors.accent,
                  }}
                >
                  <Text style={{ color: theme.colors.accentForeground, fontSize: smFont, fontWeight: "600" }}>
                    打开 Folio 页 ↗
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}

        {postDecideRemainingDraft ? (
          <View
            style={{
              padding: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.statusWarning,
              borderLeftWidth: 3,
              borderLeftColor: theme.colors.statusWarning,
              backgroundColor: theme.colors.surface1,
              gap: 6,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text style={{ color: theme.colors.statusWarning, fontSize: smFont, fontWeight: "700" }}>
                {bodyKind === "stale" ? "未提交的本地内容 · 只读" : "请求期间新增的本地修改未随本次发送"}
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="丢弃未发送草稿"
                onPress={discardRemainingDraft}
                style={{ minHeight: btnMinH, paddingHorizontal: 8, justifyContent: "center" }}
              >
                <Text style={{ color: theme.colors.statusDanger, fontSize: smFont - 0.5 }}>丢弃</Text>
              </Pressable>
            </View>
            {postDecideRemainingDraft.generalNote.trim() ? (
              <Text selectable style={{ color: theme.colors.foreground, fontSize: smFont, lineHeight: 18 }}>
                补充说明：{postDecideRemainingDraft.generalNote}
              </Text>
            ) : null}
            {postDecideRemainingDraft.draftAnnotations.map((ann) => (
              <Text key={ann.id} selectable style={{ color: theme.colors.foreground, fontSize: smFont, lineHeight: 18 }}>
                批注（{ann.sectionHeading || "通用"}）：{ann.body}
              </Text>
            ))}
            {postDecideRemainingDraft.composerQuote.trim() ? (
              <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize: smFont, lineHeight: 18 }}>
                未暂存引用：“{postDecideRemainingDraft.composerQuote}”
              </Text>
            ) : null}
            {postDecideRemainingDraft.composerBody.trim() ? (
              <Text selectable style={{ color: theme.colors.foreground, fontSize: smFont, lineHeight: 18 }}>
                未暂存批注：{postDecideRemainingDraft.composerBody}
              </Text>
            ) : null}
            {Object.entries(postDecideRemainingDraft.draftChoices)
              .filter(([, sel]) => Boolean(sel.optionId.trim()))
              .map(([decId, sel]) => (
                <Text key={decId} selectable style={{ color: theme.colors.foreground, fontSize: smFont, lineHeight: 18 }}>
                  拍板草稿（{decId}）：{sel.optionId}{sel.note.trim() ? ` · ${sel.note}` : ""}
                </Text>
              ))}
          </View>
        ) : null}

        {bodyKind === "stale" || bodyKind === "decided" || bodyKind === "empty" ? (
          <View
            style={{
              paddingVertical: 32,
              paddingHorizontal: 16,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              alignItems: "center",
              gap: 10,
            }}
          >
            <Icon
              name="FileText"
              size={24}
              color={theme.colors.foregroundMuted}
            />
            <Text style={{ color: theme.colors.foreground, fontSize: baseFont, fontWeight: "600", textAlign: "center" }}>
              {bodyKind === "stale"
                ? "这份简报已在别处处理"
                : bodyKind === "decided"
                  ? "本次审阅已提交"
                  : "当前没有待审简报"}
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, textAlign: "center", lineHeight: 19 }}>
              {bodyKind === "stale" && activeLastSeenBrief
                ? `v${activeLastSeenBrief.rev} 已结束审阅，不能再次提交。`
                : bodyKind === "decided" && resolvedRev
                  ? `v${resolvedRev} 已提交处理，不能再次提交。`
                  : "可在 Folio 页查看任务历史简报或当前阶段状态。"}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: 8, marginTop: 4 }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="返回会话"
                onPress={handleRequestBack}
                style={{
                  minHeight: btnMinH,
                  paddingHorizontal: 14,
                  justifyContent: "center",
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500" }}>
                  返回会话
                </Text>
              </Pressable>
              {typeof openScreen === "function" ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="打开 Folio 页"
                  onPress={handleOpenFolio}
                  style={{
                    minHeight: btnMinH,
                    paddingHorizontal: 14,
                    justifyContent: "center",
                    borderRadius: 6,
                    backgroundColor: theme.colors.accent,
                  }}
                >
                  <Text style={{ color: theme.colors.accentForeground, fontSize: smFont, fontWeight: "600" }}>
                    打开 Folio 页 ↗
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}
      </ScrollView>
      {closeGuardOpen && postDecideRemainingDraft ? (
        <Modal title="放弃未提交的更改？" open onOpenChange={setCloseGuardOpen}>
          <Modal.Content style={{ padding: panelLayout.padding, gap: 12 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
              <Pressable accessibilityRole="button" onPress={() => setCloseGuardOpen(false)}>
                <Text style={{ color: theme.colors.foreground, padding: 10 }}>取消</Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={() => {
                discardRemainingDraft();
                handleBackToConversation();
              }}>
                <Text style={{ color: theme.colors.statusDanger, padding: 10 }}>放弃并返回</Text>
              </Pressable>
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}
