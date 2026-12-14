import type { PluginServerContext } from "@getpaseo/plugin/server";
import { invalidSettingsStatus, probeFolioStatus } from "./server/probe.js";
import { loadFolioBoard } from "./server/board.js";
import { CONFIG_URL_UNREADABLE, loadHostFolioConfig, needsConfigForUrl } from "./server/site.js";
import { folioBoardRpc, folioSettings, folioStatusRpc } from "./shared/contract.js";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(folioSettings);
  server.handle(folioStatusRpc, async () => {
    const read = await settings.read();
    if (read.status !== "ready") return invalidSettingsStatus(read.error);
    const env = process.env;
    let configBaseUrl: string | undefined;
    if (needsConfigForUrl(read.values.url, env)) {
      const config = await loadHostFolioConfig({ env });
      if (config.unreadable) {
        return {
          state: "error" as const,
          url: "",
          healthUrl: "",
          urlSource: "config" as const,
          demo: null,
          sdk: "",
          message: CONFIG_URL_UNREADABLE,
          checkedAt: new Date().toISOString(),
        };
      }
      configBaseUrl = config.baseUrl;
    }
    return probeFolioStatus({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      env,
      configBaseUrl,
    });
  });
  server.handle(folioBoardRpc, async () => {
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, tasks: { state: "unavailable" as const, message: site.message } };
    }
    return loadFolioBoard({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
    });
  });
  return () => {};
}
