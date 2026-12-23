import { FOLIO_TASK_ID_LABEL } from "../shared/task-agents.js";
import { buildFolioTaskUrl, FOLIO_BASE_URL_ENV, FOLIO_PLUGIN_HEALTH_URL_ENV, FOLIO_PLUGIN_URL_ENV, resolveEndpoints } from "../shared/url.js";
import {
  classifyWorkspaceStateTone,
  FOLIO_RUN_ID_LABEL,
  FOLIO_STAGE_ID_LABEL,
  type FolioWorkspaceStateEntry,
  type FolioWorkspaceStatesEvent,
} from "../shared/workspace-states.js";
import { resolveFolioAccess } from "./access.js";
import type { FetchLike } from "./probe.js";
import { CONFIG_URL_UNREADABLE, loadHostFolioConfig, needsConfigForUrl } from "./site.js";
import { fetchFolioTaskDetail } from "./task-agents.js";

const MAX_LOCAL_PAGES = 10;
const LOCAL_PAGE_SIZE = 100;
const DEFAULT_POLL_INTERVAL_MS = 10_000;
const DEFAULT_MAX_BACKOFF_MS = 60_000;
const DEFAULT_DEBOUNCE_MS = 250;
const DETAIL_CONCURRENCY = 3;
const DETAIL_CACHE_MAX = 200;
const NEGATIVE_CACHE_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 8_000;

export type WorkspaceAssociation = {
  workspaceId: string;
  taskId: string;
  sourceArchived: boolean;
  stageId: string;
  runId: string;
  lastActivityAt: string;
};

export type TaskSummaryEntry = {
  id: string;
  title: string;
  status: string;
  workflowState: string;
  currentStageId: string;
  currentStageName: string;
  currentStageKind: string;
  attention: {
    reason: string;
    stageName: string;
    stageKind: string;
  } | null;
};

export type WorkspaceStatesPaseoLike = {
  agents?: {
    list?: (options?: Record<string, unknown>) => Promise<{
      entries?: ReadonlyArray<{ agent?: unknown }>;
      pageInfo?: { hasMore?: boolean; nextCursor?: string | null };
    }>;
  };
  workspaces?: {
    list?: (options?: Record<string, unknown>) => Promise<{
      entries?: ReadonlyArray<{ id?: unknown; archivingAt?: unknown }>;
      pageInfo?: { hasMore?: boolean; nextCursor?: string | null };
    }>;
  };
};

export type WorkspaceStatesSettingsState =
  | {
      status: "ready";
      values: { url: string; healthUrl: string; token: string };
    }
  | {
      status: "invalid";
      error: string;
    };

type StageCacheEntry = {
  name: string;
  kind: string;
  expiresAt: number; // 0 means valid indefinitely for this (siteOrigin, taskId, stageId)
};

function jsonRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stringMap(value: unknown): Record<string, string> {
  const record = jsonRecord(value);
  if (!record) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(record)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function isTerminalTask(status: string, workflowState: string): boolean {
  return (
    status === "done" ||
    status === "closed" ||
    workflowState === "completed" ||
    workflowState === "closed"
  );
}

type RankedCandidate = WorkspaceAssociation & {
  agentId: string;
  isStage: boolean;
  activityMs: number;
};

function compareCandidates(a: RankedCandidate, b: RankedCandidate): number {
  if (a.isStage !== b.isStage) return a.isStage ? -1 : 1;
  if (a.activityMs !== b.activityMs) return b.activityMs - a.activityMs;
  if (a.lastActivityAt !== b.lastActivityAt) return b.lastActivityAt.localeCompare(a.lastActivityAt);
  return a.agentId.localeCompare(b.agentId);
}

async function listActiveWorkspaceIds(paseo: WorkspaceStatesPaseoLike | null | undefined): Promise<Set<string> | null> {
  const list = paseo?.workspaces?.list;
  if (typeof list !== "function") return null;

  const ids = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < MAX_LOCAL_PAGES; page += 1) {
    const response = await list.call(paseo?.workspaces, {
      page: cursor ? { limit: LOCAL_PAGE_SIZE, cursor } : { limit: LOCAL_PAGE_SIZE },
    });
    for (const entry of response?.entries ?? []) {
      const id = asTrimmedString(entry?.id);
      if (!id) continue;
      if (typeof entry?.archivingAt === "string" && entry.archivingAt.trim()) continue;
      ids.add(id);
    }
    const pageInfo = response?.pageInfo;
    const nextCursor = typeof pageInfo?.nextCursor === "string" ? pageInfo.nextCursor.trim() : "";
    if (!pageInfo?.hasMore || !nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return ids;
}

async function collectAgentCandidates(input: {
  paseo: WorkspaceStatesPaseoLike;
  includeArchived: boolean;
  activeWorkspaces: Set<string> | null;
  seenAgentIds: Set<string>;
  skipWorkspaces?: Set<string>;
  pools: Map<string, { active: RankedCandidate[]; archived: RankedCandidate[] }>;
}): Promise<void> {
  const list = input.paseo.agents?.list;
  if (typeof list !== "function") return;
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < MAX_LOCAL_PAGES; page += 1) {
    const response = await list.call(input.paseo.agents, {
      includeBackground: false,
      filter: { includeArchived: input.includeArchived },
      page: cursor ? { limit: LOCAL_PAGE_SIZE, cursor } : { limit: LOCAL_PAGE_SIZE },
    });
    for (const entry of response?.entries ?? []) {
      const record = jsonRecord(entry?.agent);
      if (!record) continue;
      const agentId = asTrimmedString(record.id);
      const workspaceId = asTrimmedString(record.workspaceId);
      if (!agentId || !workspaceId || input.seenAgentIds.has(agentId)) continue;
      input.seenAgentIds.add(agentId);

      if (input.activeWorkspaces && !input.activeWorkspaces.has(workspaceId)) continue;
      if (input.skipWorkspaces?.has(workspaceId)) continue;

      const labels = stringMap(record.labels);
      const taskId = asTrimmedString(labels[FOLIO_TASK_ID_LABEL]);
      if (!taskId) continue;

      const stageId = asTrimmedString(labels[FOLIO_STAGE_ID_LABEL]);
      const runId = asTrimmedString(labels[FOLIO_RUN_ID_LABEL]);
      const archivedAt = asTrimmedString(record.archivedAt);
      const lastActivityAt =
        asTrimmedString(record.lastActivityAt) ||
        asTrimmedString(record.updatedAt) ||
        asTrimmedString(record.createdAt);
      const parsedMs = Date.parse(lastActivityAt);
      const candidate: RankedCandidate = {
        agentId,
        workspaceId,
        taskId,
        sourceArchived: Boolean(archivedAt),
        stageId,
        runId,
        lastActivityAt,
        isStage: Boolean(stageId || runId),
        activityMs: Number.isFinite(parsedMs) ? parsedMs : 0,
      };
      let pool = input.pools.get(workspaceId);
      if (!pool) {
        pool = { active: [], archived: [] };
        input.pools.set(workspaceId, pool);
      }
      if (candidate.sourceArchived) pool.archived.push(candidate);
      else pool.active.push(candidate);
    }
    const pageInfo = response?.pageInfo;
    const nextCursor = typeof pageInfo?.nextCursor === "string" ? pageInfo.nextCursor.trim() : "";
    if (!pageInfo?.hasMore || !nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }
}

/**
 * Resolves `workspaceId -> taskId` exclusively from local Paseo agent labels without mutating
 * workspace metadata or labels. Scans unarchived agents first so large archived histories cannot
 * crowd out active Folio sessions, then falls back to archived agents only for unmatched workspaces.
 */
export async function resolveWorkspaceAssociations(
  paseo: WorkspaceStatesPaseoLike | null | undefined,
): Promise<Map<string, WorkspaceAssociation>> {
  const list = paseo?.agents?.list;
  const result = new Map<string, WorkspaceAssociation>();
  if (typeof list !== "function") return result;

  // Let transient `workspaces.list` failures propagate instead of treating archived workspaces as active.
  const activeWorkspaces = await listActiveWorkspaceIds(paseo);
  const pools = new Map<string, { active: RankedCandidate[]; archived: RankedCandidate[] }>();
  const seenAgentIds = new Set<string>();

  await collectAgentCandidates({
    paseo: paseo!,
    includeArchived: false,
    activeWorkspaces,
    seenAgentIds,
    pools,
  });

  const activeMatchedWorkspaces = new Set<string>();
  for (const [workspaceId, pool] of pools) {
    if (pool.active.length > 0) activeMatchedWorkspaces.add(workspaceId);
  }
  const hasUnmatchedActiveWorkspace =
    activeWorkspaces === null ||
    Array.from(activeWorkspaces).some((id) => !activeMatchedWorkspaces.has(id));

  if (hasUnmatchedActiveWorkspace) {
    await collectAgentCandidates({
      paseo: paseo!,
      includeArchived: true,
      activeWorkspaces,
      seenAgentIds,
      skipWorkspaces: activeMatchedWorkspaces,
      pools,
    });
  }

  for (const [workspaceId, pool] of pools) {
    const chosenPool = pool.active.length > 0 ? pool.active : pool.archived;
    if (chosenPool.length === 0) continue;
    chosenPool.sort(compareCandidates);
    const winner = chosenPool[0]!;
    result.set(workspaceId, {
      workspaceId,
      taskId: winner.taskId,
      sourceArchived: winner.sourceArchived,
      stageId: winner.stageId,
      runId: winner.runId,
      lastActivityAt: winner.lastActivityAt,
    });
  }

  return result;
}

/**
 * Parses `GET /api/agent/v1/tasks` and `GET /api/agent/v1/inbox` for sidebar badges.
 * Reads `currentStageName` and `currentStageKind` optionally so older Folio servers degrade cleanly.
 */
export function parseTaskSummaryMap(
  tasksBody: unknown,
  inboxBody: unknown,
): { ok: true; tasks: Map<string, TaskSummaryEntry> } | { ok: false } {
  const tasksRecord = jsonRecord(tasksBody);
  const inboxRecord = jsonRecord(inboxBody);
  const rawTasks = tasksRecord && Array.isArray(tasksRecord.tasks) ? tasksRecord.tasks : null;
  const rawInbox = inboxRecord && Array.isArray(inboxRecord.items) ? inboxRecord.items : null;
  if (!rawTasks || !rawInbox) return { ok: false };

  const attention = new Map<string, NonNullable<TaskSummaryEntry["attention"]>>();
  for (const item of rawInbox) {
    const record = jsonRecord(item);
    if (!record) return { ok: false };
    const taskId = asTrimmedString(record.taskId);
    if (!taskId) continue;
    if (!attention.has(taskId)) {
      attention.set(taskId, {
        reason: asTrimmedString(record.reason),
        stageName: asTrimmedString(record.stageName),
        stageKind: asTrimmedString(record.stageKind),
      });
    }
  }

  const tasks = new Map<string, TaskSummaryEntry>();
  for (const item of rawTasks) {
    const record = jsonRecord(item);
    if (!record) return { ok: false };
    const id = asTrimmedString(record.id);
    if (!id) continue;
    tasks.set(id, {
      id,
      title: asTrimmedString(record.title),
      status: asTrimmedString(record.status),
      workflowState: asTrimmedString(record.workflowState),
      currentStageId: asTrimmedString(record.currentStageId),
      currentStageName: asTrimmedString(record.currentStageName),
      currentStageKind: asTrimmedString(record.currentStageKind),
      attention: attention.get(id) ?? null,
    });
  }

  return { ok: true, tasks };
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

async function fetchJsonSafe(
  fetchImpl: FetchLike,
  url: string,
  token: string,
  signal: AbortSignal,
): Promise<{ ok: true; body: unknown } | { ok: false; status?: number; message: string }> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json", authorization: `Bearer ${token}` },
      redirect: "manual",
      credentials: "omit",
      signal,
    });
  } catch (error) {
    return {
      ok: false,
      message: isAbort(error, signal) ? "读取 Folio 任务超时。" : "连不上 Folio 的任务接口。",
    };
  }
  if (
    response.type === "opaqueredirect" ||
    response.status === 0 ||
    (response.status >= 300 && response.status < 400)
  ) {
    return { ok: false, message: "任务接口返回了重定向，插件不会跟随带令牌的跳转。" };
  }
  if (response.status !== 200) {
    return { ok: false, status: response.status, message: `Folio 任务接口返回 HTTP ${response.status}。` };
  }
  try {
    return { ok: true, body: await response.json() };
  } catch {
    return { ok: false, message: "Folio 返回了无法识别的任务数据。" };
  }
}

async function resolveSiteEndpointOnly(input: {
  settings: WorkspaceStatesSettingsState;
  env: NodeJS.ProcessEnv;
  readFile?: (path: string) => Promise<string>;
  home?: string;
}): Promise<{ siteUrl: string; siteError: string }> {
  if (input.settings.status !== "ready") {
    return { siteUrl: "", siteError: input.settings.error };
  }
  let configBaseUrl: string | undefined;
  if (needsConfigForUrl(input.settings.values.url, input.env)) {
    const config = await loadHostFolioConfig({
      env: input.env,
      home: input.home,
      readFile: input.readFile,
    });
    if (config.unreadable) {
      return { siteUrl: "", siteError: CONFIG_URL_UNREADABLE };
    }
    configBaseUrl = config.baseUrl;
  }
  const endpoints = resolveEndpoints({
    savedUrl: input.settings.values.url,
    savedHealthUrl: input.settings.values.healthUrl,
    envUrl: input.env[FOLIO_PLUGIN_URL_ENV],
    envHealthUrl: input.env[FOLIO_PLUGIN_HEALTH_URL_ENV],
    folioBaseUrl: input.env[FOLIO_BASE_URL_ENV],
    configBaseUrl,
  });
  if (!endpoints.ok) {
    return { siteUrl: "", siteError: endpoints.message };
  }
  return { siteUrl: endpoints.url, siteError: "" };
}

function entryTaskUrl(siteUrl: string, taskId: string): string {
  if (!siteUrl) return "";
  const built = buildFolioTaskUrl(siteUrl, taskId);
  return built.ok ? built.url : "";
}

function snapshotSignature(event: FolioWorkspaceStatesEvent): string {
  return JSON.stringify({
    siteUrl: event.siteUrl,
    siteError: event.siteError,
    folioState: event.folioState,
    folioMessage: event.folioMessage,
    items: event.items.map((item) => ({
      workspaceId: item.workspaceId,
      taskId: item.taskId,
      taskTitle: item.taskTitle,
      status: item.status,
      workflowState: item.workflowState,
      stageName: item.stageName,
      stageKind: item.stageKind,
      attentionReason: item.attentionReason,
      tone: item.tone,
      showBadge: item.showBadge,
      folioState: item.folioState,
      folioMessage: item.folioMessage,
      siteUrl: item.siteUrl,
      siteError: item.siteError,
      taskUrl: item.taskUrl,
      sourceArchived: item.sourceArchived,
    })),
  });
}

function siteOriginOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

export type WorkspaceStatesHub = {
  subscribe(
    paseo: WorkspaceStatesPaseoLike | null | undefined,
    listener: (event: FolioWorkspaceStatesEvent) => void,
  ): () => void;
  capturePaseo(paseo: WorkspaceStatesPaseoLike | null | undefined): void;
  triggerRefresh(options?: { debounced?: boolean }): void;
  flush(): Promise<void>;
  stop(): void;
};

/**
 * Single shared daemon-side state hub serving both workspace header jump buttons and all sidebar
 * `WorkspaceRowBadge` rows. Performs zero Folio HTTP calls when no subscriber is attached or when
 * no active workspace carries a `folio.task_id` label.
 */
export function createWorkspaceStatesHub(options: {
  readSettings: () => Promise<WorkspaceStatesSettingsState>;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  now?: () => Date;
  readFile?: (path: string) => Promise<string>;
  home?: string;
  pollIntervalMs?: number;
  maxBackoffMs?: number;
  debounceMs?: number;
  timeoutMs?: number;
}): WorkspaceStatesHub {
  const env = options.env ?? {};
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => new Date());
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  const listeners = new Set<(event: FolioWorkspaceStatesEvent) => void>();
  const stageCache = new Map<string, StageCacheEntry>();
  let currentSiteOrigin = "";
  let currentPaseo: WorkspaceStatesPaseoLike | null | undefined = null;
  let lastSnapshot: FolioWorkspaceStatesEvent | null = null;
  let lastSignature = "";
  let lastAssociationCount = 0;
  let consecutiveFailures = 0;

  let stopped = false;
  let running = false;
  let dirty = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let activeRun: Promise<void> | null = null;
  let activeController: AbortController | null = null;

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

  function touchStageCache(key: string, value: StageCacheEntry) {
    if (stageCache.has(key)) stageCache.delete(key);
    stageCache.set(key, value);
    if (stageCache.size > DETAIL_CACHE_MAX) {
      const oldest = stageCache.keys().next().value;
      if (oldest !== undefined) stageCache.delete(oldest);
    }
  }

  function getCachedStage(origin: string, taskId: string, stageId: string, nowMs: number): StageCacheEntry | null {
    const key = `${origin}\0${taskId}\0${stageId}`;
    const cached = stageCache.get(key);
    if (!cached) return null;
    if (cached.expiresAt !== 0 && nowMs >= cached.expiresAt) {
      stageCache.delete(key);
      return null;
    }
    return cached;
  }

  function emit(event: FolioWorkspaceStatesEvent) {
    if (stopped || listeners.size === 0) return;
    const signature = snapshotSignature(event);
    lastSnapshot = event;
    if (signature === lastSignature) return;
    lastSignature = signature;
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Subscriber errors must not break the hub.
      }
    }
  }

  function scheduleNextPoll() {
    clearPollTimer();
    if (stopped || listeners.size === 0 || lastAssociationCount === 0) return;
    const delay =
      consecutiveFailures > 0
        ? Math.min(pollIntervalMs * 2 ** Math.min(consecutiveFailures, 6), maxBackoffMs)
        : pollIntervalMs;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void runRefresh();
    }, delay);
  }

  async function resolveMissingStageNames(input: {
    siteOrigin: string;
    healthUrl: string;
    token: string;
    tasksToLookup: Array<{ taskId: string; stageId: string }>;
    nowMs: number;
    signal: AbortSignal;
  }): Promise<void> {
    if (input.tasksToLookup.length === 0 || input.signal.aborted || stopped) return;
    let index = 0;
    const workers = Array.from({ length: Math.min(DETAIL_CONCURRENCY, input.tasksToLookup.length) }, async () => {
      while (index < input.tasksToLookup.length && !input.signal.aborted && !stopped) {
        const current = input.tasksToLookup[index]!;
        index += 1;
        const key = `${input.siteOrigin}\0${current.taskId}\0${current.stageId}`;
        const detail = await fetchFolioTaskDetail({
          healthUrl: input.healthUrl,
          token: input.token,
          taskId: current.taskId,
          fetchImpl,
          timeoutMs,
          signal: input.signal,
        });
        if (input.signal.aborted || stopped || (!detail.ok && detail.aborted)) {
          return;
        }
        if (detail.ok) {
          const stage = detail.detail.stages.find((entry) => entry.id === current.stageId);
          if (stage && stage.name) {
            touchStageCache(key, {
              name: stage.name,
              kind: stage.kind ?? "",
              expiresAt: 0,
            });
          } else {
            touchStageCache(key, {
              name: "",
              kind: "",
              expiresAt: input.nowMs + NEGATIVE_CACHE_TTL_MS,
            });
          }
        } else {
          touchStageCache(key, {
            name: "",
            kind: "",
            expiresAt: input.nowMs + NEGATIVE_CACHE_TTL_MS,
          });
        }
      }
    });
    await Promise.all(workers);
  }

  async function executeSingleRefresh(): Promise<void> {
    if (stopped || listeners.size === 0) return;
    clearPollTimer();

    const controller = new AbortController();
    activeController = controller;
    const timestamp = now();
    const checkedAt = timestamp.toISOString();
    let knownAssociations: Map<string, WorkspaceAssociation> | null = null;
    let effectiveSiteUrl = "";
    let effectiveSiteError = "";

    const buildDegradedItems = (
      associations: Map<string, WorkspaceAssociation>,
      folioMessage: string,
      siteUrlValue: string,
      siteErrorValue: string,
    ) =>
      Array.from(associations.values())
        .sort((a, b) => a.workspaceId.localeCompare(b.workspaceId))
        .map(
          (assoc): FolioWorkspaceStateEntry => ({
            workspaceId: assoc.workspaceId,
            taskId: assoc.taskId,
            taskTitle: "",
            status: "",
            workflowState: "",
            stageName: "",
            stageKind: "",
            attentionReason: "",
            tone: "muted",
            showBadge: false,
            folioState: "degraded",
            folioMessage,
            siteUrl: siteUrlValue,
            siteError: siteErrorValue,
            taskUrl: entryTaskUrl(siteUrlValue, assoc.taskId),
            sourceArchived: assoc.sourceArchived,
            updatedAt: checkedAt,
          }),
        );

    try {
      const settings = await options.readSettings();
      if (controller.signal.aborted || stopped || listeners.size === 0) return;

      const endpoint = await resolveSiteEndpointOnly({
        settings,
        env,
        readFile: options.readFile,
        home: options.home,
      });
      if (controller.signal.aborted || stopped || listeners.size === 0) return;
      effectiveSiteUrl = endpoint.siteUrl;
      effectiveSiteError = endpoint.siteError;

      const associations = await resolveWorkspaceAssociations(currentPaseo);
      if (controller.signal.aborted || stopped || listeners.size === 0) return;
      knownAssociations = associations;
      lastAssociationCount = associations.size;

      // Zero Folio HTTP requests when no active workspace is linked to a Folio task.
      if (associations.size === 0) {
        consecutiveFailures = 0;
        emit({
          siteUrl: effectiveSiteUrl,
          siteError: effectiveSiteError,
          folioState: "idle",
          folioMessage: "",
          items: [],
          updatedAt: checkedAt,
        });
        return;
      }

      // Invalid/unconfigured site URL: skip network requests and surface siteError cleanly.
      if (effectiveSiteError || settings.status !== "ready") {
        consecutiveFailures += 1;
        const message =
          effectiveSiteError || (settings.status === "invalid" ? settings.error : "Folio 地址未配置。");
        emit({
          siteUrl: "",
          siteError: message,
          folioState: "degraded",
          folioMessage: message,
          items: buildDegradedItems(associations, message, "", message),
          updatedAt: checkedAt,
        });
        return;
      }

      const access = await resolveFolioAccess({
        savedUrl: settings.values.url,
        savedHealthUrl: settings.values.healthUrl,
        savedToken: settings.values.token,
        env,
        fetchImpl,
        now,
        timeoutMs,
        readFile: options.readFile,
        home: options.home,
      });
      if (controller.signal.aborted || stopped || listeners.size === 0) return;

      if (!access.ok) {
        consecutiveFailures += 1;
        const resolvedUrl = access.site.url || effectiveSiteUrl;
        const resolvedError = access.site.state === "error" ? access.site.message : "";
        emit({
          siteUrl: resolvedUrl,
          siteError: resolvedError,
          folioState: "degraded",
          folioMessage: access.problem.message,
          items: buildDegradedItems(associations, access.problem.message, resolvedUrl, resolvedError),
          updatedAt: checkedAt,
        });
        return;
      }

      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let tasksRes: Awaited<ReturnType<typeof fetchJsonSafe>>;
      let inboxRes: Awaited<ReturnType<typeof fetchJsonSafe>>;
      try {
        [tasksRes, inboxRes] = await Promise.all([
          fetchJsonSafe(fetchImpl, `${access.site.healthUrl}/api/agent/v1/tasks`, access.token, controller.signal),
          fetchJsonSafe(fetchImpl, `${access.site.healthUrl}/api/agent/v1/inbox`, access.token, controller.signal),
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (controller.signal.aborted || stopped || listeners.size === 0) return;

      if (!tasksRes.ok || !inboxRes.ok) {
        consecutiveFailures += 1;
        const message = !tasksRes.ok ? tasksRes.message : !inboxRes.ok ? inboxRes.message : "读取 Folio 任务失败。";
        emit({
          siteUrl: access.site.url,
          siteError: "",
          folioState: "degraded",
          folioMessage: message,
          items: buildDegradedItems(associations, message, access.site.url, ""),
          updatedAt: checkedAt,
        });
        return;
      }

      const parsed = parseTaskSummaryMap(tasksRes.body, inboxRes.body);
      if (!parsed.ok) {
        consecutiveFailures += 1;
        const message = "Folio 返回了无法识别的任务数据。";
        emit({
          siteUrl: access.site.url,
          siteError: "",
          folioState: "degraded",
          folioMessage: message,
          items: buildDegradedItems(associations, message, access.site.url, ""),
          updatedAt: checkedAt,
        });
        return;
      }

      consecutiveFailures = 0;
      const origin = siteOriginOf(access.site.healthUrl);
      if (origin !== currentSiteOrigin) {
        currentSiteOrigin = origin;
        stageCache.clear();
      }
      const nowMs = timestamp.getTime();

      const missingStageLookups: Array<{ taskId: string; stageId: string }> = [];
      const lookupKeys = new Set<string>();
      for (const assoc of associations.values()) {
        const task = parsed.tasks.get(assoc.taskId);
        if (!task || isTerminalTask(task.status, task.workflowState)) continue;
        const hasStageName = Boolean(task.currentStageName || task.attention?.stageName);
        if (hasStageName || !task.currentStageId) continue;
        const cached = getCachedStage(origin, task.id, task.currentStageId, nowMs);
        if (!cached) {
          const dedupKey = `${task.id}\0${task.currentStageId}`;
          if (!lookupKeys.has(dedupKey)) {
            lookupKeys.add(dedupKey);
            missingStageLookups.push({ taskId: task.id, stageId: task.currentStageId });
          }
        }
      }

      await resolveMissingStageNames({
        siteOrigin: origin,
        healthUrl: access.site.healthUrl,
        token: access.token,
        tasksToLookup: missingStageLookups,
        nowMs,
        signal: controller.signal,
      });
      if (controller.signal.aborted || stopped || listeners.size === 0) return;

      const items = Array.from(associations.values())
        .sort((a, b) => a.workspaceId.localeCompare(b.workspaceId))
        .map((assoc): FolioWorkspaceStateEntry => {
          const task = parsed.tasks.get(assoc.taskId);
          const taskUrl = entryTaskUrl(access.site.url, assoc.taskId);
          if (!task || isTerminalTask(task.status, task.workflowState)) {
            return {
              workspaceId: assoc.workspaceId,
              taskId: assoc.taskId,
              taskTitle: task?.title ?? "",
              status: task?.status ?? "",
              workflowState: task?.workflowState ?? "",
              stageName: "",
              stageKind: "",
              attentionReason: "",
              tone: "muted",
              showBadge: false,
              folioState: "ready",
              folioMessage: "",
              siteUrl: access.site.url,
              siteError: "",
              taskUrl,
              sourceArchived: assoc.sourceArchived,
              updatedAt: checkedAt,
            };
          }

          const cached = task.currentStageId ? getCachedStage(origin, task.id, task.currentStageId, nowMs) : null;
          const stageName = task.currentStageName || task.attention?.stageName || cached?.name || "";
          const stageKind = task.currentStageKind || task.attention?.stageKind || cached?.kind || "";
          const attentionReason = task.attention?.reason ?? "";
          const tone = classifyWorkspaceStateTone({
            status: task.status,
            workflowState: task.workflowState,
            attentionReason,
          });

          return {
            workspaceId: assoc.workspaceId,
            taskId: assoc.taskId,
            taskTitle: task.title,
            status: task.status,
            workflowState: task.workflowState,
            stageName,
            stageKind,
            attentionReason,
            tone,
            showBadge: true,
            folioState: "ready",
            folioMessage: "",
            siteUrl: access.site.url,
            siteError: "",
            taskUrl,
            sourceArchived: assoc.sourceArchived,
            updatedAt: checkedAt,
          };
        });

      emit({
        siteUrl: access.site.url,
        siteError: "",
        folioState: "ready",
        folioMessage: "",
        items,
        updatedAt: checkedAt,
      });
    } catch {
      if (controller.signal.aborted || stopped || listeners.size === 0) return;
      consecutiveFailures += 1;
      // Keep polling with backoff when transient daemon/settings errors prevent scanning associations.
      if (lastAssociationCount === 0) lastAssociationCount = 1;
      const message = "读取 Folio 工作区状态失败，正在重试。";
      emit({
        siteUrl: effectiveSiteUrl,
        siteError: effectiveSiteError,
        folioState: "degraded",
        folioMessage: message,
        items: knownAssociations
          ? buildDegradedItems(knownAssociations, message, effectiveSiteUrl, effectiveSiteError)
          : [],
        updatedAt: checkedAt,
      });
    } finally {
      if (activeController === controller) activeController = null;
      scheduleNextPoll();
    }
  }

  function runRefresh(): Promise<void> {
    if (stopped || listeners.size === 0) return Promise.resolve();
    if (running) {
      dirty = true;
      return activeRun ?? Promise.resolve();
    }
    running = true;
    const loop = (async () => {
      try {
        do {
          dirty = false;
          await executeSingleRefresh();
        } while (dirty && !stopped && listeners.size > 0);
      } finally {
        running = false;
        activeRun = null;
      }
    })();
    activeRun = loop;
    return loop;
  }

  function triggerRefresh(opts?: { debounced?: boolean }) {
    if (stopped || listeners.size === 0) return;
    if (opts?.debounced) {
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void runRefresh();
      }, debounceMs);
      return;
    }
    clearDebounceTimer();
    void runRefresh();
  }

  return {
    capturePaseo(paseo) {
      if (paseo) currentPaseo = paseo;
    },
    subscribe(paseo, listener) {
      if (stopped) return () => {};
      if (paseo) currentPaseo = paseo;
      const wasEmpty = listeners.size === 0;
      listeners.add(listener);
      if (wasEmpty) {
        void runRefresh();
      } else if (lastSnapshot) {
        try {
          listener(lastSnapshot);
        } catch {
          // Ignore subscriber errors on initial replay.
        }
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          clearPollTimer();
          clearDebounceTimer();
          activeController?.abort();
          activeController = null;
          dirty = false;
          // Reset dedup cache so the next subscriber always receives a fresh snapshot even if state is unchanged.
          lastSnapshot = null;
          lastSignature = "";
        }
      };
    },
    triggerRefresh,
    async flush() {
      if (debounceTimer !== null) {
        clearDebounceTimer();
        await runRefresh();
        return;
      }
      if (activeRun) await activeRun;
    },
    stop() {
      stopped = true;
      clearPollTimer();
      clearDebounceTimer();
      activeController?.abort();
      activeController = null;
      listeners.clear();
      dirty = false;
      lastSnapshot = null;
      lastSignature = "";
      stageCache.clear();
    },
  };
}
