export const DEFAULT_FOLIO_URL = "http://127.0.0.1:47321";
export const FOLIO_PLUGIN_URL_ENV = "FOLIO_PLUGIN_URL";
export const FOLIO_PLUGIN_HEALTH_URL_ENV = "FOLIO_PLUGIN_HEALTH_URL";
export const FOLIO_BASE_URL_ENV = "FOLIO_BASE_URL";

export const URL_SOURCES = ["plugin_env", "settings", "folio_env", "config", "default"] as const;
export type UrlSource = (typeof URL_SOURCES)[number];

export type UrlResult = { ok: true; url: string } | { ok: false; message: string };

export function normalizeFolioUrl(raw: string, label: string): UrlResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, message: `${label}不能为空。` };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, message: `${label}不是合法的 URL。` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, message: `${label}必须使用 http:// 或 https://。` };
  }
  if (url.username || url.password) {
    return { ok: false, message: `${label}不能包含用户名或密码。` };
  }
  // An empty "?" still leaves search === "" while href keeps the separator.
  if (url.search || url.href.includes("?")) {
    return { ok: false, message: `${label}不能包含查询参数。` };
  }
  if (url.hash || url.href.includes("#")) {
    return { ok: false, message: `${label}不能包含片段。` };
  }
  const pathname = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return { ok: true, url: `${url.origin}${pathname}` };
}

export function canOpenFolio(url: string): boolean {
  return normalizeFolioUrl(url, "Folio 地址").ok;
}

export function buildFolioTaskUrl(folioUrl: string, taskId: string): UrlResult {
  const base = normalizeFolioUrl(folioUrl, "Folio 地址");
  if (!base.ok) return base;
  if (/[\u0000-\u001f\u007f]/.test(taskId)) {
    return { ok: false, message: "任务编号格式非法。" };
  }
  const trimmed = taskId.trim();
  if (!trimmed) return { ok: false, message: "任务编号不能为空。" };
  if (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    /[/\\?#\s]/.test(trimmed)
  ) {
    return { ok: false, message: "任务编号格式非法。" };
  }
  return { ok: true, url: `${base.url}/tasks/${encodeURIComponent(trimmed)}` };
}

export type FolioTaskLinkResult =
  | { ok: true; url: string; kind: "task" | "site" }
  | { ok: false; reason: "unconfigured" | "invalid"; message: string };

/** Resolves a task detail link, falling back to the site root when only taskId is missing/unsafe. */
export function resolveFolioTaskLink(folioUrl: string, taskId: string): FolioTaskLinkResult {
  const base = normalizeFolioUrl(folioUrl, "Folio 地址");
  if (!base.ok) {
    return {
      ok: false,
      reason: folioUrl.trim() ? "invalid" : "unconfigured",
      message: base.message,
    };
  }
  const trimmed = taskId.trim();
  if (!trimmed) {
    return { ok: true, url: base.url, kind: "site" };
  }
  const taskResult = buildFolioTaskUrl(base.url, trimmed);
  if (!taskResult.ok) {
    return { ok: true, url: base.url, kind: "site" };
  }
  return { ok: true, url: taskResult.url, kind: "task" };
}

function present(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveEndpoints(input: {
  savedUrl: string;
  savedHealthUrl: string;
  envUrl?: string;
  envHealthUrl?: string;
  folioBaseUrl?: string;
  configBaseUrl?: string;
}): { ok: true; url: string; healthUrl: string; urlSource: UrlSource } | { ok: false; message: string; urlSource: UrlSource } {
  const pluginUrl = present(input.envUrl);
  const savedUrl = present(input.savedUrl);
  const folioUrl = present(input.folioBaseUrl);
  const configUrl = present(input.configBaseUrl);
  let urlRaw: string;
  let urlSource: UrlSource;
  if (pluginUrl) {
    urlRaw = pluginUrl;
    urlSource = "plugin_env";
  } else if (savedUrl) {
    urlRaw = savedUrl;
    urlSource = "settings";
  } else if (folioUrl) {
    urlRaw = folioUrl;
    urlSource = "folio_env";
  } else if (configUrl) {
    urlRaw = configUrl;
    urlSource = "config";
  } else {
    urlRaw = DEFAULT_FOLIO_URL;
    urlSource = "default";
  }
  const url = normalizeFolioUrl(urlRaw, "Folio 地址");
  if (!url.ok) return { ...url, urlSource };
  const healthRaw = present(input.envHealthUrl) ?? present(input.savedHealthUrl) ?? url.url;
  const health = normalizeFolioUrl(healthRaw, "健康检查地址");
  if (!health.ok) return { ...health, urlSource };
  return { ok: true, url: url.url, healthUrl: health.url, urlSource };
}

export function isLoopbackFolioUrl(url: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return false;
  }
  const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const host = bare.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

export function unreachableMessage(url: string, urlSource: UrlSource, httpStatus?: number): string {
  const status = httpStatus ? `（HTTP ${httpStatus}）` : "";
  if (!isLoopbackFolioUrl(url)) {
    return `无法连接到指定的 Folio 站点（${url}）${status}。请检查站点地址、网络连通性或远端服务状态。`;
  }
  if (urlSource === "default") {
    return `当前指向默认本机地址 ${url}，未检测到 Folio${status}。请点击「指定站点」填写远程或自定义站点地址。`;
  }
  const lead = httpStatus ? `未检测到运行中的 Folio（HTTP ${httpStatus}）。` : "未检测到运行中的 Folio。";
  return `${lead}请先独立执行 folio start，或用容器启动。`;
}

export function validateSettingsDraft(draft: { url: string; healthUrl: string; token?: string }):
  | { ok: true; url: string; healthUrl: string; token: string }
  | { ok: false; message: string } {
  const urlText = draft.url.trim();
  const url = urlText ? normalizeFolioUrl(urlText, "Folio 地址") : { ok: true as const, url: "" };
  if (!url.ok) return url;
  const healthText = draft.healthUrl.trim();
  const health = healthText ? normalizeFolioUrl(healthText, "健康检查地址") : { ok: true as const, url: "" };
  if (!health.ok) return health;
  const token = (draft.token ?? "").trim();
  if (/[\u0000\r\n]/.test(token)) return { ok: false, message: "访问令牌不能包含换行。" };
  return { ok: true, url: url.url, healthUrl: health.url, token };
}
