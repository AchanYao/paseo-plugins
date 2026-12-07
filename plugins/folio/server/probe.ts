import type { FolioStatus } from "../shared/contract.js";
import {
  FOLIO_PLUGIN_HEALTH_URL_ENV,
  FOLIO_PLUGIN_URL_ENV,
  resolveEndpoints,
} from "../shared/url.js";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const DEFAULT_TIMEOUT_MS = 3_000;
const OFFLINE_MESSAGE = "未检测到运行中的 Folio。请先独立执行 folio start，或用容器启动。";

export function invalidSettingsStatus(error: string, now = new Date()): FolioStatus {
  return {
    state: "error",
    url: "",
    healthUrl: "",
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
}): Promise<FolioStatus> {
  const now = input.now ?? (() => new Date());
  const checkedAt = now().toISOString();
  const env = input.env ?? {};
  const resolved = resolveEndpoints({
    savedUrl: input.savedUrl,
    savedHealthUrl: input.savedHealthUrl,
    envUrl: env[FOLIO_PLUGIN_URL_ENV],
    envHealthUrl: env[FOLIO_PLUGIN_HEALTH_URL_ENV],
  });
  if (!resolved.ok) {
    return { state: "error", url: "", healthUrl: "", demo: null, sdk: "", message: resolved.message, checkedAt };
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
    return await classify(response, resolved.url, resolved.healthUrl, checkedAt, controller.signal);
  } catch {
    return offline(OFFLINE_MESSAGE, resolved.url, resolved.healthUrl, checkedAt);
  } finally {
    clearTimeout(timer);
  }
}

async function classify(response: Response, url: string, healthUrl: string, checkedAt: string, signal: AbortSignal): Promise<FolioStatus> {
  const status = response.status;
  if (status === 403) {
    return errorStatus(
      "Folio 拒绝了这次健康检查（HTTP 403）。请检查 DESK_ALLOWED_HOSTS 或 Host 白名单。",
      url,
      healthUrl,
      checkedAt,
    );
  }
  if (status >= 300 && status < 400) {
    return errorStatus(`健康检查返回了重定向（HTTP ${status}）。插件不会跟随重定向。`, url, healthUrl, checkedAt);
  }
  if (status >= 500 && status < 600) {
    return offline(`未检测到运行中的 Folio（HTTP ${status}）。请先独立执行 folio start，或用容器启动。`, url, healthUrl, checkedAt);
  }
  if (status !== 200) {
    return errorStatus(`健康检查返回了 HTTP ${status}，不是 Folio 的 /health。`, url, healthUrl, checkedAt);
  }
  const health = readHealth(await readJson(response, signal));
  if (!health) {
    return errorStatus("健康检查的响应不是 Folio 的 /health。", url, healthUrl, checkedAt);
  }
  return {
    state: "online",
    url,
    healthUrl,
    demo: health.demo,
    sdk: health.sdk,
    message: "",
    checkedAt,
  };
}

function readHealth(body: unknown): { demo: boolean; sdk: string } | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  if (record.ok !== true || typeof record.demo !== "boolean" || typeof record.sdk !== "string") return null;
  return { demo: record.demo, sdk: record.sdk };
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

function errorStatus(message: string, url: string, healthUrl: string, checkedAt: string): FolioStatus {
  return { state: "error", url, healthUrl, demo: null, sdk: "", message, checkedAt };
}

function offline(message: string, url: string, healthUrl: string, checkedAt: string): FolioStatus {
  return { state: "offline", url, healthUrl, demo: null, sdk: "", message, checkedAt };
}
