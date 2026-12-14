import type { PluginServerContext } from "@getpaseo/plugin/server";
import { invalidSettingsStatus, probeFolioStatus } from "./server/probe.js";
import { loadFolioBoard } from "./server/board.js";
import { folioBoardRpc, folioSettings, folioStatusRpc } from "./shared/contract.js";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(folioSettings);
  server.handle(folioStatusRpc, async () => {
    const read = await settings.read();
    if (read.status !== "ready") return invalidSettingsStatus(read.error);
    return probeFolioStatus({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      env: process.env,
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
