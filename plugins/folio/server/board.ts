import type { FolioBoard } from "../shared/contract.js";
import { FOLIO_PLUGIN_TOKEN_ENV, FOLIO_TOKEN_ENV, matchingConfigToken, selectToken } from "../shared/token.js";
import { readPersonalConfig } from "./config.js";
import { probeFolioStatus, type FetchLike } from "./probe.js";
import { fetchTaskBoard } from "./tasks.js";

const MISSING_TOKEN =
  "还没有可用的 Folio 访问令牌。可以在插件设置里保存，或为这个守护进程设置 FOLIO_PLUGIN_TOKEN 或 FOLIO_TOKEN。也可以使用 FOLIO_CONFIG_PATH 或 ~/.config/folio/config.json，但只有里面的 baseUrl 与当前站点地址或健康检查地址一致时才会采用。";

const CONFIG_UNREADABLE =
  "无法读取 Folio 个人配置，也没有插件设置或环境变量 FOLIO_PLUGIN_TOKEN / FOLIO_TOKEN 里的访问令牌。";

export async function loadFolioBoard(input: {
  savedUrl: string;
  savedHealthUrl: string;
  savedToken: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  now?: () => Date;
  timeoutMs?: number;
  taskTimeoutMs?: number;
  readFile?: (path: string) => Promise<string>;
  home?: string;
}): Promise<FolioBoard> {
  const env = input.env ?? {};
  const site = await probeFolioStatus({
    savedUrl: input.savedUrl,
    savedHealthUrl: input.savedHealthUrl,
    env,
    fetchImpl: input.fetchImpl,
    now: input.now,
    timeoutMs: input.timeoutMs,
  });
  if (site.state !== "online") return { site, tasks: { state: "unavailable", message: site.message } };

  let chosen = selectToken({
    pluginEnv: env[FOLIO_PLUGIN_TOKEN_ENV],
    folioEnv: env[FOLIO_TOKEN_ENV],
    savedToken: input.savedToken,
  });
  if (!chosen) {
    const config = await readPersonalConfig({ env, home: input.home, readFile: input.readFile });
    if (config.status === "unreadable") return { site, tasks: { state: "missing_token", message: CONFIG_UNREADABLE } };
    const configToken = config.status === "ok" ? matchingConfigToken(config.value, site.url, site.healthUrl) : null;
    chosen = selectToken({ configToken });
  }
  if (!chosen) return { site, tasks: { state: "missing_token", message: MISSING_TOKEN } };

  const tasks = await fetchTaskBoard({
    healthUrl: site.healthUrl,
    token: chosen.token,
    fetchImpl: input.fetchImpl,
    timeoutMs: input.taskTimeoutMs,
  });
  return { site, tasks };
}
