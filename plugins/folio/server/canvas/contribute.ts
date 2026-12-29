import { AsyncLocalStorage } from "node:async_hooks";
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginSessionOpenRequest, PluginServerContext } from "@getpaseo/plugin/server";
import {
  canvasAddAnnotationRpc, canvasDeleteAnnotationRpc, canvasExportFolioAttachmentRpc,
  canvasGetAssetRpc, canvasGetCardRpc, canvasListCardsRpc, canvasSearchAttachmentsRpc,
  canvasStageBindingRpc, canvasStorageInfoRpc, canvasUpdateAnnotationRpc, canvasWatchCardSub,
  stageTaskIdSchema, type CanvasStageReceipt,
} from "../../shared/canvas/contract.js";
import { readHostIdentity } from "../host.js";
import type { CanvasTakeoverController } from "../canvas-takeover.js";
import { freezeSingleCardSelection } from "../canvas-snapshot.js";
import { buildCanvasTools, isFolioStageSession, toolsAndPromptForSession, type CanvasToolInjection } from "./agent-tools.js";
import { CanvasEventBus } from "./events.js";
import { StageCanvasExports, STAGE_EXPORT_BUDGET_MS } from "./stage-export.js";
import { CanvasStore, type ResolvedBaseDir } from "./storage.js";

type Paseo = PluginHandlerContext["paseo"];
type Policy = { enableAgentTools: boolean; allowFolioStageAgents: boolean };

/** Prove a card/session relationship on this daemon, without listing other sessions. */
export async function refreshCanvasOwner(paseo: Paseo, workspaceId: string, agentId: string) {
  if (workspaceId.startsWith("cwd_") || !workspaceId || !agentId) return null;
  const [workspace, refreshed, host] = await Promise.all([
    paseo.workspaces.ref(workspaceId).refresh(),
    paseo.agents.ref(agentId).refresh(),
    readHostIdentity(paseo),
  ]);
  const agent = refreshed?.agent;
  if (!workspace || workspace.id !== workspaceId || workspace.archivingAt || workspace.background || !host.hostId ||
    !agent || agent.id !== agentId || agent.workspaceId !== workspaceId || agent.background || agent.archivedAt) return null;
  return { workspace, agent, hostId: host.hostId, hostLabel: host.hostLabel };
}

export type CanvasOpenContribution = CanvasToolInjection & { finish(commit: boolean): void };

export interface CanvasService {
  withStore<T>(paseo: Paseo, run: (store: CanvasStore) => Promise<T>): Promise<T>;
  attach(request: PluginSessionOpenRequest, paseo: Paseo, signal?: AbortSignal): Promise<CanvasOpenContribution | null>;
  close(agentId: string): void;
  closeWorkspace(workspaceId: string): void;
  invalidate(): void;
  dispose(): void;
}

export function registerCanvas(server: PluginServerContext, takeover: CanvasTakeoverController): CanvasService {
  const scoped = new AsyncLocalStorage<ResolvedBaseDir & { rootGeneration: string; policy: Policy }>();
  const events = new CanvasEventBus();
  const exports = new StageCanvasExports();
  const pendingOpens = new Map<string, { workspaceId?: string | null }>();
  let generation = 0;
  const invalidate = () => {
    generation += 1;
    pendingOpens.clear();
    exports.clear();
  };
  let writable = false;
  const unsubscribe = takeover.subscribeRuntime((state) => {
    const next = state.state === "active" && state.canWrite;
    if (writable && !next) invalidate();
    writable = next;
  });
  const store = new CanvasStore(() => {
    const context = scoped.getStore();
    if (!context) throw new Error("当前画布未取得存储写权。");
    return context;
  });
  const withStore = <T>(paseo: Paseo, run: (store: CanvasStore) => Promise<T>): Promise<T> =>
    takeover.withStorage(paseo, (storage) => scoped.run({
      baseDir: storage.baseDir, isCustom: storage.isCustom, rootGeneration: String(storage.rootGeneration),
      policy: storage.effectiveSettings,
    }, () => run(store)));
  const update = (type: "card-updated" | "annotations-updated", card: {
    workspaceId: string; cardId: string; latestVersion: number; updatedAt: string;
  }) => events.emit({ type, workspaceId: card.workspaceId, cardId: card.cardId, latestVersion: card.latestVersion, updatedAt: card.updatedAt });

  const exportCard = async (input: RpcInput<typeof canvasExportFolioAttachmentRpc>, paseo: Paseo,
    callerAgentId?: string, signal?: AbortSignal): Promise<CanvasStageReceipt> => {
    const controller = new AbortController();
    const deadline = performance.now() + STAGE_EXPORT_BUDGET_MS;
    const localEpoch = generation;
    const bindingRevision = exports.revision;
    const expired = Promise.withResolvers<CanvasStageReceipt>();
    let submitted = false;
    const abort = () => {
      controller.abort();
      // After admission only the executor knows whether the POST crossed the send boundary.
      if (!submitted) expired.resolve({ state: "rejected", message: "未能及时核对本机会话或画稿，未发送。" });
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, STAGE_EXPORT_BUDGET_MS);
    try {
      if (controller.signal.aborted) return await expired.promise;
      return await Promise.race([expired.promise, withStore(paseo, async (): Promise<CanvasStageReceipt> => {
        if (generation !== localEpoch || controller.signal.aborted) {
          return { state: "rejected", message: "本机存储或阶段授权已变更，未发送。" };
        }
        const { rootGeneration, policy } = scoped.getStore()!;
        const meta = await store.readCardMeta(input);
        if (!meta.ok || !policy.enableAgentTools || !policy.allowFolioStageAgents) {
          return { state: "rejected", message: "当前画稿或阶段入库授权不可用，未发送。" };
        }
        const card = meta.value;
        const task = stageTaskIdSchema.safeParse(card.folioTaskId);
        if (!task.success || (callerAgentId && callerAgentId !== card.agentId)) {
          return { state: "rejected", message: "不是发起会话的绑定画布，未发送。" };
        }
        const host = await readHostIdentity(paseo);
        if (controller.signal.aborted || performance.now() >= deadline) return { state: "rejected", message: "已超过本机核对时限，未发送。" };
        submitted = true;
        return exports.submit({
          ...input, signal: controller.signal, deadline, bindingRevision, agentId: card.agentId, taskId: task.data,
          hostId: host.hostId ?? "", storageGeneration: rootGeneration,
          async checkOwner() {
            const owner = await refreshCanvasOwner(paseo, input.workspaceId, card.agentId);
            return owner?.hostId === host.hostId && owner?.agent.status !== "closed" && owner?.agent.labels?.["folio.task_id"] === task.data;
          },
          isStillAuthorized: () => generation === localEpoch,
          async prepare() {
            const batch = await freezeSingleCardSelection({ store, ...input, agentId: card.agentId, includeAnnotations: false });
            const manifest = batch.manifests[0]!;
            const suffix = manifest.filename.slice(manifest.filename.lastIndexOf("."));
            const basename = input.filename?.trim().replace(/[^\p{L}\p{N} _.-]/gu, "-").replace(/^\.+|\.+$/g, "");
            const filename = !basename ? manifest.filename : basename.endsWith(suffix) ? basename : `${basename}${suffix}`;
            return { filename, mimeType: manifest.mimeType, bytes: batch.bytes[0]! };
          },
        });
      })]);
    } catch {
      return { state: "rejected", message: "无法打开当前绑定画稿，未发送。" };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  };

  server.handle(canvasGetCardRpc, (input, ctx) => withStore(ctx.paseo, async () => {
    const card = await store.getCard(input.workspaceId, input.cardId, input.version);
    return { found: card !== null, card };
  }));
  server.handle(canvasGetAssetRpc, (input, ctx) => withStore(ctx.paseo, async () => {
    const asset = await store.getAsset(input.workspaceId, input.cardId, input.assetId);
    if (!asset) throw new Error("未找到画布资产。");
    return asset.bytes;
  }));
  server.handle(canvasListCardsRpc, (input, ctx) => withStore(ctx.paseo, async () => ({
    cards: (await store.listCards(input.workspaceId)).filter((card) => !input.agentId || card.agentId === input.agentId),
  })));
  server.handle(canvasAddAnnotationRpc, (input, ctx) => withStore(ctx.paseo, async () => {
    const result = await store.addAnnotation(input);
    update("annotations-updated", result.card);
    return result;
  }));
  server.handle(canvasUpdateAnnotationRpc, (input, ctx) => withStore(ctx.paseo, async () => {
    const result = await store.updateAnnotation(input);
    update("annotations-updated", result.card);
    return result;
  }));
  server.handle(canvasDeleteAnnotationRpc, (input, ctx) => withStore(ctx.paseo, async () => {
    const card = await store.deleteAnnotation(input);
    update("annotations-updated", card);
    return { card };
  }));
  server.handle(canvasSearchAttachmentsRpc, (input, ctx) => withStore(ctx.paseo, async () => ({ items: await store.searchAttachmentItems(input.query) })));
  server.handle(canvasStorageInfoRpc, (input, ctx) => withStore(ctx.paseo, () => store.getStorageInfo(input.workspaceId)));
  server.handle(canvasStageBindingRpc, (input, ctx) => withStore(ctx.paseo, async () => {
    const meta = await store.readCardMeta(input);
    if (!meta.ok || meta.value.agentId !== input.agentId) return null;
    const parsed = stageTaskIdSchema.safeParse(meta.value.folioTaskId);
    if (!parsed.success) return null;
    return { taskId: parsed.data, ...exports.initialBinding(input.agentId, input.workspaceId, parsed.data) };
  }));
  server.handle(canvasExportFolioAttachmentRpc, (input, ctx) => exportCard(input, ctx.paseo));
  server.handle(canvasWatchCardSub, (input, { push, signal }) => events.subscribe(input.workspaceId, input.cardId, (event) => {
    if (!signal.aborted) void push(event).catch(() => undefined);
  }));

  const tools = buildCanvasTools({
    store, events,
    withAdmission: (ctx, run) => withStore(ctx.paseo, async () => {
      const read = scoped.getStore()!.policy;
      const agent = await ctx.paseo.agents.ref(ctx.agent.id).refresh();
      if (!read.enableAgentTools || ctx.agent.background || !agent || agent.agent.archivedAt ||
        (!read.allowFolioStageAgents && isFolioStageSession({ labels: agent.agent.labels ?? {} }))) {
        throw new Error("Canvas tool policy changed");
      }
      if (ctx.signal.aborted) throw new Error("Canvas tool canceled");
      return run();
    }),
    exportCard: (input, ctx) => exportCard({ ...input, workspaceId: ctx.agent.workspaceId ?? "" }, ctx.paseo, ctx.agent.id, ctx.signal),
  });

  return {
    withStore,
    async attach(request: PluginSessionOpenRequest, paseo: Paseo, signal?: AbortSignal) {
      if (request.purpose !== "interactive" || request.background) return null;
      if (signal?.aborted) return null;
      const seenGeneration = generation;
      const intent = { workspaceId: request.workspaceId };
      pendingOpens.set(request.agentId, intent);
      exports.close(request.agentId);
      let pendingCommit = false;
      try {
        const storage = await takeover.resolveStorage(paseo);
        if (!storage.ok) return null;
        const host = await readHostIdentity(paseo);
        const attached = await toolsAndPromptForSession({ request, readPolicy: async () => storage.effectiveSettings, tools });
        if (!attached || signal?.aborted || generation !== seenGeneration || pendingOpens.get(request.agentId) !== intent) return null;
        pendingCommit = true;
        return {
          ...attached,
          finish(commit) {
            if (pendingOpens.get(request.agentId) !== intent) return;
            pendingOpens.delete(request.agentId);
            if (!commit || signal?.aborted || generation !== seenGeneration) return;
            exports.record(request, host.hostId ?? "", String(storage.rootGeneration),
              attached.tools.some((tool) => tool.name === "canvas_export_folio_attachment"));
          },
        };
      } catch {
        return null;
      } finally {
        if (!pendingCommit && pendingOpens.get(request.agentId) === intent) pendingOpens.delete(request.agentId);
      }
    },
    close(agentId: string) {
      pendingOpens.delete(agentId);
      exports.close(agentId);
    },
    closeWorkspace(workspaceId: string) {
      for (const [agentId, intent] of pendingOpens) {
        if (intent.workspaceId === workspaceId) pendingOpens.delete(agentId);
      }
      exports.closeWorkspace(workspaceId);
    },
    invalidate,
    dispose() {
      unsubscribe();
      invalidate();
    },
  };
}
