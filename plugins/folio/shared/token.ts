import { normalizeFolioUrl } from "./url.js";

export const FOLIO_PLUGIN_TOKEN_ENV = "FOLIO_PLUGIN_TOKEN";
export const FOLIO_TOKEN_ENV = "FOLIO_TOKEN";
export const FOLIO_CONFIG_PATH_ENV = "FOLIO_CONFIG_PATH";

export type TokenSource = "plugin_env" | "folio_env" | "settings" | "config";

function cleanToken(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const token = value.trim();
  if (!token || /[\u0000\r\n]/.test(token)) return null;
  return token;
}

export function selectToken(input: {
  pluginEnv?: string;
  folioEnv?: string;
  savedToken?: string;
  configToken?: string | null;
}): { token: string; source: TokenSource } | null {
  const plugin = cleanToken(input.pluginEnv);
  if (plugin) return { token: plugin, source: "plugin_env" };
  const folio = cleanToken(input.folioEnv);
  if (folio) return { token: folio, source: "folio_env" };
  const saved = cleanToken(input.savedToken);
  if (saved) return { token: saved, source: "settings" };
  const config = cleanToken(input.configToken ?? undefined);
  if (config) return { token: config, source: "config" };
  return null;
}

export function matchingConfigToken(value: unknown, _url: string, healthUrl: string): string | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  // Parsed JSON object. Arrays and null are already rejected.
  const record = value as Record<string, unknown>;
  const token = cleanToken(typeof record.token === "string" ? record.token : undefined);
  if (!token || typeof record.baseUrl !== "string") return null;
  const base = normalizeFolioUrl(record.baseUrl, "baseUrl");
  if (!base.ok) return null;
  // Always pair personal-config tokens with the actual API destination (`healthUrl`), never display-only `url`.
  if (base.url !== healthUrl) return null;
  return token;
}
