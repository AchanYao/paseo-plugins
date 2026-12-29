/**
 * Bounded HTTP + ordinary-channel identity/DTO helpers for the canvas handoff
 * executor (INV-5/6/8).
 *
 * `boundedFetch` is deliberately generic (no implicit auth): the stage channel
 * may reuse the same redirect/timeout/byte-cap primitive with its own headers
 * and its own pre-checks. Ordinary identity pinning lives in
 * `verifySiteIdentity`/`pinSiteIdentity` and refuses to reuse a saved token for
 * a different API base.
 */
import crypto from "node:crypto";
import type { FetchLike } from "./probe.js";

export type { FetchLike };

export const HANDOFF_DEFAULT_TIMEOUT_MS = 8_000;
export const HANDOFF_DEFAULT_MAX_JSON_BYTES = 1024 * 1024;
export const HANDOFF_DEFAULT_MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024;
export const HANDOFF_MAX_HTML_BYTES = 2 * 1024 * 1024;
export const HANDOFF_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const HANDOFF_MAX_TEXT_BYTES = 2 * 1024 * 1024;
const HEALTH_MAX_BYTES = 64 * 1024;
const TOKEN_MAX_BYTES = 128 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 300;

const CANONICAL_ERROR_CODE = /^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type BoundedFetchFailureKind = "redirect" | "network" | "timeout" | "aborted" | "too_large";

export type BoundedFetchOptions = {
  fetchImpl?: FetchLike;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  url: string;
  headers?: Readonly<Record<string, string>>;
  body?: RequestInit["body"];
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
};

export type BoundedFetchResult =
  | { ok: true; status: number; bytes: Uint8Array; contentType: string }
  | { ok: false; kind: BoundedFetchFailureKind; status?: number; message: string };

/**
 * Single bounded HTTP request primitive: manual redirects, omitted
 * credentials, hard timeout and a hard response-byte cap (streamed or
 * Content-Length). Never includes request headers in errors.
 */
export async function boundedFetch(options: BoundedFetchOptions): Promise<BoundedFetchResult> {
  const fetchImpl = options.fetchImpl ?? (fetch as unknown as FetchLike);
  const timeoutMs = options.timeoutMs ?? HANDOFF_DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? HANDOFF_DEFAULT_MAX_JSON_BYTES;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, timeoutMs));
  const external = options.signal;
  const onExternalAbort = () => controller.abort();
  if (external?.aborted) controller.abort();
  else external?.addEventListener("abort", onExternalAbort, { once: true });

  const failure = (kind: BoundedFetchFailureKind, status: number | undefined, message: string): BoundedFetchResult => ({
    ok: false,
    kind,
    ...(status === undefined ? {} : { status }),
    message,
  });

  try {
    if (external?.aborted) return failure("aborted", undefined, "操作已取消。");
    let response: Response;
    try {
      response = await fetchImpl(options.url, {
        method: options.method,
        headers: options.headers ? { ...options.headers } : undefined,
        ...(options.body === undefined ? {} : { body: options.body }),
        redirect: "manual",
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
      });
    } catch {
      if (timedOut) return failure("timeout", undefined, "请求 Folio 超时。");
      if (external?.aborted) return failure("aborted", undefined, "操作已取消。");
      return failure("network", undefined, "连不上 Folio 接口。");
    }

    if (
      response.type === "opaqueredirect" ||
      response.status === 0 ||
      (response.status >= 300 && response.status < 400)
    ) {
      void response.body?.cancel().catch(() => undefined);
      return failure("redirect", response.status, "接口返回了重定向，插件不会跟随跳转。");
    }

    const contentLengthHeader = response.headers?.get?.("content-length") ?? null;
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        controller.abort();
        void response.body?.cancel().catch(() => undefined);
        return failure("too_large", response.status, "Folio 响应超过大小上限。");
      }
    }

    let bytes: Uint8Array;
    try {
      bytes = await readBytesCapped(response, maxBytes, controller);
    } catch (error) {
      if (error instanceof ResponseTooLargeError) {
        return failure("too_large", response.status, "Folio 响应超过大小上限。");
      }
      if (timedOut) return failure("timeout", response.status, "读取 Folio 响应超时。");
      if (external?.aborted) return failure("aborted", response.status, "操作已取消。");
      return failure("network", response.status, "读取 Folio 响应失败。");
    }
    if (timedOut) return failure("timeout", response.status, "读取 Folio 响应超时。");
    if (external?.aborted) return failure("aborted", response.status, "操作已取消。");
    if (contentLengthHeader !== null && !response.headers.get("content-encoding") && Number(contentLengthHeader) !== bytes.byteLength) {
      return failure("network", response.status, "Folio 响应正文未完整收到。");
    }
    return {
      ok: true,
      status: response.status,
      bytes,
      contentType: response.headers?.get?.("content-type") ?? "",
    };
  } finally {
    clearTimeout(timer);
    external?.removeEventListener("abort", onExternalAbort);
  }
}

class ResponseTooLargeError extends Error {
  constructor() {
    super("response_too_large");
    this.name = "ResponseTooLargeError";
  }
}

async function readBytesCapped(response: Response, maxBytes: number, controller: AbortController): Promise<Uint8Array> {
  const body = response.body as ReadableStream<Uint8Array> | null | undefined;
  if (!body || typeof body.getReader !== "function") {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) throw new ResponseTooLargeError();
    return buffer;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        controller.abort();
        try {
          await reader.cancel();
        } catch {
          // Stream already closed/errored after abort.
        }
        throw new ResponseTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Lock already released.
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function decodeJsonBytes(bytes: Uint8Array): { ok: true; value: unknown } | { ok: false } {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    return { ok: true, value: JSON.parse(body) as unknown };
  } catch {
    return { ok: false };
  }
}

export function normalizeContentType(value: string): string {
  const base = value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return base;
}

export { normalizeContentType as normalizeMime };

function jsonRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function nonemptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function sanitizeMessage(raw: string, token: string): string {
  let text = raw;
  if (token) {
    text = text.split(token).join("[redacted]");
    text = text.split(`Bearer ${token}`).join("[redacted]");
  }
  text = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return text.slice(0, MAX_ERROR_MESSAGE_CHARS);
}

function parseErrorBody(bytes: Uint8Array, token: string): { code: string; message: string } {
  const decoded = decodeJsonBytes(bytes);
  if (!decoded.ok) return { code: "", message: "" };
  const root = jsonRecord(decoded.value);
  const error = root ? jsonRecord(root.error) : null;
  const rawCode = typeof error?.code === "string" ? error.code.trim() : "";
  const code = rawCode && CANONICAL_ERROR_CODE.test(rawCode) ? rawCode : "";
  const rawMessage = typeof error?.message === "string" ? error.message : "";
  return { code, message: sanitizeMessage(rawMessage, token) };
}

function apiEndpoint(apiUrl: string, path: string): string {
  return `${apiUrl.replace(/\/+$/, "")}${path}`;
}

function mergeHeaders(
  token: string | null,
  extraHeaders: Readonly<Record<string, string>> | undefined,
  jsonBody: boolean,
): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      const lower = key.toLowerCase();
      if (lower === "accept" || lower === "authorization" || lower === "content-type") continue;
      headers[lower] = value;
    }
  }
  if (token) headers.authorization = `Bearer ${token}`;
  if (jsonBody) headers["content-type"] = "application/json";
  return headers;
}

function fetchFailureToTransport(result: Extract<BoundedFetchResult, { ok: false }>): TransportFailure {
  if (result.kind === "redirect") return { kind: "redirect", status: result.status ?? 0 };
  if (result.kind === "too_large") {
    return { kind: "malformed", message: "Folio 响应超过大小上限，无法确认结果。" };
  }
  return { kind: result.kind, ...(result.status === undefined ? {} : { status: result.status }) };
}

type NormativeRoute = "createTask" | "uploadAttachment" | "startTask" | "getTaskDetail";

const codeSet = (...codes: string[]): ReadonlySet<string> => new Set(codes);

/**
 * Exact `(route, status, error.code)` rejection table for the installed Folio
 * REST/storage routes (`server/api/agent/rest.ts`, `server/storage/task-attachments.ts`,
 * `server/domain/tasks/service.ts`, `server/domain/workflow/engine.ts`).
 * Only these documented pre-write/definitive rejections prove the request was not
 * accepted; arbitrary gateway or synthetic 4xx error codes must stay unknown.
 */
const NORMATIVE_REJECTION_CODES: Readonly<Record<NormativeRoute, Readonly<Record<number, ReadonlySet<string>>>>> = {
  createTask: {
    400: codeSet(
      "bad_json",
      "bad_field",
      "resource_field_retired",
      "bad_project",
      "project_archived",
      "bad_priority",
      "bad_task_type",
      "task_type_disabled",
      "task_type_limit",
      "bad_template",
      "empty_template",
      "no_template",
      "bad_stages",
      "bad_stage",
      "bad_kind",
      "bad_models",
      "bad_position",
      "bad_isolation",
      "bad_catalog_connection",
      "bad_connection",
      "bad_status",
      "invalid_stage_kind",
      "stage_env_missing",
      "dispatch_recursive",
    ),
    401: codeSet("agent_auth"),
    403: codeSet("loopback_only", "insufficient_permission", "admin_required", "forbidden", "human_accept_required"),
    404: codeSet("not_found", "agent_missing"),
    409: codeSet(
      "already_bound",
      "already_done",
      "send_back_required",
      "workflow_busy",
      "conflict",
      "endpoint_changed",
      "task_closed",
      "session_already_bound",
      "paseo_unreachable",
      "workspace_mismatch",
      "ambiguous_connection",
      "session_not_eligible",
      "stage_run_open",
      "waiting_dependencies",
      "waiting_human",
      "resource_pool_full",
      "session_has_permissions",
      "session_owned_by_folio",
      "not_current_stage",
    ),
    413: codeSet("too_large"),
  },
  uploadAttachment: {
    400: codeSet("bad_file", "bad_multipart"),
    401: codeSet("agent_auth"),
    403: codeSet("loopback_only", "insufficient_permission", "forbidden"),
    404: codeSet("not_found"),
    409: codeSet("not_active", "task_closed"),
    413: codeSet("too_large"),
  },
  startTask: {
    400: codeSet(
      "bad_json",
      "bad_field",
      "resource_field_retired",
      "no_template",
      "bad_template",
      "empty_template",
      "bad_stages",
      "bad_stage",
      "bad_kind",
      "bad_models",
      "bad_position",
      "bad_isolation",
      "bad_catalog_connection",
      "bad_connection",
      "bad_project",
      "bad_status",
      "dispatch_recursive",
      "stage_env_missing",
    ),
    401: codeSet("agent_auth"),
    403: codeSet("loopback_only", "insufficient_permission", "forbidden"),
    404: codeSet("not_found"),
    409: codeSet(
      "already_bound",
      "already_done",
      "already_starting",
      "send_back_required",
      "workflow_busy",
      "conflict",
      "endpoint_changed",
      "task_closed",
      "not_current",
      "stale_run",
      "auto_reject_limit",
      "stale_reject_context",
      "setup_proposal_open",
      "review_brief_pending",
      "review_brief_revision_required",
    ),
    413: codeSet("too_large"),
  },
  getTaskDetail: {
    401: codeSet("agent_auth"),
    403: codeSet("loopback_only", "insufficient_permission", "forbidden"),
  },
};

function statusFailure(
  route: NormativeRoute,
  status: number,
  bytes: Uint8Array,
  token: string,
): TransportFailure {
  const { code, message } = parseErrorBody(bytes, token);
  const authoritative = code !== "" && NORMATIVE_REJECTION_CODES[route][status]?.has(code) === true;
  return {
    kind: "status",
    status,
    code,
    message: message || `Folio 返回 HTTP ${status}。`,
    authoritative,
  };
}

export type TransportFailure =
  | { kind: "redirect"; status: number }
  | { kind: "network"; status?: number }
  | { kind: "timeout"; status?: number }
  | { kind: "aborted"; status?: number }
  | { kind: "malformed"; message: string }
  | { kind: "status"; status: number; code: string; message: string; authoritative: boolean };

/* -------------------------------------------------------------------------- */
/* Identity + pinned site                                                     */
/* -------------------------------------------------------------------------- */

export type HandoffAuthGeneration = string | number;

export type HandoffVerifiedIdentity = {
  apiUrl: string;
  siteId: string;
  tokenKind: "client";
  tokenId: string;
  permissions: readonly string[];
  authGeneration: HandoffAuthGeneration;
};

export type HandoffPinnedSite = {
  apiUrl: string;
  displayUrl?: string;
  siteId: string;
  tokenKind: "client";
  tokenId: string;
  authGeneration: HandoffAuthGeneration;
};

export type VerifySiteIdentityFailure = {
  ok: false;
  kind:
    | "redirect"
    | "unauthorized"
    | "forbidden"
    | "timeout"
    | "network"
    | "aborted"
    | "status"
    | "site_mismatch"
    | "site_identity_unavailable"
    | "token_identity_unavailable";
  status?: number;
  code?: string;
  message: string;
};

export type VerifySiteIdentityResult =
  | { ok: true; identity: HandoffVerifiedIdentity }
  | VerifySiteIdentityFailure;

export type VerifySiteIdentityInput = {
  fetchImpl?: FetchLike;
  apiUrl: string;
  token: string;
  authGeneration: HandoffAuthGeneration;
  expectedSiteId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

/**
 * Proves site + token identity at the actual API base:
 *  - GET /health (no credentials) must return `{ ok: true, siteId }`
 *  - GET /api/agent/v1/token (Bearer) must return `{ kind: "client", id, permissions }`
 * No token is ever sent to a health/display-only URL.
 */
export async function verifySiteIdentity(input: VerifySiteIdentityInput): Promise<VerifySiteIdentityResult> {
  const timeoutMs = input.timeoutMs ?? HANDOFF_DEFAULT_TIMEOUT_MS;
  const health = await boundedFetch({
    fetchImpl: input.fetchImpl,
    method: "GET",
    url: apiEndpoint(input.apiUrl, "/health"),
    headers: { accept: "application/json" },
    timeoutMs,
    maxBytes: HEALTH_MAX_BYTES,
    signal: input.signal,
  });
  if (!health.ok) {
    if (health.kind === "redirect") {
      return { ok: false, kind: "redirect", status: health.status, message: health.message };
    }
    if (health.kind === "too_large") return { ok: false, kind: "site_identity_unavailable", message: "Folio /health 响应超过大小上限。" };
    return { ok: false, kind: health.kind, message: health.message };
  }
  if (health.status !== 200) {
    if (health.status === 401) return { ok: false, kind: "unauthorized", status: health.status, message: "Folio /health 返回未授权。" };
    if (health.status === 403) return { ok: false, kind: "forbidden", status: health.status, message: "Folio /health 拒绝了请求。" };
    return { ok: false, kind: "status", status: health.status, message: `Folio /health 返回 HTTP ${health.status}。` };
  }
  const healthJson = decodeJsonBytes(health.bytes);
  const healthRecord = healthJson.ok ? jsonRecord(healthJson.value) : null;
  const siteId = healthRecord && healthRecord.ok === true ? nonemptyString(healthRecord.siteId) : null;
  if (!healthRecord || healthRecord.ok !== true || !siteId) {
    return { ok: false, kind: "site_identity_unavailable", message: "Folio /health 未返回可信站点身份（siteId）。" };
  }
  if (input.expectedSiteId && siteId !== input.expectedSiteId) {
    return { ok: false, kind: "site_mismatch", message: "Folio 站点身份与已固定的交接身份不一致。" };
  }

  const tokenCall = await boundedFetch({
    fetchImpl: input.fetchImpl,
    method: "GET",
    url: apiEndpoint(input.apiUrl, "/api/agent/v1/token"),
    headers: mergeHeaders(input.token, undefined, false),
    timeoutMs,
    maxBytes: TOKEN_MAX_BYTES,
    signal: input.signal,
  });
  if (!tokenCall.ok) {
    if (tokenCall.kind === "redirect") {
      return { ok: false, kind: "redirect", status: tokenCall.status, message: tokenCall.message };
    }
    if (tokenCall.kind === "too_large") return { ok: false, kind: "token_identity_unavailable", message: "Folio 令牌自省响应超过大小上限。" };
    return { ok: false, kind: tokenCall.kind, message: tokenCall.message };
  }
  if (tokenCall.status !== 200) {
    const parsed = parseErrorBody(tokenCall.bytes, input.token);
    if (tokenCall.status === 401) {
      return {
        ok: false,
        kind: "unauthorized",
        status: tokenCall.status,
        ...(parsed.code ? { code: parsed.code } : {}),
        message: parsed.message || "令牌无效或已吊销。",
      };
    }
    if (tokenCall.status === 403) {
      return {
        ok: false,
        kind: "forbidden",
        status: tokenCall.status,
        ...(parsed.code ? { code: parsed.code } : {}),
        message: parsed.message || "没有权限读取令牌身份。",
      };
    }
    return {
      ok: false,
      kind: "status",
      status: tokenCall.status,
      ...(parsed.code ? { code: parsed.code } : {}),
      message: parsed.message || `Folio 令牌自省返回 HTTP ${tokenCall.status}。`,
    };
  }
  const tokenJson = decodeJsonBytes(tokenCall.bytes);
  const tokenRecord = tokenJson.ok ? jsonRecord(tokenJson.value) : null;
  const kind = tokenRecord ? nonemptyString(tokenRecord.kind) : null;
  const tokenId = tokenRecord ? nonemptyString(tokenRecord.id) : null;
  const rawPermissions = tokenRecord?.permissions;
  const permissions =
    Array.isArray(rawPermissions) && rawPermissions.every((entry) => typeof entry === "string")
      ? rawPermissions.map((entry) => (entry as string).trim()).filter(Boolean)
      : null;
  if (!tokenRecord || kind !== "client" || !tokenId || !permissions) {
    return {
      ok: false,
      kind: "token_identity_unavailable",
      message: "Folio 令牌自省未返回 client 身份（kind/id/permissions）。",
    };
  }
  return {
    ok: true,
    identity: {
      apiUrl: input.apiUrl,
      siteId,
      tokenKind: "client",
      tokenId,
      permissions,
      authGeneration: input.authGeneration,
    },
  };
}

export function pinSiteIdentity(
  identity: HandoffVerifiedIdentity,
  displayUrl?: string,
): HandoffPinnedSite {
  const trimmedDisplay = typeof displayUrl === "string" ? displayUrl.trim() : "";
  return {
    apiUrl: identity.apiUrl,
    ...(trimmedDisplay ? { displayUrl: trimmedDisplay } : {}),
    siteId: identity.siteId,
    tokenKind: identity.tokenKind,
    tokenId: identity.tokenId,
    authGeneration: identity.authGeneration,
  };
}

/**
 * Durable non-secret identity match: api base + Folio siteId + client token id.
 * `authGeneration` is process-local (cache/authorization generation) and is
 * NOT compared across restarts, otherwise a per-process counter reset would
 * permanently block recovery of the same base/site/token. `displayUrl` is
 * never an authorization input. Within one action, the executor separately
 * requires stable apiUrl + authGeneration + token digest before each write.
 */
export function samePinnedIdentity(
  pinned: Pick<HandoffPinnedSite, "apiUrl" | "siteId" | "tokenKind" | "tokenId">,
  identity: Pick<HandoffVerifiedIdentity, "apiUrl" | "siteId" | "tokenKind" | "tokenId">,
): boolean {
  return (
    pinned.apiUrl === identity.apiUrl &&
    pinned.siteId === identity.siteId &&
    pinned.tokenKind === identity.tokenKind &&
    pinned.tokenId === identity.tokenId
  );
}

export function hasPermission(identity: Pick<HandoffVerifiedIdentity, "permissions">, permission: string): boolean {
  return identity.permissions.includes(permission);
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

/* -------------------------------------------------------------------------- */
/* Ordinary-channel task / attachment / detail / download calls               */
/* -------------------------------------------------------------------------- */

export type CreateTaskHttpResult = { kind: "accepted"; taskId: string } | TransportFailure;

export type CreateTaskHttpInput = {
  fetchImpl?: FetchLike;
  apiUrl: string;
  token: string;
  body: Readonly<Record<string, unknown>>;
  extraHeaders?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
};

export async function createTaskHttp(input: CreateTaskHttpInput): Promise<CreateTaskHttpResult> {
  const timeoutMs = input.timeoutMs ?? HANDOFF_DEFAULT_TIMEOUT_MS;
  const result = await boundedFetch({
    fetchImpl: input.fetchImpl,
    method: "POST",
    url: apiEndpoint(input.apiUrl, "/api/agent/v1/tasks"),
    headers: mergeHeaders(input.token, input.extraHeaders, true),
    body: JSON.stringify(input.body),
    timeoutMs,
    maxBytes: input.maxBytes ?? HANDOFF_DEFAULT_MAX_JSON_BYTES,
    signal: input.signal,
  });
  if (!result.ok) return fetchFailureToTransport(result);
  if (result.status !== 201) return statusFailure("createTask", result.status, result.bytes, input.token);
  const decoded = decodeJsonBytes(result.bytes);
  if (!decoded.ok) return { kind: "malformed", message: "建单响应不是完整 JSON。" };
  const root = jsonRecord(decoded.value);
  const task = root ? jsonRecord(root.task) : null;
  const taskId = task ? nonemptyString(task.id) : null;
  if (!root || !task || !taskId || root.started !== false) {
    return { kind: "malformed", message: "建单 201 响应不符合 { task: { id }, started: false }。" };
  }
  return { kind: "accepted", taskId };
}

export type UploadAttachmentHttpResult =
  | { kind: "uploaded"; attachmentId: string; stageRunId?: string }
  | TransportFailure;

export type UploadAttachmentHttpInput = {
  fetchImpl?: FetchLike;
  apiUrl: string;
  token: string;
  taskId: string;
  item: {
    filename: string;
    mimeType: string;
    bytes: Uint8Array;
    byteLength: number;
    contentSha256: string;
  };
  extraHeaders?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
};

export async function uploadAttachmentHttp(input: UploadAttachmentHttpInput): Promise<UploadAttachmentHttpResult> {
  const timeoutMs = input.timeoutMs ?? HANDOFF_DEFAULT_TIMEOUT_MS;
  const boundary = `----folio-handoff-${crypto.randomBytes(12).toString("hex")}`;
  const safeFilename = input.item.filename.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const safeMime = normalizeContentType(input.item.mimeType).replace(/[\r\n]/g, "");
  const encoder = new TextEncoder();
  const head = encoder.encode(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeFilename}"\r\nContent-Type: ${safeMime}\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(head.byteLength + input.item.bytes.byteLength + tail.byteLength);
  body.set(head, 0);
  body.set(input.item.bytes, head.byteLength);
  body.set(tail, head.byteLength + input.item.bytes.byteLength);
  const headers = mergeHeaders(input.token, input.extraHeaders, false);
  headers["content-type"] = `multipart/form-data; boundary=${boundary}`;
  const result = await boundedFetch({
    fetchImpl: input.fetchImpl,
    method: "POST",
    url: apiEndpoint(input.apiUrl, `/api/agent/v1/tasks/${encodeURIComponent(input.taskId)}/attachments`),
    headers,
    body,
    timeoutMs,
    maxBytes: input.maxBytes ?? HANDOFF_DEFAULT_MAX_JSON_BYTES,
    signal: input.signal,
  });
  if (!result.ok) return fetchFailureToTransport(result);
  if (result.status !== 201) return statusFailure("uploadAttachment", result.status, result.bytes, input.token);
  const decoded = decodeJsonBytes(result.bytes);
  if (!decoded.ok) return { kind: "malformed", message: "上传响应不是完整 JSON。" };
  const root = jsonRecord(decoded.value);
  const attachment = root ? jsonRecord(root.attachment) : null;
  const attachmentId = attachment ? nonemptyString(attachment.id) : null;
  const attachmentTaskId = attachment ? nonemptyString(attachment.taskId) : null;
  const filename = attachment && typeof attachment.filename === "string" ? attachment.filename : null;
  const mimeType =
    attachment && typeof attachment.mimeType === "string" ? normalizeContentType(attachment.mimeType) : null;
  const sizeBytes =
    attachment && typeof attachment.sizeBytes === "number" && Number.isFinite(attachment.sizeBytes)
      ? attachment.sizeBytes
      : null;
  const sha256 = attachment && typeof attachment.sha256 === "string" ? attachment.sha256.trim().toLowerCase() : null;
  if (
    !attachment ||
    !attachmentId ||
    attachmentTaskId !== input.taskId ||
    filename !== input.item.filename ||
    mimeType !== normalizeContentType(input.item.mimeType) ||
    sizeBytes !== input.item.byteLength ||
    sha256 !== input.item.contentSha256
  ) {
    return { kind: "malformed", message: "上传 201 响应与冻结附件清单不匹配，无法确认入库。" };
  }
  const stageRunId = typeof attachment.stageRunId === "string" ? attachment.stageRunId : undefined;
  return { kind: "uploaded", attachmentId, ...(stageRunId ? { stageRunId } : {}) };
}

export type StartTaskHttpResult = { kind: "started"; taskId: string } | TransportFailure;

export type StartTaskHttpInput = {
  fetchImpl?: FetchLike;
  apiUrl: string;
  token: string;
  taskId: string;
  body: Readonly<Record<string, unknown>>;
  extraHeaders?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
};

export async function startTaskHttp(input: StartTaskHttpInput): Promise<StartTaskHttpResult> {
  const timeoutMs = input.timeoutMs ?? HANDOFF_DEFAULT_TIMEOUT_MS;
  const result = await boundedFetch({
    fetchImpl: input.fetchImpl,
    method: "POST",
    url: apiEndpoint(input.apiUrl, `/api/agent/v1/tasks/${encodeURIComponent(input.taskId)}/start`),
    headers: mergeHeaders(input.token, input.extraHeaders, true),
    body: JSON.stringify(input.body),
    timeoutMs,
    maxBytes: input.maxBytes ?? HANDOFF_DEFAULT_MAX_JSON_BYTES,
    signal: input.signal,
  });
  if (!result.ok) return fetchFailureToTransport(result);
  if (result.status !== 200) return statusFailure("startTask", result.status, result.bytes, input.token);
  const decoded = decodeJsonBytes(result.bytes);
  if (!decoded.ok) return { kind: "malformed", message: "启动响应不是完整 JSON。" };
  const root = jsonRecord(decoded.value);
  const task = root ? jsonRecord(root.task) : null;
  const taskId = task ? nonemptyString(task.id) : null;
  if (!root || !task || taskId !== input.taskId) {
    return { kind: "malformed", message: "启动 200 响应不是原单 { task: { id } }。" };
  }
  return { kind: "started", taskId };
}

export type RemoteAttachment = {
  id: string;
  taskId?: string;
  filename?: string;
  downloadName?: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
};

export type RemoteTaskDetail = {
  taskId: string;
  status: string;
  workflowState: string;
  closedAt: string;
  completedAt: string;
  stages: unknown[];
  runs: unknown[];
  attachments: RemoteAttachment[];
};

export type GetTaskDetailHttpResult =
  | { kind: "ok"; detail: RemoteTaskDetail }
  | { kind: "not_found" }
  | TransportFailure;

export type GetTaskDetailHttpInput = {
  fetchImpl?: FetchLike;
  apiUrl: string;
  token: string;
  taskId: string;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
};

export async function getTaskDetailHttp(input: GetTaskDetailHttpInput): Promise<GetTaskDetailHttpResult> {
  const timeoutMs = input.timeoutMs ?? HANDOFF_DEFAULT_TIMEOUT_MS;
  const result = await boundedFetch({
    fetchImpl: input.fetchImpl,
    method: "GET",
    url: apiEndpoint(input.apiUrl, `/api/agent/v1/tasks/${encodeURIComponent(input.taskId)}`),
    headers: mergeHeaders(input.token, undefined, false),
    timeoutMs,
    maxBytes: input.maxBytes ?? HANDOFF_DEFAULT_MAX_JSON_BYTES,
    signal: input.signal,
  });
  if (!result.ok) return fetchFailureToTransport(result);
  if (result.status === 404) {
    const parsed = parseErrorBody(result.bytes, input.token);
    if (parsed.code === "not_found") return { kind: "not_found" };
    return statusFailure("getTaskDetail", result.status, result.bytes, input.token);
  }
  if (result.status !== 200) {
    return statusFailure("getTaskDetail", result.status, result.bytes, input.token);
  }
  const decoded = decodeJsonBytes(result.bytes);
  if (!decoded.ok) return { kind: "malformed", message: "任务详情响应不是完整 JSON。" };
  const root = jsonRecord(decoded.value);
  const task = root ? jsonRecord(root.task) : null;
  const taskId = task ? nonemptyString(task.id) : null;
  if (!root || !task || taskId !== input.taskId) {
    return { kind: "malformed", message: "任务详情缺少原单任务对象。" };
  }
  if (!Array.isArray(root.stages)) {
    return { kind: "malformed", message: "任务详情 stages 格式不符合预期。" };
  }
  if (!Array.isArray(root.runs)) {
    return { kind: "malformed", message: "任务详情 runs 格式不符合预期。" };
  }
  if (!Array.isArray(root.attachments)) {
    return { kind: "malformed", message: "任务详情缺少附件清单 attachments。" };
  }
  const attachments: RemoteAttachment[] = [];
  for (const entry of root.attachments) {
    const record = jsonRecord(entry);
    const id = record ? nonemptyString(record.id) : null;
    if (!record || !id) return { kind: "malformed", message: "任务详情附件条目缺少编号。" };
    const attachment: RemoteAttachment = { id };
    if (typeof record.taskId === "string" && record.taskId.trim()) attachment.taskId = record.taskId.trim();
    if (typeof record.filename === "string") attachment.filename = record.filename;
    if (typeof record.downloadName === "string") attachment.downloadName = record.downloadName;
    if (typeof record.mimeType === "string") attachment.mimeType = record.mimeType;
    if (typeof record.sizeBytes === "number" && Number.isFinite(record.sizeBytes)) attachment.sizeBytes = record.sizeBytes;
    if (typeof record.sha256 === "string") attachment.sha256 = record.sha256;
    attachments.push(attachment);
  }
  return {
    kind: "ok",
    detail: {
      taskId,
      status: typeof task.status === "string" ? task.status.trim() : "",
      workflowState: typeof task.workflowState === "string" ? task.workflowState.trim() : "",
      closedAt: typeof task.closedAt === "string" ? task.closedAt.trim() : "",
      completedAt: typeof task.completedAt === "string" ? task.completedAt.trim() : "",
      stages: root.stages,
      runs: root.runs,
      attachments,
    },
  };
}

export type DownloadAttachmentBytesHttpResult =
  | { kind: "ok"; bytes: Uint8Array }
  | { kind: "not_found" }
  | {
      kind: "export_failed";
      reason: BoundedFetchFailureKind | "status";
      status?: number;
      code?: string;
      message: string;
    };

export type DownloadAttachmentBytesHttpInput = {
  fetchImpl?: FetchLike;
  apiUrl: string;
  token: string;
  taskId: string;
  attachmentId: string;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
};

/**
 * Bounded old-compatible byte read: used only to verify an already-named,
 * same-size/MIME candidate when the remote detail has no sha256, or to verify
 * a claimed attachment before /start. Never exceeds maxBytes (default 8 MiB).
 */
export async function downloadAttachmentBytesHttp(
  input: DownloadAttachmentBytesHttpInput,
): Promise<DownloadAttachmentBytesHttpResult> {
  const timeoutMs = input.timeoutMs ?? HANDOFF_DEFAULT_TIMEOUT_MS;
  const maxBytes = input.maxBytes ?? HANDOFF_DEFAULT_MAX_DOWNLOAD_BYTES;
  const result = await boundedFetch({
    fetchImpl: input.fetchImpl,
    method: "GET",
    url: apiEndpoint(
      input.apiUrl,
      `/api/agent/v1/tasks/${encodeURIComponent(input.taskId)}/attachments/${encodeURIComponent(input.attachmentId)}`,
    ),
    headers: mergeHeaders(input.token, undefined, false),
    timeoutMs,
    maxBytes,
    signal: input.signal,
  });
  if (!result.ok) {
    return {
      kind: "export_failed",
      reason: result.kind,
      ...(result.status === undefined ? {} : { status: result.status }),
      message: result.message,
    };
  }
  if (result.status === 404) {
    const parsed = parseErrorBody(result.bytes, input.token);
    if (parsed.code === "not_found") return { kind: "not_found" };
    return {
      kind: "export_failed",
      reason: "status",
      status: result.status,
      ...(parsed.code ? { code: parsed.code } : {}),
      message: parsed.message || `读取附件字节返回 HTTP ${result.status}。`,
    };
  }
  if (result.status !== 200) {
    const parsed = parseErrorBody(result.bytes, input.token);
    return {
      kind: "export_failed",
      reason: "status",
      status: result.status,
      ...(parsed.code ? { code: parsed.code } : {}),
      message: parsed.message || `读取附件字节返回 HTTP ${result.status}。`,
    };
  }
  if (result.bytes.byteLength > maxBytes) {
    return { kind: "export_failed", reason: "too_large", message: "附件字节超过大小上限。" };
  }
  return { kind: "ok", bytes: result.bytes };
}
