import type { PluginServerContext } from "@getpaseo/plugin/server";
import { buildStudioTools, studioToolsAndPromptForSession } from "./server/agent-tools.js";
import { StudioScanner } from "./server/scanner.js";
import {
  studioInspectDeliverableRpc,
  studioListDeliverablesRpc,
  studioReviewSettings,
  studioRootsInfoRpc,
  studioSearchAttachmentsRpc,
} from "./shared/contract.js";
import { buildStudioAttachmentItem } from "./shared/review-card.js";
import { DEFAULT_STUDIO_SETTINGS } from "./shared/settings.js";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(studioReviewSettings);

  const scanner = new StudioScanner({
    loadSettings: async () => {
      const read = await settings.read();
      if (read.status !== "ready") {
        return {
          values: DEFAULT_STUDIO_SETTINGS,
          error: `Settings unreadable: ${read.error}`,
        };
      }
      return { values: read.values, error: null };
    },
  });

  const unsubscribeSettings = settings.subscribe(() => {
    scanner.invalidateCache();
  });

  server.handle(studioListDeliverablesRpc, async (input) => {
    return scanner.listDeliverables({
      source: input.source ?? "all",
      forceRefresh: input.forceRefresh ?? false,
    });
  });

  server.handle(studioInspectDeliverableRpc, async (input) => {
    return scanner.inspectDeliverable(input.bundleId, input.verifySha256 ?? false);
  });

  server.handle(studioRootsInfoRpc, async () => {
    return scanner.getRootsInfo();
  });

  server.handle(studioSearchAttachmentsRpc, async (input) => {
    const res = await scanner.listDeliverables({ source: "all" });
    const needle = input.query.trim().toLowerCase();
    const matched = res.deliverables
      .filter((item) => {
        if (!needle) return true;
        return `${item.title} ${item.slug} ${item.relativePath} ${item.bundleId}`.toLowerCase().includes(needle);
      })
      .slice(0, 20);
    return {
      items: matched.map((item) => buildStudioAttachmentItem(item)),
    };
  });

  const tools = buildStudioTools({ scanner });
  const offHook = server.addHook("agent.open.before", async ({ request }, context) => {
    const attached = await studioToolsAndPromptForSession({
      request,
      readEnabled: async () => {
        if (context?.signal?.aborted) return false;
        try {
          const read = await settings.read();
          return read.status === "ready" ? read.values.enableAgentTools : false;
        } catch (err) {
          console.error(
            "[studio-review] failed to read settings in agent.open.before; skipping tool injection:",
            err instanceof Error ? err.message : String(err),
          );
          return false;
        }
      },
      tools,
    });
    if (!attached) return;
    return {
      ...request,
      tools: [...request.tools, ...attached.tools],
      ...(attached.systemPrompt
        ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), attached.systemPrompt] }
        : {}),
    };
  });

  return () => {
    unsubscribeSettings();
    offHook();
    scanner.invalidateCache();
  };
}
