import { createHash } from "node:crypto";
import type {
  FolioBoard,
  FolioBoardScope,
  FolioBoardStateEvent,
  FolioBoardTask,
  FolioStatus,
} from "../shared/contract.js";
import { FOLIO_PLUGIN_TOKEN_ENV, FOLIO_TOKEN_ENV } from "../shared/token.js";
import {
  FOLIO_BASE_URL_ENV,
  FOLIO_PLUGIN_HEALTH_URL_ENV,
  FOLIO_PLUGIN_URL_ENV,
} from "../shared/url.js";
import { resolveFolioAccess } from "./access.js";
import {
  DEFAULT_SSE_HEARTBEAT_TIMEOUT_MS,
  extractEventTaskId,
  openTaskEventStream,
} from "./event-stream.js";
import { invalidSettingsStatus, type FetchLike } from "./probe.js";
import { fetchRawTaskBoard } from "./tasks.js";

export type FolioSyncSettingsState =
  | {
      status: "ready";
      values: { url: string; healthUrl: string; token: string };
    }
  | {
      status: "invalid";
      error: string;
    };

export type FolioActiveSnapshotReady = {
  kind: "ready";
  siteKey: string;
  site: FolioStatus;
  healthUrl: string;
  checkedAt: string;
  fetchedAtMs: number;
  tasksBody: unknown;
  inboxBody: unknown;
  items: FolioBoardTask[];
  activeCount: number;
  attentionCount: number;
  version: number;
};

export type FolioActiveSnapshotProblem = {
  kind: "problem";
  siteKey: string;
  site: FolioStatus;
  problem: Exclude<FolioBoard["tasks"], { state: "ready" }>;
  checkedAt: string;
  version: number;
};

export type FolioSyncResult = FolioActiveSnapshotReady | FolioActiveSnapshotProblem;

export type FolioBoardStateSubscriberKind = "sidebar" | "board";

export type FolioSyncSnapshotMeta = {
  changedTaskIds: string[];
};

export type FolioSyncHub = {
  getActiveSnapshot(options?: {
    force?: boolean;
    maxAgeMs?: number;
  }): Promise<FolioSyncResult>;
  loadBoard(options?: {
    scope?: FolioBoardScope;
    force?: boolean;
  }): Promise<FolioBoard>;
  /** Returns the current cached valid access token strictly for server-side follow-up calls (e.g. task detail). */
  getAccessForCurrentSite(options?: {
    force?: boolean;
  }): Promise<
    | { ok: true; siteKey: string; site: FolioStatus; healthUrl: string; token: string }
    | { ok: false; site: FolioStatus; problem: Exclude<FolioBoard["tasks"], { state: "ready" }> }
  >;
  subscribeBoardState(
    kind: FolioBoardStateSubscriberKind,
    listener: (event: FolioBoardStateEvent) => void,
  ): () => void;
  subscribeSnapshot(
    listener: (result: FolioSyncResult, meta: FolioSyncSnapshotMeta) => void,
  ): () => void;
  requestRefresh(options?: { debounced?: boolean; force?: boolean; changedTaskId?: string }): void;
  notifyMutation(options?: { taskId?: string }): void;
  onSettingsChanged(): void;
  invalidate(): void;
  isSseHealthy(): boolean;
  hasActiveConsumers(): boolean;
  stop(): void;
};

const DEFAULT_ACCESS_TTL_MS = 30_000;
const DEFAULT_SNAPSHOT_CACHE_MS = 5_000;
const DEFAULT_HEALTHY_POLL_MS = 60_000;
const DEFAULT_BOARD_FALLBACK_POLL_MS = 25_000;
const DEFAULT_BACKGROUND_FALLBACK_POLL_MS = 45_000;
const DEFAULT_MAX_BACKOFF_MS = 120_000;
const DEFAULT_EVENT_DEBOUNCE_MS = 400;
const DEFAULT_SSE_RETRY_INITIAL_MS = 5_000;
const DEFAULT_SSE_RETRY_MAX_MS = 60_000;
const DEFAULT_SSE_UNSUPPORTED_RETRY_MS = 10 * 60_000;

function tokenFingerprint(value: string | undefined): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return "";
  return createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
}

function buildSettingsKey(
  settings: FolioSyncSettingsState,
  env: NodeJS.ProcessEnv,
): string {
  if (settings.status !== "ready") {
    return `invalid\0${settings.error}`;
  }
  return [
    "ready",
    settings.values.url.trim(),
    settings.values.healthUrl.trim(),
    tokenFingerprint(settings.values.token),
    (env[FOLIO_PLUGIN_URL_ENV] ?? "").trim(),
    (env[FOLIO_PLUGIN_HEALTH_URL_ENV] ?? "").trim(),
    (env[FOLIO_BASE_URL_ENV] ?? "").trim(),
    (env.FOLIO_CONFIG_PATH ?? "").trim(),
    tokenFingerprint(env[FOLIO_PLUGIN_TOKEN_ENV]),
    tokenFingerprint(env[FOLIO_TOKEN_ENV]),
  ].join("\0");
}

function buildSiteKey(siteUrl: string, healthUrl: string, token: string, siteId: string): string {
  // Same-URL Folio sites can be replaced (different `siteId`); include it so cached access,
  // snapshots, and SSE streams never carry across a same-address identity change.
  return `${siteUrl}\0${healthUrl}\0${tokenFingerprint(token)}\0${siteId}`;
}

function isActiveBoardStatus(status: string): boolean {
  return status !== "done" && status !== "closed";
}

function toBoardStateEvent(result: FolioSyncResult): FolioBoardStateEvent {
  if (result.kind === "ready") {
    return {
      version: result.version,
      state: "ready",
      attentionCount: result.attentionCount,
      activeCount: result.activeCount,
      checkedAt: result.checkedAt,
      message: "",
      siteUrl: result.site.url,
      siteState: result.site.state,
    };
  }
  return {
    version: result.version,
    state: result.problem.state,
    attentionCount: 0,
    activeCount: 0,
    checkedAt: result.checkedAt,
    message: result.problem.message,
    siteUrl: result.site.url,
    siteState: result.site.state,
  };
}

type CachedAccess = {
  settingsKey: string;
  siteKey: string;
  site: FolioStatus;
  token: string;
  checkedAtMs: number;
};

type InFlightEntry<T> = {
  generation: number;
  settingsKey: string;
  promise: Promise<T>;
  controller: AbortController;
};

export function createFolioSyncHub(options: {
  readSettings: () => Promise<FolioSyncSettingsState>;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  now?: () => Date;
  readFile?: (path: string) => Promise<string>;
  home?: string;
  timeoutMs?: number;
  taskTimeoutMs?: number;
  accessTtlMs?: number;
  snapshotCacheMs?: number;
  healthyPollIntervalMs?: number;
  boardFallbackPollMs?: number;
  backgroundFallbackPollMs?: number;
  maxBackoffMs?: number;
  eventDebounceMs?: number;
  heartbeatTimeoutMs?: number;
  sseRetryInitialMs?: number;
  sseRetryMaxMs?: number;
  sseUnsupportedRetryMs?: number;
  disableSse?: boolean;
}): FolioSyncHub {
  const env = options.env ?? {};
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => new Date());
  const accessTtlMs = options.accessTtlMs ?? DEFAULT_ACCESS_TTL_MS;
  const snapshotCacheMs = options.snapshotCacheMs ?? DEFAULT_SNAPSHOT_CACHE_MS;
  const healthyPollIntervalMs = options.healthyPollIntervalMs ?? DEFAULT_HEALTHY_POLL_MS;
  const boardFallbackPollMs = options.boardFallbackPollMs ?? DEFAULT_BOARD_FALLBACK_POLL_MS;
  const backgroundFallbackPollMs =
    options.backgroundFallbackPollMs ?? DEFAULT_BACKGROUND_FALLBACK_POLL_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const eventDebounceMs = options.eventDebounceMs ?? DEFAULT_EVENT_DEBOUNCE_MS;
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_SSE_HEARTBEAT_TIMEOUT_MS;
  const sseRetryInitialMs = options.sseRetryInitialMs ?? DEFAULT_SSE_RETRY_INITIAL_MS;
  const sseRetryMaxMs = options.sseRetryMaxMs ?? DEFAULT_SSE_RETRY_MAX_MS;
  const sseUnsupportedRetryMs = options.sseUnsupportedRetryMs ?? DEFAULT_SSE_UNSUPPORTED_RETRY_MS;

  const boardStateListeners = new Map<
    (event: FolioBoardStateEvent) => void,
    FolioBoardStateSubscriberKind
  >();
  const snapshotListeners = new Set<
    (result: FolioSyncResult, meta: FolioSyncSnapshotMeta) => void
  >();

  let stopped = false;
  let generation = 0;
  let version = 0;
  let lastSettingsKey = "";
  let cachedAccess: CachedAccess | null = null;
  let cachedSnapshot: FolioActiveSnapshotReady | null = null;
  let lastBoardStateEvent: FolioBoardStateEvent | null = null;

  let activeRefresh: InFlightEntry<FolioSyncResult> | null = null;
  let activeAllRefresh: InFlightEntry<FolioBoard> | null = null;

  let consecutiveFailures = 0;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingChangedTaskIds = new Set<string>();

  // SSE stream state
  let sseController: AbortController | null = null;
  let sseSiteKey = "";
  let sseHealthy = false;
  let sseRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let sseRetryCount = 0;
  let sseUnsupportedSiteKey = "";
  let sseUnsupportedUntilMs = 0;

  function hasConsumers(): boolean {
    return boardStateListeners.size > 0 || snapshotListeners.size > 0;
  }

  function hasBoardSubscriber(): boolean {
    for (const kind of boardStateListeners.values()) {
      if (kind === "board") return true;
    }
    return false;
  }

  function clearPollTimer() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function clearDebounceTimer() {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  function clearSseRetryTimer() {
    if (sseRetryTimer !== null) {
      clearTimeout(sseRetryTimer);
      sseRetryTimer = null;
    }
  }

  function stopSseStream() {
    clearSseRetryTimer();
    sseHealthy = false;
    sseSiteKey = "";
    if (sseController) {
      sseController.abort();
      sseController = null;
    }
  }

  function stopAllTimersAndStreams() {
    clearPollTimer();
    clearDebounceTimer();
    stopSseStream();
    if (activeRefresh) {
      activeRefresh.controller.abort();
      activeRefresh = null;
    }
    if (activeAllRefresh) {
      activeAllRefresh.controller.abort();
      activeAllRefresh = null;
    }
    pendingChangedTaskIds.clear();
  }

  function resetSiteCaches() {
    generation += 1;
    cachedAccess = null;
    cachedSnapshot = null;
    lastBoardStateEvent = null;
    consecutiveFailures = 0;
    sseUnsupportedSiteKey = "";
    sseUnsupportedUntilMs = 0;
    sseRetryCount = 0;
    stopSseStream();
    if (activeRefresh) {
      activeRefresh.controller.abort();
      activeRefresh = null;
    }
    if (activeAllRefresh) {
      activeAllRefresh.controller.abort();
      activeAllRefresh = null;
    }
  }

  function invalidateCachedAccessAndSnapshot() {
    cachedAccess = null;
    cachedSnapshot = null;
  }

  function currentPollBaseMs(): number {
    if (sseHealthy) return healthyPollIntervalMs;
    return hasBoardSubscriber() ? boardFallbackPollMs : backgroundFallbackPollMs;
  }

  function scheduleNextPoll() {
    clearPollTimer();
    if (stopped || !hasConsumers()) return;
    const base = currentPollBaseMs();
    const delay =
      consecutiveFailures > 0
        ? Math.min(base * 2 ** Math.min(consecutiveFailures, 4), maxBackoffMs)
        : base;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (stopped || !hasConsumers()) return;
      void getActiveSnapshot({ maxAgeMs: 0 });
    }, delay);
  }

  function scheduleSseReconnect(siteKey: string) {
    clearSseRetryTimer();
    if (stopped || options.disableSse || !hasConsumers()) return;
    if (sseUnsupportedSiteKey === siteKey && now().getTime() < sseUnsupportedUntilMs) return;
    const delay = Math.min(sseRetryInitialMs * 2 ** Math.min(sseRetryCount, 4), sseRetryMaxMs);
    sseRetryCount += 1;
    sseRetryTimer = setTimeout(() => {
      sseRetryTimer = null;
      ensureSseRunning();
    }, delay);
  }

  function ensureSseRunning() {
    if (stopped || options.disableSse || !hasConsumers()) {
      stopSseStream();
      return;
    }
    const access = cachedAccess;
    if (!access) return;
    const nowMs = now().getTime();
    if (sseUnsupportedSiteKey === access.siteKey && nowMs < sseUnsupportedUntilMs) {
      return;
    }
    if (sseRetryTimer !== null) {
      return;
    }
    if (sseController && sseSiteKey === access.siteKey) return;
    if (sseController) stopSseStream();

    const controller = new AbortController();
    const streamSiteKey = access.siteKey;
    const streamGeneration = generation;
    sseController = controller;
    sseSiteKey = streamSiteKey;
    sseHealthy = false;

    void openTaskEventStream({
      healthUrl: access.site.healthUrl,
      token: access.token,
      fetchImpl,
      signal: controller.signal,
      heartbeatTimeoutMs,
      onConnected: () => {
        if (stopped || sseController !== controller || generation !== streamGeneration) return;
        sseHealthy = true;
        sseRetryCount = 0;
        scheduleNextPoll();
      },
      onFrame: (frame) => {
        if (stopped || sseController !== controller || generation !== streamGeneration) return;
        const taskId = extractEventTaskId(frame.data);
        if (taskId) pendingChangedTaskIds.add(taskId);
        requestRefresh({ debounced: true });
      },
    }).then((outcome) => {
      if (sseController !== controller) return;
      sseController = null;
      sseSiteKey = "";
      sseHealthy = false;
      if (stopped || generation !== streamGeneration || !hasConsumers()) return;

      if (outcome.kind === "unsupported") {
        sseUnsupportedSiteKey = streamSiteKey;
        sseUnsupportedUntilMs = now().getTime() + sseUnsupportedRetryMs;
        scheduleNextPoll();
        return;
      }
      if (outcome.kind === "auth_error") {
        // Put this siteKey on SSE cooldown BEFORE probing /tasks+/inbox so a 200 REST response
        // with a 401 SSE endpoint cannot immediately re-open SSE inside getActiveSnapshot().
        // Token/site changes clear sseUnsupportedSiteKey via resetSiteCaches() or notifyMutation().
        sseUnsupportedSiteKey = streamSiteKey;
        sseUnsupportedUntilMs = now().getTime() + sseUnsupportedRetryMs;
        invalidateCachedAccessAndSnapshot();
        stopSseStream();
        void getActiveSnapshot({ force: true });
        return;
      }
      if (outcome.kind === "error") {
        scheduleNextPoll();
        scheduleSseReconnect(streamSiteKey);
      }
    });
  }

  function broadcast(result: FolioSyncResult, changedTaskIds: string[]) {
    const event = toBoardStateEvent(result);
    lastBoardStateEvent = event;
    for (const listener of Array.from(boardStateListeners.keys())) {
      try {
        listener(event);
      } catch {
        // Subscriber errors must not break other consumers.
      }
    }
    const meta: FolioSyncSnapshotMeta = { changedTaskIds };
    for (const listener of Array.from(snapshotListeners)) {
      try {
        listener(result, meta);
      } catch {
        // Subscriber errors must not break other consumers.
      }
    }
  }

  function takeChangedTaskIds(): string[] {
    if (pendingChangedTaskIds.size === 0) return [];
    const list = Array.from(pendingChangedTaskIds);
    pendingChangedTaskIds.clear();
    return list;
  }

  async function resolveAccessCached(
    settings: FolioSyncSettingsState,
    settingsKey: string,
    opts: { force: boolean; signal?: AbortSignal },
  ): Promise<
    | { ok: true; siteKey: string; site: FolioStatus; token: string }
    | { ok: false; siteKey: string; site: FolioStatus; problem: Exclude<FolioBoard["tasks"], { state: "ready" }> }
  > {
    if (settings.status !== "ready") {
      const site = invalidSettingsStatus(settings.error, now());
      return {
        ok: false,
        siteKey: settingsKey,
        site,
        problem: { state: "unavailable", message: site.message },
      };
    }
    const nowMs = now().getTime();
    if (
      !opts.force &&
      cachedAccess &&
      cachedAccess.settingsKey === settingsKey &&
      nowMs - cachedAccess.checkedAtMs < accessTtlMs
    ) {
      return {
        ok: true,
        siteKey: cachedAccess.siteKey,
        site: cachedAccess.site,
        token: cachedAccess.token,
      };
    }

    const access = await resolveFolioAccess({
      savedUrl: settings.values.url,
      savedHealthUrl: settings.values.healthUrl,
      savedToken: settings.values.token,
      env,
      fetchImpl,
      now,
      timeoutMs: options.timeoutMs,
      readFile: options.readFile,
      home: options.home,
    });
    if (!access.ok) {
      return {
        ok: false,
        siteKey: settingsKey,
        site: access.site,
        problem: access.problem,
      };
    }
    const siteKey = buildSiteKey(
      access.site.url,
      access.site.healthUrl,
      access.token,
      access.site.siteId ?? "",
    );
    return {
      ok: true,
      siteKey,
      site: access.site,
      token: access.token,
    };
  }

  async function getActiveSnapshot(opts?: {
    force?: boolean;
    maxAgeMs?: number;
  }): Promise<FolioSyncResult> {
    const force = Boolean(opts?.force);
    const maxAgeMs = opts?.maxAgeMs ?? snapshotCacheMs;

    const settings = await options.readSettings();
    const settingsKey = buildSettingsKey(settings, env);
    if (lastSettingsKey && settingsKey !== lastSettingsKey) {
      resetSiteCaches();
    }
    lastSettingsKey = settingsKey;

    if (
      !force &&
      cachedSnapshot &&
      cachedAccess &&
      cachedAccess.settingsKey === settingsKey &&
      cachedSnapshot.siteKey === cachedAccess.siteKey &&
      now().getTime() - cachedSnapshot.fetchedAtMs < maxAgeMs
    ) {
      if (hasConsumers()) {
        ensureSseRunning();
        if (pollTimer === null) scheduleNextPoll();
      }
      return cachedSnapshot;
    }

    if (
      !force &&
      activeRefresh &&
      activeRefresh.settingsKey === settingsKey &&
      activeRefresh.generation === generation
    ) {
      return activeRefresh.promise;
    }

    if (force && activeRefresh) {
      generation += 1;
      activeRefresh.controller.abort();
      activeRefresh = null;
    }

    const myGeneration = generation;
    const controller = new AbortController();
    const promise = (async (): Promise<FolioSyncResult> => {
      const checkedAtDate = now();
      const checkedAt = checkedAtDate.toISOString();
      try {
        const access = await resolveAccessCached(settings, settingsKey, { force, signal: controller.signal });
        if (stopped || myGeneration !== generation) {
          const site = access.site;
          return {
            kind: "problem",
            siteKey: access.siteKey,
            site,
            problem: { state: "unavailable", message: "同步已取消。" },
            checkedAt,
            version,
          };
        }
        if (!access.ok) {
          invalidateCachedAccessAndSnapshot();
          stopSseStream();
          consecutiveFailures += 1;
          version += 1;
          const result: FolioActiveSnapshotProblem = {
            kind: "problem",
            siteKey: access.siteKey,
            site: access.site,
            problem: access.problem,
            checkedAt,
            version,
          };
          broadcast(result, takeChangedTaskIds());
          return result;
        }

        const prevSiteKey = cachedAccess?.siteKey ?? "";
        if (prevSiteKey && prevSiteKey !== access.siteKey) {
          cachedSnapshot = null;
          sseUnsupportedSiteKey = "";
          sseUnsupportedUntilMs = 0;
          sseRetryCount = 0;
          stopSseStream();
        }
        cachedAccess = {
          settingsKey,
          siteKey: access.siteKey,
          site: access.site,
          token: access.token,
          checkedAtMs: checkedAtDate.getTime(),
        };

        const raw = await fetchRawTaskBoard({
          healthUrl: access.site.healthUrl,
          token: access.token,
          scope: "active",
          fetchImpl,
          timeoutMs: options.taskTimeoutMs,
          signal: controller.signal,
        });
        if (stopped || myGeneration !== generation) {
          return {
            kind: "problem",
            siteKey: access.siteKey,
            site: access.site,
            problem: { state: "unavailable", message: "同步已取消。" },
            checkedAt,
            version,
          };
        }

        if (raw.kind === "problem") {
          invalidateCachedAccessAndSnapshot();
          stopSseStream();
          consecutiveFailures += 1;
          version += 1;
          const result: FolioActiveSnapshotProblem = {
            kind: "problem",
            siteKey: access.siteKey,
            site: access.site,
            problem: raw.problem,
            checkedAt,
            version,
          };
          broadcast(result, takeChangedTaskIds());
          return result;
        }

        const fetchedAtMs = now().getTime();
        consecutiveFailures = 0;
        version += 1;
        const activeCount = raw.items.filter((task) => isActiveBoardStatus(task.status)).length;
        const attentionCount = raw.items.filter((task) => task.attention !== null).length;
        const snapshot: FolioActiveSnapshotReady = {
          kind: "ready",
          siteKey: access.siteKey,
          site: access.site,
          healthUrl: access.site.healthUrl,
          checkedAt,
          fetchedAtMs,
          tasksBody: raw.tasksBody,
          inboxBody: raw.inboxBody,
          items: raw.items,
          activeCount,
          attentionCount,
          version,
        };
        cachedSnapshot = snapshot;
        broadcast(snapshot, takeChangedTaskIds());
        ensureSseRunning();
        return snapshot;
      } catch {
        if (stopped || myGeneration !== generation) {
          const site = invalidSettingsStatus("同步已取消。", checkedAtDate);
          return {
            kind: "problem",
            siteKey: settingsKey,
            site,
            problem: { state: "unavailable", message: "同步已取消。" },
            checkedAt,
            version,
          };
        }
        invalidateCachedAccessAndSnapshot();
        stopSseStream();
        consecutiveFailures += 1;
        version += 1;
        const site = invalidSettingsStatus("读取 Folio 状态失败。", checkedAtDate);
        const result: FolioActiveSnapshotProblem = {
          kind: "problem",
          siteKey: settingsKey,
          site,
          problem: { state: "unavailable", message: "读取 Folio 状态失败。" },
          checkedAt,
          version,
        };
        broadcast(result, takeChangedTaskIds());
        return result;
      } finally {
        if (activeRefresh?.controller === controller) {
          activeRefresh = null;
        }
        if (myGeneration === generation && hasConsumers()) {
          scheduleNextPoll();
        }
      }
    })();

    activeRefresh = { generation: myGeneration, settingsKey, promise, controller };
    return promise;
  }

  async function loadBoard(opts?: {
    scope?: FolioBoardScope;
    force?: boolean;
  }): Promise<FolioBoard> {
    const scope: FolioBoardScope = opts?.scope === "all" ? "all" : "active";
    const force = Boolean(opts?.force);

    if (scope === "active") {
      const snapshot = await getActiveSnapshot({ force });
      if (snapshot.kind === "ready") {
        return {
          site: snapshot.site,
          tasks: { state: "ready", items: snapshot.items },
        };
      }
      return {
        site: snapshot.site,
        tasks: snapshot.problem,
      };
    }

    const settings = await options.readSettings();
    const settingsKey = buildSettingsKey(settings, env);
    if (lastSettingsKey && settingsKey !== lastSettingsKey) {
      resetSiteCaches();
    }
    lastSettingsKey = settingsKey;

    if (
      !force &&
      activeAllRefresh &&
      activeAllRefresh.settingsKey === settingsKey &&
      activeAllRefresh.generation === generation
    ) {
      return activeAllRefresh.promise;
    }
    if (force && activeAllRefresh) {
      activeAllRefresh.controller.abort();
      activeAllRefresh = null;
    }

    const myGeneration = generation;
    const controller = new AbortController();
    const promise = (async (): Promise<FolioBoard> => {
      const checkedAt = now().toISOString();
      try {
        const access = await resolveAccessCached(settings, settingsKey, { force, signal: controller.signal });
        if (!access.ok) {
          if (myGeneration === generation) {
            invalidateCachedAccessAndSnapshot();
            stopSseStream();
            version += 1;
            broadcast(
              {
                kind: "problem",
                siteKey: access.siteKey,
                site: access.site,
                problem: access.problem,
                checkedAt,
                version,
              },
              takeChangedTaskIds(),
            );
          }
          return { site: access.site, tasks: access.problem };
        }
        if (myGeneration === generation) {
          const prevSiteKey = cachedAccess?.siteKey ?? "";
          if (prevSiteKey && prevSiteKey !== access.siteKey) {
            cachedSnapshot = null;
            stopSseStream();
          }
          cachedAccess = {
            settingsKey,
            siteKey: access.siteKey,
            site: access.site,
            token: access.token,
            checkedAtMs: now().getTime(),
          };
        }

        const raw = await fetchRawTaskBoard({
          healthUrl: access.site.healthUrl,
          token: access.token,
          scope: "all",
          fetchImpl,
          timeoutMs: options.taskTimeoutMs,
          signal: controller.signal,
        });
        if (stopped || myGeneration !== generation) {
          return {
            site: access.site,
            tasks: { state: "unavailable", message: "同步已取消。" },
          };
        }
        if (raw.kind === "problem") {
          if (myGeneration === generation) {
            invalidateCachedAccessAndSnapshot();
            stopSseStream();
            version += 1;
            broadcast(
              {
                kind: "problem",
                siteKey: access.siteKey,
                site: access.site,
                problem: raw.problem,
                checkedAt,
                version,
              },
              takeChangedTaskIds(),
            );
          }
          return { site: access.site, tasks: raw.problem };
        }
        return {
          site: access.site,
          tasks: { state: "ready", items: raw.items },
        };
      } finally {
        if (activeAllRefresh?.controller === controller) {
          activeAllRefresh = null;
        }
      }
    })();

    activeAllRefresh = { generation: myGeneration, settingsKey, promise, controller };
    return promise;
  }

  async function getAccessForCurrentSite(opts?: { force?: boolean }) {
    if (stopped) {
      return {
        ok: false as const,
        site: invalidSettingsStatus("同步已停止。", now()),
        problem: { state: "unavailable" as const, message: "同步已停止。" },
      };
    }
    const myGeneration = generation;
    const settings = await options.readSettings();
    if (stopped || myGeneration !== generation) {
      return {
        ok: false as const,
        site: invalidSettingsStatus("同步已取消。", now()),
        problem: { state: "unavailable" as const, message: "同步已取消。" },
      };
    }
    const settingsKey = buildSettingsKey(settings, env);
    if (lastSettingsKey && settingsKey !== lastSettingsKey) {
      resetSiteCaches();
    }
    lastSettingsKey = settingsKey;
    const activeGeneration = generation;

    const access = await resolveAccessCached(settings, settingsKey, { force: Boolean(opts?.force) });
    if (stopped || activeGeneration !== generation) {
      return {
        ok: false as const,
        site: access.site,
        problem: { state: "unavailable" as const, message: "同步已取消。" },
      };
    }
    if (!access.ok) {
      invalidateCachedAccessAndSnapshot();
      stopSseStream();
      return { ok: false as const, site: access.site, problem: access.problem };
    }
    cachedAccess = {
      settingsKey,
      siteKey: access.siteKey,
      site: access.site,
      token: access.token,
      checkedAtMs: now().getTime(),
    };
    return {
      ok: true as const,
      siteKey: access.siteKey,
      site: access.site,
      healthUrl: access.site.healthUrl,
      token: access.token,
    };
  }

  function requestRefresh(opts?: { debounced?: boolean; force?: boolean; changedTaskId?: string }) {
    if (stopped || !hasConsumers()) return;
    if (opts?.changedTaskId?.trim()) {
      pendingChangedTaskIds.add(opts.changedTaskId.trim());
    }
    if (opts?.debounced) {
      clearDebounceTimer();
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (stopped || !hasConsumers()) return;
        void getActiveSnapshot({ force: Boolean(opts.force), maxAgeMs: 0 });
      }, eventDebounceMs);
      return;
    }
    clearDebounceTimer();
    void getActiveSnapshot({ force: Boolean(opts?.force), maxAgeMs: 0 });
  }

  function notifyMutation(opts?: { taskId?: string }) {
    if (opts?.taskId?.trim()) {
      pendingChangedTaskIds.add(opts.taskId.trim());
    }
    generation += 1;
    invalidateCachedAccessAndSnapshot();
    if (activeRefresh) {
      activeRefresh.controller.abort();
      activeRefresh = null;
    }
    if (stopped || !hasConsumers()) return;
    clearDebounceTimer();
    void getActiveSnapshot({ force: true, maxAgeMs: 0 });
  }

  function onSettingsChanged() {
    resetSiteCaches();
    lastSettingsKey = "";
    if (stopped || !hasConsumers()) return;
    clearDebounceTimer();
    version += 1;
    const checkedAt = now().toISOString();
    broadcast(
      {
        kind: "problem",
        siteKey: "",
        site: {
          state: "offline",
          url: "",
          healthUrl: "",
          demo: null,
          sdk: "",
          message: "正在切换 Folio 站点…",
          checkedAt,
          urlSource: "settings",
        },
        problem: { state: "unavailable", message: "正在切换 Folio 站点…" },
        checkedAt,
        version,
      },
      [],
    );
    void getActiveSnapshot({ force: true, maxAgeMs: 0 });
  }

  function onFirstConsumerAdded() {
    if (cachedSnapshot && cachedAccess && now().getTime() - cachedSnapshot.fetchedAtMs < snapshotCacheMs) {
      ensureSseRunning();
      scheduleNextPoll();
      return;
    }
    void getActiveSnapshot({ maxAgeMs: 0 });
  }

  function onConsumerRemoved() {
    if (!hasConsumers()) {
      stopAllTimersAndStreams();
      return;
    }
    // Re-evaluate poll interval when the last board subscriber disconnects.
    if (pollTimer !== null) scheduleNextPoll();
  }

  return {
    getActiveSnapshot,
    loadBoard,
    getAccessForCurrentSite,
    subscribeBoardState(kind, listener) {
      if (stopped) return () => {};
      const wasEmpty = !hasConsumers();
      boardStateListeners.set(listener, kind);
      if (wasEmpty) {
        onFirstConsumerAdded();
      } else {
        if (lastBoardStateEvent) {
          try {
            listener(lastBoardStateEvent);
          } catch {
            // Ignore replay errors.
          }
        }
        if (kind === "board" && pollTimer !== null) {
          scheduleNextPoll();
        }
      }
      return () => {
        boardStateListeners.delete(listener);
        onConsumerRemoved();
      };
    },
    subscribeSnapshot(listener) {
      if (stopped) return () => {};
      const wasEmpty = !hasConsumers();
      snapshotListeners.add(listener);
      if (wasEmpty) {
        onFirstConsumerAdded();
      } else if (cachedSnapshot) {
        try {
          listener(cachedSnapshot, { changedTaskIds: [] });
        } catch {
          // Ignore replay errors.
        }
      }
      return () => {
        snapshotListeners.delete(listener);
        onConsumerRemoved();
      };
    },
    requestRefresh,
    notifyMutation,
    onSettingsChanged,
    invalidate() {
      generation += 1;
      invalidateCachedAccessAndSnapshot();
      sseUnsupportedSiteKey = "";
      sseUnsupportedUntilMs = 0;
    },
    isSseHealthy: () => sseHealthy,
    hasActiveConsumers: hasConsumers,
    stop() {
      stopped = true;
      boardStateListeners.clear();
      snapshotListeners.clear();
      stopAllTimersAndStreams();
      cachedAccess = null;
      cachedSnapshot = null;
      lastBoardStateEvent = null;
    },
  };
}
