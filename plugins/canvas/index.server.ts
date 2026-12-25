import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  buildCanvasTools,
  exportCanvasCardToFolio,
  isFolioStageSession,
  toolsAndPromptForSession,
  type AgentLabelReader,
} from "./server/agent-tools.js";
import { CanvasEventBus } from "./server/events.js";
import { FolioStageSessionRegistry, redactFolioSecrets } from "./server/folio-export.js";
import { CanvasStore, resolveCanvasBaseDir } from "./server/storage.js";
import {
  canvasAddAnnotationRpc,
  canvasDeleteAnnotationRpc,
  canvasExportFolioAttachmentRpc,
  canvasGetAssetRpc,
  canvasGetCardRpc,
  canvasListCardsRpc,
  canvasSearchAttachmentsRpc,
  canvasSettings,
  canvasStorageInfoRpc,
  canvasUpdateAnnotationRpc,
  canvasWatchCardSub,
} from "./shared/contract.js";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(canvasSettings);
  const events = new CanvasEventBus();
  const folioRegistry = new FolioStageSessionRegistry();
  const store = new CanvasStore(async () => {
    const read = await settings.read();
    if (read.status !== "ready") {
      return {
        ...resolveCanvasBaseDir({ savedStorageDir: "" }),
        error: `插件设置读取失败：${read.error}`,
      };
    }
    return resolveCanvasBaseDir({ savedStorageDir: read.values.storageDir });
  });

  server.handle(canvasGetCardRpc, async (input) => {
    const card = await store.getCard(input.workspaceId, input.cardId, input.version);
    return { found: card !== null, card };
  });

  server.handle(canvasGetAssetRpc, async (input) => {
    const asset = await store.getAsset(input.workspaceId, input.cardId, input.assetId);
    if (!asset) {
      throw new Error(`未找到画布资产 ${input.assetId}。`);
    }
    return asset.bytes;
  });

  server.handle(canvasListCardsRpc, async (input) => {
    const cards = await store.listCards(input.workspaceId);
    return { cards };
  });

  server.handle(canvasAddAnnotationRpc, async (input) => {
    const result = await store.addAnnotation(input);
    events.emit({
      type: "annotations-updated",
      workspaceId: result.card.workspaceId,
      cardId: result.card.cardId,
      latestVersion: result.card.latestVersion,
      updatedAt: result.card.updatedAt,
    });
    return result;
  });

  server.handle(canvasUpdateAnnotationRpc, async (input) => {
    const result = await store.updateAnnotation(input);
    events.emit({
      type: "annotations-updated",
      workspaceId: result.card.workspaceId,
      cardId: result.card.cardId,
      latestVersion: result.card.latestVersion,
      updatedAt: result.card.updatedAt,
    });
    return result;
  });

  server.handle(canvasDeleteAnnotationRpc, async (input) => {
    const card = await store.deleteAnnotation(input);
    events.emit({
      type: "annotations-updated",
      workspaceId: card.workspaceId,
      cardId: card.cardId,
      latestVersion: card.latestVersion,
      updatedAt: card.updatedAt,
    });
    return { card };
  });

  server.handle(canvasSearchAttachmentsRpc, async (input) => {
    const items = await store.searchAttachmentItems(input.query);
    return { items };
  });

  server.handle(canvasStorageInfoRpc, async (input) => {
    return store.getStorageInfo(input.workspaceId);
  });

  server.handle(canvasExportFolioAttachmentRpc, async (input, context) => {
    try {
      return await exportCanvasCardToFolio({
        store,
        workspaceId: input.workspaceId,
        cardId: input.cardId,
        version: input.version,
        assetId: input.assetId,
        filename: input.filename,
        folioRegistry,
        paseo: context?.paseo as AgentLabelReader | undefined,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(redactFolioSecrets(msg));
    }
  });

  server.handle(canvasWatchCardSub, (input, { push, signal }) => {
    return events.subscribe(input.workspaceId, input.cardId, (event) => {
      if (signal.aborted) return;
      void push(event).catch((err) => {
        if (!signal.aborted) {
          console.error("[canvas] subscription push failed:", err instanceof Error ? err.message : String(err));
        }
      });
    });
  });

  const tools = buildCanvasTools({ store, events, folioRegistry });
  const offHook = server.addHook("agent.open.before", async ({ request }, context) => {
    const attached = await toolsAndPromptForSession({
      request,
      readPolicy: async () => {
        const closed = { enableAgentTools: false, allowFolioStageAgents: false };
        if (context?.signal?.aborted) return closed;
        try {
          const read = await settings.read();
          // Re-check abort right after async read so an in-flight cancel never returns tools/prompt.
          if (context?.signal?.aborted) return closed;
          // Fail closed when settings are invalid/unreadable so a user who disabled tools is never overridden.
          if (read.status !== "ready") return closed;
          return {
            enableAgentTools: read.values.enableAgentTools === true,
            allowFolioStageAgents: read.values.allowFolioStageAgents === true,
          };
        } catch (err) {
          console.error(
            "[canvas] failed to read settings in agent.open.before; skipping tool injection:",
            err instanceof Error ? err.message : String(err),
          );
          return closed;
        }
      },
      tools,
    });
    if (context?.signal?.aborted) return;
    // Never touch cached credentials for history/background opens.
    if (request.purpose === "interactive" && !request.background) {
      if (isFolioStageSession(request) && attached) {
        folioRegistry.recordFromOpen(request);
      } else if (request.agentId) {
        folioRegistry.delete(request.agentId);
      }
    }
    if (!attached) return;
    return {
      ...request,
      tools: [...request.tools, ...attached.tools],
      ...(attached.systemPrompt
        ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), attached.systemPrompt] }
        : {}),
    };
  });

  const offCloseHook = server.addHook("agent.close.after", async ({ agent }) => {
    folioRegistry.delete(agent?.id);
  });
  const offArchiveHook = server.addHook("agent.archive.after", async ({ agent }) => {
    folioRegistry.delete(agent?.id);
  });

  return () => {
    offHook();
    offCloseHook();
    offArchiveHook();
    folioRegistry.clear();
    events.clear();
  };
}
