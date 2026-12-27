import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown, TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View } from "react-native";
import {
  folioReviewBriefAnnotationStatusRpc,
  folioReviewBriefDecideRpc,
  folioReviewBriefDetailRpc,
  type FolioReviewBriefAction,
  type FolioReviewBriefAnnotation,
  type FolioReviewBriefDetail,
} from "../shared/review-brief.js";
import type { FolioTaskDetailStage } from "../shared/task-detail.js";
import { buildFolioTaskUrl } from "../shared/url.js";
import {
  type DraftDecisionSelection,
  type DraftReviewAnnotation,
  type ReviewBriefAnnotationFilter,
  type ReviewBriefBadgeTone,
  type ReviewDecisionReceipt,
  type UnsavedDraftSummary,
  approveButtonLabel,
  approveEffectHint,
  briefStatusBadgeMeta,
  buildDecisionIdempotencySignature,
  collectRejectStageTargets,
  countBriefAnnotations,
  createReviewIdempotencyKey,
  detachOrphanedAnnotations,
  filterBriefAnnotations,
  formatReviewDecisionReceipt,
  hasCrossRevisionDraftMismatch,
  invalidateFolioReviewQueries,
  partitionDraftAnnotationsBySections,
  pruneChoicesForDecisions,
  summarizeUnsavedDraft,
  validateReviewDecisionSubmit,
} from "./review-brief-logic.js";
import { type ReviewBriefDraftSnapshot, type ReviewTerminalLock, normalizeSiteKey } from "./review-brief-panel-logic.js";
import { FolioVisualAttachments } from "./visual-preview.js";
import { readWebSelectionText } from "./web.js";

function badgeColor(theme: PluginTheme, tone: ReviewBriefBadgeTone): string {
  if (tone === "warning") return theme.colors.statusWarning;
  if (tone === "success") return theme.colors.statusSuccess;
  if (tone === "danger") return theme.colors.statusDanger;
  if (tone === "accent") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

/** Shared honest Chinese decision receipt banner that can be lifted above transient card mounts. */
export function FolioDecisionReceiptBanner({
  receipt,
  theme,
  compact,
  onDismiss,
}: {
  receipt: ReviewDecisionReceipt;
  theme: PluginTheme;
  compact: boolean;
  onDismiss?: () => void;
}) {
  const smFont = theme.fontSize?.sm ?? 12;
  const toneColor =
    receipt.tone === "success" ? theme.colors.statusSuccess : theme.colors.statusWarning;
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        padding: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: toneColor,
        backgroundColor: theme.colors.surface0,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 180 }}>
        <Icon
          name={receipt.tone === "success" ? "CheckCircle2" : "AlertTriangle"}
          size={15}
          color={toneColor}
        />
        <Text
          style={{
            color: toneColor,
            fontSize: smFont,
            fontWeight: "600",
            flex: 1,
          }}
        >
          {receipt.message}
        </Text>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
          {receipt.secondary}
        </Text>
        {onDismiss ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭回执提示"
            onPress={onDismiss}
            style={{
              minWidth: compact ? 44 : 26,
              minHeight: compact ? 44 : 26,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export interface ReviewBriefReceiptMeta {
  briefId: string;
  rev: number;
  title: string;
  stageName: string;
}

export interface ReviewBriefActiveRevisionMeta {
  briefId: string;
  rev: number;
  title: string;
  isHistorical: boolean;
}

export interface ReviewBriefTerminalOutcome {
  briefId: string;
  rev: number;
  siteKey: string;
  action: "approve" | "reject";
  ok: boolean;
  title: string;
  stageName: string;
  receipt?: ReviewDecisionReceipt;
  remainingDraft?: ReviewBriefDraftSnapshot | null;
  authDeniedMessage?: string;
}

export interface FolioReviewBriefCardProps {
  taskId: string;
  brief: FolioReviewBriefDetail;
  stages?: readonly FolioTaskDetailStage[];
  taskCurrentStageId?: string | null;
  taskCurrentRunId?: string | null;
  siteUrl: string;
  siteKey?: string;
  theme: PluginTheme;
  compact: boolean;
  lightboxCompact?: boolean;
  surface: "workbench" | "timeline" | "modal" | "panel";
  readOnly?: boolean;
  defaultHtmlExpanded?: boolean;
  submitBlockedReason?: string;
  initialDraft?: ReviewBriefDraftSnapshot | null;
  externalTerminalLock?: ReviewTerminalLock | null;
  preserveDraftOnUnmount?: boolean;
  onOpenFolioScreen?: (taskId: string) => void;
  onDraftChange?: (summary: UnsavedDraftSummary | null) => void;
  onDraftSnapshotChange?: (snapshot: ReviewBriefDraftSnapshot | null) => void;
  onActiveRevisionChange?: (meta: ReviewBriefActiveRevisionMeta) => void;
  onAuthDenied?: (message: string) => void;
  /** Tab-scoped auth-denial reporter invoked directly when an RPC returns so unmounted moved panes still lock. */
  onAuthDeniedResult?: (message: string, siteKey: string) => void;
  onTerminalLockChange?: (lock: ReviewTerminalLock | null) => void;
  onTerminalComplete?: (outcome: ReviewBriefTerminalOutcome) => void;
  onConfirmedAsk?: (
    meta: ReviewBriefReceiptMeta,
    receipt: ReviewDecisionReceipt,
    settleDraft: (draft: ReviewBriefDraftSnapshot) => ReviewBriefDraftSnapshot | null,
  ) => "settled" | "ignored" | undefined;
  onReceipt?: (
    receipt: ReviewDecisionReceipt,
    action: FolioReviewBriefAction,
    meta: ReviewBriefReceiptMeta,
  ) => void;
  onDecided?: (receipt: ReviewDecisionReceipt, action: FolioReviewBriefAction) => void;
}

export function FolioReviewBriefCard({
  taskId,
  brief,
  stages = [],
  taskCurrentStageId,
  taskCurrentRunId,
  siteUrl,
  siteKey,
  theme,
  compact,
  lightboxCompact,
  surface,
  readOnly = false,
  defaultHtmlExpanded,
  submitBlockedReason = "",
  initialDraft = null,
  externalTerminalLock = null,
  preserveDraftOnUnmount = false,
  onOpenFolioScreen,
  onDraftChange,
  onDraftSnapshotChange,
  onActiveRevisionChange,
  onAuthDenied,
  onAuthDeniedResult,
  onTerminalLockChange,
  onTerminalComplete,
  onConfirmedAsk,
  onReceipt,
  onDecided,
}: FolioReviewBriefCardProps) {
  const queryClient = useQueryClient();
  const fetchBriefDetail = useRpc(folioReviewBriefDetailRpc);
  const decideRpc = useRpc(folioReviewBriefDecideRpc);
  const updateAnnotationStatusRpc = useRpc(folioReviewBriefAnnotationStatusRpc);
  const explicitApiSiteKey = normalizeSiteKey(siteKey);
  const effectiveCardSiteKey = explicitApiSiteKey || normalizeSiteKey(siteUrl);

  const seedDraft = initialDraft && initialDraft.briefId === brief.id ? initialDraft : null;
  // `null` tracks the live `brief.rev` synchronously so polling bumps (v1 -> v2) never flash read-only.
  const [viewedHistoricalRev, setViewedHistoricalRev] = useState<number | null>(null);
  const selectedRev = viewedHistoricalRev !== null && viewedHistoricalRev !== brief.rev
    ? viewedHistoricalRev
    : brief.rev;
  const selectedRevRef = useRef<number>(selectedRev);
  selectedRevRef.current = selectedRev;
  const [annotationFilter, setAnnotationFilter] = useState<ReviewBriefAnnotationFilter>("open");
  const [openSections, setOpenSections] = useState<Record<string, boolean>>(() =>
    seedDraft?.composerSectionId ? { [seedDraft.composerSectionId]: true } : {},
  );
  const [draftAnnotations, setDraftAnnotations] = useState<DraftReviewAnnotation[]>(
    () => seedDraft?.draftAnnotations ?? [],
  );
  const [draftChoices, setDraftChoices] = useState<Record<string, DraftDecisionSelection>>(
    () => seedDraft?.draftChoices ?? {},
  );
  const [generalNote, setGeneralNote] = useState(() => seedDraft?.generalNote ?? "");
  const [draftBaseRev, setDraftBaseRev] = useState<number>(
    () => seedDraft?.baseRev ?? brief.latestRev,
  );
  const [selectedRejectTargetId, setSelectedRejectTargetId] = useState<string>("");
  const [showTargetPicker, setShowTargetPicker] = useState(false);
  const [pendingUnstagedConfirmAction, setPendingUnstagedConfirmAction] = useState<{
    action: "approve" | "reject";
    briefId: string;
    rev: number;
  } | null>(null);
  const [terminalSubmitting, setTerminalSubmitting] = useState<{ briefId: string; rev: number } | null>(null);
  const pendingTerminalRef = useRef<{ briefId: string; rev: number } | null>(null);
  const externalTerminalLockRef = useRef<ReviewTerminalLock | null>(externalTerminalLock);
  externalTerminalLockRef.current = externalTerminalLock;
  const onAuthDeniedRef = useRef(onAuthDenied);
  onAuthDeniedRef.current = onAuthDenied;
  const onAuthDeniedResultRef = useRef(onAuthDeniedResult);
  onAuthDeniedResultRef.current = onAuthDeniedResult;
  const onTerminalLockChangeRef = useRef(onTerminalLockChange);
  onTerminalLockChangeRef.current = onTerminalLockChange;
  const onTerminalCompleteRef = useRef(onTerminalComplete);
  onTerminalCompleteRef.current = onTerminalComplete;

  // Inline annotation composer state (one active section at a time)
  const [composerSectionId, setComposerSectionId] = useState<string | null>(
    () => seedDraft?.composerSectionId ?? null,
  );
  const [editingDraftId, setEditingDraftId] = useState<string | null>(
    () => seedDraft?.editingDraftId ?? null,
  );
  const [composerAnchorType, setComposerAnchorType] = useState<"section" | "excerpt">(
    () => seedDraft?.composerAnchorType ?? "section",
  );
  const [composerQuote, setComposerQuote] = useState(() => seedDraft?.composerQuote ?? "");
  const [composerBody, setComposerBody] = useState(() => seedDraft?.composerBody ?? "");
  const prevBriefIdRef = useRef<string>(brief.id);
  const latestBriefRef = useRef({
    id: brief.id,
    latestRev: brief.latestRev,
    approvalEffect: brief.approvalEffect,
  });
  latestBriefRef.current = {
    id: brief.id,
    latestRev: brief.latestRev,
    approvalEffect: brief.approvalEffect,
  };

  // Validation, conflict, and honest receipt state
  const [validationError, setValidationError] = useState("");
  const [missingDecisionIds, setMissingDecisionIds] = useState<string[]>([]);
  const [conflictError, setConflictError] = useState<{ code: string; message: string } | null>(null);
  const [receipt, setReceipt] = useState<ReviewDecisionReceipt | null>(null);
  const [annotationActionError, setAnnotationActionError] = useState("");
  const [busyAnnotationId, setBusyAnnotationId] = useState<string | null>(null);
  const idempotencyRef = useRef<{ sig: string; key: string } | null>(null);

  // Reset explicit historical view and clear stale unstaged confirm when brief or revision changes.
  useEffect(() => {
    setViewedHistoricalRev(null);
    setPendingUnstagedConfirmAction(null);
  }, [brief.id, brief.rev]);

  // Clear unstaged confirm whenever the user switches revision tabs (e.g. v2 -> v1 read-only).
  useEffect(() => {
    setPendingUnstagedConfirmAction((prev) =>
      prev && (prev.briefId !== brief.id || prev.rev !== selectedRev) ? null : prev,
    );
  }, [brief.id, selectedRev]);

  // Reset drafts only when switching to a genuinely different brief ID (never wipe seeded initialDraft on mount!)
  useEffect(() => {
    if (prevBriefIdRef.current === brief.id) return;
    prevBriefIdRef.current = brief.id;
    setDraftAnnotations([]);
    setDraftChoices({});
    setGeneralNote("");
    setDraftBaseRev(brief.latestRev);
    setComposerSectionId(null);
    setEditingDraftId(null);
    setComposerAnchorType("section");
    setComposerQuote("");
    setComposerBody("");
    setValidationError("");
    setMissingDecisionIds([]);
    setConflictError(null);
    setReceipt(null);
    setSelectedRejectTargetId("");
    setShowTargetPicker(false);
    setPendingUnstagedConfirmAction(null);
    setTerminalSubmitting(null);
    pendingTerminalRef.current = null;
    idempotencyRef.current = null;
  }, [brief.id]);

  // Load historical revision on demand when user clicks an older rev pill (isolated per siteKey!)
  const needsHistoricalFetch = selectedRev !== brief.rev;
  const historicalQuery = useQuery({
    queryKey: ["folio", "review-brief", taskId, brief.id, selectedRev, { siteKey: effectiveCardSiteKey }],
    queryFn: () => fetchBriefDetail({ taskId, briefId: brief.id, rev: selectedRev }),
    enabled: needsHistoricalFetch,
    staleTime: 60_000,
    retry: false,
  });

  useEffect(() => {
    const resState = historicalQuery.data?.result?.state;
    if (resState === "unauthorized" || resState === "forbidden" || resState === "missing_token") {
      if (onAuthDeniedRef.current) {
        onAuthDeniedRef.current(historicalQuery.data!.result.message);
      } else {
        setValidationError(historicalQuery.data!.result.message);
      }
    }
  }, [historicalQuery.data?.result]);

  const activeBrief: FolioReviewBriefDetail =
    needsHistoricalFetch && historicalQuery.data?.result?.state === "ready"
      ? historicalQuery.data.result.brief
      : brief;

  const isHistorical = selectedRev < brief.latestRev || activeBrief.rev < brief.latestRev;
  const isPendingReview = brief.status === "pending_review" && !isHistorical && !readOnly;
  const canAskOnly =
    !isHistorical &&
    !readOnly &&
    (brief.status === "approved" || brief.status === "informational");
  const isTerminalLockedForBrief = (targetBriefId: string, targetRev: number): boolean =>
    Boolean(
      (pendingTerminalRef.current &&
        pendingTerminalRef.current.briefId === targetBriefId &&
        pendingTerminalRef.current.rev === targetRev) ||
        (externalTerminalLockRef.current &&
          externalTerminalLockRef.current.briefId === targetBriefId &&
          externalTerminalLockRef.current.rev === targetRev),
    );
  const isTerminalSubmitting = Boolean(
    (terminalSubmitting &&
      terminalSubmitting.briefId === brief.id &&
      terminalSubmitting.rev === brief.latestRev) ||
      isTerminalLockedForBrief(brief.id, brief.latestRev),
  );
  const activeUnstagedConfirm =
    !isHistorical &&
    isPendingReview &&
    pendingUnstagedConfirmAction &&
    pendingUnstagedConfirmAction.briefId === activeBrief.id &&
    pendingUnstagedConfirmAction.rev === activeBrief.rev
      ? pendingUnstagedConfirmAction
      : null;
  const canToggleAnnotationStatus =
    !readOnly && !isHistorical && !submitBlockedReason.trim() && !isTerminalSubmitting;

  // Initialize section open state for newly displayed revision
  useEffect(() => {
    const initial: Record<string, boolean> = {};
    activeBrief.revision.sections.forEach((sec, index) => {
      if (sec.collapsedByDefault !== undefined) {
        initial[sec.id] = !sec.collapsedByDefault;
      } else {
        // Default: first section expanded on workbench/modal, compact collapsed on timeline unless 1 section
        initial[sec.id] = surface === "timeline" ? activeBrief.revision.sections.length === 1 : index === 0;
      }
      if (composerSectionId && sec.id === composerSectionId) {
        initial[sec.id] = true;
      }
    });
    setOpenSections(initial);
  }, [activeBrief.id, activeBrief.rev, surface]);

  // Report unsaved drafts upward (including unstaged section composer text) to guard navigation & tab close
  const draftSummary = useMemo(
    () =>
      summarizeUnsavedDraft({
        draftAnnotations,
        draftChoices,
        note: generalNote,
        composerBody,
        composerQuote,
      }),
    [draftAnnotations, draftChoices, generalNote, composerBody, composerQuote],
  );

  // Sync draftBaseRev automatically when there are no local drafts; keep latched when drafts exist
  // so upgrading v1 -> v2 NEVER silently submits old choices under the new expectedRev.
  useEffect(() => {
    if (!draftSummary.hasDraft && draftBaseRev !== brief.latestRev) {
      setDraftBaseRev(brief.latestRev);
    }
  }, [draftSummary.hasDraft, draftBaseRev, brief.latestRev]);

  const hasCrossRevMismatch = hasCrossRevisionDraftMismatch({
    hasDraft: draftSummary.hasDraft,
    draftBaseRev,
    latestRev: brief.latestRev,
  });
  const effectiveSubmitBlock =
    submitBlockedReason.trim() ||
    (hasCrossRevMismatch
      ? `简报已从 v${draftBaseRev} 更新至 v${brief.latestRev}，请先核对并确认应用或清空旧草稿后再提交。`
      : "");
  const isSubmitBlocked = Boolean(effectiveSubmitBlock);

  const draftPartition = useMemo(
    () => partitionDraftAnnotationsBySections(draftAnnotations, brief.revision.sections),
    [draftAnnotations, brief.revision.sections],
  );
  const orphanedDraftAnnotations = hasCrossRevMismatch ? draftPartition.orphaned : [];

  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const onDraftSnapshotChangeRef = useRef(onDraftSnapshotChange);
  onDraftSnapshotChangeRef.current = onDraftSnapshotChange;
  const preserveDraftOnUnmountRef = useRef(preserveDraftOnUnmount);
  preserveDraftOnUnmountRef.current = preserveDraftOnUnmount;

  const buildCurrentSnapshot = useCallback(
    (overrides?: Partial<ReviewBriefDraftSnapshot>): ReviewBriefDraftSnapshot => ({
      briefId: overrides?.briefId ?? brief.id,
      baseRev: overrides?.baseRev ?? draftBaseRev,
      draftAnnotations: overrides?.draftAnnotations ?? draftAnnotations,
      draftChoices: overrides?.draftChoices ?? draftChoices,
      generalNote: overrides?.generalNote ?? generalNote,
      composerSectionId:
        overrides?.composerSectionId !== undefined ? overrides.composerSectionId : composerSectionId,
      editingDraftId:
        overrides?.editingDraftId !== undefined ? overrides.editingDraftId : editingDraftId,
      composerAnchorType: overrides?.composerAnchorType ?? composerAnchorType,
      composerQuote: overrides?.composerQuote ?? composerQuote,
      composerBody: overrides?.composerBody ?? composerBody,
    }),
    [
      brief.id,
      draftBaseRev,
      draftAnnotations,
      draftChoices,
      generalNote,
      composerSectionId,
      editingDraftId,
      composerAnchorType,
      composerQuote,
      composerBody,
    ],
  );

  const notifyDraftNow = useCallback(
    (overrides?: { note?: string; composerBody?: string; composerQuote?: string }) => {
      const nextNote = overrides?.note ?? generalNote;
      const nextComposerBody = overrides?.composerBody ?? composerBody;
      const nextComposerQuote = overrides?.composerQuote ?? composerQuote;
      const next = summarizeUnsavedDraft({
        draftAnnotations,
        draftChoices,
        note: nextNote,
        composerBody: nextComposerBody,
        composerQuote: nextComposerQuote,
      });
      onDraftChangeRef.current?.(next.hasDraft ? next : null);
      onDraftSnapshotChangeRef.current?.(
        next.hasDraft
          ? buildCurrentSnapshot({
              generalNote: nextNote,
              composerBody: nextComposerBody,
              composerQuote: nextComposerQuote,
            })
          : null,
      );
    },
    [
      draftAnnotations,
      draftChoices,
      generalNote,
      composerBody,
      composerQuote,
      buildCurrentSnapshot,
    ],
  );

  useEffect(() => {
    onDraftChangeRef.current?.(draftSummary.hasDraft ? draftSummary : null);
    onDraftSnapshotChangeRef.current?.(draftSummary.hasDraft ? buildCurrentSnapshot() : null);
  }, [
    draftSummary.hasDraft,
    draftSummary.annotationsCount,
    draftSummary.choicesCount,
    draftSummary.hasNote,
    draftSummary.hasComposerDraft,
    draftSummary.summaryText,
    draftBaseRev,
    brief.id,
    composerSectionId,
    editingDraftId,
    composerAnchorType,
    composerQuote,
    composerBody,
    draftAnnotations,
    draftChoices,
    generalNote,
  ]);

  const onActiveRevisionChangeRef = useRef(onActiveRevisionChange);
  onActiveRevisionChangeRef.current = onActiveRevisionChange;

  useEffect(() => {
    onActiveRevisionChangeRef.current?.({
      briefId: activeBrief.id,
      rev: activeBrief.rev,
      title: activeBrief.revision.title || activeBrief.title,
      isHistorical,
    });
  }, [activeBrief.id, activeBrief.rev, activeBrief.revision.title, activeBrief.title, isHistorical]);

  useEffect(() => {
    return () => {
      if (!preserveDraftOnUnmountRef.current) {
        onDraftChangeRef.current?.(null);
      }
    };
  }, []);

  const openFolioExternal = useCallback(() => {
    const link = buildFolioTaskUrl(siteUrl, taskId);
    if (link.ok) {
      void openExternalUrl(link.url).catch(() => {});
    }
  }, [siteUrl, taskId]);

  function annotationFingerprint(ann: DraftReviewAnnotation): string {
    return JSON.stringify([ann.anchorType, ann.sectionId, ann.quote.trim(), ann.body.trim()]);
  }

  type DecideMutationPayload = {
    action: FolioReviewBriefAction;
    requestBriefId: string;
    requestRev: number;
    requestApprovalEffect: string | null | undefined;
    requestTitle: string;
    requestStageName: string;
    expectedStageId: string | null;
    expectedRunId: string | null;
    expectedStatus: string;
    idempotencyKey: string;
    choices: Array<{ decisionId: string; optionId: string; note?: string }>;
    annotations: Array<{
      anchorType: "section" | "excerpt";
      sectionId: string | null;
      quote?: string;
      body: string;
    }>;
    sentDraftAnnotationSnapshot: Record<string, string>;
    sentChoices: Record<string, DraftDecisionSelection>;
    note: string;
    targetStageId: string;
    expectedApiUrl?: string;
    requestSiteKey: string;
    hadUnstagedComposer: boolean;
    confirmAsk?: FolioReviewBriefCardProps["onConfirmedAsk"];
  };

  const draftAnnotationsRef = useRef(draftAnnotations);
  draftAnnotationsRef.current = draftAnnotations;
  const draftChoicesRef = useRef(draftChoices);
  draftChoicesRef.current = draftChoices;
  const generalNoteRef = useRef(generalNote);
  generalNoteRef.current = generalNote;
  const composerBodyRef = useRef(composerBody);
  composerBodyRef.current = composerBody;
  const composerQuoteRef = useRef(composerQuote);
  composerQuoteRef.current = composerQuote;
  const editingDraftIdRef = useRef(editingDraftId);
  editingDraftIdRef.current = editingDraftId;

  const decideMutation = useMutation({
    mutationFn: async (payload: DecideMutationPayload) => {
      const isTerminalPayload = payload.action === "approve" || payload.action === "reject";
      try {
        const response = await decideRpc({
          taskId,
          briefId: payload.requestBriefId,
          action: payload.action,
          expectedStageId: payload.expectedStageId,
          expectedRunId: payload.expectedRunId,
          expectedRev: payload.requestRev,
          expectedStatus: payload.expectedStatus,
          idempotencyKey: payload.idempotencyKey,
          ...(payload.expectedApiUrl ? { expectedApiUrl: payload.expectedApiUrl } : {}),
          ...(payload.choices.length > 0 ? { choices: payload.choices } : {}),
          ...(payload.annotations.length > 0 ? { annotations: payload.annotations } : {}),
          ...(payload.note.trim() ? { note: payload.note.trim() } : {}),
          ...(payload.targetStageId ? { targetStageId: payload.targetStageId } : {}),
        });
        const res = response.result;
        const isAuthDenial =
          res.state === "unauthorized" ||
          res.state === "forbidden" ||
          res.state === "missing_token";
        if (isAuthDenial) {
          // Report auth denial ONCE at the RPC completion boundary for ALL actions
          // (approve, reject, AND ask) so cross-pane `move()` unmounts never drop 401/403/missing_token!
          onAuthDeniedResultRef.current?.(res.message, payload.requestSiteKey);
        }
        // Run terminal session completion inside mutationFn so cross-pane `move()` unmounts
        // (which detach TanStack Query MutationObserver callbacks) STILL clear the lock,
        // deliver the honest receipt, and preserve/clear drafts reliably!
        if (isTerminalPayload) {
          if (res.state === "ok") {
            const baseReceipt = formatReviewDecisionReceipt({
              action: payload.action,
              approvalEffect: payload.requestApprovalEffect,
              taskStatus: res.taskStatus,
              continuation: res.continuation,
              notification: res.notification,
            });
            onTerminalCompleteRef.current?.({
              briefId: payload.requestBriefId,
              rev: payload.requestRev,
              siteKey: payload.requestSiteKey,
              action: payload.action as "approve" | "reject",
              ok: true,
              title: payload.requestTitle,
              stageName: payload.requestStageName,
              receipt: baseReceipt,
              remainingDraft: null,
            });
          } else {
            onTerminalCompleteRef.current?.({
              briefId: payload.requestBriefId,
              rev: payload.requestRev,
              siteKey: payload.requestSiteKey,
              action: payload.action as "approve" | "reject",
              ok: false,
              title: payload.requestTitle,
              stageName: payload.requestStageName,
              ...(isAuthDenial && !onAuthDeniedResultRef.current
                ? { authDeniedMessage: res.message }
                : {}),
            });
          }
        }
        return response;
      } catch (error) {
        if (isTerminalPayload) {
          onTerminalCompleteRef.current?.({
            briefId: payload.requestBriefId,
            rev: payload.requestRev,
            siteKey: payload.requestSiteKey,
            action: payload.action as "approve" | "reject",
            ok: false,
            title: payload.requestTitle,
            stageName: payload.requestStageName,
          });
        }
        throw error;
      }
    },
    onSuccess: (response, payload) => {
      // Strictly compare against the latest live brief ref so a late response for v1/brf_A
      // NEVER wipes drafts, sets errors, or overwrites state for v2/brf_B!
      const matchesCurrent =
        latestBriefRef.current.id === payload.requestBriefId &&
        latestBriefRef.current.latestRev === payload.requestRev;

      const isTerminalPayload = payload.action === "approve" || payload.action === "reject";
      if (
        isTerminalPayload &&
        pendingTerminalRef.current?.briefId === payload.requestBriefId &&
        pendingTerminalRef.current?.rev === payload.requestRev
      ) {
        pendingTerminalRef.current = null;
        setTerminalSubmitting(null);
      }

      if (
        response.result.state === "unauthorized" ||
        response.result.state === "forbidden" ||
        response.result.state === "missing_token"
      ) {
        if (!onAuthDeniedResultRef.current && matchesCurrent) {
          if (onAuthDeniedRef.current) {
            onAuthDeniedRef.current(response.result.message);
          } else {
            setValidationError(response.result.message);
          }
        }
        return;
      }

      if (response.result.state === "ok") {
        const baseReceipt = formatReviewDecisionReceipt({
          action: payload.action,
          approvalEffect: payload.requestApprovalEffect,
          taskStatus: response.result.taskStatus,
          continuation: response.result.continuation,
          notification: response.result.notification,
        });
        // The panel, not the disappearing card, owns settlement once a refresh ends review.
        const panelSettlement = payload.confirmAsk?.({
          briefId: payload.requestBriefId,
          rev: payload.requestRev,
          title: payload.requestTitle,
          stageName: payload.requestStageName,
        }, baseReceipt, (draft) => {
          const draftAnnotations = draft.draftAnnotations.filter((item) => {
            const sent = payload.sentDraftAnnotationSnapshot[item.id];
            return sent === undefined || annotationFingerprint(item) !== sent;
          });
          const draftChoices = { ...draft.draftChoices };
          for (const [id, sent] of Object.entries(payload.sentChoices)) {
            const local = draftChoices[id];
            if (local?.optionId === sent.optionId && local.note === sent.note) delete draftChoices[id];
          }
          const generalNote = draft.generalNote.trim() === payload.note.trim() ? "" : draft.generalNote;
          const summary = summarizeUnsavedDraft({
            draftAnnotations,
            draftChoices,
            note: generalNote,
            composerBody: draft.composerBody,
            composerQuote: draft.composerQuote,
          });
          return summary.hasDraft ? { ...draft, draftAnnotations, draftChoices, generalNote } : null;
        });
        if (panelSettlement) {
          if (panelSettlement === "settled") void invalidateFolioReviewQueries(queryClient, taskId);
          return;
        }
        // Compute remaining drafts preserving ANY new edits made while a non-terminal request was in flight.
        const remainingAnnotations = draftAnnotationsRef.current.filter((item) => {
          const sentFp = payload.sentDraftAnnotationSnapshot[item.id];
          return sentFp === undefined || annotationFingerprint(item) !== sentFp;
        });
        const remainingChoices: Record<string, DraftDecisionSelection> = {};
        for (const [decId, sel] of Object.entries(draftChoicesRef.current)) {
          const sentSel = payload.sentChoices[decId];
          if (!sentSel || sentSel.optionId !== sel.optionId || sentSel.note !== sel.note) {
            remainingChoices[decId] = sel;
          }
        }
        const remainingNote = generalNoteRef.current === payload.note ? "" : generalNoteRef.current;
        const hasRemainingMidFlightDrafts =
          remainingAnnotations.length > 0 ||
          Object.values(remainingChoices).some((c) => Boolean(c.optionId.trim())) ||
          remainingNote.trim().length > 0;
        const keptUnstagedForAsk = payload.action === "ask" && payload.hadUnstagedComposer;

        const extraNotes: string[] = [];
        if (keptUnstagedForAsk) extraNotes.push("未暂存批注仍保留在编辑框中");
        if (hasRemainingMidFlightDrafts) extraNotes.push("请求期间新增的本地修改未随本次发送，已保留");
        const nextReceipt: ReviewDecisionReceipt =
          extraNotes.length > 0
            ? { ...baseReceipt, secondary: `${baseReceipt.secondary} · ${extraNotes.join(" · ")}` }
            : baseReceipt;
        const receiptMeta: ReviewBriefReceiptMeta = {
          briefId: payload.requestBriefId,
          rev: payload.requestRev,
          title: payload.requestTitle,
          stageName: payload.requestStageName,
        };

        const effectiveComposerBody = payload.action === "ask" ? composerBodyRef.current : "";
        const effectiveComposerQuote = payload.action === "ask" ? composerQuoteRef.current : "";
        const editingIdNow = editingDraftIdRef.current;
        const editingDraftRemoved =
          Boolean(editingIdNow) && !remainingAnnotations.some((item) => item.id === editingIdNow);
        const nextEditingDraftId =
          payload.action !== "ask" || editingDraftRemoved ? null : editingIdNow;
        const remainingSummary = summarizeUnsavedDraft({
          draftAnnotations: remainingAnnotations,
          draftChoices: remainingChoices,
          note: remainingNote,
          composerBody: effectiveComposerBody,
          composerQuote: effectiveComposerQuote,
        });
        const remainingSnapshot = remainingSummary.hasDraft
          ? buildCurrentSnapshot({
              briefId: payload.requestBriefId,
              baseRev: payload.requestRev,
              draftAnnotations: remainingAnnotations,
              draftChoices: remainingChoices,
              generalNote: remainingNote,
              composerBody: effectiveComposerBody,
              composerQuote: effectiveComposerQuote,
              editingDraftId: nextEditingDraftId,
              ...(payload.action !== "ask" ? { composerSectionId: null } : {}),
            })
          : null;

        if (isTerminalPayload && matchesCurrent) {
          onTerminalCompleteRef.current?.({
            briefId: payload.requestBriefId,
            rev: payload.requestRev,
            siteKey: payload.requestSiteKey,
            action: payload.action as "approve" | "reject",
            ok: true,
            title: payload.requestTitle,
            stageName: payload.requestStageName,
            receipt: nextReceipt,
            remainingDraft: remainingSnapshot,
          });
        }

        if (matchesCurrent) {
          idempotencyRef.current = null;
          setConflictError(null);
          setValidationError("");
          setMissingDecisionIds([]);
          setPendingUnstagedConfirmAction(null);
          setDraftAnnotations(remainingAnnotations);
          setDraftChoices(remainingChoices);
          setGeneralNote(remainingNote);
          setDraftBaseRev(payload.requestRev);
          if (editingDraftRemoved) {
            setEditingDraftId(null);
          }
          setReceipt(nextReceipt);
          onDraftChangeRef.current?.(remainingSummary.hasDraft ? remainingSummary : null);
          onDraftSnapshotChangeRef.current?.(remainingSnapshot);
          onDecided?.(nextReceipt, payload.action);
        }
        onReceipt?.(nextReceipt, payload.action, receiptMeta);
        void invalidateFolioReviewQueries(queryClient, taskId);
        return;
      }
      if (isTerminalPayload) {
        onTerminalCompleteRef.current?.({
          briefId: payload.requestBriefId,
          rev: payload.requestRev,
          siteKey: payload.requestSiteKey,
          action: payload.action as "approve" | "reject",
          ok: false,
          title: payload.requestTitle,
          stageName: payload.requestStageName,
        });
      }
      if (!matchesCurrent) {
        return;
      }
      if (response.result.state === "conflict") {
        // Reset idempotency key so resubmitting after refresh generates a fresh key; NEVER clear drafts!
        idempotencyRef.current = null;
        const code =
          "code" in response.result && typeof response.result.code === "string"
            ? response.result.code
            : "conflict";
        setConflictError({
          code,
          message: response.result.message,
        });
        return;
      }
      // Network/auth/validation failure: NEVER clear drafts and keep idempotencyKey for safe retry!
      setValidationError(response.result.message);
    },
    onError: (error: unknown, payload: DecideMutationPayload) => {
      const isTerminalPayload = payload.action === "approve" || payload.action === "reject";
      if (isTerminalPayload) {
        if (
          pendingTerminalRef.current?.briefId === payload.requestBriefId &&
          pendingTerminalRef.current?.rev === payload.requestRev
        ) {
          pendingTerminalRef.current = null;
          setTerminalSubmitting(null);
        }
        onTerminalCompleteRef.current?.({
          briefId: payload.requestBriefId,
          rev: payload.requestRev,
          siteKey: payload.requestSiteKey,
          action: payload.action as "approve" | "reject",
          ok: false,
          title: payload.requestTitle,
          stageName: payload.requestStageName,
        });
      }
      const matchesCurrent =
        latestBriefRef.current.id === payload.requestBriefId &&
        latestBriefRef.current.latestRev === payload.requestRev;
      if (!matchesCurrent) return;
      setValidationError(error instanceof Error ? error.message : "提交失败，请检查网络连接后重试。");
    },
  });

  const handleSubmitAction = useCallback(
    (
      action: FolioReviewBriefAction,
      options?: { discardUnstagedComposer?: boolean; expectedBriefId?: string; expectedRev?: number },
    ) => {
      if (isTerminalLockedForBrief(brief.id, brief.latestRev)) {
        return;
      }
      const liveSelectedRev = selectedRevRef.current;
      const liveLatestRev = latestBriefRef.current.latestRev;
      if (
        readOnly ||
        isHistorical ||
        needsHistoricalFetch ||
        liveSelectedRev !== liveLatestRev ||
        selectedRev !== brief.latestRev ||
        activeBrief.rev !== brief.latestRev
      ) {
        const displayRev = liveSelectedRev < liveLatestRev ? liveSelectedRev : activeBrief.rev;
        setPendingUnstagedConfirmAction(null);
        setValidationError(`历史修订 v${displayRev} 仅供只读查看，请切回最新修订 v${liveLatestRev} 后再操作。`);
        return;
      }
      if (
        (options?.expectedBriefId !== undefined && options.expectedBriefId !== brief.id) ||
        (options?.expectedRev !== undefined && options.expectedRev !== activeBrief.rev)
      ) {
        setPendingUnstagedConfirmAction(null);
        setValidationError("简报修订已切换，请重新核对后再提交。");
        return;
      }
      if ((action === "approve" || action === "reject") && brief.status !== "pending_review") {
        setPendingUnstagedConfirmAction(null);
        return;
      }
      setValidationError("");
      setMissingDecisionIds([]);
      setConflictError(null);
      setReceipt(null);
      if (effectiveSubmitBlock) {
        setValidationError(effectiveSubmitBlock);
        return;
      }
      const hasUnstagedComposer = Boolean(composerBody.trim() || composerQuote.trim());
      // Terminal actions (approve/reject) unmount the editor on success, so block and require
      // explicit staging or discard confirmation bound to the exact `(briefId, rev)`.
      if (
        (action === "approve" || action === "reject") &&
        hasUnstagedComposer &&
        !options?.discardUnstagedComposer
      ) {
        setPendingUnstagedConfirmAction({ action, briefId: brief.id, rev: activeBrief.rev });
        return;
      }
      const check = validateReviewDecisionSubmit({
        action,
        brief: activeBrief,
        draftAnnotations,
        draftChoices,
        note: generalNote,
      });
      if (!check.ok) {
        setValidationError(check.message);
        if (check.missingDecisionIds) setMissingDecisionIds(check.missingDecisionIds);
        return;
      }

      if (options?.discardUnstagedComposer) {
        setPendingUnstagedConfirmAction(null);
        setComposerSectionId(null);
        setEditingDraftId(null);
        setComposerQuote("");
        setComposerBody("");
        composerQuoteRef.current = "";
        composerBodyRef.current = "";
      } else {
        setPendingUnstagedConfirmAction(null);
      }

      const choices = activeBrief.revision.decisions
        .map((dec) => {
          const picked = draftChoices[dec.id];
          if (!picked?.optionId) return null;
          return {
            decisionId: dec.id,
            optionId: picked.optionId,
            ...(picked.note.trim() ? { note: picked.note.trim() } : {}),
          };
        })
        .filter((item): item is { decisionId: string; optionId: string; note?: string } => item !== null);

      const sentDraftAnnotationSnapshot: Record<string, string> = {};
      for (const draft of draftAnnotations) {
        sentDraftAnnotationSnapshot[draft.id] = annotationFingerprint(draft);
      }
      const sentChoices: Record<string, DraftDecisionSelection> = {};
      for (const [decId, sel] of Object.entries(draftChoices)) {
        sentChoices[decId] = { optionId: sel.optionId, note: sel.note };
      }

      const annotations = draftAnnotations.map((draft) => ({
        anchorType: draft.anchorType,
        sectionId: draft.sectionId,
        ...(draft.anchorType === "excerpt" && draft.quote.trim() ? { quote: draft.quote.trim() } : {}),
        body: draft.body.trim(),
      }));

      const expectedStageId =
        taskCurrentStageId !== undefined ? taskCurrentStageId || null : brief.taskStageId;
      const expectedRunId =
        taskCurrentRunId !== undefined ? taskCurrentRunId || null : brief.activeRunId;
      const targetStageForAction = action === "reject" ? selectedRejectTargetId : "";
      const sig = buildDecisionIdempotencySignature({
        taskId,
        briefId: brief.id,
        action,
        expectedStageId,
        expectedRunId,
        expectedRev: brief.latestRev,
        expectedStatus: brief.status,
        choices,
        annotations,
        note: generalNote,
        targetStageId: targetStageForAction,
      });
      if (!idempotencyRef.current || idempotencyRef.current.sig !== sig) {
        idempotencyRef.current = { sig, key: createReviewIdempotencyKey(`folio_${action}`) };
      }

      if (action === "approve" || action === "reject") {
        // Freeze ALL draft editing across both current mount and cross-pane `move()` remounts!
        const lock: ReviewTerminalLock = {
          briefId: brief.id,
          rev: brief.latestRev,
          action,
          startedAt: Date.now(),
        };
        pendingTerminalRef.current = lock;
        setTerminalSubmitting(lock);
        onTerminalLockChangeRef.current?.(lock);
      }

      decideMutation.mutate({
        action,
        requestBriefId: brief.id,
        requestRev: brief.latestRev,
        requestApprovalEffect: brief.approvalEffect,
        requestTitle: brief.revision.title || brief.title,
        requestStageName: brief.stageName ?? "",
        expectedStageId,
        expectedRunId,
        expectedStatus: brief.status,
        idempotencyKey: idempotencyRef.current.key,
        choices,
        annotations,
        sentDraftAnnotationSnapshot,
        sentChoices,
        note: generalNote,
        targetStageId: targetStageForAction,
        ...(explicitApiSiteKey ? { expectedApiUrl: explicitApiSiteKey } : {}),
        requestSiteKey: explicitApiSiteKey,
        hadUnstagedComposer: options?.discardUnstagedComposer ? false : hasUnstagedComposer,
        confirmAsk: action === "ask" ? onConfirmedAsk : undefined,
      });
    },
    [
      activeBrief,
      brief.id,
      brief.latestRev,
      brief.approvalEffect,
      brief.title,
      brief.revision.title,
      brief.stageName,
      brief.taskStageId,
      brief.activeRunId,
      brief.status,
      readOnly,
      isHistorical,
      needsHistoricalFetch,
      selectedRev,
      explicitApiSiteKey,
      taskId,
      taskCurrentStageId,
      taskCurrentRunId,
      selectedRejectTargetId,
      draftAnnotations,
      draftChoices,
      generalNote,
      composerBody,
      composerQuote,
      decideMutation,
      onConfirmedAsk,
      effectiveSubmitBlock,
    ],
  );

  const handleToggleAnnotationStatus = useCallback(
    async (ann: FolioReviewBriefAnnotation) => {
      if (!canToggleAnnotationStatus) return;
      setAnnotationActionError("");
      setBusyAnnotationId(ann.id);
      const nextStatus = ann.status === "open" ? "addressed" : "open";
      const requestSiteKey = explicitApiSiteKey;
      const tabAuthReporter = onAuthDeniedResultRef.current;
      try {
        const res = await updateAnnotationStatusRpc({
          taskId,
          briefId: brief.id,
          annotationId: ann.id,
          status: nextStatus,
          ...(requestSiteKey ? { expectedApiUrl: requestSiteKey } : {}),
        });
        if (res.result.state === "ok") {
          await invalidateFolioReviewQueries(queryClient, taskId);
        } else if (
          res.result.state === "unauthorized" ||
          res.result.state === "forbidden" ||
          res.result.state === "missing_token"
        ) {
          if (tabAuthReporter) {
            tabAuthReporter(res.result.message, requestSiteKey);
          } else if (onAuthDeniedRef.current) {
            onAuthDeniedRef.current(res.result.message);
          } else {
            setAnnotationActionError(res.result.message);
          }
        } else {
          setAnnotationActionError(res.result.message);
        }
      } catch (error) {
        setAnnotationActionError(error instanceof Error ? error.message : "更新批注状态失败。");
      } finally {
        setBusyAnnotationId(null);
      }
    },
    [canToggleAnnotationStatus, updateAnnotationStatusRpc, taskId, brief.id, explicitApiSiteKey, queryClient],
  );

  const openSectionComposer = useCallback(
    (sectionId: string, existingDraft?: DraftReviewAnnotation) => {
      if (isTerminalLockedForBrief(brief.id, brief.latestRev)) {
        return;
      }
      setOpenSections((prev) => ({ ...prev, [sectionId]: true }));
      setComposerSectionId(sectionId);
      if (existingDraft) {
        setEditingDraftId(existingDraft.id);
        setComposerAnchorType(existingDraft.anchorType);
        setComposerQuote(existingDraft.quote);
        setComposerBody(existingDraft.body);
      } else {
        setEditingDraftId(null);
        const webSelection = readWebSelectionText();
        if (webSelection) {
          setComposerAnchorType("excerpt");
          setComposerQuote(webSelection);
        } else {
          setComposerAnchorType("section");
          setComposerQuote("");
        }
        setComposerBody("");
      }
    },
    [],
  );

  const handleSaveDraftAnnotation = useCallback(
    (sectionId: string, sectionHeading: string) => {
      if (isTerminalLockedForBrief(brief.id, brief.latestRev)) {
        return;
      }
      const trimmedBody = composerBody.trim();
      if (!trimmedBody) {
        setValidationError("请先填写批注内容再暂存草稿。");
        return;
      }
      if (composerAnchorType === "excerpt" && !composerQuote.trim()) {
        setValidationError("摘录批注需要填写引用片段。");
        return;
      }
      setValidationError("");
      setDraftAnnotations((prev) => {
        if (editingDraftId && prev.some((item) => item.id === editingDraftId)) {
          return prev.map((item) =>
            item.id === editingDraftId
              ? {
                  ...item,
                  anchorType: composerAnchorType,
                  quote: composerAnchorType === "excerpt" ? composerQuote.trim() : "",
                  body: trimmedBody,
                }
              : item,
          );
        }
        return [
          ...prev,
          {
            id: `draft_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            anchorType: composerAnchorType,
            sectionId,
            sectionHeading,
            quote: composerAnchorType === "excerpt" ? composerQuote.trim() : "",
            body: trimmedBody,
          },
        ];
      });
      setComposerSectionId(null);
      setEditingDraftId(null);
      setComposerQuote("");
      setComposerBody("");
    },
    [brief.id, brief.latestRev, composerAnchorType, composerQuote, composerBody, editingDraftId],
  );

  const handleDeleteDraftAnnotation = useCallback((draftId: string) => {
    if (isTerminalLockedForBrief(brief.id, brief.latestRev)) {
      return;
    }
    setDraftAnnotations((prev) => prev.filter((item) => item.id !== draftId));
    if (editingDraftId === draftId) {
      setEditingDraftId(null);
      setComposerSectionId(null);
    }
  }, [brief.id, brief.latestRev, editingDraftId]);

  const annotationCounts = useMemo(
    () => countBriefAnnotations(activeBrief.annotations),
    [activeBrief.annotations],
  );
  const filteredAnnotations = useMemo(
    () => filterBriefAnnotations(activeBrief.annotations, annotationFilter),
    [activeBrief.annotations, annotationFilter],
  );
  const rejectStageTargets = useMemo(
    () => collectRejectStageTargets(stages, brief.taskStageId ?? ""),
    [stages, brief.taskStageId],
  );

  const statusBadge = briefStatusBadgeMeta(brief.status);
  const statusColor = badgeColor(theme, statusBadge.tone);
  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;
  const btnMinH = compact ? 44 : 32;
  const chipMinH = compact ? 44 : 26;

  const htmlDefaultOpen =
    defaultHtmlExpanded !== undefined
      ? defaultHtmlExpanded
      : !isHistorical && !readOnly && brief.status === "pending_review";

  const allSectionsExpanded =
    activeBrief.revision.sections.length > 0 &&
    activeBrief.revision.sections.every((sec) => Boolean(openSections[sec.id]));

  const toggleAllSections = useCallback(() => {
    const next: Record<string, boolean> = {};
    const target = !allSectionsExpanded;
    for (const sec of activeBrief.revision.sections) {
      next[sec.id] = target;
    }
    setOpenSections(next);
  }, [activeBrief.revision.sections, allSectionsExpanded]);

  const revisionsList = useMemo(() => {
    if (brief.revisions.length > 0) return brief.revisions;
    return [
      {
        rev: brief.latestRev,
        stageRunId: brief.activeRunId,
        approvalEffect: brief.approvalEffect,
        changeSummary: brief.revision.changeSummary,
        outcome: brief.revision.outcome,
        outcomeBy: brief.revision.outcomeBy,
        outcomeAt: brief.revision.outcomeAt,
        actorType: brief.revision.actorType,
        actorName: brief.revision.actorName,
        createdAt: brief.revision.createdAt,
      },
    ];
  }, [brief]);

  return (
    <View
      style={{
        borderRadius: 10,
        borderWidth: 1,
        borderColor: brief.status === "pending_review" ? theme.colors.statusWarning : theme.colors.border,
        borderLeftWidth: brief.status === "pending_review" ? 3 : 1,
        borderLeftColor: brief.status === "pending_review" ? theme.colors.statusWarning : theme.colors.border,
        backgroundColor: theme.colors.surface1,
        padding: compact ? 12 : 16,
        gap: compact ? 12 : 14,
      }}
    >
      {/* Header: title, status badge, stage/changeSummary, revision pills, annotation filter */}
      <View style={{ gap: 8 }}>
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, flex: 1, minWidth: 160 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: baseFont, fontWeight: "700" }}>
              结构化决策简报
            </Text>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 8,
                paddingVertical: 2,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: statusColor,
                backgroundColor: theme.colors.surface0,
              }}
            >
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: statusColor }} />
              <Text style={{ color: statusColor, fontSize: Math.max(10, smFont - 1), fontWeight: "600" }}>
                {statusBadge.label} · v{activeBrief.rev}
              </Text>
            </View>
            {brief.stageName ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }} numberOfLines={1}>
                {brief.stageName}
                {activeBrief.revision.changeSummary ? ` · 修订说明：${activeBrief.revision.changeSummary}` : ""}
              </Text>
            ) : null}
          </View>

          {surface === "timeline" && onOpenFolioScreen ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="在 Folio 审阅台打开"
              onPress={() => onOpenFolioScreen(taskId)}
              style={{ minHeight: compact ? 44 : 28, justifyContent: "center", paddingHorizontal: 6 }}
            >
              <Text style={{ color: theme.colors.accent, fontSize: smFont, fontWeight: "600" }}>
                在 Folio 审阅台打开 ↗
              </Text>
            </Pressable>
          ) : null}
        </View>

        {/* Revision switcher + annotation filter bar */}
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          {revisionsList.length > 1 ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                borderRadius: 7,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                padding: 2,
                gap: 2,
              }}
            >
              {revisionsList.map((revItem) => {
                const active = revItem.rev === selectedRev;
                const isLatest = revItem.rev === brief.latestRev;
                return (
                  <Pressable
                    key={revItem.rev}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => {
                      const nextRev = revItem.rev === brief.rev ? null : revItem.rev;
                      selectedRevRef.current = revItem.rev;
                      setViewedHistoricalRev(nextRev);
                      if (nextRev !== null) setPendingUnstagedConfirmAction(null);
                    }}
                    style={{
                      minHeight: compact ? 44 : chipMinH - 4,
                      paddingHorizontal: 10,
                      justifyContent: "center",
                      borderRadius: 5,
                      backgroundColor: active ? theme.colors.surface2 : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: smFont - 0.5,
                        fontWeight: active ? "600" : "500",
                      }}
                    >
                      v{revItem.rev}
                      {isLatest ? " 最新" : " 历史"}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {annotationCounts.total > 0 ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                borderRadius: 7,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                padding: 2,
                gap: 2,
              }}
            >
              {(
                [
                  { id: "open", label: `未闭环 ${annotationCounts.open}` },
                  { id: "all", label: `全部 ${annotationCounts.total}` },
                  { id: "addressed", label: `已解决 ${annotationCounts.addressed}` },
                ] as const
              ).map((tab) => {
                const active = annotationFilter === tab.id;
                return (
                  <Pressable
                    key={tab.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setAnnotationFilter(tab.id)}
                    style={{
                      minHeight: compact ? 44 : chipMinH - 4,
                      paddingHorizontal: 8,
                      justifyContent: "center",
                      borderRadius: 5,
                      backgroundColor: active ? theme.colors.surface2 : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: smFont - 0.5,
                        fontWeight: active ? "600" : "500",
                      }}
                    >
                      {tab.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
        </View>
      </View>

      {/* Historical loading / read-only snapshot banner */}
      {needsHistoricalFetch && historicalQuery.isPending ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8 }}>
          <ActivityIndicator size="small" color={theme.colors.accent} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
            正在加载历史修订 v{selectedRev}…
          </Text>
        </View>
      ) : null}

      {isHistorical ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
            <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
              正在查看历史修订快照 · v{activeBrief.rev}（只读）
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
              历史版本仅展示当时的附件快照、分节正文与已提交批注；HTML 内联预览默认收起以节省流量，拍板与新增草稿需切回最新修订 v{brief.latestRev}。
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              selectedRevRef.current = brief.latestRev;
              setViewedHistoricalRev(null);
            }}
            style={{
              minHeight: btnMinH,
              paddingHorizontal: 12,
              justifyContent: "center",
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.accent,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: smFont, fontWeight: "600" }}>
              切回最新 v{brief.latestRev}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* Core bottom-line callout */}
      {activeBrief.revision.bottomLine ? (
        <View
          style={{
            paddingHorizontal: 12,
            paddingVertical: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderLeftWidth: 3,
            borderLeftColor: theme.colors.accent,
            backgroundColor: theme.colors.surface0,
            gap: 4,
          }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: Math.max(10, smFont - 1), fontWeight: "700" }}>
            {surface === "timeline" ? "核心结论 · 同一 Folio 唯一事实源（状态双向实时同步）" : "核心结论"}
          </Text>
          <Text selectable style={{ color: theme.colors.foreground, fontSize: baseFont - 0.5, lineHeight: 20, fontWeight: "500" }}>
            {activeBrief.revision.bottomLine}
          </Text>
        </View>
      ) : null}

      {/* Visual attachments preview (HTML sandbox + image gallery A/B + file/deleted rows) */}
      <FolioVisualAttachments
        taskId={taskId}
        siteKey={effectiveCardSiteKey}
        attachmentIds={activeBrief.revision.attachmentIds}
        attachments={activeBrief.revision.attachments}
        defaultHtmlExpanded={htmlDefaultOpen}
        surface={surface}
        theme={theme}
        compact={compact}
        lightboxCompact={lightboxCompact}
        onOpenFolio={openFolioExternal}
      />

      {/* Collapsible Markdown sections + annotations + inline draft composer */}
      {activeBrief.revision.sections.length > 0 ? (
        <View style={{ gap: 8 }}>
          {surface === "timeline" && activeBrief.revision.sections.length > 1 ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, fontWeight: "600" }}>
                简报分节（{activeBrief.revision.sections.length}）
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={toggleAllSections}
                style={{ minHeight: compact ? 44 : 26, justifyContent: "center" }}
              >
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
                  {allSectionsExpanded ? "收起全部分节 ▴" : `展开全部 ${activeBrief.revision.sections.length} 节 ▾`}
                </Text>
              </Pressable>
            </View>
          ) : null}

          {activeBrief.revision.sections.map((section, idx) => {
            const isOpen = Boolean(openSections[section.id]);
            const secAnnotations = filteredAnnotations.filter((ann) => ann.sectionId === section.id);
            const secOpenCount = activeBrief.annotations.filter(
              (ann) => ann.sectionId === section.id && ann.status === "open",
            ).length;
            const secDrafts = draftAnnotations.filter((d) => d.sectionId === section.id);
            const isComposingHere = composerSectionId === section.id;

            return (
              <View
                key={section.id}
                style={{
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  overflow: "hidden",
                }}
              >
                {/* Section header row */}
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    paddingHorizontal: 10,
                    paddingVertical: compact ? 6 : 6,
                    backgroundColor: theme.colors.surface0,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded: isOpen }}
                    onPress={() =>
                      setOpenSections((prev) => ({ ...prev, [section.id]: !prev[section.id] }))
                    }
                    style={{
                      flex: 1,
                      minWidth: 0,
                      minHeight: compact ? 44 : 30,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                      {isOpen ? "▾" : "▸"}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={{ color: theme.colors.foreground, fontSize: smFont + 1, fontWeight: "600", flexShrink: 1 }}
                    >
                      {idx + 1}. {section.heading}
                    </Text>
                    {secOpenCount > 0 || secDrafts.length > 0 ? (
                      <Text style={{ color: theme.colors.statusWarning, fontSize: Math.max(10, smFont - 1) }}>
                        {[
                          secOpenCount > 0 ? `${secOpenCount} 未闭环` : "",
                          secDrafts.length > 0 ? `${secDrafts.length} 草稿` : "",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    ) : null}
                  </Pressable>

                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
                    {isPendingReview || canAskOnly ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`给分节 ${section.heading} 添加批注`}
                        disabled={isTerminalSubmitting}
                        onPress={() => openSectionComposer(section.id)}
                        style={{
                          minHeight: compact ? 44 : 26,
                          paddingHorizontal: compact ? 12 : 8,
                          justifyContent: "center",
                          borderRadius: 6,
                          borderWidth: 1,
                          borderColor: theme.colors.border,
                          backgroundColor: theme.colors.surface1,
                          opacity: isTerminalSubmitting ? 0.45 : 1,
                        }}
                      >
                        <Text style={{ color: theme.colors.accent, fontSize: smFont - 0.5, fontWeight: "600" }}>
                          + 批注
                        </Text>
                      </Pressable>
                    ) : null}
                    {!compact ? (
                      <Pressable
                        accessibilityRole="button"
                        onPress={() =>
                          setOpenSections((prev) => ({ ...prev, [section.id]: !prev[section.id] }))
                        }
                        style={{ minHeight: 26, paddingHorizontal: 4, justifyContent: "center" }}
                      >
                        <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
                          {isOpen ? "收起" : "展开"}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                </View>

                {/* Expanded section body + annotations + drafts */}
                {isOpen ? (
                  <View
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 10,
                      borderTopWidth: 1,
                      borderTopColor: theme.colors.border,
                      gap: 10,
                    }}
                  >
                    {section.summary ? (
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, fontStyle: "italic" }}>
                        {section.summary}
                      </Text>
                    ) : null}
                    <Markdown>{section.body}</Markdown>

                    {/* Existing annotations for this section */}
                    {secAnnotations.map((ann) => {
                      const isOpenAnn = ann.status === "open";
                      return (
                        <View
                          key={ann.id}
                          style={{
                            padding: 10,
                            borderRadius: 7,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                            borderLeftWidth: 3,
                            borderLeftColor: isOpenAnn ? theme.colors.statusWarning : theme.colors.statusSuccess,
                            backgroundColor: theme.colors.surface1,
                            gap: 5,
                          }}
                        >
                          <View
                            style={{
                              flexDirection: "row",
                              flexWrap: "wrap",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: 6,
                            }}
                          >
                            <Text
                              style={{
                                color: isOpenAnn ? theme.colors.statusWarning : theme.colors.statusSuccess,
                                fontSize: Math.max(10, smFont - 1),
                                fontWeight: "600",
                              }}
                            >
                              {ann.shortId} · v{ann.rev} {ann.anchorType === "excerpt" ? "摘录" : "分节"} ·{" "}
                              {isOpenAnn ? "未闭环" : "已解决"}
                            </Text>
                            {canToggleAnnotationStatus ? (
                              <Pressable
                                accessibilityRole="button"
                                disabled={busyAnnotationId === ann.id}
                                onPress={() => void handleToggleAnnotationStatus(ann)}
                                style={{
                                  minHeight: compact ? 44 : 24,
                                  paddingHorizontal: 8,
                                  justifyContent: "center",
                                  borderRadius: 5,
                                  borderWidth: 1,
                                  borderColor: theme.colors.border,
                                  backgroundColor: theme.colors.surface0,
                                  opacity: busyAnnotationId === ann.id ? 0.5 : 1,
                                }}
                              >
                                <Text
                                  style={{
                                    color: isOpenAnn ? theme.colors.statusSuccess : theme.colors.foregroundMuted,
                                    fontSize: Math.max(10, smFont - 1),
                                    fontWeight: "500",
                                  }}
                                >
                                  {isOpenAnn ? "标为已解决" : "重新打开"}
                                </Text>
                              </Pressable>
                            ) : null}
                          </View>
                          {ann.quote ? (
                            <Text
                              style={{
                                color: theme.colors.foregroundMuted,
                                fontSize: smFont - 0.5,
                                paddingLeft: 8,
                                borderLeftWidth: 2,
                                borderLeftColor: theme.colors.border,
                              }}
                            >
                              “{ann.quote}”
                            </Text>
                          ) : null}
                          <Text selectable style={{ color: theme.colors.foreground, fontSize: smFont + 0.5, lineHeight: 19 }}>
                            {ann.body}
                          </Text>
                        </View>
                      );
                    })}

                    {/* Local draft annotations for this section */}
                    {secDrafts.map((draft) => (
                      <View
                        key={draft.id}
                        style={{
                          padding: 10,
                          borderRadius: 7,
                          borderWidth: 1,
                          borderColor: theme.colors.accent,
                          borderLeftWidth: 3,
                          borderLeftColor: theme.colors.accent,
                          backgroundColor: theme.colors.surface1,
                          gap: 6,
                        }}
                      >
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 8,
                          }}
                        >
                          <Text style={{ color: theme.colors.accent, fontSize: Math.max(10, smFont - 1), fontWeight: "600" }}>
                            草稿 · {draft.anchorType === "excerpt" ? "摘录批注" : "分节批注"}（提交打回或追问时随表单一并发送）
                          </Text>
                          {!compact ? (
                            <View style={{ flexDirection: "row", gap: 8 }}>
                              <Pressable
                                accessibilityRole="button"
                                disabled={isTerminalSubmitting}
                                onPress={() => openSectionComposer(section.id, draft)}
                                style={{ minHeight: 24, justifyContent: "center", opacity: isTerminalSubmitting ? 0.45 : 1 }}
                              >
                                <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
                                  编辑
                                </Text>
                              </Pressable>
                              <Pressable
                                accessibilityRole="button"
                                disabled={isTerminalSubmitting}
                                onPress={() => handleDeleteDraftAnnotation(draft.id)}
                                style={{ minHeight: 24, justifyContent: "center", opacity: isTerminalSubmitting ? 0.45 : 1 }}
                              >
                                <Text style={{ color: theme.colors.statusDanger, fontSize: Math.max(10, smFont - 1) }}>
                                  删除
                                </Text>
                              </Pressable>
                            </View>
                          ) : null}
                        </View>
                        {draft.quote ? (
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
                            引用：“{draft.quote}”
                          </Text>
                        ) : null}
                        <Text style={{ color: theme.colors.foreground, fontSize: smFont + 0.5, lineHeight: 19 }}>
                          {draft.body}
                        </Text>
                        {compact ? (
                          <View style={{ flexDirection: "row", gap: 8, marginTop: 2 }}>
                            <Pressable
                              accessibilityRole="button"
                              disabled={isTerminalSubmitting}
                              onPress={() => openSectionComposer(section.id, draft)}
                              style={{
                                flex: 1,
                                minHeight: 44,
                                alignItems: "center",
                                justifyContent: "center",
                                borderRadius: 6,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface0,
                                opacity: isTerminalSubmitting ? 0.45 : 1,
                              }}
                            >
                              <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500" }}>
                                编辑草稿
                              </Text>
                            </Pressable>
                            <Pressable
                              accessibilityRole="button"
                              disabled={isTerminalSubmitting}
                              onPress={() => handleDeleteDraftAnnotation(draft.id)}
                              style={{
                                flex: 1,
                                minHeight: 44,
                                alignItems: "center",
                                justifyContent: "center",
                                borderRadius: 6,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface0,
                                opacity: isTerminalSubmitting ? 0.45 : 1,
                              }}
                            >
                              <Text style={{ color: theme.colors.statusDanger, fontSize: smFont, fontWeight: "500" }}>
                                删除
                              </Text>
                            </Pressable>
                          </View>
                        ) : null}
                      </View>
                    ))}

                    {/* Inline annotation draft composer */}
                    {isComposingHere ? (
                      <View
                        style={{
                          padding: 10,
                          borderRadius: 7,
                          borderWidth: 1,
                          borderColor: theme.colors.accent,
                          backgroundColor: theme.colors.surface1,
                          gap: 8,
                        }}
                      >
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                          <View
                            style={{
                              flexDirection: "row",
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface0,
                              padding: 2,
                              gap: 2,
                            }}
                          >
                            {(
                              [
                                { id: "section", label: "分节" },
                                { id: "excerpt", label: "摘录" },
                              ] as const
                            ).map((modeOpt) => {
                              const active = composerAnchorType === modeOpt.id;
                              return (
                                <Pressable
                                  key={modeOpt.id}
                                  accessibilityRole="button"
                                  disabled={isTerminalSubmitting}
                                  onPress={() => {
                                    if (isTerminalSubmitting) return;
                                    setComposerAnchorType(modeOpt.id);
                                  }}
                                  style={{
                                    minHeight: compact ? 44 : 24,
                                    paddingHorizontal: 10,
                                    justifyContent: "center",
                                    borderRadius: 4,
                                    backgroundColor: active ? theme.colors.surface2 : "transparent",
                                    opacity: isTerminalSubmitting ? 0.45 : 1,
                                  }}
                                >
                                  <Text
                                    style={{
                                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                                      fontSize: smFont - 0.5,
                                      fontWeight: active ? "600" : "500",
                                    }}
                                  >
                                    {modeOpt.label}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </View>

                          {Platform.OS === "web" && composerAnchorType === "excerpt" ? (
                            <Pressable
                              accessibilityRole="button"
                              disabled={isTerminalSubmitting}
                              onPress={() => {
                                if (isTerminalSubmitting) return;
                                const text = readWebSelectionText();
                                if (text) setComposerQuote(text);
                              }}
                              style={{
                                minHeight: compact ? 44 : 24,
                                paddingHorizontal: 8,
                                justifyContent: "center",
                                borderRadius: 5,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface0,
                                opacity: isTerminalSubmitting ? 0.45 : 1,
                              }}
                            >
                              <Text style={{ color: theme.colors.accent, fontSize: Math.max(10, smFont - 1) }}>
                                读取当前选区
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>

                        {composerAnchorType === "excerpt" ? (
                          <TextInput
                            value={composerQuote}
                            editable={!isTerminalSubmitting}
                            onChangeText={(text) => {
                              if (isTerminalSubmitting) return;
                              setComposerQuote(text);
                              notifyDraftNow({ composerQuote: text });
                            }}
                            placeholder="粘贴或读取要引用的原文摘录片段…"
                            placeholderTextColor={theme.colors.foregroundMuted}
                            style={{
                              color: theme.colors.foreground,
                              fontSize: smFont,
                              paddingHorizontal: 10,
                              paddingVertical: 8,
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface0,
                            }}
                          />
                        ) : null}

                        <TextInput
                          value={composerBody}
                          editable={!isTerminalSubmitting}
                          onChangeText={(text) => {
                            if (isTerminalSubmitting) return;
                            setComposerBody(text);
                            notifyDraftNow({ composerBody: text });
                          }}
                          placeholder="输入批注草稿（提交打回或追问时随表单原子发送）…"
                          placeholderTextColor={theme.colors.foregroundMuted}
                          multiline
                          style={{
                            color: theme.colors.foreground,
                            fontSize: smFont + 0.5,
                            minHeight: 56,
                            paddingHorizontal: 10,
                            paddingVertical: 8,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface0,
                            textAlignVertical: "top",
                          }}
                        />

                        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                          <Pressable
                            accessibilityRole="button"
                            disabled={isTerminalSubmitting}
                            onPress={() => {
                              if (isTerminalSubmitting) return;
                              setComposerSectionId(null);
                              setEditingDraftId(null);
                              setComposerQuote("");
                              setComposerBody("");
                              notifyDraftNow({ composerBody: "", composerQuote: "" });
                            }}
                            style={{
                              minHeight: btnMinH,
                              paddingHorizontal: 12,
                              justifyContent: "center",
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: theme.colors.border,
                              backgroundColor: theme.colors.surface0,
                              opacity: isTerminalSubmitting ? 0.45 : 1,
                            }}
                          >
                            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>取消</Text>
                          </Pressable>
                          <Pressable
                            accessibilityRole="button"
                            disabled={isTerminalSubmitting}
                            onPress={() => handleSaveDraftAnnotation(section.id, section.heading)}
                            style={{
                              minHeight: btnMinH,
                              paddingHorizontal: 12,
                              justifyContent: "center",
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: theme.colors.accent,
                              backgroundColor: theme.colors.surface2,
                              opacity: isTerminalSubmitting ? 0.45 : 1,
                            }}
                          >
                            <Text style={{ color: theme.colors.accent, fontSize: smFont, fontWeight: "600" }}>
                              {editingDraftId ? "保存修改" : "暂存草稿"}
                            </Text>
                          </Pressable>
                        </View>
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      {/* Unanchored annotations (annotations whose sectionId is null or no longer in current sections) */}
      {(() => {
        const knownSectionIds = new Set(activeBrief.revision.sections.map((s) => s.id));
        const unanchored = filteredAnnotations.filter(
          (ann) => !ann.sectionId || !knownSectionIds.has(ann.sectionId),
        );
        if (unanchored.length === 0) return null;
        return (
          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, fontWeight: "600" }}>
              其他批注（{unanchored.length}）
            </Text>
            {unanchored.map((ann) => {
              const isOpenAnn = ann.status === "open";
              return (
                <View
                  key={ann.id}
                  style={{
                    padding: 10,
                    borderRadius: 7,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    borderLeftWidth: 3,
                    borderLeftColor: isOpenAnn ? theme.colors.statusWarning : theme.colors.statusSuccess,
                    backgroundColor: theme.colors.surface0,
                    gap: 4,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
                      {ann.shortId} · v{ann.rev} {ann.sectionHeading ? `· ${ann.sectionHeading}` : ""} ·{" "}
                      {isOpenAnn ? "未闭环" : "已解决"}
                    </Text>
                    {canToggleAnnotationStatus ? (
                      <Pressable
                        accessibilityRole="button"
                        disabled={busyAnnotationId === ann.id}
                        onPress={() => void handleToggleAnnotationStatus(ann)}
                        style={{ minHeight: compact ? 44 : 24, justifyContent: "center", paddingHorizontal: 6 }}
                      >
                        <Text style={{ color: theme.colors.accent, fontSize: Math.max(10, smFont - 1) }}>
                          {isOpenAnn ? "标为已解决" : "重新打开"}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                  {ann.quote ? (
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
                      “{ann.quote}”
                    </Text>
                  ) : null}
                  <Text style={{ color: theme.colors.foreground, fontSize: smFont + 0.5 }}>{ann.body}</Text>
                </View>
              );
            })}
          </View>
        );
      })()}

      {annotationActionError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: smFont }}>{annotationActionError}</Text>
      ) : null}

      {/* Decisions radio cards */}
      {activeBrief.revision.decisions.length > 0 ? (
        <View style={{ gap: 10 }}>
          {activeBrief.revision.decisions.map((decision, decIndex) => {
            const savedChoice = activeBrief.revision.choices.find((c) => c.decisionId === decision.id);
            const selectedOptionId = isPendingReview
              ? draftChoices[decision.id]?.optionId ?? ""
              : savedChoice?.optionId ?? "";
            const noteValue = isPendingReview
              ? draftChoices[decision.id]?.note ?? ""
              : savedChoice?.note ?? "";
            const isMissing = missingDecisionIds.includes(decision.id);

            return (
              <View
                key={decision.id}
                style={{
                  gap: 8,
                  padding: 10,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: isMissing ? theme.colors.statusDanger : theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: smFont + 1, fontWeight: "700", flex: 1 }}>
                    需要你拍板 · D{decIndex + 1}：{decision.prompt}
                  </Text>
                  <Text
                    style={{
                      color: selectedOptionId ? theme.colors.statusSuccess : isMissing ? theme.colors.statusDanger : theme.colors.foregroundMuted,
                      fontSize: Math.max(10, smFont - 1),
                      fontWeight: "600",
                    }}
                  >
                    {selectedOptionId ? "已选" : "待选"}
                  </Text>
                </View>

                {decision.context ? (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, lineHeight: 18 }}>
                    {decision.context}
                  </Text>
                ) : null}

                <View style={{ gap: 8 }}>
                  {decision.options.map((option) => {
                    const isPicked = selectedOptionId === option.id;
                    return (
                      <View
                        key={option.id}
                        style={{
                          borderRadius: 7,
                          borderWidth: 1,
                          borderColor: isPicked ? theme.colors.accent : theme.colors.border,
                          backgroundColor: isPicked ? theme.colors.surface1 : theme.colors.surface0,
                          overflow: "hidden",
                        }}
                      >
                        <Pressable
                          accessibilityRole="radio"
                          accessibilityState={{ selected: isPicked, disabled: !isPendingReview || isTerminalSubmitting }}
                          disabled={!isPendingReview || isTerminalSubmitting}
                          onPress={() => {
                            if (isTerminalSubmitting) return;
                            setMissingDecisionIds((prev) => prev.filter((id) => id !== decision.id));
                            setDraftChoices((prev) => ({
                              ...prev,
                              [decision.id]: {
                                optionId: option.id,
                                note: prev[decision.id]?.note ?? "",
                              },
                            }));
                          }}
                          style={{
                            padding: 10,
                            minHeight: compact ? 48 : 38,
                            gap: 5,
                          }}
                        >
                          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
                              <View
                                style={{
                                  width: 16,
                                  height: 16,
                                  borderRadius: 8,
                                  borderWidth: 2,
                                  borderColor: isPicked ? theme.colors.accent : theme.colors.foregroundMuted,
                                  alignItems: "center",
                                  justifyContent: "center",
                                }}
                              >
                                {isPicked ? (
                                  <View
                                    style={{
                                      width: 8,
                                      height: 8,
                                      borderRadius: 4,
                                      backgroundColor: theme.colors.accent,
                                    }}
                                  />
                                ) : null}
                              </View>
                              <Text
                                style={{
                                  color: theme.colors.foreground,
                                  fontSize: smFont + 1,
                                  fontWeight: isPicked ? "700" : "600",
                                  flex: 1,
                                }}
                              >
                                {option.label}
                              </Text>
                            </View>
                            {option.recommended ? (
                              <View
                                style={{
                                  paddingHorizontal: 6,
                                  paddingVertical: 2,
                                  borderRadius: 4,
                                  backgroundColor: theme.colors.surface2,
                                }}
                              >
                                <Text style={{ color: theme.colors.accent, fontSize: Math.max(10, smFont - 1), fontWeight: "700" }}>
                                  推荐
                                </Text>
                              </View>
                            ) : null}
                          </View>

                          {option.description ? (
                            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, paddingLeft: 24, lineHeight: 18 }}>
                              {option.description}
                            </Text>
                          ) : null}

                          {option.pros.map((pro, pIdx) => (
                            <Text
                              key={`pro-${pIdx}`}
                              style={{ color: theme.colors.statusSuccess, fontSize: smFont - 0.5, paddingLeft: 24 }}
                            >
                              + {pro}
                            </Text>
                          ))}
                          {option.cons.map((con, cIdx) => (
                            <Text
                              key={`con-${cIdx}`}
                              style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5, paddingLeft: 24 }}
                            >
                              - {con}
                            </Text>
                          ))}
                        </Pressable>

                        {isPicked && isPendingReview ? (
                          <View style={{ paddingHorizontal: 10, paddingBottom: 10 }}>
                            <TextInput
                              value={noteValue}
                              editable={!isTerminalSubmitting}
                              onChangeText={(text) => {
                                if (isTerminalSubmitting) return;
                                setDraftChoices((prev) => ({
                                  ...prev,
                                  [decision.id]: { optionId: option.id, note: text },
                                }));
                              }}
                              placeholder="备注（可选）：补充实施约束或关注点…"
                              placeholderTextColor={theme.colors.foregroundMuted}
                              style={{
                                color: theme.colors.foreground,
                                fontSize: smFont,
                                paddingHorizontal: 10,
                                paddingVertical: compact ? 10 : 6,
                                borderRadius: 6,
                                borderWidth: 1,
                                borderColor: theme.colors.border,
                                backgroundColor: theme.colors.surface0,
                              }}
                            />
                          </View>
                        ) : isPicked && noteValue ? (
                          <View style={{ paddingHorizontal: 10, paddingBottom: 10 }}>
                            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
                              拍板备注：{noteValue}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              </View>
            );
          })}
        </View>
      ) : null}

      {/* 409 Conflict banner — NEVER clears drafts */}
      {conflictError ? (
        <View
          style={{
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
            backgroundColor: theme.colors.surface0,
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <Text style={{ color: theme.colors.statusDanger, fontSize: smFont, fontWeight: "700", flex: 1 }}>
              提交未生效：简报版本已更新或阶段状态已变化（409）
            </Text>
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5, lineHeight: 18 }}>
            {conflictError.message} 已完整保留你的本地批注草稿与拍板选择（绝不清空），请刷新到最新修订核对差异后再提交。
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                setConflictError(null);
                void invalidateFolioReviewQueries(queryClient, taskId);
              }}
              style={{
                minHeight: btnMinH,
                paddingHorizontal: 12,
                justifyContent: "center",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.statusDanger,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                刷新到最新修订
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={openFolioExternal}
              style={{
                minHeight: btnMinH,
                paddingHorizontal: 10,
                justifyContent: "center",
              }}
            >
              <Text style={{ color: theme.colors.accent, fontSize: smFont, fontWeight: "500" }}>
                在 Folio 打开核对 ↗
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Validation / network error banner */}
      {validationError ? (
        <View
          style={{
            padding: 10,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: smFont }}>
            {validationError}
          </Text>
        </View>
      ) : null}

      {/* Honest Chinese decision receipt banner (avoid duplicate when parent lifts banner outside modal) */}
      {receipt && (!onReceipt || surface === "modal") ? (
        <FolioDecisionReceiptBanner
          receipt={receipt}
          theme={theme}
          compact={compact}
          onDismiss={() => setReceipt(null)}
        />
      ) : null}

      {/* Visible unanchored / detached draft annotations (never hidden when a section is deleted) */}
      {(() => {
        const knownSectionIds = new Set(activeBrief.revision.sections.map((s) => s.id));
        const unanchoredDrafts = draftAnnotations.filter(
          (draft) => !draft.sectionId || !knownSectionIds.has(draft.sectionId),
        );
        const hasOrphanedComposer = Boolean(
          composerSectionId &&
            !knownSectionIds.has(composerSectionId) &&
            (composerBody.trim() || composerQuote.trim()),
        );
        if (unanchoredDrafts.length === 0 && !hasOrphanedComposer) return null;
        return (
          <View style={{ gap: 6 }}>
            <Text style={{ color: theme.colors.accent, fontSize: smFont, fontWeight: "600" }}>
              其他草稿（{unanchoredDrafts.length + (hasOrphanedComposer ? 1 : 0)}）
            </Text>
            {hasOrphanedComposer ? (
              <View
                style={{
                  padding: 10,
                  borderRadius: 7,
                  borderWidth: 1,
                  borderColor: theme.colors.statusWarning,
                  borderLeftWidth: 3,
                  borderLeftColor: theme.colors.statusWarning,
                  backgroundColor: theme.colors.surface1,
                  gap: 6,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Text style={{ color: theme.colors.statusWarning, fontSize: Math.max(10, smFont - 1), fontWeight: "600" }}>
                    编辑中草稿（原分节已不存在）
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    disabled={isTerminalSubmitting}
                    onPress={() => {
                      if (isTerminalSubmitting) return;
                      setComposerSectionId(null);
                      setEditingDraftId(null);
                      setComposerQuote("");
                      setComposerBody("");
                      notifyDraftNow({ composerBody: "", composerQuote: "" });
                    }}
                    style={{ minHeight: compact ? 44 : 24, justifyContent: "center", paddingHorizontal: 6, opacity: isTerminalSubmitting ? 0.45 : 1 }}
                  >
                    <Text style={{ color: theme.colors.statusDanger, fontSize: Math.max(10, smFont - 1) }}>
                      丢弃
                    </Text>
                  </Pressable>
                </View>
                {composerQuote.trim() ? (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
                    引用：“{composerQuote.trim()}”
                  </Text>
                ) : null}
                <Text style={{ color: theme.colors.foreground, fontSize: smFont + 0.5, lineHeight: 19 }}>
                  {composerBody}
                </Text>
              </View>
            ) : null}
            {unanchoredDrafts.map((draft) => (
              <View
                key={draft.id}
                style={{
                  padding: 10,
                  borderRadius: 7,
                  borderWidth: 1,
                  borderColor: theme.colors.accent,
                  borderLeftWidth: 3,
                  borderLeftColor: theme.colors.accent,
                  backgroundColor: theme.colors.surface1,
                  gap: 5,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Text style={{ color: theme.colors.accent, fontSize: Math.max(10, smFont - 1), fontWeight: "600" }}>
                    草稿 · {draft.sectionHeading || "通用批注"}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    disabled={isTerminalSubmitting}
                    onPress={() => handleDeleteDraftAnnotation(draft.id)}
                    style={{ minHeight: compact ? 44 : 24, justifyContent: "center", paddingHorizontal: 6, opacity: isTerminalSubmitting ? 0.45 : 1 }}
                  >
                    <Text style={{ color: theme.colors.statusDanger, fontSize: Math.max(10, smFont - 1) }}>
                      删除
                    </Text>
                  </Pressable>
                </View>
                {draft.quote ? (
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
                    引用：“{draft.quote}”
                  </Text>
                ) : null}
                <Text style={{ color: theme.colors.foreground, fontSize: smFont + 0.5, lineHeight: 19 }}>
                  {draft.body}
                </Text>
              </View>
            ))}
          </View>
        );
      })()}

      {/* Cross-revision draft guard — blocks silent submission of old choices & handles deleted-section anchors */}
      {hasCrossRevMismatch ? (
        <View
          style={{
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            borderLeftWidth: 3,
            borderLeftColor: theme.colors.statusWarning,
            backgroundColor: theme.colors.surface0,
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: smFont, fontWeight: "700" }}>
            简报已从 v{draftBaseRev} 更新至 v{brief.latestRev}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5, lineHeight: 18 }}>
            已保留你在 v{draftBaseRev} 的本地草稿与选项供对照；新版可能已调整选项含义或分节结构，核对确认前不能直接提交。
          </Text>
          {orphanedDraftAnnotations.length > 0 ? (
            <View
              style={{
                padding: 8,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                gap: 4,
              }}
            >
              <Text style={{ color: theme.colors.statusWarning, fontSize: Math.max(10, smFont - 1), fontWeight: "600" }}>
                {orphanedDraftAnnotations.length} 条草稿关联的分节在 v{brief.latestRev} 中已删除：
              </Text>
              {orphanedDraftAnnotations.map((ann) => (
                <Text
                  key={ann.id}
                  numberOfLines={2}
                  style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}
                >
                  · {ann.sectionHeading || ann.sectionId}：{ann.body}
                </Text>
              ))}
            </View>
          ) : null}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {orphanedDraftAnnotations.length > 0 ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`移除失效分节草稿并应用到 v${brief.latestRev}`}
                  disabled={isTerminalSubmitting}
                  onPress={() => {
                    if (isTerminalSubmitting) return;
                    setDraftAnnotations(draftPartition.valid);
                    setDraftChoices((prev) => pruneChoicesForDecisions(prev, brief.revision.decisions));
                    setDraftBaseRev(brief.latestRev);
                    setValidationError("");
                    setMissingDecisionIds([]);
                    idempotencyRef.current = null;
                  }}
                  style={{
                    minHeight: btnMinH,
                    paddingHorizontal: 12,
                    justifyContent: "center",
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.accent,
                    backgroundColor: theme.colors.surface1,
                    opacity: isTerminalSubmitting ? 0.45 : 1,
                  }}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: smFont, fontWeight: "600" }}>
                    移除失效草稿并应用到 v{brief.latestRev}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`转为通用批注并应用到 v${brief.latestRev}`}
                  disabled={isTerminalSubmitting}
                  onPress={() => {
                    if (isTerminalSubmitting) return;
                    setDraftAnnotations((prev) =>
                      detachOrphanedAnnotations(prev, brief.revision.sections),
                    );
                    setDraftChoices((prev) => pruneChoicesForDecisions(prev, brief.revision.decisions));
                    setDraftBaseRev(brief.latestRev);
                    setValidationError("");
                    setMissingDecisionIds([]);
                    idempotencyRef.current = null;
                  }}
                  style={{
                    minHeight: btnMinH,
                    paddingHorizontal: 12,
                    justifyContent: "center",
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    opacity: isTerminalSubmitting ? 0.45 : 1,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500" }}>
                    转为通用批注并应用
                  </Text>
                </Pressable>
              </>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`我已核对并应用到 v${brief.latestRev}`}
                disabled={isTerminalSubmitting}
                onPress={() => {
                  if (isTerminalSubmitting) return;
                  setDraftChoices((prev) => pruneChoicesForDecisions(prev, brief.revision.decisions));
                  setDraftBaseRev(brief.latestRev);
                  setValidationError("");
                  setMissingDecisionIds([]);
                  idempotencyRef.current = null;
                }}
                style={{
                  minHeight: btnMinH,
                  paddingHorizontal: 12,
                  justifyContent: "center",
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.accent,
                  backgroundColor: theme.colors.surface1,
                  opacity: isTerminalSubmitting ? 0.45 : 1,
                }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: smFont, fontWeight: "600" }}>
                  我已核对，应用到 v{brief.latestRev}
                </Text>
              </Pressable>
            )}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="清空旧草稿并重选"
              disabled={isTerminalSubmitting}
              onPress={() => {
                if (isTerminalSubmitting) return;
                setDraftAnnotations([]);
                setDraftChoices({});
                setGeneralNote("");
                setComposerSectionId(null);
                setEditingDraftId(null);
                setComposerQuote("");
                setComposerBody("");
                setDraftBaseRev(brief.latestRev);
                setValidationError("");
                setMissingDecisionIds([]);
                idempotencyRef.current = null;
                onDraftChangeRef.current?.(null);
                onDraftSnapshotChangeRef.current?.(null);
              }}
              style={{
                minHeight: btnMinH,
                paddingHorizontal: 12,
                justifyContent: "center",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                opacity: isTerminalSubmitting ? 0.45 : 1,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500" }}>
                清空旧草稿并重选
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Terminal action guard when unstaged section composer text would otherwise be lost */}
      {activeUnstagedConfirm ? (
        <View
          style={{
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            borderLeftWidth: 3,
            borderLeftColor: theme.colors.statusWarning,
            backgroundColor: theme.colors.surface0,
            gap: 8,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: smFont, fontWeight: "700" }}>
            分节内还有未暂存的批注
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5, lineHeight: 18 }}>
            {activeUnstagedConfirm.action === "approve" ? "通过" : "退回"}将结束当前简报审阅，未暂存的批注不会随本次提交发送。请先暂存或确认舍弃后再继续。
          </Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="前往暂存未提交批注"
              disabled={isTerminalSubmitting}
              onPress={() => {
                if (isTerminalSubmitting) return;
                if (composerSectionId) {
                  setOpenSections((prev) => ({ ...prev, [composerSectionId]: true }));
                }
                setPendingUnstagedConfirmAction(null);
              }}
              style={{
                minHeight: btnMinH,
                paddingHorizontal: 12,
                justifyContent: "center",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.accent,
                backgroundColor: theme.colors.surface1,
                opacity: isTerminalSubmitting ? 0.45 : 1,
              }}
            >
              <Text style={{ color: theme.colors.accent, fontSize: smFont, fontWeight: "600" }}>
                前往暂存
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`舍弃未暂存批注并${activeUnstagedConfirm.action === "approve" ? "通过" : "退回"}`}
              disabled={isTerminalSubmitting}
              onPress={() =>
                handleSubmitAction(activeUnstagedConfirm.action, {
                  discardUnstagedComposer: true,
                  expectedBriefId: activeUnstagedConfirm.briefId,
                  expectedRev: activeUnstagedConfirm.rev,
                })
              }
              style={{
                minHeight: btnMinH,
                paddingHorizontal: 12,
                justifyContent: "center",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.statusWarning,
                backgroundColor: theme.colors.surface1,
                opacity: isTerminalSubmitting ? 0.45 : 1,
              }}
            >
              <Text style={{ color: theme.colors.statusWarning, fontSize: smFont, fontWeight: "600" }}>
                舍弃未暂存批注并{activeUnstagedConfirm.action === "approve" ? "通过" : "退回"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="取消提交"
              disabled={isTerminalSubmitting}
              onPress={() => {
                if (isTerminalSubmitting) return;
                setPendingUnstagedConfirmAction(null);
              }}
              style={{
                minHeight: btnMinH,
                paddingHorizontal: 10,
                justifyContent: "center",
                opacity: isTerminalSubmitting ? 0.45 : 1,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>取消</Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Unified 3-action decision bar (or Ask-only bar for approved/informational briefs) */}
      {isPendingReview || canAskOnly ? (
        <View style={{ gap: 8, paddingTop: 4, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
          {isTerminalSubmitting ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
              正在提交处理，暂不可编辑…
            </Text>
          ) : null}
          <TextInput
            value={generalNote}
            editable={!isTerminalSubmitting}
            onChangeText={(text) => {
              if (isTerminalSubmitting) return;
              setGeneralNote(text);
              notifyDraftNow({ note: text });
            }}
            placeholder={
              isPendingReview
                ? "补充说明 / 打回修改意见或追问（可选；无分节草稿时用于打回或追问）…"
                : "针对本简报发起追问（不改变当前阶段状态）…"
            }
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

          {/* Optional target stage selector for reject */}
          {isPendingReview && showTargetPicker && rejectStageTargets.length > 1 ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
                打回目标：
              </Text>
              {rejectStageTargets.map((target) => {
                const active = (selectedRejectTargetId || rejectStageTargets[0]?.id) === target.id;
                return (
                  <Pressable
                    key={target.id}
                    accessibilityRole="button"
                    disabled={isTerminalSubmitting}
                    onPress={() => {
                      if (isTerminalSubmitting) return;
                      setSelectedRejectTargetId(target.id);
                    }}
                    style={{
                      minHeight: compact ? 44 : 26,
                      paddingHorizontal: 8,
                      justifyContent: "center",
                      borderRadius: 5,
                      borderWidth: 1,
                      borderColor: active ? theme.colors.accent : theme.colors.border,
                      backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                      opacity: isTerminalSubmitting ? 0.45 : 1,
                    }}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: Math.max(10, smFont - 1),
                      }}
                    >
                      {target.name}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          <View
            style={{
              flexDirection: compact ? "column" : "row",
              flexWrap: "wrap",
              alignItems: compact ? "stretch" : "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <View
              style={{
                flexDirection: compact ? "column" : "row",
                flexWrap: "wrap",
                alignItems: compact ? "stretch" : "center",
                gap: 8,
              }}
            >
              {isPendingReview ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={approveButtonLabel(brief.approvalEffect)}
                  disabled={decideMutation.isPending || isTerminalSubmitting || isSubmitBlocked}
                  onPress={() => handleSubmitAction("approve")}
                  style={({ pressed }) => ({
                    minHeight: compact ? 44 : 34,
                    paddingHorizontal: 14,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: 7,
                    backgroundColor: theme.colors.accent,
                    opacity: decideMutation.isPending || isTerminalSubmitting || isSubmitBlocked ? 0.45 : pressed ? 0.88 : 1,
                  })}
                >
                  <Text
                    style={{
                      color: theme.colors.accentForeground,
                      fontSize: smFont + 0.5,
                      fontWeight: "700",
                    }}
                  >
                    {decideMutation.isPending || isTerminalSubmitting ? "提交中…" : approveButtonLabel(brief.approvalEffect)}
                  </Text>
                </Pressable>
              ) : null}

              <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
                {isPendingReview ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="带批注打回修订"
                    disabled={decideMutation.isPending || isTerminalSubmitting || isSubmitBlocked}
                    onPress={() => handleSubmitAction("reject")}
                    style={({ pressed }) => ({
                      flex: compact ? 1 : undefined,
                      minHeight: compact ? 44 : 34,
                      paddingHorizontal: 12,
                      alignItems: "center",
                      justifyContent: "center",
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface0,
                      opacity: decideMutation.isPending || isTerminalSubmitting || isSubmitBlocked ? 0.45 : 1,
                    })}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: smFont + 0.5, fontWeight: "600" }}>
                      带批注打回修订{draftAnnotations.length > 0 ? `（${draftAnnotations.length} 条草稿）` : ""}
                    </Text>
                  </Pressable>
                ) : null}

                {isPendingReview && rejectStageTargets.length > 1 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="选择打回目标阶段"
                    disabled={isTerminalSubmitting}
                    onPress={() => setShowTargetPicker((v) => !v)}
                    style={{
                      minHeight: compact ? 44 : 34,
                      paddingHorizontal: 8,
                      alignItems: "center",
                      justifyContent: "center",
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: showTargetPicker ? theme.colors.accent : theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                      opacity: isTerminalSubmitting ? 0.45 : 1,
                    }}
                  >
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
                      目标阶段 ▾
                    </Text>
                  </Pressable>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="仅追问"
                  disabled={decideMutation.isPending || isTerminalSubmitting || isSubmitBlocked}
                  onPress={() => handleSubmitAction("ask")}
                  style={({ pressed }) => ({
                    flex: compact ? 1 : undefined,
                    minHeight: compact ? 44 : 34,
                    paddingHorizontal: 12,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: 7,
                    borderWidth: compact ? 1 : 0,
                    borderColor: theme.colors.border,
                    backgroundColor: pressed ? theme.colors.surface2 : compact ? theme.colors.surface0 : "transparent",
                    opacity: decideMutation.isPending || isTerminalSubmitting || isSubmitBlocked ? 0.45 : 1,
                  })}
                >
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont + 0.5, fontWeight: "500" }}>
                    仅追问
                  </Text>
                </Pressable>
              </View>
            </View>

            {isPendingReview && !compact ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
                {draftSummary.hasDraft
                  ? `含 ${draftSummary.annotationsCount > 0 ? `${draftSummary.annotationsCount} 条未提交草稿` : "未提交选择"} · 切离前弹窗确认 · ${approveEffectHint(brief.approvalEffect)}`
                  : approveEffectHint(brief.approvalEffect)}
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
}
