import type {
  FolioCreateMetaResult,
  FolioCreateTaskInput,
  FolioCreateTaskResult,
  FolioCreatedTask,
  FolioProject,
  FolioStageSummary,
  FolioStatus,
  FolioTemplate,
} from "../shared/contract.js";
import { resolveDefaultProject } from "../shared/create.js";
import { composeTaskDescription, sourceFromCreateInput } from "../shared/source.js";
import { missingTemplateMessage } from "../shared/template-shortcuts.js";
import { resolveFolioAccess } from "./access.js";
import {
  buildAttachSessionPayload,
  isKnownAttachCode,
  isUnavailableAttachCode,
  mapAttachSessionError,
  MISSING_RUN_MESSAGE,
  validateAttachPrecheck,
} from "./attach-session.js";
import {
  activateCreationWatchOnce,
  buildCreationWatchIntent,
  checkTokenCreationWatchPermission,
  hasContradictoryTaskEvidence,
  OLD_SITE_WAKE_NOTE,
  resolveInitialCreationWatchOutcome,
  type CreationWatchIntent,
  type CreationWatchOutcome,
  type VerifiedCreationWatchSource,
} from "./creation-watch.js";
import type { FetchLike } from "./probe.js";

export const FOLIO_SOURCE_SERVER_HEADER = "x-folio-source-server-id";
export const FOLIO_SOURCE_AGENT_HEADER = "x-folio-source-agent-id";
const MAX_SOURCE_HEADER_LENGTH = 200;

function normalizeSourceHeader(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_SOURCE_HEADER_LENGTH) return undefined;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f) return undefined;
  }
  return trimmed;
}

/** Builds sanitized soft-affinity source headers for task creation (fail-open). */
export function buildDispatchSourceHeaders(
  input: Pick<FolioCreateTaskInput, "hostId" | "agentId">,
): Record<string, string> {
  const headers: Record<string, string> = {};
  const serverId = normalizeSourceHeader(input.hostId);
  const agentId = normalizeSourceHeader(input.agentId);
  if (serverId) headers[FOLIO_SOURCE_SERVER_HEADER] = serverId;
  if (agentId) headers[FOLIO_SOURCE_AGENT_HEADER] = agentId;
  return headers;
}

const TIMEOUT_META = "读取 Folio 项目超时。";
const TIMEOUT_CREATE = "请求 Folio 超时。若是在创建任务，请先到 Folio 确认任务是否已建立，再决定是否重试。";
const NETWORK_META = "连不上 Folio 的项目接口。";
const NETWORK_CREATE = "连不上 Folio 的任务接口。请确认站点可达后再重试；如果网络在创建后断开，请先到 Folio 确认是否已建任务。";
const CANCELED = "操作已取消。";
const REDIRECT = "接口返回了重定向，插件不会跟随带令牌的跳转。";
const UNAUTHORIZED = "令牌无效或已吊销。";
const ADMIN = "这个操作需要 Folio 的 admin 令牌。task_worker 令牌不能创建任务或读取项目。";
const LOOPBACK = "Folio 拒绝了请求（loopback_only）。请使用环回地址，或把当前主机名加入 Folio 允许的主机。";
const FORBIDDEN = "没有权限访问 Folio 的项目与任务接口。";
const UNEXPECTED_META = "Folio 返回了无法识别的项目或模板数据。";
const UNEXPECTED_CREATE = "Folio 返回了无法识别的创建结果。";

export type AccessInput = {
  savedUrl: string;
  savedHealthUrl: string;
  savedToken: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  now?: () => Date;
  timeoutMs?: number;
  readFile?: (path: string) => Promise<string>;
  home?: string;
  signal?: AbortSignal;
};

type CallResult =
  | { kind: "ok"; body: unknown }
  | { kind: "redirect" }
  | { kind: "status"; status: number; code: string; message: string; body?: unknown }
  | { kind: "network" }
  | { kind: "timeout" }
  | { kind: "aborted" }
  | { kind: "unexpected" };

function problem(state: "missing_token" | "unauthorized" | "forbidden" | "unavailable" | "unexpected" | "invalid_input", message: string) {
  return { state, message } as const;
}

function jsonRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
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

function errorDetails(body: unknown): { code: string; message: string } {
  const record = jsonRecord(body);
  const error = record ? jsonRecord(record.error) : null;
  const code = typeof error?.code === "string" ? error.code : "";
  const message = typeof error?.message === "string" ? error.message.trim() : "";
  return { code, message };
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

function requestSignal(input: { timeoutMs: number; external?: AbortSignal }): {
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
  }, input.timeoutMs);
  const external = input.external;
  const onAbort = () => controller.abort();
  if (external?.aborted) controller.abort();
  else external?.addEventListener("abort", onAbort, { once: true });
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    canceled: () => !!external?.aborted && !timedOut,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
    },
  };
}

async function callJson(input: {
  fetchImpl: FetchLike;
  url: string;
  method: "GET" | "POST";
  token: string;
  body?: unknown;
  extraHeaders?: Readonly<Record<string, string>>;
  okStatuses: readonly number[];
  signal: AbortSignal;
  timedOut: () => boolean;
  canceled: () => boolean;
}): Promise<CallResult> {
  let response: Response;
  try {
    const headers: Record<string, string> = {};
    if (input.extraHeaders) {
      for (const [key, value] of Object.entries(input.extraHeaders)) {
        const lower = key.toLowerCase();
        if (lower === "accept" || lower === "authorization" || lower === "content-type") continue;
        headers[lower] = value;
      }
    }
    headers.accept = "application/json";
    headers.authorization = `Bearer ${input.token}`;
    if (input.body !== undefined) headers["content-type"] = "application/json";
    response = await input.fetchImpl(input.url, {
      method: input.method,
      headers,
      ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
      redirect: "manual",
      credentials: "omit",
      signal: input.signal,
    });
  } catch (error) {
    if (input.timedOut()) return { kind: "timeout" };
    if (input.canceled()) return { kind: "aborted" };
    return isAbort(error, input.signal) ? { kind: "timeout" } : { kind: "network" };
  }
  if (response.type === "opaqueredirect" || response.status === 0 || (response.status >= 300 && response.status < 400)) {
    return { kind: "redirect" };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    if (input.timedOut()) return { kind: "timeout" };
    if (input.canceled()) return { kind: "aborted" };
    if (isAbort(error, input.signal)) return { kind: "timeout" };
    if (error instanceof SyntaxError) {
      return input.okStatuses.includes(response.status)
        ? { kind: "unexpected" }
        : { kind: "status", status: response.status, code: "", message: "" };
    }
    return { kind: "network" };
  }
  if (input.okStatuses.includes(response.status)) return { kind: "ok", body };
  const details = errorDetails(body);
  return { kind: "status", status: response.status, code: details.code, message: details.message, body };
}

function classifyFailure(call: Exclude<CallResult, { kind: "ok" }>, context: "meta" | "create"): { state: string; message: string } {
  if (call.kind === "aborted") return problem("unavailable", CANCELED);
  if (call.kind === "timeout") return problem("unavailable", context === "meta" ? TIMEOUT_META : TIMEOUT_CREATE);
  if (call.kind === "network") return problem("unavailable", context === "meta" ? NETWORK_META : NETWORK_CREATE);
  if (call.kind === "redirect") return problem("unexpected", REDIRECT);
  if (call.kind === "unexpected") return problem("unexpected", context === "meta" ? UNEXPECTED_META : UNEXPECTED_CREATE);
  if (call.status === 401) return problem("unauthorized", UNAUTHORIZED);
  if (call.status === 403) {
    if (call.code === "admin_required") return problem("forbidden", ADMIN);
    if (call.code === "loopback_only") return problem("forbidden", LOOPBACK);
    return problem("forbidden", FORBIDDEN);
  }
  if (context === "create" && call.status >= 400 && call.status < 500) {
    return problem("invalid_input", call.message || `Folio 拒绝了任务参数（HTTP ${call.status}）。`);
  }
  if (call.status >= 500 && call.status < 600) {
    return problem("unavailable", `Folio 接口暂时不可用（HTTP ${call.status}）。`);
  }
  const suffix = `（HTTP ${call.status}）`;
  return problem("unexpected", `${context === "meta" ? UNEXPECTED_META : UNEXPECTED_CREATE}${suffix}`);
}

function parseStageSummaries(value: unknown): FolioStageSummary[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const stages: FolioStageSummary[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = jsonRecord(value[index]);
    if (!entry) return undefined;
    const id = requiredString(entry.id);
    const name = requiredString(entry.name);
    const kind = requiredString(entry.kind);
    if (!id || !name || !kind) return undefined;
    const position = typeof entry.position === "number" && Number.isFinite(entry.position) ? entry.position : index;
    const isolateWorkspace = typeof entry.isolateWorkspace === "boolean" ? entry.isolateWorkspace : false;
    const autoAdvance = typeof entry.autoAdvance === "boolean" ? entry.autoAdvance : false;
    const stage: FolioStageSummary = { id, position, name, kind, isolateWorkspace, autoAdvance };
    if (typeof entry.allowAgentDispatch === "boolean") stage.allowAgentDispatch = entry.allowAgentDispatch;
    stages.push(stage);
  }
  stages.sort((left, right) => left.position - right.position);
  return stages;
}

export function detectSupportsAttachSession(body: unknown): boolean {
  const record = jsonRecord(body);
  const items = record && Array.isArray(record.projects) ? record.projects : null;
  if (!items) return false;
  return items.some((item) => {
    const entry = jsonRecord(item);
    return Boolean(entry && Array.isArray(entry.defaultTemplateStages));
  });
}

export function parseProjects(body: unknown): FolioProject[] | null {
  const record = jsonRecord(body);
  const items = record && Array.isArray(record.projects) ? record.projects : null;
  if (!items) return null;
  const projects: FolioProject[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const entry = jsonRecord(item);
    if (!entry) return null;
    const id = requiredString(entry.id);
    const name = requiredString(entry.name);
    const summary = optionalString(entry.summary);
    const defaultCwd = optionalString(entry.defaultCwd);
    const defaultTemplateId = entry.defaultTemplateId === undefined || entry.defaultTemplateId === null
      ? null
      : typeof entry.defaultTemplateId === "string"
        ? entry.defaultTemplateId.trim() || null
        : undefined;
    const isDefault = entry.isDefault === undefined ? false : entry.isDefault;
    if (!id || !name || summary === null || defaultCwd === null || defaultTemplateId === undefined || typeof isDefault !== "boolean") {
      return null;
    }
    if (seen.has(id)) return null;
    seen.add(id);
    const project: FolioProject = { id, name, summary, isDefault, defaultTemplateId, defaultCwd };
    const defaultTemplateStages = parseStageSummaries(entry.defaultTemplateStages);
    if (defaultTemplateStages !== undefined) project.defaultTemplateStages = defaultTemplateStages;
    projects.push(project);
  }
  return projects;
}

export function parseTemplates(body: unknown): FolioTemplate[] | null {
  const record = jsonRecord(body);
  const items = record && Array.isArray(record.templates) ? record.templates : null;
  if (!items) return null;
  const templates: FolioTemplate[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const entry = jsonRecord(item);
    if (!entry) return null;
    const id = requiredString(entry.id);
    const name = requiredString(entry.name);
    if (!id || !name || seen.has(id)) return null;
    seen.add(id);
    const template: FolioTemplate = { id, name };
    const stages = parseStageSummaries(entry.stages);
    if (stages !== undefined) template.stages = stages;
    templates.push(template);
  }
  return templates;
}

export type ParsedCreatedTask = {
  task: FolioCreatedTask;
  started: boolean;
  startError: string;
  taskStatus?: string;
  workflowState?: string;
  currentStageId?: string;
  currentStageName?: string;
  run?: {
    id: string;
    taskStageId: string;
    status: string;
    paseoAgentId: string;
  };
  skippedStageIds?: string[];
  labelSync?: { synced: true } | { synced: false; error: string };
};

export function parseCreatedTask(
  body: unknown,
  fallback: { title: string; projectId: string; projectName: string },
): ParsedCreatedTask | null {
  const record = jsonRecord(body);
  const task = record ? jsonRecord(record.task) : null;
  if (!record || !task) return null;
  const id = requiredString(task.id);
  const started = record.started;
  const startError = optionalString(record.startError);
  const title = optionalString(task.title);
  const projectId = optionalString(task.projectId);
  const projectName = optionalString(task.projectName);
  if (!id || typeof started !== "boolean" || startError === null || title === null || projectId === null || projectName === null) {
    return null;
  }
  const parsed: ParsedCreatedTask = {
    task: {
      id,
      title: title || fallback.title,
      projectId: projectId || fallback.projectId,
      projectName: projectName || fallback.projectName,
    },
    started,
    startError,
  };
  const taskStatus = typeof task.status === "string" ? task.status.trim() : "";
  if (taskStatus) parsed.taskStatus = taskStatus;
  const workflowState = typeof task.workflowState === "string" ? task.workflowState.trim() : "";
  if (workflowState) parsed.workflowState = workflowState;
  const currentStageId = typeof task.currentStageId === "string" ? task.currentStageId.trim() : "";
  if (currentStageId) parsed.currentStageId = currentStageId;
  const currentStageName = typeof task.currentStageName === "string" ? task.currentStageName.trim() : "";
  if (currentStageName) parsed.currentStageName = currentStageName;

  const runRecord = jsonRecord(record.run);
  if (runRecord) {
    const runId = typeof runRecord.id === "string" ? runRecord.id.trim() : "";
    if (runId) {
      parsed.run = {
        id: runId,
        taskStageId: typeof runRecord.taskStageId === "string" ? runRecord.taskStageId.trim() : "",
        status: typeof runRecord.status === "string" ? runRecord.status.trim() : "",
        paseoAgentId: typeof runRecord.paseoAgentId === "string" ? runRecord.paseoAgentId.trim() : "",
      };
    }
  }

  if (Array.isArray(record.skippedStageIds)) {
    parsed.skippedStageIds = record.skippedStageIds.filter((item): item is string => typeof item === "string");
  }

  const labelSyncRecord = jsonRecord(record.labelSync);
  if (labelSyncRecord && typeof labelSyncRecord.synced === "boolean") {
    if (labelSyncRecord.synced) {
      parsed.labelSync = { synced: true };
    } else {
      const error = typeof labelSyncRecord.error === "string" ? labelSyncRecord.error.trim() : "标签同步失败";
      parsed.labelSync = { synced: false, error: error || "标签同步失败" };
    }
  }

  return parsed;
}

async function fetchMetaFromSite(input: {
  healthUrl: string;
  token: string;
  fetchImpl: FetchLike;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<
  | { state: "ready"; projects: FolioProject[]; templates: FolioTemplate[]; supportsAttachSession: boolean }
  | Exclude<FolioCreateMetaResult, { state: "ready" }>
> {
  const timing = requestSignal({ timeoutMs: input.timeoutMs, external: input.signal });
  try {
    const common = {
      fetchImpl: input.fetchImpl,
      method: "GET" as const,
      token: input.token,
      okStatuses: [200] as const,
      signal: timing.signal,
      timedOut: timing.timedOut,
      canceled: timing.canceled,
    };
    const [projectsCall, templatesCall] = await Promise.all([
      callJson({ ...common, url: `${input.healthUrl}/api/agent/v1/projects` }),
      callJson({ ...common, url: `${input.healthUrl}/api/agent/v1/templates?includePrompts=false` }),
    ]);
    const calls = [projectsCall, templatesCall];
    const failures = calls.filter((call): call is Exclude<CallResult, { kind: "ok" }> => call.kind !== "ok");
    if (failures.length > 0) {
      const ranked = failures.slice().sort((left, right) => failureRank(left) - failureRank(right));
      return classifyFailure(ranked[0]!, "meta") as Exclude<FolioCreateMetaResult, { state: "ready" }>;
    }
    if (projectsCall.kind !== "ok" || templatesCall.kind !== "ok") return problem("unexpected", UNEXPECTED_META);
    const projects = parseProjects(projectsCall.body);
    const templates = parseTemplates(templatesCall.body);
    if (!projects || !templates) return problem("unexpected", UNEXPECTED_META);
    const supportsAttachSession = detectSupportsAttachSession(projectsCall.body);
    return { state: "ready", projects, templates, supportsAttachSession };
  } finally {
    timing.cleanup();
  }
}

function failureRank(call: Exclude<CallResult, { kind: "ok" }>): number {
  if (call.kind === "aborted") return 0;
  if (call.kind === "timeout") return 1;
  if (call.kind === "network") return 2;
  if (call.kind === "redirect") return 3;
  if (call.kind === "status" && call.status === 401) return 4;
  if (call.kind === "status" && call.status === 403) return 5;
  if (call.kind === "status" && call.status >= 500) return 6;
  return 7;
}

export async function loadFolioCreateMeta(input: AccessInput): Promise<{ site: FolioStatus; meta: FolioCreateMetaResult }> {
  const access = await resolveFolioAccess(input);
  if (!access.ok) return { site: access.site, meta: access.problem };
  if (access.site.state !== "online") {
    return { site: access.site, meta: problem("unavailable", access.site.message) };
  }
  const meta = await fetchMetaFromSite({
    healthUrl: access.site.healthUrl,
    token: access.token,
    fetchImpl: input.fetchImpl ?? fetch,
    timeoutMs: input.timeoutMs ?? 8_000,
    signal: input.signal,
  });
  return { site: access.site, meta };
}

export async function createFolioTask(
  input: AccessInput & {
    input: FolioCreateTaskInput;
    creationWatch?: VerifiedCreationWatchSource;
  },
): Promise<{ site: FolioStatus; result: FolioCreateTaskResult }> {
  const title = input.input.title.trim();
  if (!title) return failUnavailable(input, problem("invalid_input", "标题不能为空。"));
  if (title.length > 160) return failUnavailable(input, problem("invalid_input", "标题不能超过 160 字。"));
  const autoStart = input.input.autoStart ?? true;
  const attachSession = input.input.attachSession;
  let attachBuilt: Extract<ReturnType<typeof buildAttachSessionPayload>, { ok: true }> | null = null;
  if (attachSession) {
    if (!autoStart) {
      return failUnavailable(input, problem("invalid_input", "关联已有会话到指定阶段时必须立即启动流程，不能选择仅记待办。"));
    }
    if (input.input.templateId !== undefined && input.input.templateId.trim() === "") {
      return failUnavailable(input, problem("invalid_input", "关联已有会话到指定阶段需要选择包含 Agent 阶段的流程模板，不能选择无模板。"));
    }
    const built = buildAttachSessionPayload(input.input);
    if (!built.ok) return failUnavailable(input, problem("invalid_input", built.message));
    attachBuilt = built;
  }

  const access = await resolveFolioAccess(input);
  if (!access.ok) return { site: access.site, result: access.problem };
  if (access.site.state !== "online") return { site: access.site, result: problem("unavailable", access.site.message) };
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? 8_000;

  let projectId = input.input.projectId?.trim() ?? "";
  let projectName = "";
  const requestedTemplateId = input.input.templateId?.trim() ?? "";
  const shouldCheckTemplate = Boolean(input.input.verifyTemplateExists && requestedTemplateId);
  let targetStage: FolioStageSummary | null = null;

  if (!projectId || shouldCheckTemplate || attachBuilt) {
    const meta = await fetchMetaFromSite({
      healthUrl: access.site.healthUrl,
      token: access.token,
      fetchImpl,
      timeoutMs,
      signal: input.signal,
    });
    if (meta.state !== "ready") return { site: access.site, result: meta };
    if (shouldCheckTemplate && !meta.templates.some((tpl) => tpl.id === requestedTemplateId)) {
      return {
        site: access.site,
        result: problem("invalid_input", missingTemplateMessage(requestedTemplateId, input.input.shortcutLabel)),
      };
    }
    if (!projectId) {
      const resolved = resolveDefaultProject(meta.projects);
      if (!resolved.ok) {
        return { site: access.site, result: problem("invalid_input", resolved.message) };
      }
      projectId = resolved.project.id;
      projectName = resolved.project.name;
    } else {
      projectName = meta.projects.find((project) => project.id === projectId)?.name ?? "";
    }
    if (attachBuilt && attachSession) {
      const precheck = validateAttachPrecheck({
        meta,
        projectId,
        templateId: input.input.templateId,
        autoStart,
        shortcutLabel: input.input.shortcutLabel,
        attach: attachSession,
      });
      if (!precheck.ok) {
        return { site: access.site, result: problem("invalid_input", precheck.message) };
      }
      targetStage = precheck.targetStage;
    }
  }

  const body: Record<string, unknown> = { projectId, title, autoStart };
  const description = composeTaskDescription(input.input.description, sourceFromCreateInput(input.input));
  const acceptanceCriteria = input.input.acceptanceCriteria?.trim() ?? "";
  const nextAction = input.input.nextAction?.trim() ?? "";
  const priority = input.input.priority?.trim() ?? "";
  if (description) body.description = description;
  if (acceptanceCriteria) body.acceptanceCriteria = acceptanceCriteria;
  if (nextAction) body.nextAction = nextAction;
  if (priority) body.priority = priority;
  if (input.input.templateId !== undefined) body.templateId = input.input.templateId.trim();
  if (attachBuilt) body.attachSession = attachBuilt.payload;

  let attachedIntent: CreationWatchIntent | null = null;
  let precheckWakeOutcome: CreationWatchOutcome | null = null;
  if (input.creationWatch) {
    const siteId = access.site.siteId?.trim() ?? "";
    const supportsHandoff =
      Boolean(siteId) &&
      typeof access.site.capabilities?.sessionWatchHandoff === "number" &&
      access.site.capabilities.sessionWatchHandoff >= 1;
    if (!supportsHandoff) {
      precheckWakeOutcome = {
        wakeRegistered: false,
        wakeStatus: "not_registered",
        wakeNote: OLD_SITE_WAKE_NOTE,
      };
    } else {
      const perm = await checkTokenCreationWatchPermission({
        healthUrl: access.site.healthUrl,
        token: access.token,
        fetchImpl,
        timeoutMs: Math.min(timeoutMs, 3_000),
        signal: input.signal,
        now: input.now,
      });
      if (perm.status === "allowed") {
        attachedIntent = buildCreationWatchIntent({
          siteId,
          serverId: input.creationWatch.serverId,
          paseoAgentId: input.creationWatch.paseoAgentId,
          connectionId: input.creationWatch.connectionId,
        });
        body.creationWatchIntent = attachedIntent;
      } else {
        precheckWakeOutcome = {
          wakeRegistered: false,
          wakeStatus: "not_registered",
          wakeNote: perm.note,
        };
      }
    }
  }

  const extraHeaders = buildDispatchSourceHeaders(input.input);
  const timing = requestSignal({ timeoutMs, external: input.signal });
  try {
    const call = await callJson({
      fetchImpl,
      url: `${access.site.healthUrl}/api/agent/v1/tasks`,
      method: "POST",
      token: access.token,
      body,
      extraHeaders,
      okStatuses: [201],
      signal: timing.signal,
      timedOut: timing.timedOut,
      canceled: timing.canceled,
    });
    if (call.kind !== "ok") {
      if (call.kind === "status" && hasContradictoryTaskEvidence(call.body)) {
        return {
          site: access.site,
          result: problem(
            "unexpected",
            "Folio 返回了包含任务信息的矛盾错误响应，插件未自动重试；请先到 Folio 核对任务是否已创建。",
          ),
        };
      }
      if (attachBuilt && call.kind === "status" && call.status >= 400 && call.status < 600 && call.status !== 401 && call.status !== 403) {
        if (call.status >= 500 || call.status === 429 || isUnavailableAttachCode(call.code)) {
          if (isKnownAttachCode(call.code) || call.message) {
            return {
              site: access.site,
              result: problem("unavailable", mapAttachSessionError(call.code, call.message, call.status)),
            };
          }
        } else {
          return {
            site: access.site,
            result: problem("invalid_input", mapAttachSessionError(call.code, call.message, call.status)),
          };
        }
      }
      const failure = classifyFailure(call, "create") as Exclude<FolioCreateTaskResult, { state: "created" }>;
      if (
        failure.state === "invalid_input" &&
        requestedTemplateId &&
        call.kind === "status" &&
        /template|模板/i.test(`${call.code} ${call.message}`)
      ) {
        return {
          site: access.site,
          result: problem("invalid_input", missingTemplateMessage(requestedTemplateId, input.input.shortcutLabel)),
        };
      }
      return { site: access.site, result: failure };
    }
    const parsed = parseCreatedTask(call.body, { title, projectId, projectName });
    if (!parsed) return { site: access.site, result: problem("unexpected", UNEXPECTED_CREATE) };
    if (attachBuilt && !parsed.run) {
      return {
        site: access.site,
        result: problem("unexpected", `任务 ${parsed.task.id} 已创建，但${MISSING_RUN_MESSAGE}`),
      };
    }
    const result: Extract<FolioCreateTaskResult, { state: "created" }> = {
      state: "created",
      task: parsed.task,
      started: parsed.started,
      startError: parsed.startError,
      autoStart,
      timelineWarning: "",
    };
    if (attachBuilt) {
      const stageId = targetStage?.id ?? attachSession?.templateStageId?.trim();
      if (stageId) result.attachedStageId = stageId;
      if (targetStage?.name) result.attachedStageName = targetStage.name;
      result.attachMode = attachBuilt.mode;
      result.attachedAgentId = parsed.run?.paseoAgentId || attachBuilt.effectiveAgentId;
      if (parsed.skippedStageIds !== undefined) result.skippedStageCount = parsed.skippedStageIds.length;
      if (parsed.workflowState) result.workflowState = parsed.workflowState;
      const currentStageName =
        parsed.currentStageName || (attachBuilt.mode === "adopt" ? targetStage?.name ?? "" : "");
      if (currentStageName) result.currentStageName = currentStageName;
      if (parsed.labelSync && !parsed.labelSync.synced) {
        result.labelSyncWarning = parsed.labelSync.error;
      }
    }
    if (input.creationWatch) {
      let wakeOutcomeResult: CreationWatchOutcome;
      if (precheckWakeOutcome) {
        wakeOutcomeResult = precheckWakeOutcome;
      } else if (attachedIntent) {
        const initial = resolveInitialCreationWatchOutcome({
          rawReceipt: jsonRecord(call.body)?.creationWatch,
          expectedHandoffId: attachedIntent.handoffId,
          expectedTaskId: parsed.task.id,
        });
        if (initial.action === "done") {
          wakeOutcomeResult = initial.outcome;
        } else {
          wakeOutcomeResult = await activateCreationWatchOnce({
            healthUrl: access.site.healthUrl,
            token: access.token,
            handoffId: initial.handoffId,
            expectedTaskId: parsed.task.id,
            fetchImpl,
            timeoutMs: Math.min(timeoutMs, 8_000),
            signal: input.signal,
          });
        }
      } else {
        wakeOutcomeResult = {
          wakeRegistered: false,
          wakeStatus: "not_registered",
          wakeNote: "任务已创建，未登记提醒。",
        };
      }
      result.wakeRegistered = wakeOutcomeResult.wakeRegistered;
      result.wakeStatus = wakeOutcomeResult.wakeStatus;
      result.wakeNote = wakeOutcomeResult.wakeNote;
    }
    return {
      site: access.site,
      result,
    };
  } finally {
    timing.cleanup();
  }
}

function failUnavailable(input: AccessInput, result: Exclude<FolioCreateTaskResult, { state: "created" }>): { site: FolioStatus; result: FolioCreateTaskResult } {
  const checkedAt = (input.now ?? (() => new Date()))().toISOString();
  return {
    site: {
      state: "error",
      url: "",
      healthUrl: "",
      urlSource: "settings",
      demo: null,
      sdk: "",
      message: result.message,
      checkedAt,
    },
    result,
  };
}
