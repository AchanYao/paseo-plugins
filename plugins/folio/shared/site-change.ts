import type { FolioTemplateShortcut } from "./template-shortcuts.js";
import { normalizeFolioUrl } from "./url.js";

/** Preserves agent-tool and template-shortcut settings when saving site fields from the Folio page. */
export function buildSiteSaveValues(input: {
  url: string;
  healthUrl: string;
  token: string;
  previous: {
    enableAgentTools: boolean;
    templateShortcuts: readonly FolioTemplateShortcut[];
  };
}) {
  return {
    url: input.url,
    healthUrl: input.healthUrl,
    token: input.token,
    enableAgentTools: input.previous.enableAgentTools,
    templateShortcuts: [...input.previous.templateShortcuts],
  };
}

export const SITE_TOKEN_CLEARED =
  "站点已变更，已清空旧站点令牌；如新站点需要鉴权请填写对应令牌（或使用匹配的个人配置/环境变量）。";

function canonicalSite(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  const parsed = normalizeFolioUrl(trimmed, "Folio 地址");
  return parsed.ok ? parsed.url : trimmed;
}

export function nextSavedToken(input: {
  previousUrl: string;
  nextUrl: string;
  previousHealthUrl?: string;
  nextHealthUrl?: string;
  previousToken: string;
  typedToken: string;
  tokenEdited: boolean;
}): { token: string; cleared: boolean } {
  if (input.tokenEdited) return { token: input.typedToken.trim(), cleared: false };
  const siteChanged = canonicalSite(input.previousUrl) !== canonicalSite(input.nextUrl);
  const healthChanged = canonicalSite(input.previousHealthUrl ?? "") !== canonicalSite(input.nextHealthUrl ?? "");
  // Task reads go to the health-check address, so either address change drops the old token.
  if (siteChanged || healthChanged) {
    return { token: "", cleared: input.previousToken.trim().length > 0 };
  }
  return { token: input.previousToken, cleared: false };
}
