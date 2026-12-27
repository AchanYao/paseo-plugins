import type { PluginTabPlacement, PluginWorkspaceLayoutState } from "@getpaseo/plugin/client";
import type { FolioReviewBriefAction } from "../shared/review-brief.js";
import type { FolioErrorCode } from "../shared/task-detail.js";
import { normalizeFolioUrl } from "../shared/url.js";
import type {
  DraftDecisionSelection,
  DraftReviewAnnotation,
  ReviewDecisionReceipt,
} from "./review-brief-logic.js";

export type ReviewPanelOpenFailureReason =
  | "missing_workspace"
  | "not_in_workspace"
  | "open_failed";

export interface ReviewPanelOpenOptions {
  sourceAgentId?: string;
  compact?: boolean;
}

export type ReviewPanelOpenResult =
  | { ok: true }
  | { ok: false; reason: ReviewPanelOpenFailureReason; message: string };

export interface ReviewPanelLayoutMetrics {
  isNarrow: boolean;
  padding: number;
  headerWrap: boolean;
}

export interface ReviewPanelSeenBrief {
  id: string;
  title: string;
  rev: number;
  stageName: string;
}

export interface ReviewPanelReceiptRecord {
  briefId: string;
  rev: number;
  action: FolioReviewBriefAction;
  stageName: string;
  briefTitle: string;
  receipt: ReviewDecisionReceipt;
}

export interface ReviewPanelLocalResolution {
  briefId: string;
  rev: number;
  action: "approve" | "reject";
  stageName: string;
  briefTitle: string;
}

export interface ReviewBriefDraftSnapshot {
  briefId: string;
  baseRev: number;
  draftAnnotations: DraftReviewAnnotation[];
  draftChoices: Record<string, DraftDecisionSelection>;
  generalNote: string;
  composerSectionId: string | null;
  editingDraftId: string | null;
  composerAnchorType: "section" | "excerpt";
  composerQuote: string;
  composerBody: string;
}

export interface QuarantinedReviewDraft {
  siteKey: string;
  snapshot: ReviewBriefDraftSnapshot;
}

export interface ReviewAuthDeniedRecord {
  siteKey: string;
  message: string;
  deniedAtDetail: unknown;
  deniedAtDataUpdatedAt: number;
  generation: number;
}

export interface ReviewTerminalLock {
  briefId: string;
  rev: number;
  action: "approve" | "reject";
  startedAt: number;
}

export interface ReviewPanelSessionResolution {
  siteKey: string;
  receiptRecord: ReviewPanelReceiptRecord | null;
  localResolution: ReviewPanelLocalResolution | null;
}

export interface ReviewPanelLiveMeta {
  briefId: string | null;
  latestRev: number | null;
  lastSeenBrief: ReviewPanelSeenBrief | null;
  siteKey: string;
  scopeEpoch: number;
  authDenied: boolean;
  externallyHandled: boolean;
  superseded: boolean;
  detail: unknown;
  dataUpdatedAt: number;
}

type ReviewPanelEventListener = () => void;

export type ReviewPanelBodyKind =
  | "loading"
  | "auth_denied"
  | "error"
  | "active_brief"
  | "decided"
  | "stale"
  | "empty";

export type ReviewPanelPlacementPlan =
  | { kind: "not_in_workspace" }
  | { kind: "open_only"; placement?: PluginTabPlacement }
  | { kind: "reveal_and_move"; existingTabId: string; placement: PluginTabPlacement }
  | { kind: "open_and_ensure_split"; placement: PluginTabPlacement; sourcePaneId: string };

const NARROW_PANEL_BREAKPOINT_PX = 520;
const TIGHT_PANEL_BREAKPOINT_PX = 440;
const MAX_TAB_TITLE_SUFFIX_LEN = 24;

// Pure in-memory session-scoped store so drafts, auth-denial barriers, terminal submit locks,
// and in-flight receipts survive cross-pane `WorkspacePanelHost` remounts (`move()`) within this
// app session WITHOUT writing user text into Paseo's persisted `workspace-layout-state` disk store.
// Strictly isolated per `(workspaceId, taskId, siteKey)` with pathname case preserved!
const sessionDraftStore = new Map<string, ReviewBriefDraftSnapshot>();
const quarantinedDraftStore = new Map<string, QuarantinedReviewDraft>();
const authDeniedStore = new Map<string, ReviewAuthDeniedRecord>();
const terminalLockStore = new Map<string, ReviewTerminalLock>();
const sessionResolutionStore = new Map<string, ReviewPanelSessionResolution>();
const tabSessionEpochStore = new Map<string, number>();
const liveMetaStore = new Map<string, ReviewPanelLiveMeta>();
const panelEventListeners = new Map<string, Set<ReviewPanelEventListener>>();
const activeMountByKey = new Map<string, number>();
let mountIdSeq = 0;
let authGenSeq = 0;

/**
 * Normalizes a Folio endpoint key using `normalizeFolioUrl` so origin host/scheme are canonical
 * while mount pathname case (e.g. `/TeamA` vs `/teama`) is strictly preserved.
 */
export function normalizeSiteKey(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const normalized = normalizeFolioUrl(trimmed, "Folio 地址");
  if (normalized.ok) return normalized.url;
  return trimmed.replace(/\/+$/, "");
}

/** Normalizes the actual API endpoint key (`healthUrl` preferred over display URL) for strict isolation. */
export function getEffectiveSiteKey(
  detail: { folioApiUrl?: string; folioUrl?: string } | null | undefined,
): string {
  return normalizeSiteKey(detail?.folioApiUrl || detail?.folioUrl || "");
}

function panelKey(workspaceId: string, taskId: string): string {
  return `${workspaceId.trim()}::${taskId.trim()}`;
}

function draftStoreKey(workspaceId: string, taskId: string, siteKey = ""): string {
  return `${panelKey(workspaceId, taskId)}::${normalizeSiteKey(siteKey)}`;
}

function notifyPanelListeners(workspaceId: string, taskId: string): void {
  const listeners = panelEventListeners.get(panelKey(workspaceId, taskId));
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeReviewPanelSession(
  workspaceId: string,
  taskId: string,
  listener: ReviewPanelEventListener,
): () => void {
  const key = panelKey(workspaceId, taskId);
  let set = panelEventListeners.get(key);
  if (!set) {
    set = new Set();
    panelEventListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) {
      panelEventListeners.delete(key);
    }
  };
}

export function getReviewTabSessionEpoch(workspaceId: string, taskId: string): number {
  return tabSessionEpochStore.get(panelKey(workspaceId, taskId)) ?? 0;
}

export function nextAuthGeneration(): number {
  authGenSeq += 1;
  return authGenSeq;
}

export function getAuthDeniedRecord(workspaceId: string, taskId: string): ReviewAuthDeniedRecord | null {
  return authDeniedStore.get(panelKey(workspaceId, taskId)) ?? null;
}

export function setAuthDeniedRecord(
  workspaceId: string,
  taskId: string,
  record: ReviewAuthDeniedRecord,
): void {
  const key = panelKey(workspaceId, taskId);
  authDeniedStore.set(key, {
    ...record,
    siteKey: normalizeSiteKey(record.siteKey),
  });
  const live = liveMetaStore.get(key);
  if (live) {
    live.scopeEpoch += 1;
    live.authDenied = true;
    live.lastSeenBrief = null;
    live.externallyHandled = false;
  }
  notifyPanelListeners(workspaceId, taskId);
}

export function clearAuthDeniedRecord(workspaceId: string, taskId: string): void {
  if (authDeniedStore.delete(panelKey(workspaceId, taskId))) {
    notifyPanelListeners(workspaceId, taskId);
  }
}

export function getPanelLiveMeta(workspaceId: string, taskId: string): ReviewPanelLiveMeta | null {
  return liveMetaStore.get(panelKey(workspaceId, taskId)) ?? null;
}

export function setPanelLiveMeta(
  workspaceId: string,
  taskId: string,
  meta: ReviewPanelLiveMeta | null,
): void {
  const key = panelKey(workspaceId, taskId);
  if (!meta) {
    liveMetaStore.delete(key);
    return;
  }
  liveMetaStore.set(key, meta);
}

/** True only when a genuinely new ready response arrived strictly AFTER the recorded denial. */
export function isFreshReadyAfterAuthDenial(
  record: ReviewAuthDeniedRecord | null,
  detail: { folioState?: string; folioApiUrl?: string; folioUrl?: string; folioErrorCode?: FolioErrorCode; folioMessage?: string } | null | undefined,
  dataUpdatedAt: number,
  options?: { isError?: boolean },
): boolean {
  if (!record) return true;
  if (options?.isError) return false;
  if (!detail || detail.folioState !== "ready" || isAuthDeniedDetail(detail)) return false;
  const siteKey = getEffectiveSiteKey(detail);
  if (!siteKey) return false;
  // Prefer successful fetch timestamp ordering so TanStack Query structural sharing
  // (sameReference: true on identical JSON) still counts as a fresh re-authentication!
  if (dataUpdatedAt > 0 && record.deniedAtDataUpdatedAt > 0) {
    return dataUpdatedAt > record.deniedAtDataUpdatedAt;
  }
  // Fallback when timestamps are unavailable (e.g. minimal unit mocks): require new object reference.
  return detail !== record.deniedAtDetail;
}

export function getReviewTerminalLock(
  workspaceId: string,
  taskId: string,
  siteKey = "",
): ReviewTerminalLock | null {
  return terminalLockStore.get(draftStoreKey(workspaceId, taskId, siteKey)) ?? null;
}

export function setReviewTerminalLock(
  workspaceId: string,
  taskId: string,
  siteKey: string,
  lock: ReviewTerminalLock | null,
): void {
  const key = draftStoreKey(workspaceId, taskId, siteKey);
  if (!lock) {
    terminalLockStore.delete(key);
  } else {
    terminalLockStore.set(key, lock);
  }
  notifyPanelListeners(workspaceId, taskId);
}

export function clearReviewTerminalLockIfMatches(
  workspaceId: string,
  taskId: string,
  siteKey: string,
  briefId: string,
  rev: number,
): void {
  const key = draftStoreKey(workspaceId, taskId, siteKey);
  const current = terminalLockStore.get(key);
  if (current && current.briefId === briefId && current.rev === rev) {
    terminalLockStore.delete(key);
    notifyPanelListeners(workspaceId, taskId);
  }
}

export function getReviewPanelSessionResolution(
  workspaceId: string,
  taskId: string,
  siteKey = "",
): ReviewPanelSessionResolution | null {
  const entry = sessionResolutionStore.get(draftStoreKey(workspaceId, taskId, siteKey));
  return entry ?? null;
}

export function setReviewPanelSessionResolution(
  workspaceId: string,
  taskId: string,
  siteKey: string,
  resolution: ReviewPanelSessionResolution | null,
): void {
  const key = draftStoreKey(workspaceId, taskId, siteKey);
  if (!resolution) {
    sessionResolutionStore.delete(key);
  } else {
    sessionResolutionStore.set(key, {
      ...resolution,
      siteKey: normalizeSiteKey(siteKey),
    });
  }
  notifyPanelListeners(workspaceId, taskId);
}

export function nextReviewPanelMountId(): number {
  mountIdSeq += 1;
  return mountIdSeq;
}

export function claimActiveReviewPanelMount(workspaceId: string, taskId: string, mountId: number): void {
  activeMountByKey.set(panelKey(workspaceId, taskId), mountId);
}

export function isActiveReviewPanelMount(workspaceId: string, taskId: string, mountId: number): boolean {
  return activeMountByKey.get(panelKey(workspaceId, taskId)) === mountId;
}

export function releaseActiveReviewPanelMount(workspaceId: string, taskId: string, mountId: number): void {
  const key = panelKey(workspaceId, taskId);
  if (activeMountByKey.get(key) === mountId) {
    activeMountByKey.delete(key);
  }
}

export function getStoredReviewDraft(
  workspaceId: string,
  taskId: string,
  siteKey = "",
): ReviewBriefDraftSnapshot | null {
  return sessionDraftStore.get(draftStoreKey(workspaceId, taskId, siteKey)) ?? null;
}

export function setStoredReviewDraft(
  workspaceId: string,
  taskId: string,
  snapshot: ReviewBriefDraftSnapshot | null,
  siteKey = "",
): void {
  const key = draftStoreKey(workspaceId, taskId, siteKey);
  if (!snapshot) {
    sessionDraftStore.delete(key);
    return;
  }
  sessionDraftStore.set(key, snapshot);
}

/**
 * Removes all active & quarantined drafts, terminal locks, and receipts for a truly closed tab
 * and advances `tabSessionEpoch` so late responses from the closed session are ignored.
 * Intentionally PRESERVES any already-effective `authDeniedStore` barrier for the revoked site
 * so closing and immediately reopening cannot expose stale cached `ready` data before a fresh
 * successful re-authentication response arrives (#C29).
 */
export function clearAllReviewDraftsForTab(workspaceId: string, taskId: string): void {
  const pKey = panelKey(workspaceId, taskId);
  const prefix = `${pKey}::`;
  for (const key of sessionDraftStore.keys()) {
    if (key.startsWith(prefix)) sessionDraftStore.delete(key);
  }
  for (const key of quarantinedDraftStore.keys()) {
    if (key.startsWith(prefix)) quarantinedDraftStore.delete(key);
  }
  for (const key of terminalLockStore.keys()) {
    if (key.startsWith(prefix)) terminalLockStore.delete(key);
  }
  for (const key of sessionResolutionStore.keys()) {
    if (key.startsWith(prefix)) sessionResolutionStore.delete(key);
  }
  liveMetaStore.delete(pKey);
  tabSessionEpochStore.set(pKey, (tabSessionEpochStore.get(pKey) ?? 0) + 1);
}

/** Moves an active draft into an auth-quarantine slot bound to its originating `siteKey`. */
export function quarantineReviewDraft(
  workspaceId: string,
  taskId: string,
  siteKey: string,
): QuarantinedReviewDraft | null {
  const normalizedSite = normalizeSiteKey(siteKey);
  const key = draftStoreKey(workspaceId, taskId, normalizedSite);
  const current = sessionDraftStore.get(key) ?? null;
  if (current) {
    const entry: QuarantinedReviewDraft = { siteKey: normalizedSite, snapshot: current };
    quarantinedDraftStore.set(key, entry);
    sessionDraftStore.delete(key);
    return entry;
  }
  return quarantinedDraftStore.get(key) ?? null;
}

export function getQuarantinedReviewDraft(
  workspaceId: string,
  taskId: string,
  siteKey = "",
): QuarantinedReviewDraft | null {
  return quarantinedDraftStore.get(draftStoreKey(workspaceId, taskId, siteKey)) ?? null;
}

/**
 * Restores a quarantined draft ONLY when re-authenticated against the exact same `siteKey`
 * and the matching brief revision. A superseded draft is not editable after re-authentication.
 */
export function restoreQuarantinedReviewDraft(
  workspaceId: string,
  taskId: string,
  siteKey: string,
  briefId: string,
  latestRev: number,
): ReviewBriefDraftSnapshot | null {
  const normalizedSite = normalizeSiteKey(siteKey);
  const key = draftStoreKey(workspaceId, taskId, normalizedSite);
  const entry = quarantinedDraftStore.get(key);
  if (!entry) return null;
  if (!normalizedSite || entry.siteKey !== normalizedSite) {
    quarantinedDraftStore.delete(key);
    return null;
  }
  if (entry.snapshot.briefId !== briefId || entry.snapshot.baseRev !== latestRev) {
    quarantinedDraftStore.delete(key);
    return null;
  }
  quarantinedDraftStore.delete(key);
  sessionDraftStore.set(key, entry.snapshot);
  return entry.snapshot;
}

export function clearQuarantinedReviewDraft(
  workspaceId: string,
  taskId: string,
  siteKey?: string,
): void {
  if (siteKey !== undefined) {
    quarantinedDraftStore.delete(draftStoreKey(workspaceId, taskId, siteKey));
    return;
  }
  const prefix = `${panelKey(workspaceId, taskId)}::`;
  for (const key of quarantinedDraftStore.keys()) {
    if (key.startsWith(prefix)) quarantinedDraftStore.delete(key);
  }
}

export function resetReviewDraftStores(): void {
  sessionDraftStore.clear();
  quarantinedDraftStore.clear();
  authDeniedStore.clear();
  terminalLockStore.clear();
  sessionResolutionStore.clear();
  tabSessionEpochStore.clear();
  liveMetaStore.clear();
  panelEventListeners.clear();
  activeMountByKey.clear();
  mountIdSeq = 0;
  authGenSeq = 0;
}

/** Classifies 401/403/missing_token auth failures strictly apart from transient disconnects. */
export function isAuthDeniedDetail(
  detail: { folioState?: string; folioErrorCode?: FolioErrorCode; folioMessage?: string } | null | undefined,
): boolean {
  if (!detail || detail.folioState !== "degraded") return false;
  if (
    detail.folioErrorCode === "unauthorized" ||
    detail.folioErrorCode === "forbidden" ||
    detail.folioErrorCode === "missing_token"
  ) {
    return true;
  }
  if (detail.folioErrorCode === "transient" || detail.folioErrorCode === "not_found") {
    return false;
  }
  const msg = (detail.folioMessage ?? "").trim();
  if (!msg) return false;
  return (
    msg.includes("令牌无效或已吊销") ||
    msg.includes("没有权限") ||
    msg.includes("admin 令牌") ||
    msg.includes("loopback_only") ||
    msg.includes("未配置") && msg.includes("令牌")
  );
}

function truncateTitle(value: string, maxLen: number): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function isReviewPanelTabId(panelId: string): boolean {
  return panelId === "folio/review-brief" || panelId === "review-brief";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

/**
 * Safely parses a draft snapshot shape (kept exported for validation/test reuse).
 */
export function parseReviewBriefDraftState(raw: unknown): ReviewBriefDraftSnapshot | null {
  if (!isRecord(raw)) return null;
  const candidate = isRecord(raw.draft) ? raw.draft : null;
  if (!candidate) return null;
  const briefId = typeof candidate.briefId === "string" ? candidate.briefId.trim() : "";
  const baseRev = typeof candidate.baseRev === "number" && Number.isFinite(candidate.baseRev) && candidate.baseRev > 0
    ? Math.trunc(candidate.baseRev)
    : 0;
  if (!briefId || !baseRev) return null;

  const draftAnnotations: DraftReviewAnnotation[] = Array.isArray(candidate.draftAnnotations)
    ? candidate.draftAnnotations
        .filter(isRecord)
        .map((item) => ({
          id: typeof item.id === "string" ? item.id : "",
          anchorType: item.anchorType === "excerpt" ? ("excerpt" as const) : ("section" as const),
          sectionId: typeof item.sectionId === "string" ? item.sectionId : null,
          sectionHeading: typeof item.sectionHeading === "string" ? item.sectionHeading : "",
          quote: typeof item.quote === "string" ? item.quote : "",
          body: typeof item.body === "string" ? item.body : "",
        }))
        .filter((item) => item.id && item.body)
    : [];

  const draftChoices: Record<string, DraftDecisionSelection> = {};
  if (isRecord(candidate.draftChoices)) {
    for (const [k, v] of Object.entries(candidate.draftChoices)) {
      if (isRecord(v) && typeof v.optionId === "string") {
        draftChoices[k] = {
          optionId: v.optionId,
          note: typeof v.note === "string" ? v.note : "",
        };
      }
    }
  }

  return {
    briefId,
    baseRev,
    draftAnnotations,
    draftChoices,
    generalNote: typeof candidate.generalNote === "string" ? candidate.generalNote : "",
    composerSectionId: typeof candidate.composerSectionId === "string" ? candidate.composerSectionId : null,
    editingDraftId: typeof candidate.editingDraftId === "string" ? candidate.editingDraftId : null,
    composerAnchorType: candidate.composerAnchorType === "excerpt" ? "excerpt" : "section",
    composerQuote: typeof candidate.composerQuote === "string" ? candidate.composerQuote : "",
    composerBody: typeof candidate.composerBody === "string" ? candidate.composerBody : "",
  };
}

/**
 * Plans how to open or reveal a task-keyed review-brief panel:
 * - On compact layouts, allows visible sheet overlays (`paneId: null` + `focusedTabId === tab.id`)
 *   and active visible pane tabs while rejecting hidden Explorer / inactive background tabs.
 * - On wide layouts, achieves true side-by-side placement (moving same-pane tabs, splitting right
 *   from side-pane conversations, routing Explorer sources to a main pane without forbidden splits).
 */
export function planReviewPanelPlacement(
  state: (Pick<PluginWorkspaceLayoutState, "panes" | "tabs"> & {
    readonly focusedTabId?: string | null;
    readonly explorer?: { readonly visible: boolean };
  }) | null | undefined,
  input: { taskId: string; sourceAgentId?: string; compact?: boolean },
): ReviewPanelPlacementPlan {
  const sourceAgentId = (input.sourceAgentId ?? "").trim();
  const compact = Boolean(input.compact);

  if (!state) {
    return { kind: "open_only", placement: { type: "beside" } };
  }

  const sourceTab = sourceAgentId
    ? state.tabs.find(
        (tab) => tab.panelId === "paseo/agent" && tab.params.agentId === sourceAgentId,
      )
    : undefined;

  // Embedded/background AgentChat rendered outside this workspace's tab list: avoid silently
  // mutating a hidden workspace layout without telling the user.
  if (sourceAgentId && state.tabs.length > 0 && !sourceTab) {
    return { kind: "not_in_workspace" };
  }

  if (compact) {
    if (sourceTab) {
      // Paseo 0.22.1 exposes visible mobile/compact sheets as tabs with `paneId: null`.
      const isFocusedOverlay = sourceTab.paneId === null && state.focusedTabId === sourceTab.id;
      const sourcePane = sourceTab.paneId
        ? state.panes.find((pane) => pane.id === sourceTab.paneId)
        : undefined;
      const isVisiblePaneTab = Boolean(
        sourcePane &&
          (sourcePane.kind !== "explorer" || !state.explorer || state.explorer.visible) &&
          (!sourcePane.activeTabId || sourcePane.activeTabId === sourceTab.id),
      );
      if (!isFocusedOverlay && !isVisiblePaneTab) {
        return { kind: "not_in_workspace" };
      }
    }
    return { kind: "open_only", placement: { type: "beside" } };
  }

  const sourcePane = sourceTab?.paneId
    ? state.panes.find((pane) => pane.id === sourceTab.paneId)
    : undefined;

  if (sourceTab) {
    if (!sourcePane) {
      return { kind: "not_in_workspace" };
    }
    if (sourcePane.kind === "explorer" && state.explorer && !state.explorer.visible) {
      return { kind: "not_in_workspace" };
    }
    // Inactive tab buried behind another tab in the same main pane (e.g. embedded AgentChat
    // referencing an agent that isn't the currently displayed tab in this workspace).
    if (
      sourcePane.kind === "main" &&
      sourcePane.activeTabId &&
      sourcePane.activeTabId !== sourceTab.id
    ) {
      return { kind: "not_in_workspace" };
    }
  }

  const existingTab = state.tabs.find(
    (tab) => isReviewPanelTabId(tab.panelId) && tab.params.taskId === input.taskId,
  );

  if (!sourceTab || !sourceTab.paneId || !sourcePane) {
    return existingTab
      ? { kind: "open_only" }
      : { kind: "open_only", placement: { type: "beside" } };
  }

  const mainPanes = state.panes.filter((pane) => pane.kind === "main");

  // Explorer panes cannot be split in Paseo; route review panel to a main pane instead.
  if (sourcePane.kind === "explorer") {
    const targetMain = mainPanes[0];
    const placement: PluginTabPlacement = targetMain
      ? { type: "pane", paneId: targetMain.id }
      : { type: "beside" };
    if (existingTab) {
      if (existingTab.paneId && existingTab.paneId !== sourcePane.id) {
        return { kind: "open_only" };
      }
      return { kind: "reveal_and_move", existingTabId: existingTab.id, placement };
    }
    return { kind: "open_only", placement };
  }

  if (existingTab) {
    if (existingTab.paneId && existingTab.paneId !== sourceTab.paneId) {
      return { kind: "open_only" };
    }
    return {
      kind: "reveal_and_move",
      existingTabId: existingTab.id,
      placement: { type: "split", paneId: sourceTab.paneId, side: "right" },
    };
  }

  const isInSideMainPane = mainPanes.length > 1 && sourceTab.paneId !== mainPanes[0]?.id;
  return {
    kind: "open_and_ensure_split",
    sourcePaneId: sourceTab.paneId,
    placement: isInSideMainPane
      ? { type: "split", paneId: sourceTab.paneId, side: "right" }
      : { type: "beside" },
  };
}

/**
 * Opens the task-keyed review-brief beside workspace panel without ever falling back to a modal.
 * Returns a structured failure when `workspaceId` is absent, the session is not in a visible
 * workspace pane/sheet, or `workspaceLayout.open` throws.
 */
export function openReviewBriefPanel(input: {
  workspaceId: string | null | undefined;
  taskId: string;
  sourceAgentId?: string;
  compact?: boolean;
  openPanel?: ((
    workspaceId: string,
    taskId: string,
    options?: ReviewPanelOpenOptions,
  ) => ReviewPanelOpenResult | void | unknown) | null;
}): ReviewPanelOpenResult {
  const workspaceId = (input.workspaceId ?? "").trim();
  const taskId = input.taskId.trim();
  if (!workspaceId) {
    return {
      ok: false,
      reason: "missing_workspace",
      message: "当前工作区不可用，无法打开审阅面板。",
    };
  }
  if (!taskId || typeof input.openPanel !== "function") {
    return {
      ok: false,
      reason: "open_failed",
      message: "当前客户端无法打开审阅面板。",
    };
  }
  try {
    const res = input.openPanel(workspaceId, taskId, {
      ...(input.sourceAgentId?.trim() ? { sourceAgentId: input.sourceAgentId.trim() } : {}),
      ...(input.compact !== undefined ? { compact: input.compact } : {}),
    });
    if (
      res &&
      typeof res === "object" &&
      "ok" in res &&
      (res as ReviewPanelOpenResult).ok === false
    ) {
      return res as ReviewPanelOpenResult;
    }
    return { ok: true };
  } catch (error) {
    const detail = error instanceof Error && error.message.trim() ? error.message.trim() : "";
    return {
      ok: false,
      reason: "open_failed",
      message: detail ? `无法打开审阅面板：${detail}` : "无法打开审阅面板，请重试或前往 Folio 页。",
    };
  }
}

/** Builds a concise, human-readable workspace tab title matching the Folio task/brief. */
export function formatReviewPanelTitle(input: {
  taskTitle?: string | null;
  briefTitle?: string | null;
  taskId: string;
}): string {
  const preferred = (input.taskTitle ?? "").trim() || (input.briefTitle ?? "").trim();
  if (!preferred) return "Folio 审阅";
  return `Folio 审阅 · ${truncateTitle(preferred, MAX_TAB_TITLE_SUFFIX_LEN)}`;
}

/**
 * Derives responsive reflow metrics from the actual measured panel width (not just `layout.compact`)
 * so dragging a desktop split narrower cleanly reflows spacing and stacked actions.
 */
export function resolveReviewPanelLayout(
  panelWidth: number | null | undefined,
  hostCompact: boolean,
): ReviewPanelLayoutMetrics {
  const validWidth =
    typeof panelWidth === "number" && Number.isFinite(panelWidth) && panelWidth > 0
      ? panelWidth
      : null;
  const isNarrow = hostCompact || (validWidth !== null && validWidth < NARROW_PANEL_BREAKPOINT_PX);
  const padding = hostCompact
    ? 12
    : validWidth !== null && validWidth < TIGHT_PANEL_BREAKPOINT_PX
      ? 12
      : 16;
  const headerWrap = hostCompact || (validWidth !== null && validWidth < TIGHT_PANEL_BREAKPOINT_PX);
  return { isNarrow, padding, headerWrap };
}

/**
 * Finds the conversation tab to return to.
 * When `sourceAgentId` is provided, strictly matches ONLY that origin tab and returns `null`
 * if the origin tab is absent (e.g. a closed subagent sheet) so callers never jump to the wrong session.
 */
export function findConversationTabId(
  state: Pick<PluginWorkspaceLayoutState, "tabs" | "panes" | "focusedPaneId"> | null | undefined,
  excludeTabId?: string,
  sourceAgentId?: string | null,
): string | null {
  if (!state) return null;
  const agentTabs = state.tabs.filter(
    (tab) => tab.panelId === "paseo/agent" && tab.id !== excludeTabId,
  );
  if (agentTabs.length === 0) return null;

  const trimmedSource = (sourceAgentId ?? "").trim();
  if (trimmedSource) {
    const exactOrigin = agentTabs.find((tab) => tab.params.agentId === trimmedSource);
    return exactOrigin?.id ?? null;
  }

  const mainPaneIds = new Set(
    state.panes.filter((pane) => pane.kind === "main").map((pane) => pane.id),
  );
  if (state.focusedPaneId) {
    const focusedPane = state.panes.find((pane) => pane.id === state.focusedPaneId);
    if (focusedPane?.activeTabId) {
      const match = agentTabs.find((tab) => tab.id === focusedPane.activeTabId);
      if (match) return match.id;
    }
  }
  const activeInMain = state.panes.find(
    (pane) => pane.kind === "main" && pane.activeTabId && agentTabs.some((t) => t.id === pane.activeTabId),
  );
  if (activeInMain?.activeTabId) return activeInMain.activeTabId;

  const anyInMain = agentTabs.find((tab) => tab.paneId !== null && mainPaneIds.has(tab.paneId));
  return anyInMain?.id ?? agentTabs[0]?.id ?? null;
}

export function isRecordMatchingBrief(
  record: { briefId: string; rev: number } | null | undefined,
  brief: { id: string; latestRev: number } | null | undefined,
): boolean {
  if (!record || !brief) return false;
  return record.briefId === brief.id && record.rev === brief.latestRev;
}

/** Determines whether a lifted receipt banner should be visible for the current displayed state and revision. */
export function shouldShowPanelReceipt(input: {
  receiptRecord: ReviewPanelReceiptRecord | null;
  bodyKind: ReviewPanelBodyKind;
  activeBrief: { id: string; latestRev: number } | null;
  lastSeenBrief?: ReviewPanelSeenBrief | null;
  viewedRev?: number | null;
}): boolean {
  const { receiptRecord, bodyKind, activeBrief, viewedRev } = input;
  if (!receiptRecord) return false;
  if (receiptRecord.action === "ask") {
    if (bodyKind === "stale") {
      return receiptRecord.briefId === input.lastSeenBrief?.id && receiptRecord.rev === input.lastSeenBrief.rev;
    }
    if (bodyKind !== "active_brief" || !isRecordMatchingBrief(receiptRecord, activeBrief)) {
      return false;
    }
    if (typeof viewedRev === "number" && Number.isFinite(viewedRev) && viewedRev !== receiptRecord.rev) {
      return false;
    }
    return true;
  }
  return bodyKind === "decided";
}

/** Determines the primary surface state for `FolioReviewBriefPanel`. */
export function resolveReviewPanelBodyState(input: {
  isLoading: boolean;
  isAuthDenied?: boolean;
  isError: boolean;
  isDegraded: boolean;
  hasActiveBrief: boolean;
  activeBriefMatchesLocalResolution?: boolean;
  receipt: ReviewDecisionReceipt | null;
  localResolution?: ReviewPanelLocalResolution | null;
  lastSeenBrief: ReviewPanelSeenBrief | null;
}): ReviewPanelBodyKind {
  if (input.isAuthDenied) return "auth_denied";
  if (input.hasActiveBrief && input.activeBriefMatchesLocalResolution) return "decided";
  if (input.hasActiveBrief) return "active_brief";
  if (input.isLoading && !input.localResolution && !input.receipt) return "loading";
  if (input.localResolution) return "decided";
  if (input.isError || input.isDegraded) return "error";
  if (input.lastSeenBrief) return "stale";
  return "empty";
}
