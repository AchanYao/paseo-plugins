import type { FolioStatus } from "../shared/contract.js";
import { FOLIO_PLUGIN_TOKEN_ENV, FOLIO_TOKEN_ENV, matchingConfigToken, selectToken } from "../shared/token.js";
import { probeFolioStatus, type FetchLike } from "./probe.js";
import { CONFIG_URL_UNREADABLE, loadHostFolioConfig, needsConfigForUrl } from "./site.js";

export const MISSING_TOKEN =
  "还没有可用的 Folio 访问令牌。可以在插件设置里保存，或为这个守护进程设置 FOLIO_PLUGIN_TOKEN 或 FOLIO_TOKEN。也可以使用 FOLIO_CONFIG_PATH 或 ~/.config/folio/config.json，但只有里面的 baseUrl 与当前站点地址或健康检查地址一致时才会采用。";

export const CONFIG_UNREADABLE =
  "无法读取 Folio 个人配置，也没有插件设置或环境变量 FOLIO_PLUGIN_TOKEN / FOLIO_TOKEN 里的访问令牌。";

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
    const configToken = matchingConfigToken(config.value, site.url, site.healthUrl);
    chosen = selectToken({ configToken });
  }
  if (!chosen) {
    return { ok: false, site, problem: { state: "missing_token", message: MISSING_TOKEN } };
  }
  return { ok: true, site, token: chosen.token };
}
