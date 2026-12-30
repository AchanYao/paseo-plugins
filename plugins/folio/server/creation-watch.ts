import { randomUUID } from "node:crypto";
import type { FolioWakeStatus } from "../shared/contract.js";
import { hasFolioStageLabel } from "../shared/wake.js";
import { readHostIdentity } from "./host.js";
import type { FetchLike } from "./probe.js";

export const REGISTERED_WAKE_NOTE =
  "已由 Folio 登记提醒：需要人工处理或到达终态后排队通知原对话。";
export const UNVERIFIED_CALLER_WAKE_NOTE =
  "当前入口无法核验发起会话身份，未自动登记提醒；如需提醒请在目标会话中手动订阅该任务。";
export const OLD_SITE_WAKE_NOTE =
  "当前 Folio 站点不支持建单提醒交接，任务已创建但未登记提醒。";
export const MISSING_WATCH_PERMISSION_WAKE_NOTE =
  "当前访问令牌缺少提醒权限（session_watches:write），任务已创建但未登记提醒。";
export const UNKNOWN_WATCH_PERMISSION_WAKE_NOTE =
  "未能确认站点提醒权限，任务已创建但未登记提醒。";

const MAX_ID_LENGTH = 200;
const MAX_AGENT_LIST_PAGES = 20;
const DEFAULT_CALLER_VERIFY_TIMEOUT_MS = 3_000;

export type TrustedToolCaller = {
  agentId: string;
  background?: boolean;
  hostId?: string;
  hostLookupAttempted?: boolean;
};

export type VerifiedCreationWatchSource = {
  serverId: string;
  paseoAgentId: string;
  connectionId?: string;
};

export type CreationWatchOutcome = {
  wakeRegistered: boolean;
  wakeStatus: FolioWakeStatus;
  wakeNote: string;
};

export type CreationWatchIntent = {
  handoffId: string;
  siteId: string;
  serverId: string;
  paseoAgentId: string;
  connectionId?: string;
  wakeEnabled: true;
};

export type ParsedCreationWatchReceipt = {
  handoffId: string;
  result: "accepted" | "ignored" | "pending";
  reason: string | null;
  taskId: string | null;
};

type AgentRecordLike = {
  id?: unknown;
  archivedAt?: unknown;
  background?: unknown;
  labels?: unknown;
};

type PaseoAgentHandleLike = {
  refresh?: (requestId?: string) => Promise<unknown>;
};

type PaseoAgentsLike = {
  ref?: (agentId: string) => PaseoAgentHandleLike | null | undefined;
  list?: (opts?: { page?: { cursor?: string; limit?: number } }) => Promise<unknown>;
};

type PaseoWithAgentsLike = {
  hosts?: { list?: () => Promise<{ self?: { serverId?: unknown; label?: unknown } } | null | undefined> };
  agents?: PaseoAgentsLike;
};

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function cleanExactId(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.length > MAX_ID_LENGTH || hasControlChar(trimmed)) {
    return "";
  }
  return trimmed;
}

function jsonRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function extractLabels(raw: unknown): Record<string, string | undefined> | null {
  const rec = jsonRecord(raw);
  if (!rec) return null;
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function unwrapAgentCandidate(raw: unknown): AgentRecordLike | null {
  const rec = jsonRecord(raw);
  if (!rec) return null;
  const inner = jsonRecord(rec.agent);
  if (inner) return inner as AgentRecordLike;
  return rec as AgentRecordLike;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  const ms = Math.max(50, timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("caller_verify_timeout")), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function lookupLiveAgentExact(
  agents: PaseoAgentsLike,
  agentId: string,
  timeoutMs: number,
): Promise<{ status: "found"; agent: AgentRecordLike } | { status: "not_found" } | { status: "unavailable" }> {
  // Primary path for @getpaseo/client 0.22.1: single-session refresh without scanning unrelated sessions.
  if (typeof agents.ref === "function") {
    try {
      const handle = agents.ref(agentId);
      if (handle && typeof handle.refresh === "function") {
        const raw = await withTimeout(handle.refresh(), timeoutMs);
        if (raw === null || raw === undefined) return { status: "not_found" };
        const candidate = unwrapAgentCandidate(raw);
        if (candidate && typeof candidate.id === "string" && candidate.id === agentId) {
          return { status: "found", agent: candidate };
        }
        return { status: "not_found" };
      }
    } catch {
      return { status: "unavailable" };
    }
  }
  // Fallback for minimal test doubles that only expose SDK-shaped `agents.list({ page: { cursor, limit } })`.
  if (typeof agents.list !== "function") {
    return { status: "unavailable" };
  }
  const deadline = Date.now() + Math.max(50, timeoutMs);
  try {
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    for (let page = 0; page < MAX_AGENT_LIST_PAGES; page += 1) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { status: "unavailable" };
      const res = await withTimeout(
        agents.list(cursor ? { page: { cursor, limit: 100 } } : { page: { limit: 100 } }),
        remaining,
      );
      const rec = jsonRecord(res);
      const items = Array.isArray(res)
        ? res
        : Array.isArray(rec?.entries)
          ? rec.entries
          : Array.isArray(rec?.agents)
            ? rec.agents
            : null;
      if (!items) return { status: "unavailable" };
      for (const entry of items) {
        const candidate = unwrapAgentCandidate(entry);
        if (candidate && typeof candidate.id === "string" && candidate.id === agentId) {
          return { status: "found", agent: candidate };
        }
      }
      const pageInfo = jsonRecord(rec?.pageInfo);
      const hasMore = pageInfo?.hasMore === true;
      const nextCursor = typeof pageInfo?.nextCursor === "string" ? pageInfo.nextCursor.trim() : "";
      if (!hasMore || !nextCursor || seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }
    return { status: "not_found" };
  } catch {
    return { status: "unavailable" };
  }
}

/**
 * Verifies a host-trusted tool caller (`context.agent`) against the daemon host identity
 * and live non-archived, non-background, non-stage session snapshot via single-session
 * `agents.ref(id).refresh()` with a bounded timeout. Fails closed for watch registration
 * without ever blocking task creation.
 */
export async function verifyTrustedToolCaller(
  paseo: unknown,
  caller: TrustedToolCaller | null | undefined,
  options?: { timeoutMs?: number },
): Promise<{ ok: true; source: VerifiedCreationWatchSource } | { ok: false; note: string }> {
  if (!caller) {
    return { ok: false, note: UNVERIFIED_CALLER_WAKE_NOTE };
  }
  if (caller.background === true) {
    return { ok: false, note: "后台会话不支持自动登记提醒。" };
  }
  const paseoAgentId = cleanExactId(caller.agentId);
  if (!paseoAgentId) {
    return { ok: false, note: "无法核验当前会话编号，未登记提醒。" };
  }
  const timeoutMs = options?.timeoutMs ?? DEFAULT_CALLER_VERIFY_TIMEOUT_MS;
  let serverId: string;
  if (caller.hostLookupAttempted) {
    serverId = cleanExactId(caller.hostId);
    if (!serverId) {
      return { ok: false, note: "核验当前宿主身份超时或不可用，未登记提醒。" };
    }
  } else {
    let host: { hostId?: string; hostLabel?: string };
    try {
      host = await readHostIdentity(paseo, { timeoutMs });
    } catch {
      return { ok: false, note: "核验当前宿主身份超时，未登记提醒。" };
    }
    serverId = cleanExactId(host.hostId);
    if (!serverId) {
      return { ok: false, note: "无法核验当前宿主身份，未登记提醒。" };
    }
  }
  const agents = (paseo as PaseoWithAgentsLike | null | undefined)?.agents;
  if (!agents) {
    return { ok: false, note: "无法核验当前会话状态，未登记提醒。" };
  }
  const lookup = await lookupLiveAgentExact(agents, paseoAgentId, timeoutMs);
  if (lookup.status === "unavailable") {
    return { ok: false, note: "无法核验当前会话状态，未登记提醒。" };
  }
  if (lookup.status === "not_found") {
    return { ok: false, note: "未找到当前会话，未登记提醒。" };
  }
  const live = lookup.agent;
  if (typeof live.archivedAt === "string" ? live.archivedAt.trim().length > 0 : Boolean(live.archivedAt)) {
    return { ok: false, note: "当前会话已归档，未登记提醒。" };
  }
  if (live.background === true) {
    return { ok: false, note: "后台会话不支持自动登记提醒。" };
  }
  if (hasFolioStageLabel(extractLabels(live.labels))) {
    return { ok: false, note: "Folio 阶段会话不支持自动登记提醒。" };
  }
  return {
    ok: true,
    source: { serverId, paseoAgentId },
  };
}

export function buildCreationWatchIntent(input: {
  siteId: string;
  serverId: string;
  paseoAgentId: string;
  connectionId?: string;
}): CreationWatchIntent {
  return {
    handoffId: `cwh_${randomUUID().replace(/-/g, "")}`,
    siteId: input.siteId,
    serverId: input.serverId,
    paseoAgentId: input.paseoAgentId,
    ...(input.connectionId ? { connectionId: input.connectionId } : {}),
    wakeEnabled: true,
  };
}

function boundedSignal(timeoutMs: number, external?: AbortSignal): {
  signal: AbortSignal;
  timedOut: () => boolean;
  canceled: () => boolean;
  cleanup: () => void;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(100, timeoutMs));
  const onAbort = () => controller.abort();
  if (external?.aborted) controller.abort();
  else external?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    canceled: () => Boolean(external?.aborted) && !timedOut,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
    },
  };
}

/**
 * Checks whether the current bearer token proves `kind === "client"` with `session_watches:write`.
 * Never blocks task creation: any failure simply omits `creationWatchIntent`.
 */
export async function checkTokenCreationWatchPermission(input: {
  healthUrl: string;
  token: string;
  fetchImpl: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: () => Date;
}): Promise<
  | { status: "allowed" }
  | { status: "missing_permission"; note: string }
  | { status: "unknown"; note: string }
> {
  const timing = boundedSignal(input.timeoutMs ?? 3_000, input.signal);
  try {
    const response = await input.fetchImpl(`${input.healthUrl}/api/agent/v1/token`, {
      method: "GET",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${input.token}`,
      },
      redirect: "manual",
      credentials: "omit",
      signal: timing.signal,
    });
    if (
      response.type === "opaqueredirect" ||
      response.status === 0 ||
      response.status !== 200
    ) {
      return { status: "unknown", note: UNKNOWN_WATCH_PERMISSION_WAKE_NOTE };
    }
    const body = await response.json();
    const record = jsonRecord(body);
    if (!record) return { status: "unknown", note: UNKNOWN_WATCH_PERMISSION_WAKE_NOTE };
    if (record.kind !== "client" || typeof record.id !== "string" || !record.id.trim()) {
      return { status: "missing_permission", note: MISSING_WATCH_PERMISSION_WAKE_NOTE };
    }
    if (!Array.isArray(record.permissions)) {
      return { status: "unknown", note: UNKNOWN_WATCH_PERMISSION_WAKE_NOTE };
    }
    const nowMs = (input.now ?? (() => new Date()))().getTime();
    if (typeof record.expiresAt === "string" && record.expiresAt.trim()) {
      const expiresMs = Date.parse(record.expiresAt);
      if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
        return {
          status: "missing_permission",
          note: "当前访问令牌已过期，任务已创建但未登记提醒。",
        };
      }
    }
    if (record.permissions.includes("session_watches:write")) {
      return { status: "allowed" };
    }
    return { status: "missing_permission", note: MISSING_WATCH_PERMISSION_WAKE_NOTE };
  } catch {
    return { status: "unknown", note: UNKNOWN_WATCH_PERMISSION_WAKE_NOTE };
  } finally {
    timing.cleanup();
  }
}

const CONTRADICTORY_CREATE_KEYS = new Set([
  "task",
  "taskId",
  "started",
  "startError",
  "run",
  "creationWatch",
  "skippedStageIds",
  "labelSync",
]);

/**
 * Recursively detects non-2xx responses that contradictorily include task creation
 * or start evidence anywhere in the payload (including nested `error.details`).
 */
export function hasContradictoryTaskEvidence(body: unknown, depth = 0): boolean {
  if (depth > 8 || body === null || body === undefined) return false;
  if (Array.isArray(body)) {
    return body.some((item) => hasContradictoryTaskEvidence(item, depth + 1));
  }
  const rec = jsonRecord(body);
  if (!rec) return false;
  for (const [key, value] of Object.entries(rec)) {
    if (CONTRADICTORY_CREATE_KEYS.has(key)) return true;
    if (hasContradictoryTaskEvidence(value, depth + 1)) return true;
  }
  return false;
}

export function parseCreationWatchReceipt(raw: unknown): ParsedCreationWatchReceipt | null {
  const rec = jsonRecord(raw);
  if (!rec) return null;
  const handoffId = typeof rec.handoffId === "string" ? rec.handoffId.trim() : "";
  if (!handoffId) return null;
  const result = rec.result;
  if (result !== "accepted" && result !== "ignored" && result !== "pending") return null;
  let reason: string | null = null;
  if (rec.reason !== undefined && rec.reason !== null) {
    if (typeof rec.reason !== "string") return null;
    reason = rec.reason.trim() || null;
  }
  let taskId: string | null = null;
  if (rec.taskId !== undefined && rec.taskId !== null) {
    if (typeof rec.taskId !== "string") return null;
    taskId = rec.taskId.trim() || null;
  }
  return { handoffId, result, reason, taskId };
}

export function formatIgnoredWatchReason(reason: string | null): string {
  switch (reason) {
    case "self_attached":
      return "当前会话已直接关联到任务阶段，不再注册游离会话完成唤醒。";
    case "ended":
      return "任务已到达终态，未登记提醒。";
    case "expired":
      return "提醒有效期已过，未登记提醒。";
    case "proof_expired":
      return "建单提醒证明已过期，未登记提醒。";
    case "canceled_before_commit":
      return "提醒激活前已失效，未登记提醒。";
    case "task_missing":
      return "激活时未找到对应任务，未登记提醒。";
    default:
      return "站点未采纳本次建单提醒，未登记提醒。";
  }
}

export function resolveInitialCreationWatchOutcome(input: {
  rawReceipt: unknown;
  expectedHandoffId: string;
  expectedTaskId: string;
}):
  | { action: "done"; outcome: CreationWatchOutcome }
  | { action: "activate"; handoffId: string } {
  if (input.rawReceipt === undefined || input.rawReceipt === null) {
    return {
      action: "done",
      outcome: {
        wakeRegistered: false,
        wakeStatus: "not_registered",
        wakeNote: "任务已创建，但站点未返回建单提醒回执，未登记提醒。",
      },
    };
  }
  const receipt = parseCreationWatchReceipt(input.rawReceipt);
  if (
    !receipt ||
    receipt.handoffId !== input.expectedHandoffId ||
    !receipt.taskId ||
    receipt.taskId !== input.expectedTaskId
  ) {
    return {
      action: "done",
      outcome: {
        wakeRegistered: false,
        wakeStatus: "unknown",
        wakeNote: "任务已创建，但站点返回的提醒回执错配或损坏，已跳过激活；提醒登记结果未知，请到 Folio 核对。",
      },
    };
  }
  if (receipt.result === "accepted") {
    return {
      action: "done",
      outcome: {
        wakeRegistered: true,
        wakeStatus: "registered",
        wakeNote: REGISTERED_WAKE_NOTE,
      },
    };
  }
  if (receipt.result === "ignored") {
    return {
      action: "done",
      outcome: {
        wakeRegistered: false,
        wakeStatus: "not_registered",
        wakeNote: formatIgnoredWatchReason(receipt.reason),
      },
    };
  }
  return { action: "activate", handoffId: receipt.handoffId };
}

function classifyActivation4xxNote(status: number, code: string): string {
  if (status === 401) {
    return "任务已创建，但激活提醒时令牌鉴权未通过，未登记提醒。";
  }
  if (status === 403) {
    if (code === "insufficient_permission") {
      return MISSING_WATCH_PERMISSION_WAKE_NOTE;
    }
    return "任务已创建，但当前会话不满足 Folio 提醒资格，未登记提醒。";
  }
  if (status === 404) {
    return "任务已创建，但站点未找到对应的建单提醒记录，未登记提醒。";
  }
  return "任务已创建，但站点拒绝了提醒激活请求，未登记提醒。";
}

/**
 * Performs AT MOST ONE bounded activation call to `POST /api/agent/v1/session-watch-handoff/watches`.
 * Never throws, never retries, never persists local state, and never leaks paths or tokens.
 */
export async function activateCreationWatchOnce(input: {
  healthUrl: string;
  token: string;
  handoffId: string;
  expectedTaskId: string;
  fetchImpl: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<CreationWatchOutcome> {
  if (input.signal?.aborted) {
    return {
      wakeRegistered: false,
      wakeStatus: "unknown",
      wakeNote: "任务已创建，但提醒激活已取消，登记结果未知；插件不会自动补登，请到 Folio 核对。",
    };
  }
  const timing = boundedSignal(input.timeoutMs ?? 8_000, input.signal);
  try {
    let response: Response;
    try {
      response = await input.fetchImpl(`${input.healthUrl}/api/agent/v1/session-watch-handoff/watches`, {
        method: "POST",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${input.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ handoffId: input.handoffId }),
        redirect: "manual",
        credentials: "omit",
        signal: timing.signal,
      });
    } catch {
      if (timing.canceled()) {
        return {
          wakeRegistered: false,
          wakeStatus: "unknown",
          wakeNote: "任务已创建，但提醒激活已取消，登记结果未知；插件不会自动补登，请到 Folio 核对。",
        };
      }
      if (timing.timedOut()) {
        return {
          wakeRegistered: false,
          wakeStatus: "unknown",
          wakeNote: "任务已创建，但提醒激活请求超时，登记结果未知；插件不会自动补登，请到 Folio 核对。",
        };
      }
      return {
        wakeRegistered: false,
        wakeStatus: "unknown",
        wakeNote: "任务已创建，但提醒激活请求网络异常，登记结果未知；插件不会自动补登，请到 Folio 核对。",
      };
    }

    if (
      response.type === "opaqueredirect" ||
      response.status === 0 ||
      (response.status >= 300 && response.status < 400)
    ) {
      return {
        wakeRegistered: false,
        wakeStatus: "unknown",
        wakeNote: "任务已创建，但提醒激活返回重定向，插件不会跟随带令牌跳转；登记结果未知，请到 Folio 核对。",
      };
    }

    if (response.status >= 500) {
      return {
        wakeRegistered: false,
        wakeStatus: "unknown",
        wakeNote: "任务已创建，但提醒激活时站点暂时异常，登记结果未知；插件不会自动补登，请到 Folio 核对。",
      };
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      if (response.status >= 400 && response.status < 500) {
        return {
          wakeRegistered: false,
          wakeStatus: "not_registered",
          wakeNote: classifyActivation4xxNote(response.status, ""),
        };
      }
      return {
        wakeRegistered: false,
        wakeStatus: "unknown",
        wakeNote: "任务已创建，但提醒激活响应损坏，登记结果未知；插件不会自动补登，请到 Folio 核对。",
      };
    }

    if (response.status >= 400 && response.status < 500) {
      const rec = jsonRecord(body);
      const err = rec ? jsonRecord(rec.error) : null;
      const code = typeof err?.code === "string" ? err.code.trim() : "";
      return {
        wakeRegistered: false,
        wakeStatus: "not_registered",
        wakeNote: classifyActivation4xxNote(response.status, code),
      };
    }

    if (response.status !== 200 && response.status !== 201) {
      return {
        wakeRegistered: false,
        wakeStatus: "unknown",
        wakeNote: "任务已创建，但提醒激活返回非预期状态，登记结果未知；插件不会自动补登，请到 Folio 核对。",
      };
    }

    const receipt = parseCreationWatchReceipt(body);
    if (
      !receipt ||
      receipt.handoffId !== input.handoffId ||
      !receipt.taskId ||
      receipt.taskId !== input.expectedTaskId
    ) {
      return {
        wakeRegistered: false,
        wakeStatus: "unknown",
        wakeNote: "任务已创建，但提醒激活回执错配或损坏，登记结果未知；插件不会自动补登，请到 Folio 核对。",
      };
    }

    if (receipt.result === "accepted") {
      return {
        wakeRegistered: true,
        wakeStatus: "registered",
        wakeNote: REGISTERED_WAKE_NOTE,
      };
    }
    if (receipt.result === "ignored") {
      return {
        wakeRegistered: false,
        wakeStatus: "not_registered",
        wakeNote: formatIgnoredWatchReason(receipt.reason),
      };
    }
    // `pending` / `proof_only` is NOT registered success.
    return {
      wakeRegistered: false,
      wakeStatus: "unknown",
      wakeNote: "任务已创建，但提醒尚未确认生效，登记结果未知；插件不会自动补登，请到 Folio 核对。",
    };
  } catch {
    return {
      wakeRegistered: false,
      wakeStatus: "unknown",
      wakeNote: "任务已创建，但提醒激活发生异常，登记结果未知；插件不会自动补登，请到 Folio 核对。",
    };
  } finally {
    timing.cleanup();
  }
}
