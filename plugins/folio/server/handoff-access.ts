import { matchingConfigToken, selectToken } from "../shared/token.js";
import { normalizeFolioUrl, resolveEndpoints } from "../shared/url.js";
import { loadHostFolioConfig, needsConfigForUrl } from "./site.js";

export type HandoffAccessSettings = { url: string; healthUrl: string; token: string; authGeneration: number };

/** Resolve one explicitly paired API identity without probing or falling back across addresses. */
export async function resolveCanvasHandoffAccess(settings: HandoffAccessSettings, env: NodeJS.ProcessEnv = process.env) {
  const preference = selectToken({ pluginEnv: env.FOLIO_PLUGIN_TOKEN, folioEnv: env.FOLIO_TOKEN, savedToken: settings.token });
  const config = needsConfigForUrl(settings.url, env) || !preference ? await loadHostFolioConfig({ env }) : null;
  const endpoint = resolveEndpoints({
    savedUrl: settings.url, savedHealthUrl: settings.healthUrl, envUrl: env.FOLIO_PLUGIN_URL,
    envHealthUrl: env.FOLIO_PLUGIN_HEALTH_URL, folioBaseUrl: env.FOLIO_BASE_URL, configBaseUrl: config?.baseUrl,
  });
  if (!endpoint.ok || endpoint.urlSource === "default") {
    return { ok: false as const, code: "unavailable", message: "尚未配置可用的 Folio API 地址。未发送画稿。" };
  }
  const chosen = preference ?? selectToken({ configToken: matchingConfigToken(config?.value, endpoint.healthUrl, endpoint.healthUrl) });
  if (!chosen || !chosen.token.startsWith("desk_")) {
    return { ok: false as const, code: "missing_token", message: "没有当前站点的普通 Folio 客户端令牌。未发送画稿。" };
  }
  if (chosen.source !== "config") {
    const pairedUrl = chosen.source === "settings" ? settings.url : chosen.source === "plugin_env" ? env.FOLIO_PLUGIN_URL : env.FOLIO_BASE_URL;
    const paired = normalizeFolioUrl(pairedUrl ?? "", "令牌站点");
    if (!paired.ok || paired.url !== endpoint.healthUrl) {
      return { ok: false as const, code: "site_changed", message: "当前 API 地址与令牌绑定的站点不同。未发送画稿。" };
    }
  }
  return {
    ok: true as const, apiUrl: endpoint.healthUrl, displayUrl: endpoint.url, token: chosen.token, authGeneration: settings.authGeneration,
  };
}
