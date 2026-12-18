import type { PluginServerContext } from "@getpaseo/plugin/server";
import { invalidSettingsStatus, probeFolioStatus } from "./server/probe.js";
import { loadFolioBoard } from "./server/board.js";
import { buildFolioTools, toolsForSession } from "./server/agent-tools.js";
import { createFolioTask, loadFolioCreateMeta } from "./server/create.js";
import { applyHostIdentity, readHostIdentity } from "./server/host.js";
import { CONFIG_URL_UNREADABLE, loadHostFolioConfig, needsConfigForUrl } from "./server/site.js";
import { appendTaskCard } from "./server/timeline.js";
import {
  folioBoardRpc,
  folioCreateMetaRpc,
  folioCreateTaskRpc,
  folioSettings,
  folioStatusRpc,
} from "./shared/contract.js";
import { taskCardData } from "./shared/create.js";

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
  server.handle(folioCreateMetaRpc, async () => {
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, meta: { state: "unavailable" as const, message: site.message } };
    }
    return loadFolioCreateMeta({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
    });
  });
  server.handle(folioCreateTaskRpc, async (input, context) => {
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, result: { state: "unavailable" as const, message: site.message } };
    }
    const enrichedInput = applyHostIdentity(input, await readHostIdentity(context.paseo));
    const outcome = await createFolioTask({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      input: enrichedInput,
    });
    if (outcome.result.state !== "created" || !enrichedInput.agentId?.trim()) return outcome;
    const card = taskCardData({
      task: outcome.result.task,
      started: outcome.result.started,
      autoStart: outcome.result.autoStart,
      startError: outcome.result.startError,
      folioUrl: outcome.site.url,
    });
    const agentId = enrichedInput.agentId.trim();
    const timelineWarning = await appendTaskCard(
      (item) => context.paseo.agents.ref(agentId).timeline.append(item),
      card,
    );
    return {
      site: outcome.site,
      result: { ...outcome.result, timelineWarning },
    };
  });

  const tools = buildFolioTools({
    loadMeta: async (signal) => {
      const read = await settings.read();
      if (read.status !== "ready") {
        const site = invalidSettingsStatus(read.error);
        return { site, meta: { state: "unavailable" as const, message: site.message } };
      }
      return loadFolioCreateMeta({
        savedUrl: read.values.url,
        savedHealthUrl: read.values.healthUrl,
        savedToken: read.values.token,
        env: process.env,
        signal,
      });
    },
    createTask: async (input, signal) => {
      const read = await settings.read();
      if (read.status !== "ready") {
        const site = invalidSettingsStatus(read.error);
        return { site, result: { state: "unavailable" as const, message: site.message } };
      }
      return createFolioTask({
        savedUrl: read.values.url,
        savedHealthUrl: read.values.healthUrl,
        savedToken: read.values.token,
        env: process.env,
        input,
        signal,
      });
    },
  });
  const offHook = server.addHook("agent.open.before", async ({ request }) => {
    const attached = await toolsForSession({
      request,
      readEnabled: async () => {
        const read = await settings.read();
        return read.status === "ready" && read.values.enableAgentTools;
      },
      tools,
    });
    if (!attached) return;
    return { ...request, tools: [...request.tools, ...attached] };
  });
  return () => {
    offHook();
  };
}
