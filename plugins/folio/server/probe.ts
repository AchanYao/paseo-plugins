import type { FolioCapabilities, FolioStatus } from "../shared/contract.js";
import {
  FOLIO_BASE_URL_ENV,
  FOLIO_PLUGIN_HEALTH_URL_ENV,
  FOLIO_PLUGIN_URL_ENV,
  resolveEndpoints,
  unreachableMessage,
  type UrlSource,
} from "../shared/url.js";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const DEFAULT_TIMEOUT_MS = 3_000;
export function invalidSettingsStatus(error: string, now = new Date()): FolioStatus {
  return {
    state: "error",
    url: "",
    healthUrl: "",
    urlSource: "settings",
    demo: null,
    sdk: "",
    message: `Folio 插件设置无效：${error}`,
    checkedAt: now.toISOString(),
  };
}

export async function probeFolioStatus(input: {
  savedUrl: string;
  savedHealthUrl: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  now?: () => Date;
  timeoutMs?: number;
  configBaseUrl?: string;
}): Promise<FolioStatus> {
  const now = input.now ?? (() => new Date());
  const checkedAt = now().toISOString();
  const env = input.env ?? {};
  const resolved = resolveEndpoints({
    savedUrl: input.savedUrl,
    savedHealthUrl: input.savedHealthUrl,
    envUrl: env[FOLIO_PLUGIN_URL_ENV],
    envHealthUrl: env[FOLIO_PLUGIN_HEALTH_URL_ENV],
    folioBaseUrl: env[FOLIO_BASE_URL_ENV],
    configBaseUrl: input.configBaseUrl,
  });
  if (!resolved.ok) {
    return {
      state: "error",
      url: "",
      healthUrl: "",
      urlSource: resolved.urlSource,
      demo: null,
      sdk: "",
      message: resolved.message,
      checkedAt,
    };
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchImpl = input.fetchImpl ?? fetch;
  try {
    // A 3xx stays on this response. No Cookie or Authorization is attached.
    const response = await fetchImpl(`${resolved.healthUrl}/health`, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      credentials: "omit",
      signal: controller.signal,
    });
    return await classify(response, resolved.url, resolved.healthUrl, resolved.urlSource, checkedAt, controller.signal);
  } catch {
    return offline(unreachableMessage(resolved.url, resolved.urlSource), resolved.url, resolved.healthUrl, resolved.urlSource, checkedAt);
  } finally {
    clearTimeout(timer);
  }
}

async function classify(
  response: Response,
  url: string,
  healthUrl: string,
  urlSource: UrlSource,
  checkedAt: string,
  signal: AbortSignal,
): Promise<FolioStatus> {
  const status = response.status;
  if (status === 403) {
    return errorStatus(
      "Folio 拒绝了这次健康检查（HTTP 403）。请检查 DESK_ALLOWED_HOSTS 或 Host 白名单。",
      url,
      healthUrl,
      urlSource,
      checkedAt,
    );
  }
  if (status >= 300 && status < 400) {
    return errorStatus(`健康检查返回了重定向（HTTP ${status}）。插件不会跟随重定向。`, url, healthUrl, urlSource, checkedAt);
  }
  if (status >= 500 && status < 600) {
    return offline(unreachableMessage(url, urlSource, status), url, healthUrl, urlSource, checkedAt);
  }
  if (status !== 200) {
    return errorStatus(`健康检查返回了 HTTP ${status}，不是 Folio 的 /health。`, url, healthUrl, urlSource, checkedAt);
  }
  const health = readHealth(await readJson(response, signal));
  if (!health) {
    return errorStatus("健康检查的响应不是 Folio 的 /health。", url, healthUrl, urlSource, checkedAt);
  }
  return {
    state: "online",
    url,
    healthUrl,
    urlSource,
    demo: health.demo,
    sdk: health.sdk,
    message: "",
    checkedAt,
    ...(health.capabilities ? { capabilities: health.capabilities } : {}),
    ...(health.siteId ? { siteId: health.siteId } : {}),
  };
}

function readCapabilities(raw: unknown): FolioCapabilities | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const out: FolioCapabilities = {};
  let hasAny = false;
  if (typeof record.reviewBriefs === "number" && Number.isFinite(record.reviewBriefs)) {
    out.reviewBriefs = record.reviewBriefs;
    hasAny = true;
  }
  if (
    typeof record.reviewBriefAttachments === "number" &&
    Number.isFinite(record.reviewBriefAttachments)
  ) {
    out.reviewBriefAttachments = record.reviewBriefAttachments;
    hasAny = true;
  }
  if (typeof record.adminAccept === "boolean") {
    out.adminAccept = record.adminAccept;
    hasAny = true;
  }
  if (typeof record.fineGrainedTokens === "number" && Number.isFinite(record.fineGrainedTokens)) {
    out.fineGrainedTokens = record.fineGrainedTokens;
    hasAny = true;
  }
  if (typeof record.sessionWatches === "number" && Number.isFinite(record.sessionWatches)) {
    out.sessionWatches = record.sessionWatches;
    hasAny = true;
  }
  if (typeof record.sessionWatchHandoff === "number" && Number.isFinite(record.sessionWatchHandoff)) {
    out.sessionWatchHandoff = record.sessionWatchHandoff;
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

function readHealth(
  body: unknown,
): { demo: boolean; sdk: string; capabilities?: FolioCapabilities; siteId?: string } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (record.ok !== true || typeof record.demo !== "boolean" || typeof record.sdk !== "string") return null;
  const capabilities = readCapabilities(record.capabilities);
  // Optional for compatibility with older sites: when present, `/health.siteId` is the
  // same-address site identity that invalidates remote caches/handoff pins on change.
  const siteId =
    typeof record.siteId === "string" && record.siteId.trim() ? record.siteId.trim() : undefined;
  return {
    demo: record.demo,
    sdk: record.sdk,
    ...(capabilities ? { capabilities } : {}),
    ...(siteId ? { siteId } : {}),
  };
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === "AbortError")) throw error;
    // SyntaxError is a finished body. Anything else means the body did not arrive intact.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

function errorStatus(message: string, url: string, healthUrl: string, urlSource: UrlSource, checkedAt: string): FolioStatus {
  return { state: "error", url, healthUrl, urlSource, demo: null, sdk: "", message, checkedAt };
}

function offline(message: string, url: string, healthUrl: string, urlSource: UrlSource, checkedAt: string): FolioStatus {
  return { state: "offline", url, healthUrl, urlSource, demo: null, sdk: "", message, checkedAt };
}
