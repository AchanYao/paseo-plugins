export const DEFAULT_FOLIO_URL = "http://127.0.0.1:47321";
export const FOLIO_PLUGIN_URL_ENV = "FOLIO_PLUGIN_URL";
export const FOLIO_PLUGIN_HEALTH_URL_ENV = "FOLIO_PLUGIN_HEALTH_URL";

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
}): { ok: true; url: string; healthUrl: string } | { ok: false; message: string } {
  const urlRaw = present(input.envUrl) ?? present(input.savedUrl) ?? DEFAULT_FOLIO_URL;
  const url = normalizeFolioUrl(urlRaw, "Folio 地址");
  if (!url.ok) return url;
  const healthRaw = present(input.envHealthUrl) ?? present(input.savedHealthUrl) ?? url.url;
  const health = normalizeFolioUrl(healthRaw, "健康检查地址");
  if (!health.ok) return health;
  return { ok: true, url: url.url, healthUrl: health.url };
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
