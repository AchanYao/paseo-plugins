import { FOLIO_BASE_URL_ENV, FOLIO_PLUGIN_URL_ENV } from "../shared/url.js";
import { readPersonalConfig } from "./config.js";

export const CONFIG_URL_UNREADABLE = "无法读取 Folio 个人配置，因此不能采用其中的站点地址。";

function filled(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function needsConfigForUrl(savedUrl: string, env: NodeJS.ProcessEnv): boolean {
  return !filled(env[FOLIO_PLUGIN_URL_ENV]) && !filled(savedUrl) && !filled(env[FOLIO_BASE_URL_ENV]);
}

export function configBaseUrlOf(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  // Parsed JSON object. Arrays and null are already rejected.
  const record = value as Record<string, unknown>;
  return typeof record.baseUrl === "string" ? record.baseUrl : undefined;
}

export async function loadHostFolioConfig(input: {
  env: NodeJS.ProcessEnv;
  home?: string;
  readFile?: (path: string) => Promise<string>;
}): Promise<{ baseUrl?: string; value: unknown | null; unreadable: boolean }> {
  const read = await readPersonalConfig(input);
  if (read.status === "absent") return { value: null, unreadable: false };
  if (read.status === "unreadable") return { value: null, unreadable: true };
  return { baseUrl: configBaseUrlOf(read.value), value: read.value, unreadable: false };
}
