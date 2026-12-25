import type { FolioBoard, FolioBoardScope, FolioBoardTask } from "../shared/contract.js";
import { parseReviewBriefSummary } from "./review-briefs.js";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export function buildTasksListUrl(healthUrl: string, scope: FolioBoardScope = "active"): string {
  return scope === "all"
    ? `${healthUrl}/api/agent/v1/tasks?summary=true`
    : `${healthUrl}/api/agent/v1/tasks?summary=true&activeOnly=true`;
}

type Attention = NonNullable<FolioBoardTask["attention"]>;
type TaskProblem = Exclude<FolioBoard["tasks"], { state: "ready" }>;

const TIMEOUT_MESSAGE = "读取 Folio 任务超时。已停止展示之前的任务列表。";
const NETWORK_MESSAGE = "连不上 Folio 的任务接口。已停止展示之前的任务列表。";
const REDIRECT_MESSAGE = "任务接口返回了重定向，插件不会跟随带令牌的跳转。";
const UNEXPECTED_MESSAGE = "Folio 返回了无法识别的任务数据。已停止展示之前的任务列表。";
const UNAUTHORIZED_MESSAGE = "令牌无效或已吊销。";
const ADMIN_MESSAGE = "读取任务需要 Folio 的 admin 令牌。task_worker 令牌看不到全部任务，也不能读收件箱。";
const LOOPBACK_MESSAGE = "Folio 拒绝了任务请求（loopback_only）。请使用环回地址，或把当前主机名加入 Folio 允许的主机。";
const FORBIDDEN_MESSAGE = "没有权限读取 Folio 任务。";

type CallResult =
  | { kind: "ok"; body: unknown }
  | { kind: "redirect" }
  | { kind: "status"; status: number; code: string }
  | { kind: "network" }
  | { kind: "timeout" }
  | { kind: "unexpected" };

function problem(state: TaskProblem["state"], message: string): TaskProblem {
  return { state, message };
}

function requiredString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function optionalString(value: unknown): string | null {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return null;
  return value.trim();
}

function jsonRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  // Parsed JSON object. Arrays and null are already rejected.
  return value as Record<string, unknown>;
}

export function parseTaskBoard(tasksBody: unknown, inboxBody: unknown): { ok: true; items: FolioBoardTask[] } | { ok: false } {
  const tasksRecord = jsonRecord(tasksBody);
  const inboxRecord = jsonRecord(inboxBody);
  const tasks = tasksRecord && Array.isArray(tasksRecord.tasks) ? tasksRecord.tasks : null;
  const inbox = inboxRecord && Array.isArray(inboxRecord.items) ? inboxRecord.items : null;
  if (!tasks || !inbox) return { ok: false };

  const attention = new Map<string, Attention>();
  for (const item of inbox) {
    const record = jsonRecord(item);
    if (!record) return { ok: false };
    const taskId = requiredString(record.taskId);
    const reason = optionalString(record.reason);
    const stageName = optionalString(record.stageName);
    const stageKind = optionalString(record.stageKind);
    if (!taskId || reason === null || stageName === null || stageKind === null) return { ok: false };
    const currentStageId = typeof record.currentStageId === "string" ? record.currentStageId.trim() || null : null;
    const currentRunId = typeof record.currentRunId === "string" ? record.currentRunId.trim() || null : null;
    const briefSummary = record.briefSummary ? parseReviewBriefSummary(record.briefSummary) : null;
    if (!attention.has(taskId)) {
      attention.set(taskId, {
        reason,
        stageName,
        stageKind,
        ...(currentStageId !== null ? { currentStageId } : {}),
        ...(currentRunId !== null ? { currentRunId } : {}),
        ...(briefSummary ? { briefSummary } : {}),
      });
    }
  }

  const items: FolioBoardTask[] = [];
  const seen = new Set<string>();
  for (const item of tasks) {
    const record = jsonRecord(item);
    if (!record) return { ok: false };
    const id = requiredString(record.id);
    const title = requiredString(record.title);
    const projectName = optionalString(record.projectName);
    const status = optionalString(record.status);
    const workflowState = optionalString(record.workflowState);
    const nextAction = optionalString(record.nextAction);
    const updatedAt = optionalString(record.updatedAt);
    if (!id || !title || projectName === null || status === null || workflowState === null || nextAction === null || updatedAt === null) {
      return { ok: false };
    }
    if (seen.has(id)) return { ok: false };
    seen.add(id);
    const currentStageName = typeof record.currentStageName === "string" ? record.currentStageName.trim() : "";
    const currentStageKind = typeof record.currentStageKind === "string" ? record.currentStageKind.trim() : "";
    const projectId = typeof record.projectId === "string" ? record.projectId.trim() : "";
    const priority = typeof record.priority === "string" ? record.priority.trim() : "";
    items.push({
      id,
      title,
      ...(projectId ? { projectId } : {}),
      projectName,
      status,
      workflowState,
      ...(priority ? { priority } : {}),
      nextAction,
      updatedAt,
      attention: attention.get(id) ?? null,
      ...(currentStageName ? { currentStageName } : {}),
      ...(currentStageKind ? { currentStageKind } : {}),
    });
  }
  return { ok: true, items };
}

function errorCode(body: unknown): string {
  const bodyRecord = jsonRecord(body);
  const error = bodyRecord ? jsonRecord(bodyRecord.error) : null;
  const code = error?.code;
  return typeof code === "string" ? code : "";
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

async function callJson(fetchImpl: FetchLike, url: string, token: string, signal: AbortSignal): Promise<CallResult> {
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
    return isAbort(error, signal) ? { kind: "timeout" } : { kind: "network" };
  }
  if (response.type === "opaqueredirect" || response.status === 0 || (response.status >= 300 && response.status < 400)) {
    return { kind: "redirect" };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (isAbort(error, signal)) return { kind: "timeout" };
    if (error instanceof SyntaxError) {
      return response.status === 200 ? { kind: "unexpected" } : { kind: "status", status: response.status, code: "" };
    }
    return { kind: "network" };
  }
  if (response.status === 200) return { kind: "ok", body };
  return { kind: "status", status: response.status, code: errorCode(body) };
}

export type RawTaskBoardFetchResult =
  | { kind: "ready"; tasksBody: unknown; inboxBody: unknown; items: FolioBoardTask[] }
  | { kind: "problem"; problem: TaskProblem };

export async function fetchRawTaskBoard(input: {
  healthUrl: string;
  token: string;
  scope?: FolioBoardScope;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<RawTaskBoardFetchResult> {
  const timeoutMs = input.timeoutMs ?? 8_000;
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (input.signal) {
    if (input.signal.aborted) controller.abort();
    else input.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchImpl = input.fetchImpl ?? fetch;
  const tasksUrl = buildTasksListUrl(input.healthUrl, input.scope ?? "active");
  try {
    const [tasksCall, inboxCall] = await Promise.all([
      callJson(fetchImpl, tasksUrl, input.token, controller.signal),
      callJson(fetchImpl, `${input.healthUrl}/api/agent/v1/inbox`, input.token, controller.signal),
    ]);
    const calls = [tasksCall, inboxCall];
    if (calls.some((call) => call.kind === "timeout")) return { kind: "problem", problem: problem("unavailable", TIMEOUT_MESSAGE) };
    if (calls.some((call) => call.kind === "network")) return { kind: "problem", problem: problem("unavailable", NETWORK_MESSAGE) };
    if (calls.some((call) => call.kind === "redirect")) return { kind: "problem", problem: problem("unexpected", REDIRECT_MESSAGE) };
    const statuses = calls.filter((call): call is Extract<CallResult, { kind: "status" }> => call.kind === "status");
    if (statuses.some((call) => call.status === 401)) return { kind: "problem", problem: problem("unauthorized", UNAUTHORIZED_MESSAGE) };
    const forbidden = statuses.find((call) => call.status === 403);
    if (forbidden) {
      if (forbidden.code === "admin_required") return { kind: "problem", problem: problem("forbidden", ADMIN_MESSAGE) };
      if (forbidden.code === "loopback_only") return { kind: "problem", problem: problem("forbidden", LOOPBACK_MESSAGE) };
      return { kind: "problem", problem: problem("forbidden", FORBIDDEN_MESSAGE) };
    }
    const serverError = statuses.find((call) => call.status >= 500 && call.status < 600);
    if (serverError) {
      return { kind: "problem", problem: problem("unavailable", `Folio 任务接口暂时不可用（HTTP ${serverError.status}）。`) };
    }
    if (statuses.length > 0 || calls.some((call) => call.kind === "unexpected")) {
      const status = statuses[0];
      const suffix = status ? `（HTTP ${status.status}）` : "";
      return {
        kind: "problem",
        problem: problem("unexpected", `Folio 返回了无法识别的任务数据${suffix}。已停止展示之前的任务列表。`),
      };
    }
    if (tasksCall.kind !== "ok" || inboxCall.kind !== "ok") {
      return { kind: "problem", problem: problem("unexpected", UNEXPECTED_MESSAGE) };
    }
    const parsed = parseTaskBoard(tasksCall.body, inboxCall.body);
    if (!parsed.ok) return { kind: "problem", problem: problem("unexpected", UNEXPECTED_MESSAGE) };
    return { kind: "ready", tasksBody: tasksCall.body, inboxBody: inboxCall.body, items: parsed.items };
  } catch {
    return { kind: "problem", problem: problem("unavailable", NETWORK_MESSAGE) };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onOuterAbort);
  }
}

export async function fetchTaskBoard(input: {
  healthUrl: string;
  token: string;
  scope?: FolioBoardScope;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<FolioBoard["tasks"]> {
  const res = await fetchRawTaskBoard(input);
  if (res.kind === "problem") return res.problem;
  return { state: "ready", items: res.items };
}
