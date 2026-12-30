import type { FolioStatus } from "../shared/contract.js";
import { FOLIO_PLUGIN_TOKEN_ENV, FOLIO_TOKEN_ENV, matchingConfigToken, selectToken, type TokenSource } from "../shared/token.js";
import {
  FOLIO_BASE_URL_ENV,
  FOLIO_PLUGIN_HEALTH_URL_ENV,
  FOLIO_PLUGIN_URL_ENV,
  normalizeFolioUrl,
} from "../shared/url.js";
import { probeFolioStatus, type FetchLike } from "./probe.js";
import { CONFIG_URL_UNREADABLE, loadHostFolioConfig, needsConfigForUrl } from "./site.js";

export const MISSING_TOKEN =
  "还没有可用的 Folio 访问令牌。可以在插件设置里保存，或为这个守护进程设置 FOLIO_PLUGIN_TOKEN 或 FOLIO_TOKEN。也可以使用 FOLIO_CONFIG_PATH 或 ~/.config/folio/config.json，但只有里面的 baseUrl 与当前实际 API 地址一致时才会采用。";

export const CONFIG_UNREADABLE =
  "无法读取 Folio 个人配置，也没有插件设置或环境变量 FOLIO_PLUGIN_TOKEN / FOLIO_TOKEN 里的访问令牌。";

export const TOKEN_SITE_MISMATCH =
  "当前访问令牌绑定的站点与目标 Folio API 地址不一致，已拒绝跨站发送凭据。请检查插件设置与环境变量（FOLIO_PLUGIN_URL / FOLIO_PLUGIN_HEALTH_URL / FOLIO_BASE_URL / FOLIO_PLUGIN_TOKEN / FOLIO_TOKEN）。";

function normalizeOptionalUrl(raw: string | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  const parsed = normalizeFolioUrl(trimmed, "站点地址");
  return parsed.ok ? parsed.url : "";
}

/**
 * Ensures a selected credential is strictly paired with the effective API endpoint (`site.healthUrl`)
 * and never leaks across sites when env vars and saved plugin settings disagree.
 */
function isTokenPairedWithSite(input: {
  tokenSource: TokenSource;
  savedUrl: string;
  savedHealthUrl: string;
  env: NodeJS.ProcessEnv;
  site: FolioStatus;
}): boolean {
  const { tokenSource, savedUrl, savedHealthUrl, env, site } = input;
  if (tokenSource === "config") {
    return true;
  }
  if (tokenSource === "plugin_env") {
    const envHealth = normalizeOptionalUrl(env[FOLIO_PLUGIN_HEALTH_URL_ENV]);
    const envUrl = normalizeOptionalUrl(env[FOLIO_PLUGIN_URL_ENV]);
    if (envHealth === "" || envUrl === "") return false;
    if (envHealth !== null) return envHealth === site.healthUrl;
    if (envUrl !== null) return envUrl === site.healthUrl;
    return site.urlSource === "default" && site.healthUrl === site.url;
  }
  if (tokenSource === "folio_env") {
    const envBase = normalizeOptionalUrl(env[FOLIO_BASE_URL_ENV]);
    if (envBase === "") return false;
    if (envBase !== null) {
      return envBase === site.healthUrl && envBase === site.url;
    }
    return site.urlSource === "default" && site.healthUrl === site.url;
  }
  if (tokenSource === "settings") {
    const hasSavedUrl = Boolean(savedUrl.trim() || savedHealthUrl.trim());
    if (!hasSavedUrl) {
      const hasEnvUrlOverride = Boolean(
        (env[FOLIO_PLUGIN_URL_ENV] ?? "").trim()
        || (env[FOLIO_PLUGIN_HEALTH_URL_ENV] ?? "").trim()
        || (env[FOLIO_BASE_URL_ENV] ?? "").trim(),
      );
      return site.urlSource === "default" && !hasEnvUrlOverride;
    }
    if (site.urlSource !== "settings") return false;
    const expectedApi = normalizeOptionalUrl(savedHealthUrl.trim() ? savedHealthUrl : savedUrl);
    if (!expectedApi) return false;
    return expectedApi === site.healthUrl;
  }
  return false;
}

export type FolioAccess =
  | { ok: true; site: FolioStatus; token: string }
  | { ok: false; site: FolioStatus; problem: { state: "missing_token" | "unavailable"; message: string } };

export async function resolveFolioAccess(input: {
  savedUrl: string;
  savedHealthUrl: string;
  savedToken: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  now?: () => Date;
  timeoutMs?: number;
  readFile?: (path: string) => Promise<string>;
  home?: string;
}): Promise<FolioAccess> {
  const env = input.env ?? {};
  const needsUrl = needsConfigForUrl(input.savedUrl, env);
  const presetToken = selectToken({
    pluginEnv: env[FOLIO_PLUGIN_TOKEN_ENV],
    folioEnv: env[FOLIO_TOKEN_ENV],
    savedToken: input.savedToken,
  });
  const config = needsUrl || !presetToken
    ? await loadHostFolioConfig({ env, home: input.home, readFile: input.readFile })
    : { baseUrl: undefined, value: null, unreadable: false };
  if (needsUrl && config.unreadable) {
    const checkedAt = (input.now ?? (() => new Date()))().toISOString();
    const site = {
      state: "error" as const,
      url: "",
      healthUrl: "",
      urlSource: "config" as const,
      demo: null,
      sdk: "",
      message: CONFIG_URL_UNREADABLE,
      checkedAt,
    };
    return { ok: false, site, problem: { state: "unavailable", message: CONFIG_URL_UNREADABLE } };
  }
  const site = await probeFolioStatus({
    savedUrl: input.savedUrl,
    savedHealthUrl: input.savedHealthUrl,
    env,
    fetchImpl: input.fetchImpl,
    now: input.now,
    timeoutMs: input.timeoutMs,
    configBaseUrl: config.baseUrl,
  });
  if (site.state !== "online") {
    return { ok: false, site, problem: { state: "unavailable", message: site.message } };
  }

  let chosen = presetToken;
  if (!chosen) {
    if (config.unreadable) {
      return { ok: false, site, problem: { state: "missing_token", message: CONFIG_UNREADABLE } };
    }
    const configToken = matchingConfigToken(config.value, site.healthUrl, site.healthUrl);
    if (!configToken && site.url !== site.healthUrl && matchingConfigToken(config.value, site.url, site.url)) {
      return { ok: false, site, problem: { state: "unavailable", message: TOKEN_SITE_MISMATCH } };
    }
    chosen = selectToken({ configToken });
  }
  if (!chosen) {
    return { ok: false, site, problem: { state: "missing_token", message: MISSING_TOKEN } };
  }
  if (
    !isTokenPairedWithSite({
      tokenSource: chosen.source,
      savedUrl: input.savedUrl,
      savedHealthUrl: input.savedHealthUrl,
      env,
      site,
    })
  ) {
    return { ok: false, site, problem: { state: "unavailable", message: TOKEN_SITE_MISMATCH } };
  }
  return { ok: true, site, token: chosen.token };
}
