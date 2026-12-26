import { FOLIO_SOURCE_HEADER } from "../shared/source.js";
import type {
  FolioAcceptanceAction,
  FolioReviewBriefAttachment,
  FolioReviewBriefDetail,
  FolioReviewBriefSummary,
} from "../shared/review-brief.js";
import {
  FOLIO_TASK_ID_LABEL,
  type FolioTaskAgentCounts,
  type FolioTaskAgentItem,
  type FolioTaskAgentsOutput,
} from "../shared/task-agents.js";
import { resolveFolioAccess } from "./access.js";
import { readHostIdentity } from "./host.js";
import type { FetchLike } from "./probe.js";
import {
  parseAcceptanceAction,
  parseReviewBriefAttachments,
  parseReviewBriefDetail,
  parseReviewBriefSummary,
} from "./review-briefs.js";

const MAX_LOCAL_PAGES = 10;
const LOCAL_PAGE_SIZE = 100;
export const MAX_EXTRA_LOOKUPS = 20;

const TIMEOUT_DETAIL = "读取 Folio 任务详情超时。";
const NETWORK_DETAIL = "连不上 Folio 任务详情接口。";
const REDIRECT_DETAIL = "任务详情接口返回了重定向，插件不会跟随带令牌的跳转。";
const UNAUTHORIZED_DETAIL = "令牌无效或已吊销。";
const ADMIN_DETAIL = "读取任务详情需要 Folio 的 admin 令牌。";
const LOOPBACK_DETAIL = "Folio 拒绝了任务详情请求（loopback_only）。";
const FORBIDDEN_DETAIL = "没有权限读取 Folio 任务详情。";
const NOT_FOUND_DETAIL = "Folio 站点未找到该任务。";
const UNEXPECTED_DETAIL = "Folio 返回了无法识别的任务详情数据。";

export type LocalAgentSnapshot = {
  id: string;
  provider: string;
  model: string | null;
  title: string | null;
  status: string;
  workspaceId: string | null;
  labels: Record<string, string>;
  requiresAttention: boolean;
  attentionReason: string | null;
  backgroundWorkCount: number;
  archivedAt: string | null;
  lastActivityAt: string;
};

export type ParsedFolioStage = {
  id: string;
  name: string;
  kind?: string;
  status?: string;
  roleName?: string;
  position: number | null;
  archived: boolean;
};

export type ParsedFolioRun = {
  id: string;
  taskStageId: string;
  attempt: number | null;
  kind?: string;
  status: string;
  roleName?: string;
  connectionId: string;
  paseoAgentId: string;
  paseoAgentTitle: string;
  provider: string;
  startedAt: string;
  finishedAt: string;
};

export type ParsedFolioTaskSummary = {
  projectId: string;
  projectName: string;
  status: string;
  workflowState: string;
  priority: string;
  currentStageId: string;
  currentRunId?: string | null;
  nextAction: string;
  description: string;
  updatedAt: string;
  externalUrl: string;
};

export type ParsedFolioTaskDetail = {
  taskId: string;
  taskTitle: string;
  sourceAgentId: string | null;
  task?: ParsedFolioTaskSummary;
  stages: ParsedFolioStage[];
  runs: ParsedFolioRun[];
  allRuns?: ParsedFolioRun[];
  acceptanceAction?: FolioAcceptanceAction | null;
  stageStopReason?: string | null;
  paseoPermissionPending?: boolean;
  activeBrief?: FolioReviewBriefDetail | null;
  briefs?: FolioReviewBriefSummary[];
  attachments?: FolioReviewBriefAttachment[];
};

export type PaseoAgentsListLike = {
  agents?: {
    list?: (options?: Record<string, unknown>) => Promise<{
      entries?: ReadonlyArray<{ agent?: unknown }>;
      pageInfo?: { hasMore?: boolean; nextCursor?: string | null };
    }>;
    ref?: (id: string) => {
      refresh?: () => Promise<{ agent?: unknown } | null>;
    };
  };
  hosts?: {
    list?: () => Promise<{ self?: { serverId?: unknown; label?: unknown } } | null | undefined>;
  };
};

function jsonRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asTrimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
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

/** Extracts the source Paseo AgentId from a `Paseo 来源会话` block inside a Folio task description. */
export function parseSourceAgentId(description: string): string | null {
  if (!description || !description.includes(FOLIO_SOURCE_HEADER)) return null;
  const lines = description.split(/\r?\n/);
  let inSourceBlock = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!inSourceBlock) {
      if (line === FOLIO_SOURCE_HEADER) inSourceBlock = true;
      continue;
    }
    if (!line) break;
    const match = /^AgentId[：:]\s*(\S.*)$/.exec(line);
    if (match && match[1]) {
      const id = match[1].trim();
      return id || null;
    }
  }
  return null;
}

function parseStages(raw: unknown, archived: boolean): ParsedFolioStage[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const stages: ParsedFolioStage[] = [];
  for (const entry of raw) {
    const record = jsonRecord(entry);
    if (!record) return null;
    const id = asTrimmedString(record.id);
    if (!id) continue;
    const kind = asTrimmedString(record.kind);
    const status = asTrimmedString(record.status);
    const roleName = asTrimmedString(record.roleName);
    stages.push({
      id,
      name: asTrimmedString(record.name),
      ...(kind ? { kind } : {}),
      ...(status ? { status } : {}),
      ...(roleName ? { roleName } : {}),
      position: asFiniteNumber(record.position),
      archived,
    });
  }
  return stages;
}

/** Parses `GET /api/agent/v1/tasks/:id` into task title, stages (including archived), runs, and source AgentId. */
export function parseFolioTaskDetail(
  body: unknown,
): { ok: true; detail: ParsedFolioTaskDetail } | { ok: false } {
  const root = jsonRecord(body);
  const task = root ? jsonRecord(root.task) : null;
  const taskId = task ? asTrimmedString(task.id) : "";
  if (!root || !task || !taskId) return { ok: false };

  const activeStages = parseStages(root.stages, false);
  const archivedStages = parseStages(root.archivedStages, true);
  if (!activeStages || !archivedStages) return { ok: false };

  const rawRuns = root.runs === undefined || root.runs === null ? [] : root.runs;
  if (!Array.isArray(rawRuns)) return { ok: false };

  const runs: ParsedFolioRun[] = [];
  const allRuns: ParsedFolioRun[] = [];
  for (const entry of rawRuns) {
    const record = jsonRecord(entry);
    if (!record) return { ok: false };
    const paseoAgentId = asTrimmedString(record.paseoAgentId);
    const kind = asTrimmedString(record.kind);
    const roleName = asTrimmedString(record.roleName);
    const parsedRun: ParsedFolioRun = {
      id: asTrimmedString(record.id),
      taskStageId: asTrimmedString(record.taskStageId),
      attempt: asFiniteNumber(record.attempt),
      ...(kind ? { kind } : {}),
      status: asTrimmedString(record.status),
      ...(roleName ? { roleName } : {}),
      connectionId: asTrimmedString(record.connectionId),
      paseoAgentId,
      paseoAgentTitle: asTrimmedString(record.paseoAgentTitle),
      provider: asTrimmedString(record.provider),
      startedAt: asTrimmedString(record.startedAt),
      finishedAt: asTrimmedString(record.finishedAt),
    };
    allRuns.push(parsedRun);
    if (paseoAgentId) runs.push(parsedRun);
  }

  const currentRunId = typeof task.currentRunId === "string" ? task.currentRunId.trim() || null : null;
  const acceptanceAction = parseAcceptanceAction(root.acceptanceAction);
  const stageStopReason =
    typeof root.stageStopReason === "string" ? root.stageStopReason.trim() || null : null;
  const paseoPermissionPending =
    typeof root.paseoPermissionPending === "boolean" ? root.paseoPermissionPending : undefined;
  const activeBrief = root.activeBrief ? parseReviewBriefDetail(root.activeBrief) : null;
  const briefs = Array.isArray(root.briefs)
    ? root.briefs
        .map((item) => parseReviewBriefSummary(item))
        .filter((item): item is FolioReviewBriefSummary => item !== null)
    : undefined;
  const attachments = Array.isArray(root.attachments)
    ? parseReviewBriefAttachments(root.attachments)
    : undefined;

  return {
    ok: true,
    detail: {
      taskId,
      taskTitle: asTrimmedString(task.title),
      sourceAgentId: parseSourceAgentId(asTrimmedString(task.description)),
      task: {
        projectId: asTrimmedString(task.projectId),
        projectName: asTrimmedString(task.projectName),
        status: asTrimmedString(task.status),
        workflowState: asTrimmedString(task.workflowState),
        priority: asTrimmedString(task.priority),
        currentStageId: asTrimmedString(task.currentStageId),
        ...(currentRunId !== null ? { currentRunId } : {}),
        nextAction: asTrimmedString(task.nextAction),
        description: asTrimmedString(task.description),
        updatedAt: asTrimmedString(task.updatedAt),
        externalUrl: asTrimmedString(task.externalUrl),
      },
      stages: [...activeStages, ...archivedStages],
      runs,
      allRuns,
      ...(root.acceptanceAction !== undefined ? { acceptanceAction } : {}),
      ...(root.stageStopReason !== undefined ? { stageStopReason } : {}),
      ...(paseoPermissionPending !== undefined ? { paseoPermissionPending } : {}),
      ...(root.activeBrief !== undefined ? { activeBrief } : {}),
      ...(briefs !== undefined ? { briefs } : {}),
      ...(attachments !== undefined ? { attachments } : {}),
    },
  };
}

function normalizeLocalAgent(raw: unknown): LocalAgentSnapshot | null {
  const record = jsonRecord(raw);
  const id = record ? asTrimmedString(record.id) : "";
  if (!record || !id) return null;
  const bg = jsonRecord(record.backgroundWork);
  const bgCount = bg ? asFiniteNumber(bg.count) : null;
  return {
    id,
    provider: asTrimmedString(record.provider),
    model: typeof record.model === "string" ? record.model.trim() || null : null,
    title: typeof record.title === "string" ? record.title.trim() || null : null,
    status: asTrimmedString(record.status),
    workspaceId: typeof record.workspaceId === "string" ? record.workspaceId.trim() || null : null,
    labels: stringMap(record.labels),
    requiresAttention: record.requiresAttention === true,
    attentionReason: typeof record.attentionReason === "string" ? record.attentionReason.trim() || null : null,
    backgroundWorkCount: bgCount ?? 0,
    archivedAt: typeof record.archivedAt === "string" ? record.archivedAt.trim() || null : null,
    lastActivityAt: asTrimmedString(record.lastActivityAt) || asTrimmedString(record.updatedAt) || asTrimmedString(record.createdAt),
  };
}

/** Lists all active and archived non-background agents on this host matching `folio.task_id`. */
export async function collectLocalTaskAgents(input: {
  paseo: PaseoAgentsListLike | null | undefined;
  taskId: string;
}): Promise<LocalAgentSnapshot[]> {
  const list = input.paseo?.agents?.list;
  if (typeof list !== "function") return [];

  const results: LocalAgentSnapshot[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < MAX_LOCAL_PAGES; page += 1) {
    const response = await list.call(input.paseo?.agents, {
      includeBackground: false,
      filter: {
        labels: { [FOLIO_TASK_ID_LABEL]: input.taskId },
        includeArchived: true,
      },
      page: cursor ? { limit: LOCAL_PAGE_SIZE, cursor } : { limit: LOCAL_PAGE_SIZE },
    });
    for (const entry of response?.entries ?? []) {
      const normalized = normalizeLocalAgent(entry?.agent);
      if (!normalized) continue;
      if (normalized.labels[FOLIO_TASK_ID_LABEL] !== input.taskId) continue;
      if (seenIds.has(normalized.id)) continue;
      seenIds.add(normalized.id);
      results.push(normalized);
    }
    const pageInfo = response?.pageInfo;
    const nextCursor = typeof pageInfo?.nextCursor === "string" ? pageInfo.nextCursor.trim() : "";
    if (!pageInfo?.hasMore || !nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return results;
}

export async function fetchSingleLocalAgent(
  paseo: PaseoAgentsListLike | null | undefined,
  agentId: string,
): Promise<LocalAgentSnapshot | null> {
  const refFn = paseo?.agents?.ref;
  if (typeof refFn !== "function") return null;
  try {
    const handle = refFn.call(paseo?.agents, agentId);
    if (!handle || typeof handle.refresh !== "function") return null;
    const refreshed = await handle.refresh();
    return normalizeLocalAgent(refreshed?.agent);
  } catch {
    return null;
  }
}

function errorCode(body: unknown): string {
  const record = jsonRecord(body);
  const error = record ? jsonRecord(record.error) : null;
  return typeof error?.code === "string" ? error.code : "";
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

export type FolioDetailFetchErrorCode = "unauthorized" | "forbidden" | "not_found" | "transient";

export async function fetchFolioTaskDetail(input: {
  healthUrl: string;
  token: string;
  taskId: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<
  | { ok: true; detail: ParsedFolioTaskDetail }
  | { ok: false; message: string; code?: FolioDetailFetchErrorCode; aborted?: boolean }
> {
  if (input.signal?.aborted) {
    return { ok: false, message: TIMEOUT_DETAIL, aborted: true };
  }
  const timeoutMs = input.timeoutMs ?? 8_000;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  input.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchImpl = input.fetchImpl ?? fetch;
  try {
    let response: Response;
    try {
      response = await fetchImpl(
        `${input.healthUrl}/api/agent/v1/tasks/${encodeURIComponent(input.taskId)}`,
        {
          method: "GET",
          headers: { accept: "application/json", authorization: `Bearer ${input.token}` },
          redirect: "manual",
          credentials: "omit",
          signal: controller.signal,
        },
      );
    } catch (error) {
      const externallyAborted = Boolean(input.signal?.aborted);
      return {
        ok: false,
        message: isAbort(error, controller.signal) ? TIMEOUT_DETAIL : NETWORK_DETAIL,
        ...(externallyAborted ? { aborted: true } : {}),
      };
    }
    if (
      response.type === "opaqueredirect" ||
      response.status === 0 ||
      (response.status >= 300 && response.status < 400)
    ) {
      return { ok: false, message: REDIRECT_DETAIL };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      if (isAbort(error, controller.signal)) {
        const externallyAborted = Boolean(input.signal?.aborted);
        return { ok: false, message: TIMEOUT_DETAIL, ...(externallyAborted ? { aborted: true } : {}) };
      }
      if (error instanceof SyntaxError) {
        if (response.status === 200) return { ok: false, message: UNEXPECTED_DETAIL, code: "transient" };
        return {
          ok: false,
          message: classifyStatus(response.status, ""),
          code: classifyStatusCode(response.status),
        };
      }
      return { ok: false, message: NETWORK_DETAIL, code: "transient" };
    }
    if (response.status !== 200) {
      return {
        ok: false,
        message: classifyStatus(response.status, errorCode(body)),
        code: classifyStatusCode(response.status),
      };
    }
    const parsed = parseFolioTaskDetail(body);
    if (!parsed.ok) return { ok: false, message: UNEXPECTED_DETAIL };
    return parsed;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onExternalAbort);
  }
}

function classifyStatusCode(status: number): FolioDetailFetchErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  return "transient";
}

function classifyStatus(status: number, code: string): string {
  if (status === 401) return UNAUTHORIZED_DETAIL;
  if (status === 403) {
    if (code === "admin_required") return ADMIN_DETAIL;
    if (code === "loopback_only") return LOOPBACK_DETAIL;
    return FORBIDDEN_DETAIL;
  }
  if (status === 404) return NOT_FOUND_DETAIL;
  if (status >= 500 && status < 600) return `Folio 接口暂时不可用（HTTP ${status}）。`;
  return `${UNEXPECTED_DETAIL}（HTTP ${status}）`;
}

function runSortKey(run: ParsedFolioRun): number {
  const attempt = run.attempt ?? 0;
  const ts = Date.parse(run.finishedAt || run.startedAt || "");
  return attempt * 1e15 + (Number.isFinite(ts) ? ts : 0);
}

function compareItems(a: FolioTaskAgentItem, b: FolioTaskAgentItem): number {
  const kindRank = (kind: FolioTaskAgentItem["kind"]) => (kind === "source" ? 0 : kind === "stage" ? 1 : 2);
  const byKind = kindRank(a.kind) - kindRank(b.kind);
  if (byKind !== 0) return byKind;
  if (a.kind === "stage") {
    const posA = a.stagePosition ?? Number.MAX_SAFE_INTEGER;
    const posB = b.stagePosition ?? Number.MAX_SAFE_INTEGER;
    if (posA !== posB) return posA - posB;
    const attA = a.attempt ?? 0;
    const attB = b.attempt ?? 0;
    if (attA !== attB) return attA - attB;
    const timeCmp = a.lastActivityAt.localeCompare(b.lastActivityAt);
    if (timeCmp !== 0) return timeCmp;
    return a.agentId.localeCompare(b.agentId);
  }
  const byTime = b.lastActivityAt.localeCompare(a.lastActivityAt);
  if (byTime !== 0) return byTime;
  return a.agentId.localeCompare(b.agentId);
}

function computeCounts(items: readonly FolioTaskAgentItem[]): FolioTaskAgentCounts {
  let local = 0;
  let running = 0;
  let attention = 0;
  let error = 0;
  let archived = 0;
  let remote = 0;
  for (const item of items) {
    if (item.availability === "local") {
      local += 1;
      if (item.paseoStatus === "running" || item.paseoStatus === "initializing") running += 1;
      if (item.requiresAttention) attention += 1;
      if (item.paseoStatus === "error") error += 1;
    } else if (item.availability === "remote") {
      remote += 1;
    }
    if (item.archivedAt) archived += 1;
  }
  return { total: items.length, local, running, attention, error, archived, remote };
}

/** Merges local Paseo agents with optional Folio task detail into a sorted, deduplicated view model. */
export function mergeTaskAgents(input: {
  taskId: string;
  currentAgentId?: string;
  hostLabel: string;
  folioUrl: string;
  folioState: "ready" | "degraded";
  folioMessage: string;
  localAgents: readonly LocalAgentSnapshot[];
  extraLocalSnapshots?: ReadonlyMap<string, LocalAgentSnapshot>;
  folioDetail: ParsedFolioTaskDetail | null;
}): FolioTaskAgentsOutput {
  const currentId = input.currentAgentId?.trim() ?? "";
  const localById = new Map<string, LocalAgentSnapshot>();
  if (input.extraLocalSnapshots) {
    for (const [id, snap] of input.extraLocalSnapshots) {
      localById.set(id, snap);
    }
  }
  for (const snap of input.localAgents) {
    localById.set(snap.id, snap);
  }

  const stageById = new Map<string, ParsedFolioStage>();
  const latestRunByAgent = new Map<string, ParsedFolioRun>();
  const localConnectionIds = new Set<string>();

  if (input.folioDetail) {
    for (const stage of input.folioDetail.stages) {
      stageById.set(stage.id, stage);
    }
    for (const run of input.folioDetail.runs) {
      if (run.connectionId && localById.has(run.paseoAgentId)) {
        localConnectionIds.add(run.connectionId);
      }
      const prev = latestRunByAgent.get(run.paseoAgentId);
      if (!prev || runSortKey(run) >= runSortKey(prev)) {
        latestRunByAgent.set(run.paseoAgentId, run);
      }
    }
  }

  const items: FolioTaskAgentItem[] = [];
  const usedIds = new Set<string>();

  for (const [agentId, run] of latestRunByAgent) {
    const local = localById.get(agentId) ?? null;
    const stage = stageById.get(run.taskStageId) ?? null;
    let availability: FolioTaskAgentItem["availability"] = "local";
    let unavailableReason = "";
    if (!local) {
      if (run.connectionId && localConnectionIds.size > 0 && !localConnectionIds.has(run.connectionId)) {
        availability = "remote";
        unavailableReason = "该会话位于其他主机，无法在当前主机打开";
      } else if (run.connectionId && localConnectionIds.has(run.connectionId)) {
        availability = "unavailable";
        unavailableReason = "当前主机未找到该会话（可能已删除）";
      } else {
        availability = "unavailable";
        unavailableReason = "未在当前主机找到该会话（可能位于其他主机或已删除）";
      }
    }
    usedIds.add(agentId);
    items.push({
      agentId,
      kind: "stage",
      availability,
      isCurrent: Boolean(currentId && agentId === currentId),
      title: local?.title || run.paseoAgentTitle || stage?.name || agentId.slice(0, 8),
      stageName: stage?.name ?? "",
      stagePosition: stage?.position ?? null,
      stageArchived: stage?.archived ?? false,
      attempt: run.attempt,
      runId: run.id,
      runStatus: run.status,
      paseoStatus: local?.status ?? "",
      requiresAttention: local?.requiresAttention ?? false,
      attentionReason: local?.attentionReason ?? "",
      backgroundWorkCount: local?.backgroundWorkCount ?? 0,
      provider: local?.provider || run.provider || "",
      model: local?.model ?? "",
      workspaceId: local?.workspaceId ?? "",
      archivedAt: local?.archivedAt ?? "",
      lastActivityAt: local?.lastActivityAt || run.finishedAt || run.startedAt || "",
      connectionId: run.connectionId,
      unavailableReason,
    });
  }

  const sourceAgentId = input.folioDetail?.sourceAgentId ?? null;
  if (sourceAgentId && !usedIds.has(sourceAgentId)) {
    const local = localById.get(sourceAgentId) ?? null;
    usedIds.add(sourceAgentId);
    items.push({
      agentId: sourceAgentId,
      kind: "source",
      availability: local ? "local" : "unavailable",
      isCurrent: Boolean(currentId && sourceAgentId === currentId),
      title: local?.title || "来源会话",
      stageName: "",
      stagePosition: null,
      stageArchived: false,
      attempt: null,
      runId: "",
      runStatus: "",
      paseoStatus: local?.status ?? "",
      requiresAttention: local?.requiresAttention ?? false,
      attentionReason: local?.attentionReason ?? "",
      backgroundWorkCount: local?.backgroundWorkCount ?? 0,
      provider: local?.provider ?? "",
      model: local?.model ?? "",
      workspaceId: local?.workspaceId ?? "",
      archivedAt: local?.archivedAt ?? "",
      lastActivityAt: local?.lastActivityAt ?? "",
      connectionId: "",
      unavailableReason: local ? "" : "来源会话不在当前主机或已删除",
    });
  }

  for (const local of input.localAgents) {
    if (usedIds.has(local.id)) continue;
    usedIds.add(local.id);
    items.push({
      agentId: local.id,
      kind: "related",
      availability: "local",
      isCurrent: Boolean(currentId && local.id === currentId),
      title: local.title || local.id.slice(0, 8),
      stageName: "",
      stagePosition: null,
      stageArchived: false,
      attempt: null,
      runId: "",
      runStatus: "",
      paseoStatus: local.status,
      requiresAttention: local.requiresAttention,
      attentionReason: local.attentionReason ?? "",
      backgroundWorkCount: local.backgroundWorkCount,
      provider: local.provider,
      model: local.model ?? "",
      workspaceId: local.workspaceId ?? "",
      archivedAt: local.archivedAt ?? "",
      lastActivityAt: local.lastActivityAt,
      connectionId: "",
      unavailableReason: "",
    });
  }

  items.sort(compareItems);
  return {
    taskId: input.taskId,
    taskTitle: input.folioDetail?.taskTitle ?? "",
    folioState: input.folioState,
    folioMessage: input.folioMessage,
    folioUrl: input.folioUrl,
    hostLabel: input.hostLabel,
    items,
    counts: computeCounts(items),
  };
}

/** Loads linked agents for a Folio task by fusing local Paseo agents and Folio task detail with graceful degradation. */
export async function loadFolioTaskAgents(input: {
  taskId: string;
  currentAgentId?: string;
  savedUrl: string;
  savedHealthUrl: string;
  savedToken: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  now?: () => Date;
  timeoutMs?: number;
  taskTimeoutMs?: number;
  readFile?: (path: string) => Promise<string>;
  home?: string;
  paseo: PaseoAgentsListLike | null | undefined;
}): Promise<FolioTaskAgentsOutput> {
  const taskId = input.taskId.trim();
  const [host, localAgents, folioOutcome] = await Promise.all([
    readHostIdentity(input.paseo),
    collectLocalTaskAgents({ paseo: input.paseo, taskId }).catch((error: unknown) => {
      console.error("[folio] failed to list local task agents:", error instanceof Error ? error.message : String(error));
      return [] as LocalAgentSnapshot[];
    }),
    (async () => {
      const access = await resolveFolioAccess({
        savedUrl: input.savedUrl,
        savedHealthUrl: input.savedHealthUrl,
        savedToken: input.savedToken,
        env: input.env,
        fetchImpl: input.fetchImpl,
        now: input.now,
        timeoutMs: input.timeoutMs,
        readFile: input.readFile,
        home: input.home,
      });
      if (!access.ok) {
        return {
          folioState: "degraded" as const,
          folioMessage: access.problem.message,
          folioUrl: access.site.url,
          detail: null as ParsedFolioTaskDetail | null,
        };
      }
      const detail = await fetchFolioTaskDetail({
        healthUrl: access.site.healthUrl,
        token: access.token,
        taskId,
        fetchImpl: input.fetchImpl,
        timeoutMs: input.taskTimeoutMs,
      });
      if (!detail.ok) {
        return {
          folioState: "degraded" as const,
          folioMessage: detail.message,
          folioUrl: access.site.url,
          detail: null as ParsedFolioTaskDetail | null,
        };
      }
      return {
        folioState: "ready" as const,
        folioMessage: "",
        folioUrl: access.site.url,
        detail: detail.detail,
      };
    })(),
  ]);

  const knownIds = new Set(localAgents.map((a) => a.id));
  const candidateIds: string[] = [];
  if (folioOutcome.detail) {
    if (folioOutcome.detail.sourceAgentId && !knownIds.has(folioOutcome.detail.sourceAgentId)) {
      candidateIds.push(folioOutcome.detail.sourceAgentId);
    }
    for (const run of folioOutcome.detail.runs) {
      if (!knownIds.has(run.paseoAgentId) && !candidateIds.includes(run.paseoAgentId)) {
        candidateIds.push(run.paseoAgentId);
      }
    }
  }

  const extraLocalSnapshots = new Map<string, LocalAgentSnapshot>();
  const toLookup = candidateIds.slice(0, MAX_EXTRA_LOOKUPS);
  if (toLookup.length > 0 && typeof input.paseo?.agents?.ref === "function") {
    const settled = await Promise.all(
      toLookup.map(async (id) => ({ id, snap: await fetchSingleLocalAgent(input.paseo, id) })),
    );
    for (const entry of settled) {
      if (entry.snap) extraLocalSnapshots.set(entry.id, entry.snap);
    }
  }

  return mergeTaskAgents({
    taskId,
    currentAgentId: input.currentAgentId,
    hostLabel: host.hostLabel || host.hostId || "",
    folioUrl: folioOutcome.folioUrl,
    folioState: folioOutcome.folioState,
    folioMessage: folioOutcome.folioMessage,
    localAgents,
    extraLocalSnapshots,
    folioDetail: folioOutcome.detail,
  });
}
