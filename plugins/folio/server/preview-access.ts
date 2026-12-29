import type { FolioStatus } from "../shared/contract.js";
import { normalizeRemotePreviewEndpoint } from "../shared/review-brief.js";
import { FOLIO_PLUGIN_TOKEN_ENV, FOLIO_TOKEN_ENV, matchingConfigToken, selectToken } from "../shared/token.js";
import { normalizeFolioUrl } from "../shared/url.js";
import type { AccessInput } from "./create.js";
import { loadHostFolioConfig } from "./site.js";

export type PreviewScopeExpectation = {
  configRevision?: string;
  expectedSiteUrl?: string;
  expectedApiUrl?: string;
  expectedSiteId?: string;
  expectedConfigRevision?: string;
};

export function isStalePreviewRequest(input: PreviewScopeExpectation): boolean {
  return Boolean(input.expectedConfigRevision && input.expectedConfigRevision !== input.configRevision);
}

export function previewSiteProblem(input: PreviewScopeExpectation, site: FolioStatus): string | null {
  const api = normalizeRemotePreviewEndpoint(input.expectedApiUrl);
  const display = normalizeRemotePreviewEndpoint(input.expectedSiteUrl);
  if ((input.expectedApiUrl && (!api || api !== normalizeRemotePreviewEndpoint(site.healthUrl))) ||
    (input.expectedSiteUrl && (!display || display !== normalizeRemotePreviewEndpoint(site.url)))) {
    return "当前 Folio 站点地址已变化，已停止本次预览请求，请刷新后重试。";
  }
  if (input.expectedSiteId && input.expectedSiteId !== (site.siteId ?? "")) {
    return "当前 Folio 站点身份（siteId）已变化，已停止本次预览请求，请刷新后重试。";
  }
  return null;
}

/**
 * INV-8: display/health-override values never authorize sending a saved preview token to a
 * different API base. Env tokens are daemon-configured; a saved token must match the actual API
 * base, and a personal-config token must match that base rather than only the display URL.
 */
export async function previewTokenBaseProblem(
  input: AccessInput,
  access: { site: FolioStatus; token: string },
): Promise<string | null> {
  const env = input.env ?? {};
  const preset = selectToken({
    pluginEnv: env[FOLIO_PLUGIN_TOKEN_ENV],
    folioEnv: env[FOLIO_TOKEN_ENV],
    savedToken: input.savedToken,
  });
  if (preset) {
    if (preset.source !== "settings") return null;
    const paired = normalizeFolioUrl(input.savedUrl, "令牌站点");
    const actual = normalizeFolioUrl(access.site.healthUrl, "实际 API 地址");
    if (!paired.ok || !actual.ok || paired.url !== actual.url) {
      return "保存的 Folio 令牌与当前实际 API 地址不匹配（健康覆盖/站点配置不同），未发送预览请求。";
    }
    return null;
  }
  const config = await loadHostFolioConfig({
    env,
    home: input.home,
    readFile: input.readFile,
  }).catch(() => ({ value: null, unreadable: true }));
  const configToken = matchingConfigToken(config.value, access.site.healthUrl, access.site.healthUrl);
  if (!configToken || configToken !== access.token) {
    return "个人配置中的 Folio 令牌与当前实际 API 地址不匹配，未发送预览请求。";
  }
  return null;
}
