import type {
  FolioStatus,
  FolioTaskActionProblem,
  FolioTaskCloseResult,
  FolioTaskCommentItem,
  FolioTaskCommentKind,
  FolioTaskCommentResult,
  FolioTaskDetail,
  FolioTaskDetailResult,
  FolioTaskUpdateResult,
} from "../shared/contract.js";
import { resolveFolioAccess } from "./access.js";
import type { AccessInput } from "./create.js";
import type { FetchLike } from "./probe.js";

const SAFE_TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;
const ALLOWED_PRIORITIES = new Set(["none", "low", "medium", "high", "urgent"]);

const UNAUTHORIZED_MSG = "令牌无效或已吊销。";
const ADMIN_MSG = "这个操作需要 Folio 的 admin 令牌。task_worker 令牌无法执行该操作。";
const LOOPBACK_MSG = "Folio 拒绝了请求（loopback_only）。请使用环回地址，或把当前主机名加入 Folio 允许的主机。";
const FORBIDDEN_MSG = "没有权限操作该 Folio 任务。";
const NOT_FOUND_MSG = "任务不存在或已删除。";
const CONFLICT_MSG = "任务状态已发生变化，请刷新后重试。";
const REDIRECT_MSG = "接口返回了重定向，插件不会跟随带令牌的跳转。";
const TIMEOUT_READ_MSG = "读取 Folio 任务详情超时，请稍后重试。";
const TIMEOUT_WRITE_MSG = "请求 Folio 超时。若已提交写操作，请先刷新确认结果再重试。";
const NETWORK_MSG = "连不上 Folio 接口，请确认站点可达后重试。";
const CANCELED_MSG = "操作已取消。";
const UNEXPECTED_MSG = "Folio 返回了无法识别的响应数据。";

type CallResult =
  | { kind: "ok"; body: unknown }
  | { kind: "redirect" }
  | { kind: "status"; status: number; code: string; message: string }
  | { kind: "network" }
  | { kind: "timeout" }
  | { kind: "aborted" }
  | { kind: "unexpected" };

function jsonRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asTrimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function errorDetails(body: unknown): { code: string; message: string } {
  const record = jsonRecord(body);
  const error = record ? jsonRecord(record.error) : null;
  return {
    code: typeof error?.code === "string" ? error.code : "",
    message: typeof error?.message === "string" ? error.message.trim() : "",
  };
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

function invalidSite(input: AccessInput, message: string): FolioStatus {
  return {
    state: "error",
    url: "",
    healthUrl: "",
    urlSource: "settings",
    demo: null,
    sdk: "",
    message,
    checkedAt: (input.now ?? (() => new Date()))().toISOString(),
  };
}

function failInput<T extends FolioTaskActionProblem>(
  input: AccessInput,
  message: string,
): { site: FolioStatus; result: T } {
  return {
    site: invalidSite(input, message),
    result: { state: "invalid_input", message } as T,
  };
}

async function callJson(input: {
  fetchImpl: FetchLike;
  url: string;
  method: "GET" | "POST" | "PATCH";
  token: string;
  body?: unknown;
  okStatuses: readonly number[];
  timeoutMs: number;
  externalSignal?: AbortSignal;
}): Promise<CallResult> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, input.timeoutMs);
  const onAbort = () => controller.abort();
  if (input.externalSignal?.aborted) controller.abort();
  else input.externalSignal?.addEventListener("abort", onAbort, { once: true });

  try {
    let response: Response;
    try {
      const headers: Record<string, string> = {
        accept: "application/json",
        authorization: `Bearer ${input.token}`,
      };
      if (input.body !== undefined) headers["content-type"] = "application/json";
      response = await input.fetchImpl(input.url, {
        method: input.method,
        headers,
        ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
        redirect: "manual",
        credentials: "omit",
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) return { kind: "timeout" };
      if (input.externalSignal?.aborted && !timedOut) return { kind: "aborted" };
      return isAbort(error, controller.signal) ? { kind: "timeout" } : { kind: "network" };
    }
    if (
      response.type === "opaqueredirect" ||
      response.status === 0 ||
      (response.status >= 300 && response.status < 400)
    ) {
      return { kind: "redirect" };
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      if (timedOut) return { kind: "timeout" };
      if (input.externalSignal?.aborted && !timedOut) return { kind: "aborted" };
      if (isAbort(error, controller.signal)) return { kind: "timeout" };
      if (error instanceof SyntaxError) {
        return input.okStatuses.includes(response.status)
          ? { kind: "unexpected" }
          : { kind: "status", status: response.status, code: "", message: "" };
      }
      return { kind: "network" };
    }
    if (input.okStatuses.includes(response.status)) return { kind: "ok", body };
    const details = errorDetails(body);
    return { kind: "status", status: response.status, code: details.code, message: details.message };
  } finally {
    clearTimeout(timer);
    input.externalSignal?.removeEventListener("abort", onAbort);
  }
}

export function mapTaskActionFailure(
  call: Exclude<CallResult, { kind: "ok" }>,
  mode: "read" | "write",
): FolioTaskActionProblem {
  if (call.kind === "aborted") return { state: "unavailable", message: CANCELED_MSG };
  if (call.kind === "timeout") {
    return { state: "unavailable", message: mode === "read" ? TIMEOUT_READ_MSG : TIMEOUT_WRITE_MSG };
  }
  if (call.kind === "network") return { state: "unavailable", message: NETWORK_MSG };
  if (call.kind === "redirect") return { state: "unexpected", message: REDIRECT_MSG };
  if (call.kind === "unexpected") return { state: "unexpected", message: UNEXPECTED_MSG };
  if (call.status === 401) return { state: "unauthorized", message: UNAUTHORIZED_MSG };
  if (call.status === 403) {
    if (call.code === "admin_required") return { state: "forbidden", message: ADMIN_MSG };
    if (call.code === "loopback_only") return { state: "forbidden", message: LOOPBACK_MSG };
    return { state: "forbidden", message: call.message || FORBIDDEN_MSG };
  }
  if (call.status === 404) return { state: "not_found", message: call.message || NOT_FOUND_MSG };
  if (call.status === 409) return { state: "conflict", message: call.message || CONFLICT_MSG };
  if (call.status >= 400 && call.status < 500) {
    return { state: "invalid_input", message: call.message || `Folio 拒绝了请求参数（HTTP ${call.status}）。` };
  }
  if (call.status >= 500 && call.status < 600) {
    return { state: "unavailable", message: `Folio 接口暂时不可用（HTTP ${call.status}）。` };
  }
  return { state: "unexpected", message: `${UNEXPECTED_MSG}（HTTP ${call.status}）` };
}

export function parseTaskDetail(body: unknown): FolioTaskDetail | null {
  const root = jsonRecord(body);
  const task = root ? jsonRecord(root.task) : null;
  const id = task ? asTrimmed(task.id) : "";
  if (!root || !task || !id) return null;

  const stageNames = new Map<string, string>();
  const stages = Array.isArray(root.stages) ? root.stages : [];
  for (const list of [root.stages, root.archivedStages]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const rec = jsonRecord(entry);
      if (!rec) continue;
      const stageId = asTrimmed(rec.id);
      const name = asTrimmed(rec.name);
      if (stageId && name) stageNames.set(stageId, name);
    }
  }

  const currentStageId = asTrimmed(task.currentStageId);
  const currentStageName = asTrimmed(task.currentStageName) || stageNames.get(currentStageId) || "";
  const currentRunIdRaw = asTrimmed(task.currentRunId);

  const comments: FolioTaskCommentItem[] = [];
  if (Array.isArray(root.comments)) {
    for (const entry of root.comments) {
      const rec = jsonRecord(entry);
      if (!rec) continue;
      const commentId = asTrimmed(rec.id);
      if (!commentId) continue;
      comments.push({
        id: commentId,
        seq: typeof rec.seq === "number" && Number.isFinite(rec.seq) ? rec.seq : 0,
        actorType: asTrimmed(rec.actorType),
        actorName: asTrimmed(rec.actorName),
        kind: asTrimmed(rec.kind) || "note",
        body: asString(rec.body),
        summary: asTrimmed(rec.summary),
        createdAt: asTrimmed(rec.createdAt),
      });
    }
  }

  return {
    id,
    title: asString(task.title),
    projectId: asTrimmed(task.projectId),
    projectName: asTrimmed(task.projectName),
    description: asString(task.description),
    acceptanceCriteria: asString(task.acceptanceCriteria),
    nextAction: asString(task.nextAction),
    priority: asTrimmed(task.priority) || "none",
    status: asTrimmed(task.status),
    workflowState: asTrimmed(task.workflowState),
    currentStageId,
    currentStageName,
    currentRunId: currentRunIdRaw || null,
    hasWorkflow: stages.length > 0 || Boolean(currentStageId) || Boolean(currentRunIdRaw),
    updatedAt: asTrimmed(task.updatedAt),
    comments,
  };
}

function validateTaskId(taskId: string): string | null {
  const trimmed = taskId.trim();
  return SAFE_TASK_ID.test(trimmed) ? trimmed : null;
}

export async function loadFolioTaskDetail(
  input: AccessInput & { taskId: string },
): Promise<{ site: FolioStatus; result: FolioTaskDetailResult }> {
  const taskId = validateTaskId(input.taskId);
  if (!taskId) return failInput(input, "任务 ID 格式无效。");

  const access = await resolveFolioAccess(input);
  if (!access.ok) return { site: access.site, result: access.problem };
  if (access.site.state !== "online") {
    return { site: access.site, result: { state: "unavailable", message: access.site.message } };
  }

  const call = await callJson({
    fetchImpl: input.fetchImpl ?? fetch,
    url: `${access.site.healthUrl}/api/agent/v1/tasks/${encodeURIComponent(taskId)}`,
    method: "GET",
    token: access.token,
    okStatuses: [200],
    timeoutMs: input.timeoutMs ?? 8_000,
    externalSignal: input.signal,
  });
  if (call.kind !== "ok") {
    return { site: access.site, result: mapTaskActionFailure(call, "read") };
  }
  const detail = parseTaskDetail(call.body);
  if (!detail) {
    return { site: access.site, result: { state: "unexpected", message: UNEXPECTED_MSG } };
  }
  return { site: access.site, result: { state: "ready", detail } };
}

export async function addFolioTaskComment(
  input: AccessInput & { taskId: string; body: string; kind?: FolioTaskCommentKind },
): Promise<{ site: FolioStatus; result: FolioTaskCommentResult }> {
  const taskId = validateTaskId(input.taskId);
  if (!taskId) return failInput(input, "任务 ID 格式无效。");
  const body = input.body.trim();
  if (!body) return failInput(input, "评论内容不能为空。");
  if (body.length > 20_000) return failInput(input, "评论内容不能超过 20000 字。");

  const access = await resolveFolioAccess(input);
  if (!access.ok) return { site: access.site, result: access.problem };
  if (access.site.state !== "online") {
    return { site: access.site, result: { state: "unavailable", message: access.site.message } };
  }

  const payload: Record<string, unknown> = { body, kind: input.kind ?? "note" };
  const call = await callJson({
    fetchImpl: input.fetchImpl ?? fetch,
    url: `${access.site.healthUrl}/api/agent/v1/tasks/${encodeURIComponent(taskId)}/comments`,
    method: "POST",
    token: access.token,
    body: payload,
    okStatuses: [200, 201],
    timeoutMs: input.timeoutMs ?? 8_000,
    externalSignal: input.signal,
  });
  if (call.kind !== "ok") {
    return { site: access.site, result: mapTaskActionFailure(call, "write") };
  }
  const root = jsonRecord(call.body);
  const comment = root && jsonRecord(root.comment) ? jsonRecord(root.comment) : root;
  const commentId = comment ? asTrimmed(comment.id) : "";
  if (!commentId) {
    return { site: access.site, result: { state: "unexpected", message: UNEXPECTED_MSG } };
  }
  return {
    site: access.site,
    result: { state: "ok", commentId, createdAt: asTrimmed(comment?.createdAt) },
  };
}

export async function updateFolioTask(
  input: AccessInput & {
    taskId: string;
    title?: string;
    description?: string;
    acceptanceCriteria?: string;
    nextAction?: string;
    priority?: string;
  },
): Promise<{ site: FolioStatus; result: FolioTaskUpdateResult }> {
  const taskId = validateTaskId(input.taskId);
  if (!taskId) return failInput(input, "任务 ID 格式无效。");

  const payload: Record<string, unknown> = {};
  if (input.title !== undefined) {
    const title = input.title.trim();
    if (!title) return failInput(input, "任务标题不能为空。");
    if (title.length > 160) return failInput(input, "任务标题不能超过 160 字。");
    payload.title = title;
  }
  if (input.description !== undefined) {
    const description = input.description.trim();
    if (description.length > 20_000) return failInput(input, "任务描述不能超过 20000 字。");
    payload.description = description;
  }
  if (input.acceptanceCriteria !== undefined) {
    const acceptanceCriteria = input.acceptanceCriteria.trim();
    if (acceptanceCriteria.length > 4_000) return failInput(input, "验收标准不能超过 4000 字。");
    payload.acceptanceCriteria = acceptanceCriteria;
  }
  if (input.nextAction !== undefined) {
    const nextAction = input.nextAction.trim();
    if (nextAction.length > 500) return failInput(input, "下一步说明不能超过 500 字。");
    payload.nextAction = nextAction;
  }
  if (input.priority !== undefined) {
    const normalized = input.priority.trim().toLowerCase() || "none";
    if (!ALLOWED_PRIORITIES.has(normalized)) return failInput(input, "不支持的优先级取值。");
    payload.priority = normalized;
  }
  if (Object.keys(payload).length === 0) {
    return failInput(input, "没有需要保存的修改。");
  }

  const access = await resolveFolioAccess(input);
  if (!access.ok) return { site: access.site, result: access.problem };
  if (access.site.state !== "online") {
    return { site: access.site, result: { state: "unavailable", message: access.site.message } };
  }

  const call = await callJson({
    fetchImpl: input.fetchImpl ?? fetch,
    url: `${access.site.healthUrl}/api/agent/v1/tasks/${encodeURIComponent(taskId)}`,
    method: "PATCH",
    token: access.token,
    body: payload,
    okStatuses: [200],
    timeoutMs: input.timeoutMs ?? 8_000,
    externalSignal: input.signal,
  });
  if (call.kind !== "ok") {
    return { site: access.site, result: mapTaskActionFailure(call, "write") };
  }
  const root = jsonRecord(call.body);
  const task = root && jsonRecord(root.task) ? jsonRecord(root.task) : root;
  const updatedId = task ? asTrimmed(task.id) : "";
  if (!updatedId) {
    return { site: access.site, result: { state: "unexpected", message: UNEXPECTED_MSG } };
  }
  return {
    site: access.site,
    result: {
      state: "ok",
      taskId: updatedId,
      title: asString(task?.title) || (typeof payload.title === "string" ? payload.title : ""),
      updatedAt: asTrimmed(task?.updatedAt),
    },
  };
}

export async function closeFolioTask(
  input: AccessInput & { taskId: string; reason: string; expectedRunId?: string | null },
): Promise<{ site: FolioStatus; result: FolioTaskCloseResult }> {
  const taskId = validateTaskId(input.taskId);
  if (!taskId) return failInput(input, "任务 ID 格式无效。");
  const reason = input.reason.trim();
  if (!reason) return failInput(input, "请填写关闭原因。");
  if (reason.length > 2_000) return failInput(input, "关闭原因不能超过 2000 字。");

  const access = await resolveFolioAccess(input);
  if (!access.ok) return { site: access.site, result: access.problem };
  if (access.site.state !== "online") {
    return { site: access.site, result: { state: "unavailable", message: access.site.message } };
  }

  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? 8_000;
  let expectedRunId = input.expectedRunId;
  if (expectedRunId === undefined) {
    const detailCall = await callJson({
      fetchImpl,
      url: `${access.site.healthUrl}/api/agent/v1/tasks/${encodeURIComponent(taskId)}`,
      method: "GET",
      token: access.token,
      okStatuses: [200],
      timeoutMs,
      externalSignal: input.signal,
    });
    if (detailCall.kind !== "ok") {
      return { site: access.site, result: mapTaskActionFailure(detailCall, "read") };
    }
    const detail = parseTaskDetail(detailCall.body);
    if (!detail) {
      return { site: access.site, result: { state: "unexpected", message: UNEXPECTED_MSG } };
    }
    if (detail.hasWorkflow) {
      expectedRunId = detail.currentRunId;
    }
  }

  const payload: Record<string, unknown> = { reason };
  if (expectedRunId !== undefined) payload.expectedRunId = expectedRunId;

  const call = await callJson({
    fetchImpl,
    url: `${access.site.healthUrl}/api/agent/v1/tasks/${encodeURIComponent(taskId)}/close`,
    method: "POST",
    token: access.token,
    body: payload,
    okStatuses: [200],
    timeoutMs,
    externalSignal: input.signal,
  });
  if (call.kind !== "ok") {
    return { site: access.site, result: mapTaskActionFailure(call, "write") };
  }
  const root = jsonRecord(call.body);
  const task = root && jsonRecord(root.task) ? jsonRecord(root.task) : root;
  const closedId = task ? asTrimmed(task.id) : "";
  if (!closedId) {
    return { site: access.site, result: { state: "unexpected", message: UNEXPECTED_MSG } };
  }
  return {
    site: access.site,
    result: {
      state: "ok",
      taskId: closedId,
      status: asTrimmed(task?.status) || "closed",
      closedAt: asTrimmed(task?.closedAt),
    },
  };
}
