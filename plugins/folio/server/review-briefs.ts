import type { FolioStatus, FolioTaskActionProblem } from "../shared/contract.js";
import type {
  FolioAcceptanceAction,
  FolioOrdinaryTaskActionInput,
  FolioOrdinaryTaskActionOutput,
  FolioReviewBriefAnnotation,
  FolioReviewBriefAnnotationStatusOutput,
  FolioReviewBriefAttachment,
  FolioReviewBriefDecideInput,
  FolioReviewBriefDecideOutput,
  FolioReviewBriefDecision,
  FolioReviewBriefDecisionChoice,
  FolioReviewBriefDecisionOption,
  FolioReviewBriefDeliveryReceipt,
  FolioReviewBriefDetail,
  FolioReviewBriefDetailOutput,
  FolioReviewBriefListOutput,
  FolioReviewBriefRevision,
  FolioReviewBriefRevisionSummary,
  FolioReviewBriefSection,
  FolioReviewBriefSummary,
} from "../shared/review-brief.js";
import { SAFE_ENTITY_ID_RE } from "../shared/timeline-cards.js";
import { normalizeFolioUrl } from "../shared/url.js";
import { resolveFolioAccess } from "./access.js";
import type { AccessInput } from "./create.js";
import type { FetchLike } from "./probe.js";

const DEFAULT_BRIEF_TIMEOUT_MS = 15_000;

type HttpCallResult =
  | { kind: "ok"; body: unknown }
  | { kind: "redirect" }
  | { kind: "status"; status: number; code: string; message: string }
  | { kind: "network" }
  | { kind: "timeout" }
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

function asNullableTrimmed(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function asFiniteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out;
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

function redactToken(text: string, token: string): string {
  if (!token || !text.includes(token)) return text;
  return text.split(token).join("[已脱敏]");
}

function extractErrorDetails(body: unknown, token: string): { code: string; message: string } {
  const rec = jsonRecord(body);
  const err = rec ? jsonRecord(rec.error) : null;
  const code = asTrimmed(err?.code) || asTrimmed(rec?.code);
  const rawMessage = asTrimmed(err?.message) || asTrimmed(rec?.message);
  return {
    code,
    message: redactToken(rawMessage, token),
  };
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

export function parseReviewBriefAttachment(raw: unknown): FolioReviewBriefAttachment | null {
  const rec = jsonRecord(raw);
  if (!rec) return null;
  const id = asTrimmed(rec.id);
  if (!id || !SAFE_ENTITY_ID_RE.test(id)) return null;
  const sizeRaw = rec.sizeBytes ?? rec.size;
  const sizeBytes = typeof sizeRaw === "number" && Number.isFinite(sizeRaw) && sizeRaw >= 0 ? sizeRaw : 0;
  return {
    id,
    filename: asTrimmed(rec.filename) || asTrimmed(rec.name) || id,
    mimeType: asTrimmed(rec.mimeType) || asTrimmed(rec.contentType) || "application/octet-stream",
    sizeBytes,
    createdAt: asTrimmed(rec.createdAt),
  };
}

export function parseReviewBriefAttachments(raw: unknown): FolioReviewBriefAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: FolioReviewBriefAttachment[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const parsed = parseReviewBriefAttachment(item);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

function parseReviewBriefSection(raw: unknown, index: number): FolioReviewBriefSection | null {
  const rec = jsonRecord(raw);
  if (!rec) return null;
  const id = asTrimmed(rec.id) || `s${index + 1}`;
  const heading = asTrimmed(rec.heading) || asTrimmed(rec.title) || `分节 ${index + 1}`;
  const body = asString(rec.body);
  const summary = asTrimmed(rec.summary);
  return {
    id,
    heading,
    body,
    ...(summary ? { summary } : {}),
    ...(typeof rec.collapsedByDefault === "boolean" ? { collapsedByDefault: rec.collapsedByDefault } : {}),
  };
}

function parseDecisionOption(raw: unknown, index: number): FolioReviewBriefDecisionOption | null {
  const rec = jsonRecord(raw);
  if (!rec) return null;
  const id = asTrimmed(rec.id) || `o${index + 1}`;
  const label = asTrimmed(rec.label) || asTrimmed(rec.title) || id;
  const description = asTrimmed(rec.description);
  return {
    id,
    label,
    ...(description ? { description } : {}),
    ...(typeof rec.recommended === "boolean" ? { recommended: rec.recommended } : {}),
    pros: asStringArray(rec.pros),
    cons: asStringArray(rec.cons),
  };
}

function parseDecision(raw: unknown, index: number): FolioReviewBriefDecision | null {
  const rec = jsonRecord(raw);
  if (!rec) return null;
  const id = asTrimmed(rec.id) || `d${index + 1}`;
  const prompt = asTrimmed(rec.prompt) || asTrimmed(rec.question) || `待拍板项 ${index + 1}`;
  const context = asTrimmed(rec.context);
  const rawOptions = Array.isArray(rec.options) ? rec.options : [];
  const options: FolioReviewBriefDecisionOption[] = [];
  for (let i = 0; i < rawOptions.length; i += 1) {
    const opt = parseDecisionOption(rawOptions[i], i);
    if (opt) options.push(opt);
  }
  return {
    id,
    prompt,
    ...(context ? { context } : {}),
    options,
  };
}

function parseChoice(raw: unknown): FolioReviewBriefDecisionChoice | null {
  const rec = jsonRecord(raw);
  if (!rec) return null;
  const decisionId = asTrimmed(rec.decisionId);
  const optionId = asTrimmed(rec.optionId);
  if (!decisionId || !optionId) return null;
  return {
    decisionId,
    optionId,
    note: asString(rec.note),
    chosenBy: asTrimmed(rec.chosenBy),
    actorType: asTrimmed(rec.actorType) || "agent",
    updatedAt: asTrimmed(rec.updatedAt),
  };
}

export function parseReviewBriefAnnotation(raw: unknown): FolioReviewBriefAnnotation | null {
  const rec = jsonRecord(raw);
  if (!rec) return null;
  const id = asTrimmed(rec.id);
  const briefId = asTrimmed(rec.briefId);
  const taskId = asTrimmed(rec.taskId);
  const shortId = asTrimmed(rec.shortId);
  if (!id || !shortId) return null;
  const anchorRaw = asTrimmed(rec.anchorType);
  const anchorType = anchorRaw === "excerpt" ? "excerpt" : "section";
  const statusRaw = asTrimmed(rec.status);
  const status =
    statusRaw === "addressed" || statusRaw === "dismissed" ? statusRaw : "open";
  return {
    id,
    briefId,
    taskId,
    shortId,
    rev: asFiniteNumber(rec.rev, 1),
    anchorType,
    sectionId: asNullableTrimmed(rec.sectionId),
    sectionHeading: asTrimmed(rec.sectionHeading),
    quote: asString(rec.quote),
    body: asString(rec.body),
    status,
    submittedMode: asTrimmed(rec.submittedMode) || "reject",
    submittedCommentId: asNullableTrimmed(rec.submittedCommentId),
    addressedInRev: asNullableNumber(rec.addressedInRev),
    addressedAt: asNullableTrimmed(rec.addressedAt),
    addressedBy: asNullableTrimmed(rec.addressedBy),
    actorType: asTrimmed(rec.actorType) || "agent",
    actorName: asTrimmed(rec.actorName),
    createdAt: asTrimmed(rec.createdAt),
    updatedAt: asTrimmed(rec.updatedAt),
  };
}

function parseRevisionSummary(raw: unknown): FolioReviewBriefRevisionSummary | null {
  const rec = jsonRecord(raw);
  if (!rec) return null;
  const rev = asNullableNumber(rec.rev);
  if (rev === null || rev < 1) return null;
  const attachmentCount = asNullableNumber(rec.attachmentCount);
  return {
    rev,
    stageRunId: asNullableTrimmed(rec.stageRunId),
    approvalEffect: asNullableTrimmed(rec.approvalEffect),
    changeSummary: asString(rec.changeSummary),
    outcome: asNullableTrimmed(rec.outcome),
    outcomeBy: asNullableTrimmed(rec.outcomeBy),
    outcomeAt: asNullableTrimmed(rec.outcomeAt),
    actorType: asTrimmed(rec.actorType) || "agent",
    actorName: asTrimmed(rec.actorName),
    createdAt: asTrimmed(rec.createdAt),
    ...(attachmentCount !== null ? { attachmentCount } : {}),
  };
}

function parseRevision(raw: unknown, fallbackBriefId: string): FolioReviewBriefRevision | null {
  const rec = jsonRecord(raw);
  if (!rec) return null;
  const rev = asNullableNumber(rec.rev);
  if (rev === null || rev < 1) return null;
  const rawSections = Array.isArray(rec.sections) ? rec.sections : [];
  const sections: FolioReviewBriefSection[] = [];
  for (let i = 0; i < rawSections.length; i += 1) {
    const sec = parseReviewBriefSection(rawSections[i], i);
    if (sec) sections.push(sec);
  }
  const rawDecisions = Array.isArray(rec.decisions) ? rec.decisions : [];
  const decisions: FolioReviewBriefDecision[] = [];
  for (let i = 0; i < rawDecisions.length; i += 1) {
    const dec = parseDecision(rawDecisions[i], i);
    if (dec) decisions.push(dec);
  }
  const rawChoices = Array.isArray(rec.choices) ? rec.choices : [];
  const choices: FolioReviewBriefDecisionChoice[] = [];
  for (const item of rawChoices) {
    const choice = parseChoice(item);
    if (choice) choices.push(choice);
  }
  const attachmentIds = asStringArray(rec.attachmentIds).filter((id) => SAFE_ENTITY_ID_RE.test(id));
  const attachments = parseReviewBriefAttachments(rec.attachments);
  return {
    briefId: asTrimmed(rec.briefId) || fallbackBriefId,
    rev,
    stageRunId: asNullableTrimmed(rec.stageRunId),
    approvalEffect: asNullableTrimmed(rec.approvalEffect),
    title: asTrimmed(rec.title),
    bottomLine: asString(rec.bottomLine),
    sections,
    decisions,
    attachmentIds,
    attachments,
    changeSummary: asString(rec.changeSummary),
    addressedAnnotationIds: asStringArray(rec.addressedAnnotationIds),
    outcome: asNullableTrimmed(rec.outcome),
    outcomeBy: asNullableTrimmed(rec.outcomeBy),
    outcomeAt: asNullableTrimmed(rec.outcomeAt),
    outcomeNote: asString(rec.outcomeNote),
    outcomeCommentId: asNullableTrimmed(rec.outcomeCommentId),
    actorType: asTrimmed(rec.actorType) || "agent",
    actorName: asTrimmed(rec.actorName),
    createdAt: asTrimmed(rec.createdAt),
    choices,
  };
}

export function parseReviewBriefSummary(raw: unknown): FolioReviewBriefSummary | null {
  const rec = jsonRecord(raw);
  if (!rec) return null;
  const id = asTrimmed(rec.id);
  if (!id) return null;
  const attachmentCount = asNullableNumber(rec.attachmentCount);
  return {
    id,
    taskId: asTrimmed(rec.taskId),
    taskStageId: asNullableTrimmed(rec.taskStageId),
    stageName: asNullableTrimmed(rec.stageName),
    stagePosition: asNullableNumber(rec.stagePosition),
    kind: asTrimmed(rec.kind) || "decision",
    latestRev: asFiniteNumber(rec.latestRev, 1),
    status: asTrimmed(rec.status) || "pending_review",
    activeRunId: asNullableTrimmed(rec.activeRunId),
    approvalEffect: asNullableTrimmed(rec.approvalEffect),
    title: asTrimmed(rec.title),
    bottomLine: asString(rec.bottomLine),
    decisionCount: asFiniteNumber(rec.decisionCount, 0),
    openAnnotationCount: asFiniteNumber(rec.openAnnotationCount, 0),
    totalAnnotationCount: asFiniteNumber(rec.totalAnnotationCount, 0),
    ...(attachmentCount !== null ? { attachmentCount } : {}),
    createdAt: asTrimmed(rec.createdAt),
    updatedAt: asTrimmed(rec.updatedAt),
  };
}

export function parseReviewBriefDetail(raw: unknown): FolioReviewBriefDetail | null {
  const rec = jsonRecord(raw);
  if (!rec) return null;
  const summary = parseReviewBriefSummary(rec);
  if (!summary) return null;
  const revision = parseRevision(rec.revision, summary.id);
  if (!revision) return null;
  const rawRevisions = Array.isArray(rec.revisions) ? rec.revisions : [];
  const revisions: FolioReviewBriefRevisionSummary[] = [];
  for (const item of rawRevisions) {
    const parsed = parseRevisionSummary(item);
    if (parsed) revisions.push(parsed);
  }
  const rawAnnotations = Array.isArray(rec.annotations) ? rec.annotations : [];
  const annotations: FolioReviewBriefAnnotation[] = [];
  for (const item of rawAnnotations) {
    const parsed = parseReviewBriefAnnotation(item);
    if (parsed) annotations.push(parsed);
  }
  return {
    ...summary,
    rev: asFiniteNumber(rec.rev, revision.rev),
    revision,
    revisions,
    annotations,
  };
}

export function parseAcceptanceAction(raw: unknown): FolioAcceptanceAction | null {
  const rec = jsonRecord(raw);
  if (!rec) return null;
  const kind = asTrimmed(rec.kind);
  if (kind !== "accept_task" && kind !== "approve_final_stage") return null;
  return {
    kind,
    stageId: asNullableTrimmed(rec.stageId),
    expectedRunId: asNullableTrimmed(rec.expectedRunId),
  };
}

function parseDeliveryReceipt(raw: unknown): FolioReviewBriefDeliveryReceipt | undefined {
  const rec = jsonRecord(raw);
  if (!rec) return undefined;
  const status = asTrimmed(rec.status);
  if (status !== "dispatched" && status !== "skipped" && status !== "failed") return undefined;
  const reason = asTrimmed(rec.reason);
  const hostName = asNullableTrimmed(rec.hostName);
  return {
    status,
    ...(reason ? { reason } : {}),
    ...(hostName !== null ? { hostName } : {}),
  };
}

async function callFolioJson(input: {
  fetchImpl: FetchLike;
  method: "GET" | "POST" | "PATCH";
  url: string;
  token: string;
  body?: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<HttpCallResult> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, input.timeoutMs);
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  else input.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    let response: Response;
    try {
      const headers: Record<string, string> = {
        accept: "application/json",
        authorization: `Bearer ${input.token}`,
      };
      const init: RequestInit = {
        method: input.method,
        headers,
        redirect: "manual",
        credentials: "omit",
        signal: controller.signal,
      };
      if (input.body !== undefined) {
        headers["content-type"] = "application/json";
        init.body = JSON.stringify(input.body);
      }
      response = await input.fetchImpl(input.url, init);
    } catch (error) {
      if (timedOut || isAbort(error, controller.signal)) return { kind: "timeout" };
      return { kind: "network" };
    }
    if (
      response.type === "opaqueredirect" ||
      response.status === 0 ||
      (response.status >= 300 && response.status < 400)
    ) {
      return { kind: "redirect" };
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch (error) {
      if (timedOut || isAbort(error, controller.signal)) return { kind: "timeout" };
      if (error instanceof SyntaxError) {
        return response.status >= 200 && response.status < 300
          ? { kind: "unexpected" }
          : { kind: "status", status: response.status, code: "", message: "" };
      }
      return { kind: "network" };
    }
    if (response.status >= 200 && response.status < 300) {
      return { kind: "ok", body: parsed };
    }
    const details = extractErrorDetails(parsed, input.token);
    return {
      kind: "status",
      status: response.status,
      code: details.code,
      message: details.message,
    };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
  }
}

function mapFailureProblem(call: Exclude<HttpCallResult, { kind: "ok" }>): FolioTaskActionProblem {
  if (call.kind === "timeout") return { state: "unavailable", message: "请求 Folio 接口超时，请重试。" };
  if (call.kind === "network") return { state: "unavailable", message: "无法连接 Folio 站点，请检查网络或服务状态。" };
  if (call.kind === "redirect") return { state: "unexpected", message: "Folio 接口返回了重定向，插件不会跟随带令牌的跳转。" };
  if (call.kind === "unexpected") return { state: "unexpected", message: "Folio 返回了无法识别的响应数据。" };
  if (call.status === 401) return { state: "unauthorized", message: "Folio 令牌无效或已吊销。" };
  if (call.status === 403) {
    if (call.code === "admin_required") {
      return { state: "forbidden", message: "该操作需要 Folio 管理令牌（desk_）。" };
    }
    if (call.code === "loopback_only") {
      return { state: "forbidden", message: "Folio 拒绝了请求（loopback_only）。请检查允许的主机配置。" };
    }
    return { state: "forbidden", message: call.message || "没有权限执行该 Folio 操作。" };
  }
  if (call.status === 404) return { state: "not_found", message: call.message || "未找到对应任务、简报或批注记录。" };
  if (call.status === 409) {
    return {
      state: "conflict",
      message: call.message || "任务或简报状态已更新（409），请刷新后核对。",
    };
  }
  if (call.status >= 400 && call.status < 500) {
    return { state: "invalid_input", message: call.message || `Folio 拒绝了请求（HTTP ${call.status}）。` };
  }
  return { state: "unavailable", message: `Folio 接口暂时不可用（HTTP ${call.status}）。` };
}

export async function loadFolioReviewBriefList(
  input: AccessInput & { taskId: string; proxyTimeoutMs?: number },
): Promise<FolioReviewBriefListOutput> {
  const taskId = input.taskId.trim();
  if (!SAFE_ENTITY_ID_RE.test(taskId)) {
    const message = "任务编号格式非法。";
    return { site: invalidSite(input, message), result: { state: "invalid_input", message } };
  }
  const access = await resolveFolioAccess(input);
  if (!access.ok) return { site: access.site, result: access.problem };
  if (
    !(
      access.site.capabilities &&
      typeof access.site.capabilities.reviewBriefs === "number" &&
      access.site.capabilities.reviewBriefs >= 1
    )
  ) {
    return {
      site: access.site,
      result: { state: "ready", briefs: [], activeBrief: null },
    };
  }

  const base = access.site.healthUrl.replace(/\/+$/, "");
  const call = await callFolioJson({
    fetchImpl: input.fetchImpl ?? fetch,
    method: "GET",
    url: `${base}/api/agent/v1/tasks/${encodeURIComponent(taskId)}/briefs`,
    token: access.token,
    timeoutMs: input.proxyTimeoutMs ?? DEFAULT_BRIEF_TIMEOUT_MS,
    signal: input.signal,
  });
  if (call.kind !== "ok") {
    return { site: access.site, result: mapFailureProblem(call) };
  }
  const rec = jsonRecord(call.body);
  if (!rec || !Array.isArray(rec.briefs)) {
    return {
      site: access.site,
      result: { state: "unexpected", message: "Folio 返回了无法识别的简报列表数据。" },
    };
  }
  const briefs = rec.briefs
    .map((item) => parseReviewBriefSummary(item))
    .filter((item): item is FolioReviewBriefSummary => item !== null);
  const activeBrief = rec.activeBrief ? parseReviewBriefDetail(rec.activeBrief) : null;
  return {
    site: access.site,
    result: { state: "ready", briefs, activeBrief },
  };
}

export async function loadFolioReviewBriefDetail(
  input: AccessInput & {
    taskId: string;
    briefId: string;
    rev?: number;
    annotationFilter?: "all" | "open" | "addressed";
    proxyTimeoutMs?: number;
  },
): Promise<FolioReviewBriefDetailOutput> {
  const taskId = input.taskId.trim();
  const briefId = input.briefId.trim();
  if (!SAFE_ENTITY_ID_RE.test(taskId) || !SAFE_ENTITY_ID_RE.test(briefId)) {
    const message = "任务或简报编号格式非法。";
    return { site: invalidSite(input, message), result: { state: "invalid_input", message } };
  }
  const access = await resolveFolioAccess(input);
  if (!access.ok) return { site: access.site, result: access.problem };

  const base = access.site.healthUrl.replace(/\/+$/, "");
  const params = new URLSearchParams();
  if (input.rev !== undefined) params.set("rev", String(input.rev));
  if (input.annotationFilter) params.set("annotationFilter", input.annotationFilter);
  const qs = params.toString();
  const url = `${base}/api/agent/v1/tasks/${encodeURIComponent(taskId)}/briefs/${encodeURIComponent(briefId)}${qs ? `?${qs}` : ""}`;
  const call = await callFolioJson({
    fetchImpl: input.fetchImpl ?? fetch,
    method: "GET",
    url,
    token: access.token,
    timeoutMs: input.proxyTimeoutMs ?? DEFAULT_BRIEF_TIMEOUT_MS,
    signal: input.signal,
  });
  if (call.kind !== "ok") {
    return { site: access.site, result: mapFailureProblem(call) };
  }
  const rec = jsonRecord(call.body);
  const brief = parseReviewBriefDetail(rec?.brief ?? rec);
  if (!brief) {
    return {
      site: access.site,
      result: { state: "unexpected", message: "Folio 返回了无法识别的简报详情数据。" },
    };
  }
  return { site: access.site, result: { state: "ready", brief } };
}

function normalizeSiteEndpoint(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const normalized = normalizeFolioUrl(trimmed, "Folio 地址");
  if (normalized.ok) return normalized.url;
  return trimmed.replace(/\/+$/, "");
}

function checkExpectedApiUrl(
  actualHealthUrl: string,
  expectedApiUrl: string | undefined,
): { ok: true } | { ok: false; code: string; message: string } {
  const expected = expectedApiUrl ? normalizeSiteEndpoint(expectedApiUrl) : "";
  if (!expected) return { ok: true };
  const actual = normalizeSiteEndpoint(actualHealthUrl);
  if (actual === expected) return { ok: true };
  return {
    ok: false,
    code: "site_changed",
    message: "当前 Folio 站点配置已切换，为避免误提交到其他站点已中止本次操作，请刷新核对后再试。",
  };
}

export async function decideFolioReviewBrief(
  input: AccessInput & FolioReviewBriefDecideInput & { proxyTimeoutMs?: number },
): Promise<FolioReviewBriefDecideOutput> {
  const taskId = input.taskId.trim();
  const briefId = input.briefId.trim();
  if (!SAFE_ENTITY_ID_RE.test(taskId) || !SAFE_ENTITY_ID_RE.test(briefId)) {
    const message = "任务或简报编号格式非法。";
    return { site: invalidSite(input, message), result: { state: "invalid_input", message } };
  }
  const access = await resolveFolioAccess(input);
  if (!access.ok) return { site: access.site, result: access.problem };
  const siteCheck = checkExpectedApiUrl(access.site.healthUrl, input.expectedApiUrl);
  if (!siteCheck.ok) {
    return {
      site: access.site,
      result: { state: "conflict", code: siteCheck.code, message: siteCheck.message },
    };
  }

  const base = access.site.healthUrl.replace(/\/+$/, "");
  const payload: Record<string, unknown> = {
    action: input.action,
    expectedStageId: input.expectedStageId,
    expectedRunId: input.expectedRunId,
    expectedRev: input.expectedRev,
    expectedStatus: input.expectedStatus,
    idempotencyKey: input.idempotencyKey,
  };
  if (input.choices && input.choices.length > 0) payload.choices = input.choices;
  if (input.annotations && input.annotations.length > 0) payload.annotations = input.annotations;
  if (input.note !== undefined && input.note.trim()) payload.note = input.note.trim();
  if (input.targetStageId !== undefined) payload.targetStageId = input.targetStageId;
  if (input.notifyCurrentRun !== undefined) payload.notifyCurrentRun = input.notifyCurrentRun;

  const call = await callFolioJson({
    fetchImpl: input.fetchImpl ?? fetch,
    method: "POST",
    url: `${base}/api/agent/v1/tasks/${encodeURIComponent(taskId)}/briefs/${encodeURIComponent(briefId)}/decide`,
    token: access.token,
    body: payload,
    timeoutMs: input.proxyTimeoutMs ?? DEFAULT_BRIEF_TIMEOUT_MS,
    signal: input.signal,
  });
  if (call.kind !== "ok") {
    if (call.kind === "status" && call.status === 409) {
      return {
        site: access.site,
        result: {
          state: "conflict",
          code: call.code || "conflict",
          message:
            call.message ||
            "简报版本已更新或阶段状态已变化（409），请刷新到最新修订核对差异后再提交。",
        },
      };
    }
    return { site: access.site, result: mapFailureProblem(call) };
  }
  const rec = jsonRecord(call.body);
  const brief = parseReviewBriefDetail(rec?.brief);
  const taskRec = jsonRecord(rec?.task);
  if (!rec || !brief) {
    return {
      site: access.site,
      result: { state: "unexpected", message: "Folio 返回了无法识别的拍板回执数据。" },
    };
  }
  const rawCreated = Array.isArray(rec.createdAnnotations) ? rec.createdAnnotations : [];
  const createdAnnotations = rawCreated
    .map((item) => parseReviewBriefAnnotation(item))
    .filter((item): item is FolioReviewBriefAnnotation => item !== null);
  const continuation = parseDeliveryReceipt(rec.continuation);
  const notification = parseDeliveryReceipt(rec.notification);
  return {
    site: access.site,
    result: {
      state: "ok",
      brief,
      taskStatus: asTrimmed(taskRec?.status),
      workflowState: asTrimmed(taskRec?.workflowState),
      commentId: asNullableTrimmed(rec.commentId),
      createdAnnotations,
      ...(continuation ? { continuation } : {}),
      ...(notification ? { notification } : {}),
    },
  };
}

export async function updateFolioReviewBriefAnnotationStatus(
  input: AccessInput & {
    taskId: string;
    briefId: string;
    annotationId: string;
    status: "open" | "addressed" | "dismissed";
    expectedApiUrl?: string;
    proxyTimeoutMs?: number;
  },
): Promise<FolioReviewBriefAnnotationStatusOutput> {
  const taskId = input.taskId.trim();
  const briefId = input.briefId.trim();
  const annotationId = input.annotationId.trim();
  if (
    !SAFE_ENTITY_ID_RE.test(taskId) ||
    !SAFE_ENTITY_ID_RE.test(briefId) ||
    !SAFE_ENTITY_ID_RE.test(annotationId)
  ) {
    const message = "任务、简报或批注编号格式非法。";
    return { site: invalidSite(input, message), result: { state: "invalid_input", message } };
  }
  const access = await resolveFolioAccess(input);
  if (!access.ok) return { site: access.site, result: access.problem };
  const siteCheck = checkExpectedApiUrl(access.site.healthUrl, input.expectedApiUrl);
  if (!siteCheck.ok) {
    return {
      site: access.site,
      result: { state: "conflict", code: siteCheck.code, message: siteCheck.message },
    };
  }

  const base = access.site.healthUrl.replace(/\/+$/, "");
  const call = await callFolioJson({
    fetchImpl: input.fetchImpl ?? fetch,
    method: "PATCH",
    url: `${base}/api/agent/v1/tasks/${encodeURIComponent(taskId)}/briefs/${encodeURIComponent(briefId)}/annotations/${encodeURIComponent(annotationId)}`,
    token: access.token,
    body: { status: input.status },
    timeoutMs: input.proxyTimeoutMs ?? DEFAULT_BRIEF_TIMEOUT_MS,
    signal: input.signal,
  });
  if (call.kind !== "ok") {
    return { site: access.site, result: mapFailureProblem(call) };
  }
  const rec = jsonRecord(call.body);
  const annotation = parseReviewBriefAnnotation(rec?.annotation);
  const brief = parseReviewBriefDetail(rec?.brief);
  if (!annotation || !brief) {
    return {
      site: access.site,
      result: { state: "unexpected", message: "Folio 返回了无法识别的批注更新数据。" },
    };
  }
  return {
    site: access.site,
    result: { state: "ok", annotation, brief },
  };
}

export async function executeOrdinaryTaskAction(
  input: AccessInput & FolioOrdinaryTaskActionInput & { proxyTimeoutMs?: number },
): Promise<FolioOrdinaryTaskActionOutput> {
  const taskId = input.taskId.trim();
  if (!SAFE_ENTITY_ID_RE.test(taskId)) {
    const message = "任务编号格式非法。";
    return { site: invalidSite(input, message), result: { state: "invalid_input", message } };
  }
  const stageId = input.stageId?.trim() ?? "";
  if (stageId && !SAFE_ENTITY_ID_RE.test(stageId)) {
    const message = "阶段编号格式非法。";
    return { site: invalidSite(input, message), result: { state: "invalid_input", message } };
  }
  const targetStageId = input.targetStageId?.trim() ?? "";
  if (targetStageId && !SAFE_ENTITY_ID_RE.test(targetStageId)) {
    const message = "目标阶段编号格式非法。";
    return { site: invalidSite(input, message), result: { state: "invalid_input", message } };
  }

  const note = (input.note ?? "").trim();
  if (
    (input.action === "reject_stage" || input.action === "reject_unstaged" || input.action === "ask_comment") &&
    !note
  ) {
    const message =
      input.action === "ask_comment" ? "请先填写追问内容。" : "请先填写打回修改原因。";
    return { site: invalidSite(input, message), result: { state: "invalid_input", message } };
  }
  if ((input.action === "approve_stage" || input.action === "reject_stage") && !stageId) {
    const message = "缺少当前阶段编号，请刷新任务详情后重试。";
    return { site: invalidSite(input, message), result: { state: "invalid_input", message } };
  }

  const access = await resolveFolioAccess(input);
  if (!access.ok) return { site: access.site, result: access.problem };

  const base = access.site.healthUrl.replace(/\/+$/, "");
  let url = "";
  let body: Record<string, unknown> = {};
  let successMessage = "操作已完成。";

  switch (input.action) {
    case "approve_stage":
      url = `${base}/api/agent/v1/tasks/${encodeURIComponent(taskId)}/stages/${encodeURIComponent(stageId)}/approve`;
      body = {
        expectedRunId: input.expectedRunId ?? null,
        ...(note ? { summary: note } : {}),
        ...(input.nextAction?.trim() ? { nextAction: input.nextAction.trim() } : {}),
      };
      successMessage = "已批准当前阶段通过。";
      break;
    case "reject_stage":
      url = `${base}/api/agent/v1/tasks/${encodeURIComponent(taskId)}/stages/${encodeURIComponent(stageId)}/reject`;
      body = {
        expectedRunId: input.expectedRunId ?? null,
        reason: note,
        ...(targetStageId ? { targetStageId } : {}),
        ...(input.nextAction?.trim() ? { nextAction: input.nextAction.trim() } : {}),
      };
      successMessage = "已打回修改并触发重跑。";
      break;
    case "accept_task":
      url = `${base}/api/agent/v1/tasks/${encodeURIComponent(taskId)}/accept`;
      body = {
        expectedRunId: input.expectedRunId ?? null,
        ...(note ? { note } : {}),
      };
      successMessage = "已完成最终验收并结单。";
      break;
    case "reject_unstaged":
      url = `${base}/api/agent/v1/tasks/${encodeURIComponent(taskId)}/reject-unstaged`;
      body = { note };
      successMessage = "已退回进行中，等待继续修改。";
      break;
    case "ask_comment":
      url = `${base}/api/agent/v1/tasks/${encodeURIComponent(taskId)}/comments`;
      body = { kind: "question", body: note };
      successMessage = "已发送追问评论。";
      break;
  }

  const call = await callFolioJson({
    fetchImpl: input.fetchImpl ?? fetch,
    method: "POST",
    url,
    token: access.token,
    body,
    timeoutMs: input.proxyTimeoutMs ?? DEFAULT_BRIEF_TIMEOUT_MS,
    signal: input.signal,
  });
  if (call.kind !== "ok") {
    return { site: access.site, result: mapFailureProblem(call) };
  }
  const rec = jsonRecord(call.body);
  const taskRec = jsonRecord(rec?.task);
  return {
    site: access.site,
    result: {
      state: "ok",
      taskId,
      status: asTrimmed(taskRec?.status),
      workflowState: asTrimmed(taskRec?.workflowState),
      message: successMessage,
    },
  };
}
