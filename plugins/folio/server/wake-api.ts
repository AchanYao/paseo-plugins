import type { FolioBoardScope } from "../shared/contract.js";
import type { WakeTerminalKind } from "../shared/wake.js";
import type { FetchLike } from "./probe.js";
import { buildTasksListUrl } from "./tasks.js";

export type WakeTaskListItem = {
  id: string;
  title: string;
  projectName: string;
  status: string;
  workflowState: string;
  nextAction: string;
  completedAt: string;
  closedAt: string;
  updatedAt: string;
  currentStageId?: string;
  currentRunId?: string;
  currentStageName?: string;
  currentStageKind?: string;
};

export type WakeInboxItem = {
  taskId: string;
  reason: string;
  status: string;
  workflowState: string;
  stageName: string;
  stageKind: string;
  currentStageId: string;
  currentRunId: string;
  detail: string;
  briefSummary: string;
};

export type WakeTaskDetail = {
  id: string;
  title: string;
  projectName: string;
  status: string;
  workflowState: string;
  nextAction: string;
  completedAt: string;
  closedAt: string;
  closeReason: string;
  endedStageName: string;
  currentStageId?: string;
  currentRunId?: string;
  currentStageName?: string;
  currentStageKind?: string;
  deliverySummary: string;
  errorSummary: string;
  commentSummary: string;
};

export type WakeTaskListResult =
  | { ok: true; items: WakeTaskListItem[] }
  | { ok: false; retryable: boolean; reason: "redirect" | "unauthorized" | "forbidden" | "timeout" | "network" | "server" | "unexpected"; message: string };

export type WakeInboxResult =
  | { ok: true; items: WakeInboxItem[] }
  | { ok: false; retryable: boolean; reason: "redirect" | "unauthorized" | "forbidden" | "timeout" | "network" | "server" | "unexpected"; message: string };

export type WakeTaskDetailResult =
  | { ok: true; detail: WakeTaskDetail }
  | { ok: false; reason: "not_found" | "redirect" | "unauthorized" | "forbidden" | "timeout" | "network" | "server" | "unexpected"; message: string };

function jsonRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asTrimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

function errorMessageOf(body: unknown): string {
  const root = jsonRecord(body);
  const err = root ? jsonRecord(root.error) : null;
  return asTrimmed(err?.message);
}

function extractTextSummary(value: unknown): string {
  if (typeof value === "string") return value.trim();
  const record = jsonRecord(value);
  if (!record) return "";
  return asTrimmed(record.message) || asTrimmed(record.summary) || asTrimmed(record.reason) || "";
}

export function parseWakeTaskList(body: unknown): WakeTaskListItem[] | null {
  const root = jsonRecord(body);
  const rawTasks = root && Array.isArray(root.tasks) ? root.tasks : null;
  if (!rawTasks) return null;
  const items: WakeTaskListItem[] = [];
  const seen = new Set<string>();
  for (const entry of rawTasks) {
    const record = jsonRecord(entry);
    if (!record) return null;
    const id = asTrimmed(record.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const currentStageId = asTrimmed(record.currentStageId);
    const currentRunId = asTrimmed(record.currentRunId);
    const currentStageName = asTrimmed(record.currentStageName);
    const currentStageKind = asTrimmed(record.currentStageKind);
    items.push({
      id,
      title: asTrimmed(record.title),
      projectName: asTrimmed(record.projectName),
      status: asTrimmed(record.status),
      workflowState: asTrimmed(record.workflowState),
      nextAction: asTrimmed(record.nextAction),
      completedAt: asTrimmed(record.completedAt),
      closedAt: asTrimmed(record.closedAt),
      updatedAt: asTrimmed(record.updatedAt),
      ...(currentStageId ? { currentStageId } : {}),
      ...(currentRunId ? { currentRunId } : {}),
      ...(currentStageName ? { currentStageName } : {}),
      ...(currentStageKind ? { currentStageKind } : {}),
    });
  }
  return items;
}

export function parseWakeInbox(body: unknown): WakeInboxItem[] | null {
  const root = jsonRecord(body);
  const rawItems = root && Array.isArray(root.items) ? root.items : null;
  if (!rawItems) return null;
  const items: WakeInboxItem[] = [];
  for (const entry of rawItems) {
    const record = jsonRecord(entry);
    if (!record) return null;
    const taskId = asTrimmed(record.taskId);
    if (!taskId) continue;
    items.push({
      taskId,
      reason: asTrimmed(record.reason),
      status: asTrimmed(record.status),
      workflowState: asTrimmed(record.workflowState),
      stageName: asTrimmed(record.stageName),
      stageKind: asTrimmed(record.stageKind),
      currentStageId: asTrimmed(record.currentStageId),
      currentRunId: asTrimmed(record.currentRunId),
      detail: asTrimmed(record.detail),
      briefSummary: asTrimmed(record.briefSummary),
    });
  }
  return items;
}

function runOrderTuple(run: Record<string, unknown>): [number, number] {
  const attempt = typeof run.attempt === "number" && Number.isFinite(run.attempt) ? run.attempt : 0;
  const ts = Date.parse(asTrimmed(run.finishedAt) || asTrimmed(run.startedAt) || asTrimmed(run.updatedAt) || "");
  return [Number.isFinite(ts) ? ts : 0, attempt];
}

function compareTuplesDesc(a: [number, number], b: [number, number]): number {
  if (b[0] !== a[0]) return b[0] - a[0];
  return b[1] - a[1];
}

function commentOrderTuple(comment: Record<string, unknown>): [number, number] {
  const seq = typeof comment.seq === "number" && Number.isFinite(comment.seq) ? comment.seq : 0;
  const ts = Date.parse(asTrimmed(comment.createdAt) || "");
  return [Number.isFinite(ts) ? ts : 0, seq];
}

export function parseWakeTaskDetail(body: unknown): WakeTaskDetail | null {
  const root = jsonRecord(body);
  const task = root ? jsonRecord(root.task) : null;
  const id = task ? asTrimmed(task.id) : "";
  if (!root || !task || !id) return null;

  const stageNames = new Map<string, string>();
  const allStages: Array<{ id: string; name: string; position: number; status: string }> = [];
  for (const list of [root.stages, root.archivedStages]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const record = jsonRecord(entry);
      if (!record) continue;
      const stageId = asTrimmed(record.id);
      const name = asTrimmed(record.name);
      if (!stageId) continue;
      if (name) stageNames.set(stageId, name);
      allStages.push({
        id: stageId,
        name,
        position: typeof record.position === "number" && Number.isFinite(record.position) ? record.position : -1,
        status: asTrimmed(record.status).toLowerCase(),
      });
    }
  }

  let latestRun: Record<string, unknown> | null = null;
  let latestRunKey: [number, number] = [0, 0];
  if (Array.isArray(root.runs)) {
    for (const entry of root.runs) {
      const record = jsonRecord(entry);
      if (!record) continue;
      const key = runOrderTuple(record);
      if (!latestRun || compareTuplesDesc(latestRunKey, key) >= 0) {
        latestRun = record;
        latestRunKey = key;
      }
    }
  }

  let endedStageName = "";
  if (latestRun) {
    endedStageName = stageNames.get(asTrimmed(latestRun.taskStageId)) ?? asTrimmed(latestRun.stageName);
  }
  if (!endedStageName && allStages.length > 0) {
    const preferred =
      allStages.find((stage) => stage.status === "failed" || stage.status === "blocked" || stage.status === "active") ??
      allStages.slice().sort((a, b) => b.position - a.position)[0];
    endedStageName = preferred?.name ?? "";
  }

  const deliverySummary = latestRun
    ? asTrimmed(latestRun.deliverySummary) || asTrimmed(latestRun.summary)
    : "";
  const errorSummary = latestRun
    ? extractTextSummary(latestRun.error) || asTrimmed(latestRun.errorMessage)
    : "";

  let commentSummary = "";
  if (Array.isArray(root.comments)) {
    const ordered = root.comments
      .map((entry) => jsonRecord(entry))
      .filter((entry): entry is Record<string, unknown> => entry !== null)
      .sort((a, b) => compareTuplesDesc(commentOrderTuple(a), commentOrderTuple(b)));
    for (const comment of ordered) {
      const candidate = asTrimmed(comment.summary) || asTrimmed(comment.body);
      if (candidate) {
        commentSummary = candidate;
        break;
      }
    }
  }

  const closeReason =
    asTrimmed(task.closeReason) ||
    asTrimmed(task.closedReason) ||
    asTrimmed(root.closeReason) ||
    "";

  const currentStageId = asTrimmed(task.currentStageId);
  const currentRunId = asTrimmed(task.currentRunId);
  const currentStageObj = currentStageId ? allStages.find((stage) => stage.id === currentStageId) : undefined;
  const currentStageName = asTrimmed(task.currentStageName) || currentStageObj?.name || "";
  const currentStageKind = asTrimmed(task.currentStageKind);

  return {
    id,
    title: asTrimmed(task.title),
    projectName: asTrimmed(task.projectName),
    status: asTrimmed(task.status),
    workflowState: asTrimmed(task.workflowState),
    nextAction: asTrimmed(task.nextAction),
    completedAt: asTrimmed(task.completedAt),
    closedAt: asTrimmed(task.closedAt),
    closeReason,
    endedStageName,
    ...(currentStageId ? { currentStageId } : {}),
    ...(currentRunId ? { currentRunId } : {}),
    ...(currentStageName ? { currentStageName } : {}),
    ...(currentStageKind ? { currentStageKind } : {}),
    deliverySummary,
    errorSummary,
    commentSummary,
  };
}

/** Picks the most informative human-readable summary for a human-attention wake message. */
export function selectHumanAttentionSummary(input: {
  inboxItem?: WakeInboxItem | null;
  detail?: WakeTaskDetail | null;
  listItem?: WakeTaskListItem | null;
}): string {
  const candidates = [
    input.inboxItem?.briefSummary ?? "",
    input.inboxItem?.detail ?? "",
    input.detail?.commentSummary ?? "",
    input.detail?.deliverySummary ?? "",
    input.detail?.nextAction ?? "",
    input.listItem?.nextAction ?? "",
  ];
  for (const item of candidates) {
    const trimmed = item.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

/** Picks the most informative human-readable summary for the task's terminal kind. */
export function selectWakeSummary(
  kind: WakeTerminalKind,
  detail: Pick<WakeTaskDetail, "closeReason" | "deliverySummary" | "errorSummary" | "commentSummary" | "nextAction">,
): string {
  const candidates =
    kind === "failed"
      ? [detail.errorSummary, detail.deliverySummary, detail.commentSummary, detail.closeReason, detail.nextAction]
      : kind === "closed"
        ? [detail.closeReason, detail.commentSummary, detail.deliverySummary, detail.errorSummary, detail.nextAction]
        : [detail.deliverySummary, detail.commentSummary, detail.errorSummary, detail.closeReason, detail.nextAction];
  for (const item of candidates) {
    const trimmed = item.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

async function fetchJsonGet(input: {
  url: string;
  token: string;
  fetchImpl: FetchLike;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<
  | { ok: true; body: unknown }
  | { ok: false; status: number; reason: "redirect" | "timeout" | "network" | "unexpected"; message: string }
> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  else input.signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);

  try {
    let response: Response;
    try {
      response = await input.fetchImpl(input.url, {
        method: "GET",
        headers: { accept: "application/json", authorization: `Bearer ${input.token}` },
        redirect: "manual",
        credentials: "omit",
        signal: controller.signal,
      });
    } catch (error) {
      if (isAbort(error, controller.signal)) {
        return { ok: false, status: 0, reason: "timeout", message: "请求 Folio 超时。" };
      }
      return { ok: false, status: 0, reason: "network", message: "连不上 Folio 接口。" };
    }
    if (
      response.type === "opaqueredirect" ||
      response.status === 0 ||
      (response.status >= 300 && response.status < 400)
    ) {
      return { ok: false, status: response.status, reason: "redirect", message: "接口返回重定向，拒绝携带令牌跳转。" };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      if (isAbort(error, controller.signal)) {
        return { ok: false, status: response.status, reason: "timeout", message: "读取 Folio 响应超时。" };
      }
      if (error instanceof SyntaxError) {
        return { ok: false, status: response.status, reason: "unexpected", message: "Folio 返回了非 JSON 响应。" };
      }
      return { ok: false, status: response.status, reason: "network", message: "读取 Folio 响应失败。" };
    }
    if (response.status === 200) return { ok: true, body };
    return {
      ok: false,
      status: response.status,
      reason: "unexpected",
      message: errorMessageOf(body) || `Folio 返回 HTTP ${response.status}。`,
    };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
  }
}

export async function fetchWakeTaskList(input: {
  healthUrl: string;
  token: string;
  scope?: FolioBoardScope;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<WakeTaskListResult> {
  const res = await fetchJsonGet({
    url: buildTasksListUrl(input.healthUrl, input.scope ?? "active"),
    token: input.token,
    fetchImpl: input.fetchImpl ?? fetch,
    timeoutMs: input.timeoutMs ?? 8_000,
    signal: input.signal,
  });
  if (!res.ok) {
    if (res.reason === "redirect") return { ok: false, retryable: false, reason: "redirect", message: res.message };
    if (res.reason === "timeout") return { ok: false, retryable: true, reason: "timeout", message: res.message };
    if (res.reason === "network") return { ok: false, retryable: true, reason: "network", message: res.message };
    if (res.status === 401) return { ok: false, retryable: false, reason: "unauthorized", message: res.message };
    if (res.status === 403) return { ok: false, retryable: false, reason: "forbidden", message: res.message };
    if (res.status >= 500) return { ok: false, retryable: true, reason: "server", message: res.message };
    if (res.status >= 400) return { ok: false, retryable: false, reason: "unexpected", message: res.message };
    return { ok: false, retryable: true, reason: "unexpected", message: res.message };
  }
  const items = parseWakeTaskList(res.body);
  if (!items) {
    return { ok: false, retryable: true, reason: "unexpected", message: "Folio 任务列表格式无法识别。" };
  }
  return { ok: true, items };
}

export async function fetchWakeInbox(input: {
  healthUrl: string;
  token: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<WakeInboxResult> {
  const res = await fetchJsonGet({
    url: `${input.healthUrl}/api/agent/v1/inbox`,
    token: input.token,
    fetchImpl: input.fetchImpl ?? fetch,
    timeoutMs: input.timeoutMs ?? 8_000,
    signal: input.signal,
  });
  if (!res.ok) {
    if (res.reason === "redirect") return { ok: false, retryable: false, reason: "redirect", message: res.message };
    if (res.reason === "timeout") return { ok: false, retryable: true, reason: "timeout", message: res.message };
    if (res.reason === "network") return { ok: false, retryable: true, reason: "network", message: res.message };
    if (res.status === 401) return { ok: false, retryable: false, reason: "unauthorized", message: res.message };
    if (res.status === 403) return { ok: false, retryable: false, reason: "forbidden", message: res.message };
    if (res.status >= 500) return { ok: false, retryable: true, reason: "server", message: res.message };
    if (res.status >= 400) return { ok: false, retryable: false, reason: "unexpected", message: res.message };
    return { ok: false, retryable: true, reason: "unexpected", message: res.message };
  }
  const items = parseWakeInbox(res.body);
  if (!items) {
    return { ok: false, retryable: true, reason: "unexpected", message: "Folio 收件箱格式无法识别。" };
  }
  return { ok: true, items };
}

export async function fetchWakeTaskDetail(input: {
  healthUrl: string;
  token: string;
  taskId: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<WakeTaskDetailResult> {
  const res = await fetchJsonGet({
    url: `${input.healthUrl}/api/agent/v1/tasks/${encodeURIComponent(input.taskId)}`,
    token: input.token,
    fetchImpl: input.fetchImpl ?? fetch,
    timeoutMs: input.timeoutMs ?? 8_000,
    signal: input.signal,
  });
  if (!res.ok) {
    if (res.status === 404) return { ok: false, reason: "not_found", message: "任务不存在或已删除。" };
    if (res.reason === "redirect") return { ok: false, reason: "redirect", message: res.message };
    if (res.reason === "timeout") return { ok: false, reason: "timeout", message: res.message };
    if (res.reason === "network") return { ok: false, reason: "network", message: res.message };
    if (res.status === 401) return { ok: false, reason: "unauthorized", message: res.message };
    if (res.status === 403) return { ok: false, reason: "forbidden", message: res.message };
    if (res.status >= 500) return { ok: false, reason: "server", message: res.message };
    return { ok: false, reason: "unexpected", message: res.message };
  }
  const detail = parseWakeTaskDetail(res.body);
  if (!detail) {
    return { ok: false, reason: "unexpected", message: "Folio 任务详情格式无法识别。" };
  }
  return { ok: true, detail };
}
