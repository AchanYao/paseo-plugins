import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ChatCardImageCache } from "./server/cache.js";
import { probeRendererRuntime, renderChatCardPages } from "./server/renderer.js";
import { fetchAgentConversation } from "./server/timeline.js";
import {
  chatCardGetMessagesRpc,
  chatCardRenderPngRpc,
  chatCardRuntimeStatusRpc,
  chatCardSettings,
  DEFAULT_CHAT_CARD_SETTINGS,
  type ChatCardSettingsValues,
} from "./shared/contract.js";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(chatCardSettings);
  const cache = new ChatCardImageCache();

  const readSettingsOrDefaults = async (): Promise<ChatCardSettingsValues> => {
    try {
      const state = await settings.read();
      if (state.status === "ready") {
        return state.values;
      }
    } catch {
      // fall back to safe defaults
    }
    return DEFAULT_CHAT_CARD_SETTINGS;
  };

  server.handle(chatCardGetMessagesRpc, async (input, { paseo }) => {
    return fetchAgentConversation(paseo, input.agentId);
  });

  server.handle(chatCardRenderPngRpc, async (input) => {
    const currentSettings = await readSettingsOrDefaults();
    return renderChatCardPages(input, cache, {
      playwrightNodePath: currentSettings.playwrightNodePath || undefined,
      chromiumExecutablePath: currentSettings.chromiumExecutablePath || undefined,
    });
  });

  server.handle(chatCardRuntimeStatusRpc, async () => {
    const currentSettings = await readSettingsOrDefaults();
    const runtime = probeRendererRuntime({
      playwrightNodePath: currentSettings.playwrightNodePath || undefined,
      chromiumExecutablePath: currentSettings.chromiumExecutablePath || undefined,
    });
    const stats = cache.getStats();
    return {
      platform: process.platform,
      cacheDir: stats.cacheDir,
      cachedImageCount: stats.cachedImageCount,
      ...runtime,
    };
  });

  return () => {};
}
