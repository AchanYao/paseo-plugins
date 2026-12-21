import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ChatCardImageCache } from "./server/cache.js";
import { copyPngToClipboard } from "./server/clipboard.js";
import { probeRendererRuntime, renderChatCardPages } from "./server/renderer.js";
import { fetchAgentConversation } from "./server/timeline.js";
import {
  chatCardCopyImageRpc,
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

  server.handle(chatCardCopyImageRpc, async (input) => {
    const safePath = await cache.resolveSafeImagePath(input.imageId);
    if (!safePath) {
      return {
        copied: false,
        reason: "not_found" as const,
        error: "图片不存在或已被清理，请重新生成",
      };
    }
    return copyPngToClipboard(safePath);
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
      clipboardSupported: process.platform === "darwin",
      cacheDir: stats.cacheDir,
      cachedImageCount: stats.cachedImageCount,
      ...runtime,
    };
  });

  return () => {};
}
