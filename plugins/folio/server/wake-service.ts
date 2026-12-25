import {
  WAKE_INITIAL_POLL_DELAY_MS,
  WAKE_MAX_DELIVERY_ATTEMPTS,
  WAKE_POLL_INTERVAL_MS,
  WAKE_WATCH_TTL_MS,
  buildHumanAttentionKey,
  classifyFolioTaskHumanAttention,
  classifyFolioTaskTerminal,
  formatHumanWakeMessage,
  formatWakeMessage,
  hasFolioStageLabel,
  humanWakeMessageId,
  isEquivalentAttentionKey,
  isWakeActiveStatus,
  siteOriginOf,
  wakeBackoffMs,
  wakeMessageId,
  type WakeHumanAttentionKind,
  type WakeTerminalKind,
} from "../shared/wake.js";
import type { FetchLike } from "./probe.js";
import type { FolioSyncHub, FolioSyncResult } from "./sync-hub.js";
import {
  fetchWakeInbox,
  fetchWakeTaskDetail,
  fetchWakeTaskList,
  parseWakeInbox,
  parseWakeTaskList,
  selectHumanAttentionSummary,
  selectWakeSummary,
  type WakeInboxItem,
  type WakeTaskDetail,
  type WakeTaskListItem,
} from "./wake-api.js";
import { deliverViaPaseoCli, type CliWakeResult } from "./wake-cli.js";
import type { WakeStore, WakeWatchRecord } from "./wake-store.js";

export type PaseoAgentWakeHandle = {
  refresh?: () => Promise<{ agent?: unknown } | null>;
  send?: (
    text: string,
    options?: { activeTurnBehavior?: "queue" | "interrupt" | "steer"; messageId?: string },
  ) => Promise<void>;
};

export type PaseoWakeApiLike = {
  agents?: {
    ref?: (id: string) => PaseoAgentWakeHandle;
  };
};

export type AgentEligibility = "eligible" | "archived" | "missing" | "ineligible" | "unknown";

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function classifyAgentError(error: unknown): "archived" | "missing" | "unknown" {
  const lower = errorText(error).toLowerCase();
  if (lower.includes("archived") || lower.includes("已归档")) return "archived";
  if (
    lower.includes("not found") ||
    lower.includes("unknown agent") ||
    lower.includes("no such agent") ||
    lower.includes("does not exist") ||
    lower.includes("找不到") ||
    lower.includes("不存在")
  ) {
    return "missing";
  }
  return "unknown";
}

function extractLabels(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/** Verifies whether a local Paseo agent exists, is not archived, not background, and not a Folio stage session. */
export async function inspectWakeTargetEligibility(
  paseo: PaseoWakeApiLike | null | undefined,
  agentId: string,
): Promise<AgentEligibility> {
  const refFn = paseo?.agents?.ref;
  if (typeof refFn !== "function") return "unknown";
  let handle: PaseoAgentWakeHandle;
  try {
    handle = refFn.call(paseo?.agents, agentId);
  } catch {
    return "unknown";
  }
  if (!handle || typeof handle.refresh !== "function") return "unknown";
  let refreshed: { agent?: unknown } | null;
  try {
    refreshed = await handle.refresh();
  } catch (error) {
    const kind = classifyAgentError(error);
    return kind === "unknown" ? "unknown" : kind;
  }
  const agentRaw = refreshed?.agent;
  if (!agentRaw || typeof agentRaw !== "object" || Array.isArray(agentRaw)) return "missing";
  const agent = agentRaw as Record<string, unknown>;
  if (typeof agent.archivedAt === "string" && agent.archivedAt.trim().length > 0) return "archived";
  if (agent.background === true) return "ineligible";
  if (hasFolioStageLabel(extractLabels(agent.labels))) return "ineligible";
  return "eligible";
}

export type RegisterWakeInput = {
  taskId: string;
  title: string;
  projectName: string;
  sourceAgentId: string;
  hostId?: string;
  workspaceId?: string;
  siteUrl: string;
  healthUrl: string;
  wakeOnComplete?: boolean;
  /** True only when invoked from an agent tool already gated by `shouldAttachFolioTools`. */
  trustedToolCaller?: boolean;
  paseo?: PaseoWakeApiLike | null;
};

export type RegisterWakeOutcome = {
  registered: boolean;
  note: string;
};

export type WakeAccessResolution =
  | { ok: true; healthUrl: string; siteUrl: string; token: string }
  | { ok: false; message: string };

export type WakeServiceDeps = {
  store: WakeStore;
  resolveAccess: () => Promise<WakeAccessResolution>;
  syncHub?: FolioSyncHub;
  fetchImpl?: FetchLike;
  cliFallback?: (input: { sourceAgentId: string; message: string; paseoHome?: string }) => Promise<CliWakeResult>;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
  pollIntervalMs?: number;
  initialDelayMs?: number;
  timeoutMs?: number;
  log?: (message: string) => void;
};

export type WakeService = {
  start(): Promise<void>;
  stop(): void;
  capturePaseo(paseo: PaseoWakeApiLike | null | undefined): void;
  registerWatch(input: RegisterWakeInput): Promise<RegisterWakeOutcome>;
  onAgentArchived(agentId: string): Promise<number>;
  pollOnce(): Promise<void>;
  flushPending(options?: { bypassBackoff?: boolean }): Promise<void>;
  hasActiveTimer(): boolean;
};

function buildWakeMessageFromTask(input: {
  kind: WakeTerminalKind;
  taskId: string;
  title: string;
  projectName: string;
  siteUrl: string;
  listItem?: WakeTaskListItem | null;
  detail?: WakeTaskDetail | null;
}): {
  message: string;
  finalStatus: string;
  finalWorkflowState: string;
  endedStageName: string;
  summary: string;
} {
  const title = input.detail?.title || input.listItem?.title || input.title || input.taskId;
  const projectName = input.detail?.projectName || input.listItem?.projectName || input.projectName;
  const finalStatus = input.detail?.status || input.listItem?.status || "";
  const finalWorkflowState = input.detail?.workflowState || input.listItem?.workflowState || "";
  const endedStageName = input.detail?.endedStageName ?? "";
  const summary = input.detail
    ? selectWakeSummary(input.kind, input.detail)
    : (input.listItem?.nextAction ?? "").trim();

  const message = formatWakeMessage({
    kind: input.kind,
    taskId: input.taskId,
    title,
    projectName,
    status: finalStatus,
    workflowState: finalWorkflowState,
    endedStageName,
    summary,
    siteUrl: input.siteUrl,
  });

  return { message, finalStatus, finalWorkflowState, endedStageName, summary };
}

function buildHumanAttentionFromTask(input: {
  kind: WakeHumanAttentionKind;
  taskId: string;
  title: string;
  projectName: string;
  siteUrl: string;
  listItem?: WakeTaskListItem | null;
  inboxItem?: WakeInboxItem | null;
  detail?: WakeTaskDetail | null;
}): {
  message: string;
  reason: string;
  stageName: string;
} {
  const title = input.detail?.title || input.listItem?.title || input.title || input.taskId;
  const projectName = input.detail?.projectName || input.listItem?.projectName || input.projectName;
  const status = input.detail?.status || input.listItem?.status || input.inboxItem?.status || "";
  const workflowState =
    input.detail?.workflowState || input.listItem?.workflowState || input.inboxItem?.workflowState || "";
  const stageName =
    input.inboxItem?.stageName ||
    input.detail?.currentStageName ||
    input.listItem?.currentStageName ||
    input.detail?.endedStageName ||
    "";
  const reason = (input.inboxItem?.reason ?? "").trim() || input.kind;
  const summary = selectHumanAttentionSummary({
    inboxItem: input.inboxItem,
    detail: input.detail,
    listItem: input.listItem,
  });
  const message = formatHumanWakeMessage({
    kind: input.kind,
    reason,
    taskId: input.taskId,
    title,
    projectName,
    stageName,
    status,
    workflowState,
    summary,
    siteUrl: input.siteUrl,
  });
  return { message, reason, stageName };
}

function attentionKeyOf(input: {
  kind: WakeHumanAttentionKind;
  listItem?: WakeTaskListItem | null;
  inboxItem?: WakeInboxItem | null;
  detail?: WakeTaskDetail | null;
}): string {
  const stageId =
    input.inboxItem?.currentStageId ||
    input.detail?.currentStageId ||
    input.listItem?.currentStageId ||
    "";
  const stageName =
    input.inboxItem?.stageName ||
    input.detail?.currentStageName ||
    input.listItem?.currentStageName ||
    input.detail?.endedStageName ||
    "";
  const runId =
    input.inboxItem?.currentRunId ||
    input.detail?.currentRunId ||
    input.listItem?.currentRunId ||
    "";
  const reason = (input.inboxItem?.reason ?? "").trim() || input.kind;
  return buildHumanAttentionKey({ stageId, stageName, runId, kind: input.kind, reason });
}

export function createWakeService(deps: WakeServiceDeps): WakeService {
  const now = deps.now ?? (() => new Date());
  const pollIntervalMs = deps.pollIntervalMs ?? WAKE_POLL_INTERVAL_MS;
  const initialDelayMs = deps.initialDelayMs ?? WAKE_INITIAL_POLL_DELAY_MS;
  const timeoutMs = deps.timeoutMs ?? 8_000;
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((message: string) => console.error(message));
  const cliFallback = deps.cliFallback ?? deliverViaPaseoCli;

  let cachedPaseo: PaseoWakeApiLike | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let polling = false;
  let repollRequested = false;
  let consecutiveFailures = 0;
  let activeFetchController: AbortController | null = null;
  let unsubscribeSyncHub: (() => void) | null = null;
  let latestSharedSnapshot: FolioSyncResult | null = null;
  const inFlightTaskIds = new Set<string>();
  const cliRetryCounts = new Map<string, number>();

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const detachSyncHub = () => {
    if (unsubscribeSyncHub) {
      unsubscribeSyncHub();
      unsubscribeSyncHub = null;
    }
    latestSharedSnapshot = null;
  };

  const attachSyncHub = () => {
    if (!deps.syncHub || unsubscribeSyncHub || stopped) return;
    unsubscribeSyncHub = deps.syncHub.subscribeSnapshot((snapshot) => {
      if (stopped) return;
      latestSharedSnapshot = snapshot;
      if (polling) {
        repollRequested = true;
        return;
      }
      void pollOnce();
    });
  };

  const scheduleNext = (delayMs: number) => {
    clearTimer();
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void pollOnce();
    }, Math.max(0, delayMs));
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
  };

  const syncTimerFromStore = async (preferredDelayMs?: number) => {
    if (stopped) return;
    const watches = await deps.store.read();
    const values = Object.values(watches);
    const hasActive = values.some((record) => isWakeActiveStatus(record.status));
    if (!hasActive) {
      clearTimer();
      detachSyncHub();
      return;
    }
    const hasWatching = values.some((record) => record.status === "watching");
    const hasPending = values.some(
      (record) => record.status === "pending_delivery" || (record.status === "watching" && record.pendingAttention !== null),
    );
    if (deps.syncHub) {
      if (hasWatching) attachSyncHub();
      else detachSyncHub();
      if (!hasPending) {
        clearTimer();
        return;
      }
    }
    if (timer === null || preferredDelayMs !== undefined) {
      scheduleNext(preferredDelayMs ?? pollIntervalMs);
    }
  };

  const expireDueWatches = async (nowIso: string, nowMs: number): Promise<WakeWatchRecord[]> => {
    return deps.store.update((watches) => {
      let changed = false;
      const active: WakeWatchRecord[] = [];
      for (const [taskId, record] of Object.entries(watches)) {
        if (!isWakeActiveStatus(record.status)) continue;
        const expiresMs = Date.parse(record.expiresAt);
        if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
          watches[taskId] = {
            ...record,
            status: "expired",
            updatedAt: nowIso,
            nextAttemptAt: null,
            lastError: "监听已超过 14 天 TTL，自动停止。",
          };
          changed = true;
          continue;
        }
        active.push(record);
      }
      return { changed, result: active };
    });
  };

  const deliverWatch = async (taskId: string, options?: { bypassBackoff?: boolean }): Promise<void> => {
    if (stopped || inFlightTaskIds.has(taskId)) return;
    inFlightTaskIds.add(taskId);
    try {
      const watches = await deps.store.read();
      const record = watches[taskId];
      if (!record || record.status !== "pending_delivery") return;

      const nowDate = now();
      const nowMs = nowDate.getTime();
      const nowIso = nowDate.toISOString();

      if (record.deliveryAttempts >= WAKE_MAX_DELIVERY_ATTEMPTS) {
        await deps.store.update((map) => {
          const latest = map[taskId];
          if (!latest || latest.status !== "pending_delivery") return { changed: false, result: undefined };
          map[taskId] = {
            ...latest,
            status: "expired",
            updatedAt: nowIso,
            nextAttemptAt: null,
            lastError: latest.lastError || "唤醒投递失败达到上限，已停止重试。",
          };
          return { changed: true, result: undefined };
        });
        return;
      }

      if (!options?.bypassBackoff && record.nextAttemptAt) {
        const nextMs = Date.parse(record.nextAttemptAt);
        if (Number.isFinite(nextMs) && nextMs > nowMs) return;
      }

      const markTerminal = async (
        status: "woken" | "skipped_archived" | "skipped_missing" | "skipped_ineligible",
        extra?: Partial<WakeWatchRecord>,
      ) => {
        await deps.store.update((map) => {
          const latest = map[taskId];
          if (!latest || latest.status !== "pending_delivery") return { changed: false, result: undefined };
          map[taskId] = {
            ...latest,
            status,
            updatedAt: now().toISOString(),
            nextAttemptAt: null,
            ...extra,
          };
          return { changed: true, result: undefined };
        });
      };

      const markRetry = async (errMsg: string, options?: { countAttempt?: boolean }) => {
        const countAttempt = options?.countAttempt !== false;
        await deps.store.update((map) => {
          const latest = map[taskId];
          if (!latest || latest.status !== "pending_delivery") return { changed: false, result: undefined };
          if (countAttempt) {
            const attempts = latest.deliveryAttempts + 1;
            const exhausted = attempts >= WAKE_MAX_DELIVERY_ATTEMPTS;
            const backoff = wakeBackoffMs(attempts);
            map[taskId] = {
              ...latest,
              status: exhausted ? "expired" : "pending_delivery",
              deliveryAttempts: attempts,
              nextAttemptAt: exhausted ? null : new Date(now().getTime() + backoff).toISOString(),
              updatedAt: now().toISOString(),
              lastError: errMsg.slice(0, 300),
            };
          } else {
            // Headless CLI fallback failure while waiting for cachedPaseo:
            // back off without exhausting deliveryAttempts (14-day TTL still bounds lifetime).
            const retryStep = (cliRetryCounts.get(taskId) ?? 0) + 1;
            cliRetryCounts.set(taskId, retryStep);
            const backoff = wakeBackoffMs(retryStep);
            map[taskId] = {
              ...latest,
              status: "pending_delivery",
              nextAttemptAt: new Date(now().getTime() + backoff).toISOString(),
              updatedAt: now().toISOString(),
              lastError: errMsg.slice(0, 300),
            };
          }
          return { changed: true, result: undefined };
        });
      };

      const paseo = cachedPaseo;
      if (paseo) {
        const eligibility = await inspectWakeTargetEligibility(paseo, record.sourceAgentId);
        if (eligibility === "archived") {
          await markTerminal("skipped_archived", { lastError: "原会话已归档，跳过唤醒。" });
          return;
        }
        if (eligibility === "missing") {
          await markTerminal("skipped_missing", { lastError: "原会话不存在或已删除，跳过唤醒。" });
          return;
        }
        if (eligibility === "ineligible") {
          await markTerminal("skipped_ineligible", { lastError: "原会话为阶段或后台会话，跳过唤醒。" });
          return;
        }
        if (eligibility === "unknown") {
          await markRetry("无法校验原会话状态，稍后重试。");
          return;
        }

        const handle = paseo.agents?.ref?.(record.sourceAgentId);
        if (!handle || typeof handle.send !== "function") {
          await markRetry("Paseo SDK 缺少 agent.send 方法。");
          return;
        }
        try {
          await handle.send(record.message, {
            activeTurnBehavior: "queue",
            messageId: wakeMessageId(record.taskId, record.sourceAgentId),
          });
          await markTerminal("woken", {
            deliveredAt: now().toISOString(),
            deliveredVia: "sdk",
            lastError: "",
          });
        } catch (error) {
          const kind = classifyAgentError(error);
          if (kind === "archived") {
            await markTerminal("skipped_archived", { lastError: "原会话已归档，跳过唤醒。" });
            return;
          }
          if (kind === "missing") {
            await markTerminal("skipped_missing", { lastError: "原会话不存在或已删除，跳过唤醒。" });
            return;
          }
          await markRetry(errorText(error) || "SDK 唤醒投递失败。");
        }
        return;
      }

      // Cold-start headless fallback when no client or hook has injected PaseoApi yet.
      const cliResult = await cliFallback({
        sourceAgentId: record.sourceAgentId,
        message: record.message,
        paseoHome: env.PASEO_HOME?.trim() || undefined,
      });
      if (cliResult.status === "sent") {
        await markTerminal("woken", {
          deliveredAt: now().toISOString(),
          deliveredVia: "cli",
          lastError: "",
        });
      } else if (
        cliResult.status === "skipped_archived" ||
        cliResult.status === "skipped_missing" ||
        cliResult.status === "skipped_ineligible"
      ) {
        await markTerminal(cliResult.status, { lastError: "原会话不可用，跳过唤醒。" });
      } else {
        await markRetry(cliResult.error, { countAttempt: false });
      }
    } catch (error) {
      log(`[folio] wake delivery error (${taskId}): ${errorText(error)}`);
    } finally {
      inFlightTaskIds.delete(taskId);
    }
  };

  const deliverPendingAttention = async (
    taskId: string,
    options?: { bypassBackoff?: boolean },
  ): Promise<void> => {
    if (stopped || inFlightTaskIds.has(taskId)) return;
    inFlightTaskIds.add(taskId);
    try {
      const watches = await deps.store.read();
      const record = watches[taskId];
      const pending = record?.pendingAttention ?? null;
      if (!record || record.status !== "watching" || !pending) return;

      const nowDate = now();
      const nowMs = nowDate.getTime();
      const nowIso = nowDate.toISOString();

      if (pending.attempts >= WAKE_MAX_DELIVERY_ATTEMPTS) {
        await deps.store.update((map) => {
          const latest = map[taskId];
          if (
            !latest ||
            latest.status !== "watching" ||
            !latest.pendingAttention ||
            latest.pendingAttention.key !== pending.key ||
            latest.pendingAttention.episode !== pending.episode
          ) {
            return { changed: false, result: undefined };
          }
          map[taskId] = {
            ...latest,
            pendingAttention: null,
            updatedAt: nowIso,
            lastError: pending.lastError || "人工节点提醒投递失败达到上限，保留终态监听。",
          };
          return { changed: true, result: undefined };
        });
        return;
      }

      if (!options?.bypassBackoff && pending.nextAttemptAt) {
        const nextMs = Date.parse(pending.nextAttemptAt);
        if (Number.isFinite(nextMs) && nextMs > nowMs) return;
      }

      const markDelivered = async () => {
        await deps.store.update((map) => {
          const latest = map[taskId];
          if (
            !latest ||
            latest.status !== "watching" ||
            !latest.pendingAttention ||
            latest.pendingAttention.key !== pending.key ||
            latest.pendingAttention.episode !== pending.episode
          ) {
            return { changed: false, result: undefined };
          }
          map[taskId] = {
            ...latest,
            // Keep watching so subsequent human nodes and the final terminal wake still trigger.
            status: "watching",
            activeAttentionKey: pending.key,
            lastNotifiedAttentionKey: pending.key,
            pendingAttention: null,
            updatedAt: now().toISOString(),
            lastError: "",
          };
          return { changed: true, result: undefined };
        });
        cliRetryCounts.delete(`human:${taskId}`);
      };

      const markWatchSkipped = async (
        status: "skipped_archived" | "skipped_missing" | "skipped_ineligible",
        lastError: string,
      ) => {
        await deps.store.update((map) => {
          const latest = map[taskId];
          if (!latest || latest.status !== "watching") return { changed: false, result: undefined };
          map[taskId] = {
            ...latest,
            status,
            pendingAttention: null,
            updatedAt: now().toISOString(),
            nextAttemptAt: null,
            lastError,
          };
          return { changed: true, result: undefined };
        });
      };

      const markRetry = async (errMsg: string, opts?: { countAttempt?: boolean }) => {
        const countAttempt = opts?.countAttempt !== false;
        await deps.store.update((map) => {
          const latest = map[taskId];
          if (
            !latest ||
            latest.status !== "watching" ||
            !latest.pendingAttention ||
            latest.pendingAttention.key !== pending.key ||
            latest.pendingAttention.episode !== pending.episode
          ) {
            return { changed: false, result: undefined };
          }
          if (countAttempt) {
            const attempts = latest.pendingAttention.attempts + 1;
            const exhausted = attempts >= WAKE_MAX_DELIVERY_ATTEMPTS;
            const backoff = wakeBackoffMs(attempts);
            map[taskId] = {
              ...latest,
              pendingAttention: exhausted
                ? null
                : {
                    ...latest.pendingAttention,
                    attempts,
                    nextAttemptAt: new Date(now().getTime() + backoff).toISOString(),
                    lastError: errMsg.slice(0, 300),
                  },
              updatedAt: now().toISOString(),
              lastError: errMsg.slice(0, 300),
            };
          } else {
            const retryKey = `human:${taskId}`;
            const retryStep = (cliRetryCounts.get(retryKey) ?? 0) + 1;
            cliRetryCounts.set(retryKey, retryStep);
            const backoff = wakeBackoffMs(retryStep);
            map[taskId] = {
              ...latest,
              pendingAttention: {
                ...latest.pendingAttention,
                nextAttemptAt: new Date(now().getTime() + backoff).toISOString(),
                lastError: errMsg.slice(0, 300),
              },
              updatedAt: now().toISOString(),
              lastError: errMsg.slice(0, 300),
            };
          }
          return { changed: true, result: undefined };
        });
      };

      const paseo = cachedPaseo;
      if (paseo) {
        const eligibility = await inspectWakeTargetEligibility(paseo, record.sourceAgentId);
        if (eligibility === "archived") {
          await markWatchSkipped("skipped_archived", "原会话已归档，跳过唤醒。");
          return;
        }
        if (eligibility === "missing") {
          await markWatchSkipped("skipped_missing", "原会话不存在或已删除，跳过唤醒。");
          return;
        }
        if (eligibility === "ineligible") {
          await markWatchSkipped("skipped_ineligible", "原会话为阶段或后台会话，跳过唤醒。");
          return;
        }
        if (eligibility === "unknown") {
          await markRetry("无法校验原会话状态，稍后重试。");
          return;
        }

        const handle = paseo.agents?.ref?.(record.sourceAgentId);
        if (!handle || typeof handle.send !== "function") {
          await markRetry("Paseo SDK 缺少 agent.send 方法。");
          return;
        }
        try {
          await handle.send(pending.message, {
            activeTurnBehavior: "queue",
            messageId: humanWakeMessageId(record.taskId, record.sourceAgentId, pending.episode, pending.key),
          });
          await markDelivered();
        } catch (error) {
          const kind = classifyAgentError(error);
          if (kind === "archived") {
            await markWatchSkipped("skipped_archived", "原会话已归档，跳过唤醒。");
            return;
          }
          if (kind === "missing") {
            await markWatchSkipped("skipped_missing", "原会话不存在或已删除，跳过唤醒。");
            return;
          }
          await markRetry(errorText(error) || "SDK 人工节点提醒投递失败。");
        }
        return;
      }

      const cliResult = await cliFallback({
        sourceAgentId: record.sourceAgentId,
        message: pending.message,
        paseoHome: env.PASEO_HOME?.trim() || undefined,
      });
      if (cliResult.status === "sent") {
        await markDelivered();
      } else if (
        cliResult.status === "skipped_archived" ||
        cliResult.status === "skipped_missing" ||
        cliResult.status === "skipped_ineligible"
      ) {
        await markWatchSkipped(cliResult.status, "原会话不可用，跳过唤醒。");
      } else {
        await markRetry(cliResult.error, { countAttempt: false });
      }
    } catch (error) {
      log(`[folio] human wake delivery error (${taskId}): ${errorText(error)}`);
    } finally {
      inFlightTaskIds.delete(taskId);
    }
  };

  const flushPending = async (options?: { bypassBackoff?: boolean }): Promise<void> => {
    if (stopped) return;
    const watches = await deps.store.read();
    const pendingIds = Object.values(watches)
      .filter((record) => record.status === "pending_delivery")
      .map((record) => record.taskId);
    for (const taskId of pendingIds) {
      if (stopped) break;
      await deliverWatch(taskId, options);
    }
    const attentionIds = Object.values(watches)
      .filter((record) => record.status === "watching" && record.pendingAttention !== null)
      .map((record) => record.taskId);
    for (const taskId of attentionIds) {
      if (stopped) break;
      await deliverPendingAttention(taskId, options);
    }
    await syncTimerFromStore();
  };

  const pollOnce = async (): Promise<void> => {
    if (stopped || polling) return;
    polling = true;
    const controller = new AbortController();
    activeFetchController = controller;
    let nextDelay = pollIntervalMs;

    try {
      const nowDate = now();
      const active = await expireDueWatches(nowDate.toISOString(), nowDate.getTime());
      if (active.length === 0) {
        consecutiveFailures = 0;
        clearTimer();
        detachSyncHub();
        return;
      }

      const pending = active.filter((record) => record.status === "pending_delivery");
      for (const record of pending) {
        if (stopped) return;
        await deliverWatch(record.taskId);
      }

      const pendingAttentions = active.filter(
        (record) => record.status === "watching" && record.pendingAttention !== null,
      );
      for (const record of pendingAttentions) {
        if (stopped) return;
        await deliverPendingAttention(record.taskId);
      }

      const refreshedActive =
        pendingAttentions.length > 0 ? await deps.store.read() : null;
      const watching = (
        refreshedActive
          ? Object.values(refreshedActive).filter((record) => record.status === "watching")
          : active.filter((record) => record.status === "watching")
      );
      if (watching.length > 0 && !stopped) {
        if (deps.syncHub && latestSharedSnapshot?.kind === "problem") {
          consecutiveFailures += 1;
          nextDelay = wakeBackoffMs(consecutiveFailures);
        } else {
        const access = await deps.resolveAccess();
        if (!access.ok) {
          consecutiveFailures += 1;
          nextDelay = wakeBackoffMs(consecutiveFailures);
        } else {
          const currentOrigin = siteOriginOf(access.siteUrl || access.healthUrl);
          const matching = watching.filter((record) => {
            if (!record.siteOrigin || !currentOrigin) return false;
            return record.siteOrigin === currentOrigin;
          });

          const transitionToTerminal = async (
            record: WakeWatchRecord,
            finalKind: WakeTerminalKind,
            listItem: WakeTaskListItem | null,
            detail: WakeTaskDetail | null,
          ) => {
            const payload = buildWakeMessageFromTask({
              kind: finalKind,
              taskId: record.taskId,
              title: record.title,
              projectName: record.projectName,
              siteUrl: record.siteUrl || access.siteUrl,
              listItem,
              detail,
            });
            const transitioned = await deps.store.update((map) => {
              const latest = map[record.taskId];
              if (!latest || latest.status !== "watching") return { changed: false, result: false };
              map[record.taskId] = {
                ...latest,
                status: "pending_delivery",
                updatedAt: now().toISOString(),
                terminalKind: finalKind,
                finalStatus: payload.finalStatus,
                finalWorkflowState: payload.finalWorkflowState,
                endedStageName: payload.endedStageName,
                summary: payload.summary,
                message: payload.message,
                nextAttemptAt: null,
                lastError: "",
                activeAttentionKey: null,
                pendingAttention: null,
              };
              return { changed: true, result: true };
            });
            if (transitioned) {
              await deliverWatch(record.taskId, { bypassBackoff: true });
            }
          };

          const markSkippedDeleted = async (taskId: string) => {
            await deps.store.update((map) => {
              const latest = map[taskId];
              if (!latest || latest.status !== "watching") return { changed: false, result: undefined };
              map[taskId] = {
                ...latest,
                status: "skipped_deleted",
                updatedAt: now().toISOString(),
                nextAttemptAt: null,
                activeAttentionKey: null,
                pendingAttention: null,
                lastError: "任务在 Folio 中已不存在（404），停止监听。",
              };
              return { changed: true, result: undefined };
            });
          };

          const clearAttention = async (taskId: string) => {
            await deps.store.update((map) => {
              const latest = map[taskId];
              if (!latest || latest.status !== "watching") return { changed: false, result: undefined };
              if (latest.activeAttentionKey === null && latest.pendingAttention === null) {
                return { changed: false, result: undefined };
              }
              map[taskId] = {
                ...latest,
                activeAttentionKey: null,
                pendingAttention: null,
                updatedAt: now().toISOString(),
              };
              return { changed: true, result: undefined };
            });
          };

          const queueHumanAttention = async (
            record: WakeWatchRecord,
            kind: WakeHumanAttentionKind,
            key: string,
            inboxAvailable: boolean,
            listItem: WakeTaskListItem | null,
            inboxItem: WakeInboxItem | null,
            detail: WakeTaskDetail | null,
          ) => {
            const payload = buildHumanAttentionFromTask({
              kind,
              taskId: record.taskId,
              title: record.title,
              projectName: record.projectName,
              siteUrl: record.siteUrl || access.siteUrl,
              listItem,
              inboxItem,
              detail,
            });
            const queued = await deps.store.update((map) => {
              const latest = map[record.taskId];
              if (!latest || latest.status !== "watching") return { changed: false, result: false };
              if (isEquivalentAttentionKey(latest.activeAttentionKey, key, { inboxAvailable })) {
                return { changed: false, result: false };
              }
              const episode = (latest.attentionEpisode ?? 0) + 1;
              map[record.taskId] = {
                ...latest,
                activeAttentionKey: key,
                attentionEpisode: episode,
                pendingAttention: {
                  key,
                  episode,
                  kind,
                  reason: payload.reason,
                  stageName: payload.stageName,
                  message: payload.message,
                  attempts: 0,
                  nextAttemptAt: null,
                  lastError: "",
                },
                updatedAt: now().toISOString(),
              };
              return { changed: true, result: true };
            });
            if (queued) {
              await deliverPendingAttention(record.taskId, { bypassBackoff: true });
            }
          };

          if (matching.length > 0) {
            let listResult: Awaited<ReturnType<typeof fetchWakeTaskList>>;
            let inboxResult: Awaited<ReturnType<typeof fetchWakeInbox>>;
            if (deps.syncHub) {
              const shared = latestSharedSnapshot ?? (await deps.syncHub.getActiveSnapshot());
              if (shared.kind !== "ready") {
                listResult = {
                  ok: false,
                  retryable: true,
                  reason: shared.problem.state === "unauthorized"
                    ? "unauthorized"
                    : shared.problem.state === "forbidden"
                      ? "forbidden"
                      : "network",
                  message: shared.problem.message,
                };
                inboxResult = { ok: false, retryable: true, reason: "network", message: shared.problem.message };
              } else {
                const parsedList = parseWakeTaskList(shared.tasksBody);
                const parsedInbox = parseWakeInbox(shared.inboxBody);
                listResult = parsedList
                  ? { ok: true, items: parsedList }
                  : { ok: false, retryable: true, reason: "unexpected", message: "Folio 任务列表格式无法识别。" };
                inboxResult = parsedInbox
                  ? { ok: true, items: parsedInbox }
                  : { ok: false, retryable: true, reason: "unexpected", message: "Folio 收件箱格式无法识别。" };
              }
            } else {
              [listResult, inboxResult] = await Promise.all([
                fetchWakeTaskList({
                  healthUrl: access.healthUrl,
                  token: access.token,
                  fetchImpl: deps.fetchImpl,
                  timeoutMs,
                  signal: controller.signal,
                }),
                fetchWakeInbox({
                  healthUrl: access.healthUrl,
                  token: access.token,
                  fetchImpl: deps.fetchImpl,
                  timeoutMs,
                  signal: controller.signal,
                }),
              ]);
            }
            if (!listResult.ok) {
              consecutiveFailures += 1;
              nextDelay = wakeBackoffMs(consecutiveFailures);
            } else {
              consecutiveFailures = 0;
              const byId = new Map(listResult.items.map((item) => [item.id, item]));
              const inboxById = new Map<string, WakeInboxItem>();
              if (inboxResult.ok) {
                for (const item of inboxResult.items) {
                  if (!inboxById.has(item.taskId)) inboxById.set(item.taskId, item);
                }
              }

              for (const record of matching) {
                if (stopped) return;
                const listItem = byId.get(record.taskId) ?? null;
                const inboxItem = inboxById.get(record.taskId) ?? null;

                if (listItem) {
                  const listKind = classifyFolioTaskTerminal(listItem);
                  if (listKind) {
                    const detailResult = await fetchWakeTaskDetail({
                      healthUrl: access.healthUrl,
                      token: access.token,
                      taskId: record.taskId,
                      fetchImpl: deps.fetchImpl,
                      timeoutMs,
                      signal: controller.signal,
                    });
                    if (!detailResult.ok && detailResult.reason === "not_found") {
                      await markSkippedDeleted(record.taskId);
                      continue;
                    }
                    const detail = detailResult.ok ? detailResult.detail : null;
                    const detailKind = detail ? classifyFolioTaskTerminal(detail) : null;
                    if (detail && !detailKind) {
                      // Task transitioned back to a non-terminal state between Phase 1 and Phase 2.
                      continue;
                    }
                    await transitionToTerminal(record, detailKind ?? listKind, listItem, detail);
                    continue;
                  }

                  const listAttention = classifyFolioTaskHumanAttention(listItem, inboxItem);
                  if (!listAttention) {
                    // Only clear when inbox succeeded; transient inbox failures must not wipe activeAttentionKey.
                    if (inboxResult.ok) {
                      await clearAttention(record.taskId);
                    }
                    continue;
                  }

                  const phase1StageId = inboxItem?.currentStageId || listItem.currentStageId || "";
                  const phase1RunId = inboxItem?.currentRunId || listItem.currentRunId || "";
                  const phase1HasFullIdentity = Boolean(phase1StageId && phase1RunId);
                  const phase1Key = attentionKeyOf({ kind: listAttention, listItem, inboxItem });
                  if (
                    phase1HasFullIdentity &&
                    isEquivalentAttentionKey(record.activeAttentionKey, phase1Key, {
                      inboxAvailable: inboxResult.ok,
                    })
                  ) {
                    // Already observed this exact episode (or equivalent degraded/recovered key).
                    continue;
                  }

                  const detailResult = await fetchWakeTaskDetail({
                    healthUrl: access.healthUrl,
                    token: access.token,
                    taskId: record.taskId,
                    fetchImpl: deps.fetchImpl,
                    timeoutMs,
                    signal: controller.signal,
                  });
                  if (!detailResult.ok && detailResult.reason === "not_found") {
                    await markSkippedDeleted(record.taskId);
                    continue;
                  }
                  const detail = detailResult.ok ? detailResult.detail : null;
                  if (detail) {
                    const detailTerminal = classifyFolioTaskTerminal(detail);
                    if (detailTerminal) {
                      await transitionToTerminal(record, detailTerminal, listItem, detail);
                      continue;
                    }
                    const detailAttention = classifyFolioTaskHumanAttention(detail, inboxItem);
                    if (!detailAttention) {
                      if (inboxResult.ok) {
                        await clearAttention(record.taskId);
                      }
                      continue;
                    }
                    const detailKey = attentionKeyOf({
                      kind: detailAttention,
                      listItem,
                      inboxItem,
                      detail,
                    });
                    if (
                      isEquivalentAttentionKey(record.activeAttentionKey, detailKey, {
                        inboxAvailable: inboxResult.ok,
                      })
                    ) {
                      continue;
                    }
                    await queueHumanAttention(
                      record,
                      detailAttention,
                      detailKey,
                      inboxResult.ok,
                      listItem,
                      inboxItem,
                      detail,
                    );
                  } else {
                    if (
                      isEquivalentAttentionKey(record.activeAttentionKey, phase1Key, {
                        inboxAvailable: inboxResult.ok,
                      })
                    ) {
                      continue;
                    }
                    await queueHumanAttention(
                      record,
                      listAttention,
                      phase1Key,
                      inboxResult.ok,
                      listItem,
                      inboxItem,
                      null,
                    );
                  }
                } else {
                  // Missing from bulk list: verify with single-task endpoint whether deleted, terminal, or attention.
                  const detailResult = await fetchWakeTaskDetail({
                    healthUrl: access.healthUrl,
                    token: access.token,
                    taskId: record.taskId,
                    fetchImpl: deps.fetchImpl,
                    timeoutMs,
                    signal: controller.signal,
                  });
                  if (!detailResult.ok) {
                    if (detailResult.reason === "not_found") {
                      await markSkippedDeleted(record.taskId);
                    }
                    continue;
                  }
                  const detailKind = classifyFolioTaskTerminal(detailResult.detail);
                  if (detailKind) {
                    await transitionToTerminal(record, detailKind, null, detailResult.detail);
                    continue;
                  }
                  const detailAttention = classifyFolioTaskHumanAttention(detailResult.detail, inboxItem);
                  if (!detailAttention) {
                    if (inboxResult.ok) {
                      await clearAttention(record.taskId);
                    }
                    continue;
                  }
                  const detailKey = attentionKeyOf({
                    kind: detailAttention,
                    inboxItem,
                    detail: detailResult.detail,
                  });
                  if (
                    isEquivalentAttentionKey(record.activeAttentionKey, detailKey, {
                      inboxAvailable: inboxResult.ok,
                    })
                  ) {
                    continue;
                  }
                  await queueHumanAttention(
                    record,
                    detailAttention,
                    detailKey,
                    inboxResult.ok,
                    null,
                    inboxItem,
                    detailResult.detail,
                  );
                }
              }
            }
          }
        }
        }
      }
    } catch (error) {
      consecutiveFailures += 1;
      nextDelay = wakeBackoffMs(consecutiveFailures);
      log(`[folio] wake poll error: ${errorText(error)}`);
    } finally {
      if (activeFetchController === controller) activeFetchController = null;
      polling = false;
    }

    await syncTimerFromStore(nextDelay);
    if (repollRequested && !stopped) {
      repollRequested = false;
      void pollOnce();
    }
  };

  const capturePaseo = (paseo: PaseoWakeApiLike | null | undefined) => {
    if (!paseo) return;
    const hadPaseo = cachedPaseo !== null;
    cachedPaseo = paseo;
    if (!hadPaseo && !stopped) {
      cliRetryCounts.clear();
      void flushPending({ bypassBackoff: true }).catch((error: unknown) => {
        log(`[folio] cold-start wake flush failed: ${errorText(error)}`);
      });
    }
  };

  const registerWatch = async (input: RegisterWakeInput): Promise<RegisterWakeOutcome> => {
    if (input.wakeOnComplete === false) {
      return { registered: false, note: "未开启完成后自动唤醒。" };
    }
    const taskId = input.taskId.trim();
    const sourceAgentId = input.sourceAgentId.trim();
    if (!taskId || !sourceAgentId) {
      return { registered: false, note: "当前无关联对话，未开启完成后自动唤醒。" };
    }

    if (input.paseo) capturePaseo(input.paseo);
    const paseoForCheck = input.paseo ?? cachedPaseo;
    const eligibility = await inspectWakeTargetEligibility(paseoForCheck, sourceAgentId);
    if (eligibility === "archived") {
      return { registered: false, note: "当前会话已归档，未开启完成后自动唤醒。" };
    }
    if (eligibility === "missing") {
      return { registered: false, note: "未找到当前会话，未开启完成后自动唤醒。" };
    }
    if (eligibility === "ineligible") {
      return { registered: false, note: "阶段会话或后台会话不启用完成后自动唤醒。" };
    }
    if (eligibility === "unknown" && !input.trustedToolCaller) {
      return { registered: false, note: "无法校验当前会话身份，未开启完成后自动唤醒。" };
    }

    const nowDate = now();
    const nowIso = nowDate.toISOString();
    const expiresAt = new Date(nowDate.getTime() + WAKE_WATCH_TTL_MS).toISOString();
    const siteOrigin = siteOriginOf(input.siteUrl || input.healthUrl);

    const registered = await deps.store.update((watches) => {
      if (watches[taskId]) {
        return { changed: false, result: isWakeActiveStatus(watches[taskId]!.status) };
      }
      watches[taskId] = {
        taskId,
        title: input.title.trim(),
        projectName: input.projectName.trim(),
        sourceAgentId,
        hostId: (input.hostId ?? "").trim(),
        workspaceId: (input.workspaceId ?? "").trim(),
        siteOrigin,
        siteUrl: input.siteUrl.trim(),
        status: "watching",
        createdAt: nowIso,
        updatedAt: nowIso,
        expiresAt,
        deliveryAttempts: 0,
        nextAttemptAt: null,
        lastError: "",
        terminalKind: null,
        finalStatus: "",
        finalWorkflowState: "",
        endedStageName: "",
        summary: "",
        message: "",
        deliveredAt: null,
        deliveredVia: null,
        activeAttentionKey: null,
        lastNotifiedAttentionKey: null,
        attentionEpisode: 0,
        pendingAttention: null,
      };
      return { changed: true, result: true };
    });

    if (registered) {
      await syncTimerFromStore(pollIntervalMs);
      return { registered: true, note: "到达终态后将排队唤醒当前对话。" };
    }
    return { registered: false, note: "该任务已完成唤醒记录，不重复注册。" };
  };

  const onAgentArchived = async (agentId: string): Promise<number> => {
    const trimmed = agentId.trim();
    if (!trimmed) return 0;
    const nowIso = now().toISOString();
    const count = await deps.store.update((watches) => {
      let changed = 0;
      for (const [taskId, record] of Object.entries(watches)) {
        if (!isWakeActiveStatus(record.status)) continue;
        if (record.sourceAgentId !== trimmed) continue;
        watches[taskId] = {
          ...record,
          status: "skipped_archived",
          updatedAt: nowIso,
          nextAttemptAt: null,
          lastError: "原会话已归档，停止监听。",
        };
        changed += 1;
      }
      return { changed: changed > 0, result: changed };
    });
    if (count > 0) {
      await syncTimerFromStore();
    }
    return count;
  };

  return {
    start: async () => {
      stopped = false;
      const watches = await deps.store.read();
      const values = Object.values(watches);
      const hasActive = values.some((record) => isWakeActiveStatus(record.status));
      if (hasActive) {
        if (deps.syncHub) {
          await syncTimerFromStore(initialDelayMs);
        } else {
          scheduleNext(initialDelayMs);
        }
      }
    },
    stop: () => {
      stopped = true;
      clearTimer();
      detachSyncHub();
      activeFetchController?.abort();
      activeFetchController = null;
    },
    capturePaseo,
    registerWatch,
    onAgentArchived,
    pollOnce,
    flushPending,
    hasActiveTimer: () => timer !== null || unsubscribeSyncHub !== null,
  };
}
