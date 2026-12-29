import type { FolioStatus } from "../shared/contract.js";
import {
  ATTACHMENT_ERROR_PREFIXES,
  MAX_TIMELINE_BODY_CHARS,
  MAX_TIMELINE_IMAGE_BYTES,
  SAFE_ENTITY_ID_RE,
  type FolioBriefDecision,
  type FolioBriefSection,
  type FolioTimelineAttachmentMeta,
  type FolioTimelineHydratePayload,
  type FolioTimelineHydrateResult,
  type FolioToolCardAction,
} from "../shared/timeline-cards.js";
import { resolveFolioAccess } from "./access.js";
import { isStalePreviewRequest, previewSiteProblem, previewTokenBaseProblem, type PreviewScopeExpectation } from "./preview-access.js";
import type { AccessInput } from "./create.js";
import { validateRasterImageBytes } from "./image-sniff.js";
import type { FetchLike } from "./probe.js";

const DEFAULT_PROXY_TIMEOUT_MS = 15_000;

type JsonCallResult =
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

function clampText(text: string, max: number = MAX_TIMELINE_BODY_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

function errorDetails(body: unknown): { code: string; message: string } {
  const record = jsonRecord(body);
  const error = record ? jsonRecord(record.error) : null;
  return {
    code: typeof error?.code === "string" ? error.code : "",
    message: typeof error?.message === "string" ? error.message.trim() : "",
  };
}

function redactToken(text: string, token: string): string {
  if (!token || !text.includes(token)) return text;
  return text.split(token).join("[已脱敏]");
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

async function fetchJson(input: {
  fetchImpl: FetchLike;
  url: string;
  token: string;
  timeoutMs: number;
  externalSignal?: AbortSignal;
}): Promise<JsonCallResult> {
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
      response = await input.fetchImpl(input.url, {
        method: "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${input.token}`,
        },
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
        return response.status >= 200 && response.status < 300
          ? { kind: "unexpected" }
          : { kind: "status", status: response.status, code: "", message: "" };
      }
      return { kind: "network" };
    }
    if (response.status >= 200 && response.status < 300) return { kind: "ok", body };
    const details = errorDetails(body);
    return {
      kind: "status",
      status: response.status,
      code: details.code,
      message: redactToken(details.message, input.token),
    };
  } finally {
    clearTimeout(timer);
    input.externalSignal?.removeEventListener("abort", onAbort);
  }
}

function mapHydrateFailure(call: Exclude<JsonCallResult, { kind: "ok" }>): FolioTimelineHydrateResult {
  if (call.kind === "aborted") return { state: "unavailable", message: "请求已取消。" };
  if (call.kind === "timeout") return { state: "unavailable", message: "读取 Folio 数据超时，请重试。" };
  if (call.kind === "network") return { state: "unavailable", message: "连不上 Folio 站点，请检查网络或服务状态。" };
  if (call.kind === "redirect") return { state: "unexpected", message: "接口返回了重定向，插件不会跟随带令牌的跳转。" };
  if (call.kind === "unexpected") return { state: "unexpected", message: "Folio 返回了无法识别的响应数据。" };
  if (call.status === 401) return { state: "unauthorized", message: "Folio 令牌无效或已吊销。" };
  if (call.status === 403) return { state: "forbidden", message: call.message || "没有权限读取该 Folio 任务。" };
  if (call.status === 404) return { state: "not_found", message: call.message || "未找到对应记录或任务已删除。" };
  if (call.status >= 400 && call.status < 500) {
    return { state: "invalid_input", message: call.message || `Folio 拒绝了请求（HTTP ${call.status}）。` };
  }
  return { state: "unavailable", message: `Folio 接口暂时不可用（HTTP ${call.status}）。` };
}

function parseAttachmentsList(value: unknown): FolioTimelineAttachmentMeta[] {
  if (!Array.isArray(value)) return [];
  const out: FolioTimelineAttachmentMeta[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const rec = jsonRecord(item);
    if (!rec) continue;
    const id = asTrimmed(rec.id);
    if (!id || !SAFE_ENTITY_ID_RE.test(id) || seen.has(id)) continue;
    seen.add(id);
    const sizeRaw = rec.sizeBytes ?? rec.size;
    const sizeBytes = typeof sizeRaw === "number" && Number.isFinite(sizeRaw) && sizeRaw >= 0 ? sizeRaw : null;
    out.push({
      id,
      filename: asTrimmed(rec.filename) || asTrimmed(rec.name) || id,
      mimeType: asTrimmed(rec.mimeType) || asTrimmed(rec.contentType) || "",
      sizeBytes,
    });
  }
  return out;
}

function filterAttachments(
  all: readonly FolioTimelineAttachmentMeta[],
  wantedIds: readonly string[],
): FolioTimelineAttachmentMeta[] {
  if (wantedIds.length === 0) return [];
  const byId = new Map(all.map((att) => [att.id, att]));
  const out: FolioTimelineAttachmentMeta[] = [];
  const seen = new Set<string>();
  for (const rawId of wantedIds) {
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const match = byId.get(id);
    if (match) out.push(match);
  }
  return out;
}

function parseBriefSections(raw: unknown): FolioBriefSection[] {
  if (!Array.isArray(raw)) return [];
  const out: FolioBriefSection[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const rec = jsonRecord(raw[i]);
    if (!rec) continue;
    out.push({
      id: asTrimmed(rec.id) || `s${i + 1}`,
      heading: asTrimmed(rec.heading) || asTrimmed(rec.title) || `分节 ${i + 1}`,
      summary: asTrimmed(rec.summary),
      body: clampText(asString(rec.body)),
      ...(typeof rec.collapsedByDefault === "boolean"
        ? { collapsedByDefault: rec.collapsedByDefault }
        : {}),
    });
  }
  return out;
}

function parseBriefDecisions(raw: unknown): FolioBriefDecision[] {
  if (!Array.isArray(raw)) return [];
  const out: FolioBriefDecision[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const rec = jsonRecord(raw[i]);
    if (!rec) continue;
    const optionsRaw = Array.isArray(rec.options) ? rec.options : [];
    const options: string[] = [];
    for (const opt of optionsRaw) {
      if (typeof opt === "string" && opt.trim()) options.push(opt.trim());
      else {
        const orec = jsonRecord(opt);
        const label = orec ? asTrimmed(orec.label) || asTrimmed(orec.title) || asTrimmed(orec.id) : "";
        if (label) options.push(label);
      }
    }
    const prompt = asTrimmed(rec.prompt) || asTrimmed(rec.question) || asTrimmed(rec.title) || asTrimmed(rec.label);
    if (!prompt && options.length === 0) continue;
    out.push({
      id: asTrimmed(rec.id) || `d${i + 1}`,
      prompt: prompt || "待拍板项",
      options,
    });
  }
  return out;
}

function applyBriefRecord(payload: FolioTimelineHydratePayload, brief: Record<string, unknown>): string[] {
  payload.entityId = asTrimmed(brief.id) || payload.entityId;
  payload.title = asTrimmed(brief.title) || payload.title;
  payload.briefKind = asTrimmed(brief.kind) || payload.briefKind;
  payload.briefApprovalEffect = asTrimmed(brief.approvalEffect) || payload.briefApprovalEffect;
  payload.briefBottomLine = asTrimmed(brief.bottomLine) || payload.briefBottomLine;
  const revCandidate = brief.rev ?? brief.latestRev;
  if (typeof revCandidate === "number" && Number.isInteger(revCandidate) && revCandidate >= 1) {
    payload.briefRev = revCandidate;
  }
  const sections = parseBriefSections(brief.sections);
  if (sections.length > 0) payload.briefSections = sections;
  const decisions = parseBriefDecisions(brief.decisions ?? brief.decisionItems);
  if (decisions.length > 0) payload.briefDecisions = decisions;
  const attIds = Array.isArray(brief.attachmentIds)
    ? brief.attachmentIds.filter((v): v is string => typeof v === "string" && SAFE_ENTITY_ID_RE.test(v))
    : [];
  return attIds;
}

const MAX_COMMENT_FALLBACK_PAGES = 5;

function findRecordById(list: unknown, id: string): Record<string, unknown> | null {
  if (!Array.isArray(list) || !id) return null;
  for (const entry of list) {
    const rec = jsonRecord(entry);
    if (rec && asTrimmed(rec.id) === id) return rec;
  }
  return null;
}

function isDefinitelyNonRasterContentType(contentType: string): boolean {
  const ct = contentType.trim().toLowerCase();
  if (!ct) return false;
  return (
    ct.includes("svg") ||
    ct.includes("html") ||
    ct.includes("xml") ||
    ct.startsWith("text/") ||
    ct.startsWith("video/") ||
    ct.startsWith("audio/") ||
    ct.includes("application/pdf") ||
    ct.includes("application/zip") ||
    ct.includes("application/x-7z") ||
    ct.includes("application/x-rar") ||
    ct.includes("application/vnd.openxmlformats") ||
    ct.includes("application/msword") ||
    ct.includes("application/x-msdownload")
  );
}

function buildStageNameMap(taskBody: Record<string, unknown>): Map<string, string> {
  const map = new Map<string, string>();
  for (const key of ["stages", "archivedStages"] as const) {
    const list = taskBody[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      const rec = jsonRecord(entry);
      if (!rec) continue;
      const id = asTrimmed(rec.id);
      const name = asTrimmed(rec.name);
      if (id && name) map.set(id, name);
    }
  }
  return map;
}

/**
 * Lazily hydrates a truncated timeline card or enriches attachment metadata using
 * Folio's existing read-only REST endpoints. Never modifies Folio state or leaks tokens.
 */
export async function hydrateFolioTimelineItem(
  input: AccessInput & PreviewScopeExpectation & {
    taskId: string;
    action: FolioToolCardAction;
    entityId?: string;
    stageRunId?: string;
    attachmentIds?: readonly string[];
    needContent?: boolean;
    proxyTimeoutMs?: number;
  },
): Promise<{ site: FolioStatus; result: FolioTimelineHydrateResult }> {
  if (isStalePreviewRequest(input)) {
    const message = "站点配置已变更，未读取时间线详情。";
    return { site: invalidSite(input, message), result: { state: "unavailable", message } };
  }
  const taskId = input.taskId.trim();
  if (!SAFE_ENTITY_ID_RE.test(taskId)) {
    const message = "任务编号格式非法，无法补全详情。";
    return { site: invalidSite(input, message), result: { state: "invalid_input", message } };
  }
  const entityId = (input.entityId ?? "").trim();
  if (entityId && !SAFE_ENTITY_ID_RE.test(entityId)) {
    const message = "记录编号格式非法，无法补全详情。";
    return { site: invalidSite(input, message), result: { state: "invalid_input", message } };
  }
  const stageRunId = (input.stageRunId ?? "").trim();
  if (stageRunId && !SAFE_ENTITY_ID_RE.test(stageRunId)) {
    const message = "运行编号格式非法，无法补全详情。";
    return { site: invalidSite(input, message), result: { state: "invalid_input", message } };
  }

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
    return { site: access.site, result: access.problem };
  }

  const siteProblem = previewSiteProblem(input, access.site) ?? await previewTokenBaseProblem(input, access);
  if (siteProblem) return { site: access.site, result: { state: "unavailable", message: siteProblem } };

  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.proxyTimeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  const base = access.site.healthUrl.replace(/\/+$/, "");
  const encTask = encodeURIComponent(taskId);
  const needContent = input.needContent !== false;
  const wantedAttachmentIds = new Set<string>(
    (input.attachmentIds ?? []).map((id) => id.trim()).filter((id) => SAFE_ENTITY_ID_RE.test(id)),
  );

  const payload: FolioTimelineHydratePayload = {
    folioUrl: access.site.url,
    attachments: [],
  };

  let cachedTaskBody: Record<string, unknown> | null = null;
  const loadTaskBody = async (): Promise<JsonCallResult> => {
    if (cachedTaskBody) return { kind: "ok", body: cachedTaskBody };
    const res = await fetchJson({
      fetchImpl,
      url: `${base}/api/agent/v1/tasks/${encTask}`,
      token: access.token,
      timeoutMs,
      externalSignal: input.signal,
    });
    if (res.kind === "ok") {
      cachedTaskBody = jsonRecord(res.body);
    }
    return res;
  };
  const getCachedTaskBody = (): Record<string, unknown> | null => cachedTaskBody;

  let primaryError: Exclude<JsonCallResult, { kind: "ok" }> | null = null;
  let matchedContent = false;

  if (needContent) {
    if (input.action === "add_comment") {
      let commentRec: Record<string, unknown> | null = null;
      if (entityId) {
        const direct = await fetchJson({
          fetchImpl,
          url: `${base}/api/agent/v1/tasks/${encTask}/comments/${encodeURIComponent(entityId)}`,
          token: access.token,
          timeoutMs,
          externalSignal: input.signal,
        });
        if (direct.kind === "ok") {
          const root = jsonRecord(direct.body);
          commentRec = root ? jsonRecord(root.comment) ?? root : null;
        } else if (direct.kind === "status" && direct.status === 404) {
          // Compatibility fallback for older Folio versions without single-comment GET.
          commentRec = null;
        } else {
          primaryError = direct;
        }
      }
      if (!commentRec && !primaryError && entityId) {
        let beforeId = "";
        for (let page = 0; page < MAX_COMMENT_FALLBACK_PAGES; page += 1) {
          const qs = beforeId
            ? `full=true&limit=100&beforeId=${encodeURIComponent(beforeId)}`
            : "full=true&limit=100";
          const list = await fetchJson({
            fetchImpl,
            url: `${base}/api/agent/v1/tasks/${encTask}/comments?${qs}`,
            token: access.token,
            timeoutMs,
            externalSignal: input.signal,
          });
          if (list.kind !== "ok") {
            primaryError = list;
            break;
          }
          const root = jsonRecord(list.body);
          const comments = Array.isArray(root?.comments) ? root.comments : [];
          commentRec = findRecordById(comments, entityId);
          if (commentRec) break;
          const hasMore = root?.hasMore === true;
          const nextBeforeId = asTrimmed(root?.nextBeforeId);
          if (!hasMore || !nextBeforeId || nextBeforeId === beforeId) break;
          beforeId = nextBeforeId;
        }
      }
      if (commentRec) {
        matchedContent = true;
        payload.entityId = asTrimmed(commentRec.id) || entityId || undefined;
        payload.body = clampText(asString(commentRec.body));
        payload.summary = asTrimmed(commentRec.summary) || undefined;
        payload.commentKind = asTrimmed(commentRec.kind) || undefined;
        payload.commentStatus = asTrimmed(commentRec.status) || undefined;
        if (asTrimmed(commentRec.scope) === "stage") payload.scopeLabel = "本阶段";
        else if (asTrimmed(commentRec.scope) === "task") payload.scopeLabel = "任务";
        if (Array.isArray(commentRec.attachmentIds)) {
          for (const id of commentRec.attachmentIds) {
            if (typeof id === "string" && SAFE_ENTITY_ID_RE.test(id)) wantedAttachmentIds.add(id);
          }
        }
      }
    } else if (input.action === "submit_review_brief") {
      let briefRec: Record<string, unknown> | null = null;
      if (entityId) {
        const direct = await fetchJson({
          fetchImpl,
          url: `${base}/api/agent/v1/tasks/${encTask}/briefs/${encodeURIComponent(entityId)}`,
          token: access.token,
          timeoutMs,
          externalSignal: input.signal,
        });
        if (direct.kind === "ok") {
          const root = jsonRecord(direct.body);
          briefRec = root ? jsonRecord(root.brief) ?? root : null;
        } else if (direct.kind !== "status" || direct.status !== 404) {
          primaryError = direct;
        }
      }
      if (!briefRec && !primaryError) {
        const taskRes = await loadTaskBody();
        const taskBody = getCachedTaskBody();
        if (taskRes.kind === "ok" && taskBody) {
          const briefs = Array.isArray(taskBody.briefs) ? taskBody.briefs : [];
          if (entityId) {
            briefRec = findRecordById(briefs, entityId);
            if (!briefRec) {
              const active = jsonRecord(taskBody.activeBrief);
              if (active && asTrimmed(active.id) === entityId) {
                briefRec = active;
              }
            }
          } else {
            briefRec = jsonRecord(taskBody.activeBrief);
            if (!briefRec && briefs.length > 0) {
              briefRec = jsonRecord(briefs[briefs.length - 1]);
            }
          }
        } else if (taskRes.kind !== "ok") {
          primaryError = taskRes;
        }
      }
      if (briefRec) {
        matchedContent = true;
        for (const id of applyBriefRecord(payload, briefRec)) {
          wantedAttachmentIds.add(id);
        }
      }
    } else if (input.action === "add_evidence") {
      if (entityId) {
        const evRes = await fetchJson({
          fetchImpl,
          url: `${base}/api/agent/v1/tasks/${encTask}/evidences`,
          token: access.token,
          timeoutMs,
          externalSignal: input.signal,
        });
        if (evRes.kind === "ok") {
          const root = jsonRecord(evRes.body);
          const evRec = findRecordById(root?.evidences, entityId);
          if (evRec) {
            matchedContent = true;
            payload.entityId = asTrimmed(evRec.id) || entityId || undefined;
            payload.title = asTrimmed(evRec.title) || undefined;
            payload.body = clampText(asString(evRec.body) || asString(evRec.output) || asString(evRec.notes));
            payload.summary = asTrimmed(evRec.summary) || undefined;
            payload.evidenceKind = asTrimmed(evRec.kind) || undefined;
            payload.evidenceStatus = asTrimmed(evRec.status) || undefined;
            payload.command = asTrimmed(evRec.command) || undefined;
            payload.commitSha = asTrimmed(evRec.commitSha) || asTrimmed(evRec.commit) || undefined;
            if (Array.isArray(evRec.attachmentIds)) {
              for (const id of evRec.attachmentIds) {
                if (typeof id === "string" && SAFE_ENTITY_ID_RE.test(id)) wantedAttachmentIds.add(id);
              }
            }
          }
        } else {
          primaryError = evRes;
        }
      }
    } else if (input.action === "deliver_stage" || input.action === "reject_stage") {
      const runId = stageRunId || entityId;
      let runRec: Record<string, unknown> | null = null;
      if (runId) {
        const direct = await fetchJson({
          fetchImpl,
          url: `${base}/api/agent/v1/tasks/${encTask}/runs/${encodeURIComponent(runId)}`,
          token: access.token,
          timeoutMs,
          externalSignal: input.signal,
        });
        if (direct.kind === "ok") {
          const root = jsonRecord(direct.body);
          runRec = root ? jsonRecord(root.run) ?? root : null;
        } else if (direct.kind !== "status" || direct.status !== 404) {
          primaryError = direct;
        }
      }
      if (!primaryError) {
        const taskRes = await loadTaskBody();
        const taskBody = getCachedTaskBody();
        if (!runRec && runId && taskRes.kind === "ok" && taskBody) {
          runRec = findRecordById(taskBody.runs, runId);
        }
        if (taskRes.kind !== "ok" && !runRec) {
          primaryError = taskRes;
        }
      }
      if (runRec) {
        matchedContent = true;
        payload.entityId = asTrimmed(runRec.id) || runId || undefined;
        const summary = asString(runRec.deliverySummary) || asString(runRec.summary) || asString(runRec.reason);
        if (summary) {
          payload.summary = clampText(summary);
          payload.body = clampText(summary);
        }
        const nextAction = asTrimmed(runRec.nextAction);
        if (nextAction) payload.nextAction = nextAction;
        const brief = jsonRecord(runRec.brief);
        if (brief) {
          for (const id of applyBriefRecord(payload, brief)) wantedAttachmentIds.add(id);
        }
        const taskBody = getCachedTaskBody();
        if (taskBody) {
          const stageNames = buildStageNameMap(taskBody);
          const stageId = asTrimmed(runRec.taskStageId);
          if (stageId && stageNames.has(stageId)) payload.fromStage = stageNames.get(stageId);
          const targetId = asTrimmed(runRec.targetStageId) || asTrimmed(runRec.rejectTargetStageId);
          if (targetId && stageNames.has(targetId)) payload.toStage = stageNames.get(targetId);
        }
      }
    }
  }

  if (primaryError) {
    return { site: access.site, result: mapHydrateFailure(primaryError) };
  }

  if (needContent && !matchedContent) {
    return {
      site: access.site,
      result: {
        state: "not_found",
        message: "未在 Folio 中找到对应的历史记录，已保留已有摘要。",
      },
    };
  }

  if (wantedAttachmentIds.size > 0 || input.action === "shell_upload") {
    const taskRes = await loadTaskBody();
    const taskBody = getCachedTaskBody();
    if (taskRes.kind === "ok" && taskBody) {
      const allAtts = parseAttachmentsList(taskBody.attachments);
      payload.attachments = filterAttachments(allAtts, [...wantedAttachmentIds]);
    } else if (!needContent && taskRes.kind !== "ok") {
      return { site: access.site, result: mapHydrateFailure(taskRes) };
    }
  }

  return { site: access.site, result: { state: "ready", data: payload } };
}

function throwProxyError(prefix: string, message: string): never {
  throw new Error(`${prefix} ${message}`);
}

/**
 * Streams a response body into a Uint8Array while enforcing a hard byte cap.
 * Does NOT trust `Content-Length`; aborts immediately once accumulated bytes exceed `maxBytes`.
 */
export async function readResponseBytesCapped(
  response: Response,
  maxBytes: number,
  controller: AbortController,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: "too_large" }> {
  const reader = response.body?.getReader?.();
  if (!reader) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      controller.abort();
      return { ok: false, reason: "too_large" };
    }
    return { ok: true, bytes: new Uint8Array(ab) };
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors while aborting an oversized stream.
        }
        controller.abort();
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock?.();
    } catch {
      // Ignore already-released reader locks.
    }
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

/**
 * Securely proxies a single Folio task attachment as raw bytes (`Uint8Array`).
 * Enforces ID validation, no redirects, credentials omit, 15s timeout, 8 MiB streaming cap,
 * raster magic-byte + container validation, and zero token leakage.
 */
export async function fetchFolioAttachmentBytes(
  input: AccessInput & PreviewScopeExpectation & {
    taskId: string;
    attachmentId: string;
    maxBytes?: number;
    proxyTimeoutMs?: number;
  },
): Promise<Uint8Array> {
  const taskId = input.taskId.trim();
  const attachmentId = input.attachmentId.trim();
  if (!SAFE_ENTITY_ID_RE.test(taskId) || !SAFE_ENTITY_ID_RE.test(attachmentId)) {
    throwProxyError(ATTACHMENT_ERROR_PREFIXES.invalidInput, "任务或附件编号格式非法。");
  }
  if (isStalePreviewRequest(input)) throwProxyError(ATTACHMENT_ERROR_PREFIXES.offline, "站点配置已变更，请重新打开预览。");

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
    const prefix =
      access.problem.state === "missing_token"
        ? ATTACHMENT_ERROR_PREFIXES.unauthorized
        : ATTACHMENT_ERROR_PREFIXES.offline;
    throwProxyError(prefix, access.problem.message);
  }
  const siteProblem = previewSiteProblem(input, access.site) ?? await previewTokenBaseProblem(input, access);
  if (siteProblem) throwProxyError(ATTACHMENT_ERROR_PREFIXES.offline, siteProblem);

  const fetchImpl = input.fetchImpl ?? fetch;
  const maxBytes = input.maxBytes ?? MAX_TIMELINE_IMAGE_BYTES;
  const timeoutMs = input.proxyTimeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  const base = access.site.healthUrl.replace(/\/+$/, "");
  const url = `${base}/api/agent/v1/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}`;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  else input.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: {
          authorization: `Bearer ${access.token}`,
        },
        redirect: "manual",
        credentials: "omit",
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) {
        throwProxyError(ATTACHMENT_ERROR_PREFIXES.timeout, "图片拉取超时（15s）");
      }
      if (isAbort(error, controller.signal)) {
        throwProxyError(ATTACHMENT_ERROR_PREFIXES.timeout, "图片拉取已取消或超时");
      }
      throwProxyError(ATTACHMENT_ERROR_PREFIXES.offline, "无法连接 Folio 附件接口");
    }

    if (
      response.type === "opaqueredirect" ||
      response.status === 0 ||
      (response.status >= 300 && response.status < 400)
    ) {
      throwProxyError(ATTACHMENT_ERROR_PREFIXES.redirect, "附件接口返回重定向，已拒绝跟随");
    }
    if (response.status === 401) {
      throwProxyError(ATTACHMENT_ERROR_PREFIXES.unauthorized, "Folio 令牌无效或已吊销");
    }
    if (response.status === 403) {
      throwProxyError(ATTACHMENT_ERROR_PREFIXES.forbidden, "无权限访问该附件");
    }
    if (response.status === 404) {
      throwProxyError(ATTACHMENT_ERROR_PREFIXES.notFound, "附件不存在或已删除");
    }
    if (response.status === 410) {
      throwProxyError(ATTACHMENT_ERROR_PREFIXES.gone, "附件存储已不可访问（HTTP 410）");
    }
    if (response.status < 200 || response.status >= 300) {
      throwProxyError(ATTACHMENT_ERROR_PREFIXES.offline, `附件接口返回错误（HTTP ${response.status}）`);
    }

    const declaredType = (response.headers?.get?.("content-type") ?? "").toLowerCase();
    if (isDefinitelyNonRasterContentType(declaredType)) {
      await response.body?.cancel?.().catch(() => {});
      controller.abort();
      throwProxyError(ATTACHMENT_ERROR_PREFIXES.notRaster, "非位图格式，不支持原地渲染");
    }

    let readResult: { ok: true; bytes: Uint8Array } | { ok: false; reason: "too_large" };
    try {
      readResult = await readResponseBytesCapped(response, maxBytes, controller);
    } catch (error) {
      if (timedOut || isAbort(error, controller.signal)) {
        throwProxyError(ATTACHMENT_ERROR_PREFIXES.timeout, "图片拉取超时（15s）");
      }
      throwProxyError(ATTACHMENT_ERROR_PREFIXES.offline, "读取附件流失败");
    }

    if (!readResult.ok) {
      throwProxyError(ATTACHMENT_ERROR_PREFIXES.tooLarge, "超过 8 MiB 内联上限");
    }

    const sniff = validateRasterImageBytes(readResult.bytes);
    if (!sniff.valid) {
      throwProxyError(ATTACHMENT_ERROR_PREFIXES.notRaster, sniff.reason);
    }

    return readResult.bytes;
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
  }
}
