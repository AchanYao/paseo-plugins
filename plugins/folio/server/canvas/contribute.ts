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
import { freezeSingleCardSelection } from "../canvas-snapshot.js";
import { buildCanvasTools, isFolioStageSession, toolsAndPromptForSession, type CanvasToolInjection } from "./agent-tools.js";
import { CanvasEventBus } from "./events.js";
import { StageCanvasExports, STAGE_EXPORT_BUDGET_MS } from "./stage-export.js";
import { CanvasStore } from "./storage.js";
import type { CanvasAdmission, CanvasSettingsController } from "./settings.js";

type Paseo = PluginHandlerContext["paseo"];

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
  withStore<T>(paseo: Paseo, storageGeneration: string, run: (store: CanvasStore) => Promise<T>): Promise<T>;
  isCurrent(storageGeneration: string): boolean;
  attach(request: PluginSessionOpenRequest, paseo: Paseo, signal?: AbortSignal): Promise<CanvasOpenContribution | null>;
  close(agentId: string): void;
  closeWorkspace(workspaceId: string): void;
  dispose(): void;
}

export function registerCanvas(server: PluginServerContext, settings: CanvasSettingsController): CanvasService {
  const scoped = new AsyncLocalStorage<CanvasAdmission>();
  const events = new CanvasEventBus();
  const exports = new StageCanvasExports();
  const sessions = new Map<string, { workspaceId?: string | null; committed: boolean }>();
  const invalidate = () => {
    exports.clear();
    events.clear();
  };
  const unsubscribe = settings.onFence(invalidate);
  const store = new CanvasStore(() => {
    const context = scoped.getStore();
    if (!context) throw new Error("画布操作未取得本机存储准入。");
    return context;
  }, () => scoped.getStore()!.assertCurrent());
  const runLocal = <T>(generation: string, run: () => Promise<T>, signal?: AbortSignal, assertSession?: () => void) =>
    settings.withStorage(generation, (storage) => scoped.run(assertSession ? {
      ...storage, assertCurrent() { storage.assertCurrent(); assertSession(); },
    } : storage, run), signal);
  const withStore: CanvasService["withStore"] = (_paseo, generation, run) => runLocal(generation, async () => {
    const result = await run(store);
    scoped.getStore()!.assertCurrent();
    return result;
  });
  const update = (type: "card-updated" | "annotations-updated", card: {
    workspaceId: string; cardId: string; latestVersion: number; updatedAt: string;
  }) => events.emit({ type, workspaceId: card.workspaceId, cardId: card.cardId, latestVersion: card.latestVersion, updatedAt: card.updatedAt });

  const exportCard = async (input: RpcInput<typeof canvasExportFolioAttachmentRpc>, paseo: Paseo,
    callerAgentId?: string, signal?: AbortSignal): Promise<CanvasStageReceipt> => {
    const controller = new AbortController();
    const deadline = performance.now() + STAGE_EXPORT_BUDGET_MS;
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
      return await Promise.race([expired.promise, (async (): Promise<CanvasStageReceipt> => {
        const { storageGeneration } = input;
        const { enabled, enableAgentTools, allowFolioStageAgents } = settings.snapshot();
        if (!settings.isCurrent(storageGeneration) || !enabled || !enableAgentTools || !allowFolioStageAgents || controller.signal.aborted) {
          return { state: "rejected", message: "当前画稿或阶段入库授权不可用，未发送。" };
        }
        const meta = await runLocal(storageGeneration, () => store.readCardMeta(input), controller.signal);
        if (!meta.ok) return { state: "rejected", message: "无法打开当前绑定画稿，未发送。" };
        const card = meta.value;
        const task = stageTaskIdSchema.safeParse(card.folioTaskId);
        if (!task.success || (callerAgentId && callerAgentId !== card.agentId)) {
          return { state: "rejected", message: "不是发起会话的绑定画布，未发送。" };
        }
        const host = await readHostIdentity(paseo);
        if (!settings.isCurrent(storageGeneration) || controller.signal.aborted || performance.now() >= deadline) {
          return { state: "rejected", message: "本机存储或阶段授权已变更，未发送。" };
        }
        submitted = true;
        return exports.submit({
          ...input, signal: controller.signal, deadline, bindingRevision, agentId: card.agentId, taskId: task.data,
          hostId: host.hostId ?? "", storageGeneration,
          async checkOwner() {
            const owner = await refreshCanvasOwner(paseo, input.workspaceId, card.agentId);
            return owner?.hostId === host.hostId && owner?.agent.status !== "closed" && owner?.agent.labels?.["folio.task_id"] === task.data;
          },
          isStillAuthorized: () => settings.isCurrent(storageGeneration),
          async prepare() {
            const batch = await runLocal(storageGeneration, () => freezeSingleCardSelection({
              store, ...input, agentId: card.agentId, includeAnnotations: false,
            }), controller.signal);
            const manifest = batch.manifests[0]!;
            const suffix = manifest.filename.slice(manifest.filename.lastIndexOf("."));
            const basename = input.filename?.trim().replace(/[^\p{L}\p{N} _.-]/gu, "-").replace(/^\.+|\.+$/g, "");
            const filename = !basename ? manifest.filename : basename.endsWith(suffix) ? basename : `${basename}${suffix}`;
            return { filename, mimeType: manifest.mimeType, bytes: batch.bytes[0]! };
          },
        });
      })()]);
    } catch {
      return { state: "rejected", message: "无法打开当前绑定画稿，未发送。" };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
  };

  server.handle(canvasGetCardRpc, (input, ctx) => withStore(ctx.paseo, input.storageGeneration, async () => {
    const card = await store.getCard(input.workspaceId, input.cardId, input.version);
    return { found: card !== null, card };
  }));
  server.handle(canvasGetAssetRpc, (input, ctx) => withStore(ctx.paseo, input.storageGeneration, async () => {
    const asset = await store.getAsset(input.workspaceId, input.cardId, input.assetId);
    if (!asset) throw new Error("未找到画布资产。");
    return asset.bytes;
  }));
  server.handle(canvasListCardsRpc, (input, ctx) => withStore(ctx.paseo, input.storageGeneration, async () => ({
    cards: (await store.listCards(input.workspaceId)).filter((card) => !input.agentId || card.agentId === input.agentId),
  })));
  server.handle(canvasAddAnnotationRpc, (input) => runLocal(input.storageGeneration, async () => {
    const result = await store.addAnnotation(input);
    if (settings.isCurrent(input.storageGeneration)) update("annotations-updated", result.card);
    return result;
  }));
  server.handle(canvasUpdateAnnotationRpc, (input) => runLocal(input.storageGeneration, async () => {
    const result = await store.updateAnnotation(input);
    if (settings.isCurrent(input.storageGeneration)) update("annotations-updated", result.card);
    return result;
  }));
  server.handle(canvasDeleteAnnotationRpc, (input) => runLocal(input.storageGeneration, async () => {
    const card = await store.deleteAnnotation(input);
    if (settings.isCurrent(input.storageGeneration)) update("annotations-updated", card);
    return { card };
  }));
  // The host's declarative composer picker only supplies {query}; capture the local
  // generation on arrival. This read-only picker is not a handoff source.
  server.handle(canvasSearchAttachmentsRpc, (input, ctx) => withStore(ctx.paseo, settings.snapshot().storageGeneration,
    async () => ({ items: await store.searchAttachmentItems(input.query) })));
  server.handle(canvasStorageInfoRpc, (input, ctx) => withStore(ctx.paseo, input.storageGeneration, () => store.getStorageInfo(input.workspaceId)));
  server.handle(canvasStageBindingRpc, (input, ctx) => withStore(ctx.paseo, input.storageGeneration, async () => {
    const meta = await store.readCardMeta(input);
    if (!meta.ok || meta.value.agentId !== input.agentId) return null;
    const parsed = stageTaskIdSchema.safeParse(meta.value.folioTaskId);
    if (!parsed.success) return null;
    return { taskId: parsed.data, ...exports.initialBinding(input.agentId, input.workspaceId, parsed.data) };
  }));
  server.handle(canvasExportFolioAttachmentRpc, (input, ctx) => exportCard(input, ctx.paseo));
  server.handle(canvasWatchCardSub, (input, { push, signal }) => {
    if (!settings.isCurrent(input.storageGeneration)) throw new Error("画布订阅已过期。");
    return events.subscribe(input.workspaceId, input.cardId, (event) => {
      if (!signal.aborted && settings.isCurrent(input.storageGeneration)) {
        void push({ ...event, storageGeneration: input.storageGeneration }).catch(() => undefined);
      }
    });
  });

  return {
    withStore,
    isCurrent: (generation) => settings.isCurrent(generation),
    async attach(request: PluginSessionOpenRequest, paseo: Paseo, signal?: AbortSignal) {
      if (request.purpose !== "interactive" || request.background) return null;
      if (signal?.aborted) return null;
      const before = settings.snapshot();
      const intent = { workspaceId: request.workspaceId, committed: false };
      sessions.set(request.agentId, intent);
      exports.close(request.agentId);
      let pendingCommit = false;
      try {
        const state = await settings.refresh();
        if (state.state !== "ready" || signal?.aborted || sessions.get(request.agentId) !== intent ||
            (before.state === "ready" && before.storageGeneration !== state.storageGeneration)) return null;
        const stage = isFolioStageSession(request);
        const lease = settings.toolLease(stage);
        if (!lease) return null;
        const host = await readHostIdentity(paseo);
        if (!host.hostId) return null;
        const assertSession = () => {
          if (!intent.committed || sessions.get(request.agentId) !== intent || settings.toolLease(stage) !== lease) {
            throw new Error("画布工具的存储或权限已变更，请安全重开此会话。");
          }
        };
        const tools = buildCanvasTools({
          store,
          events: { emit(event) {
            if (sessions.get(request.agentId) === intent && settings.toolLease(stage) === lease) events.emit(event);
          } },
          async withAdmission(ctx, operation, run) {
            assertSession();
            if (ctx.signal.aborted || ctx.agent.background || ctx.agent.id !== request.agentId ||
                (ctx.agent.workspaceId ?? null) !== (request.workspaceId ?? null)) throw new Error("无法核实画布工具的发起会话。");
            const current = settings.snapshot();
            if (!settings.isCurrent(current.storageGeneration)) throw new Error("本地画布不可用。");
            const owner = request.workspaceId ? await refreshCanvasOwner(ctx.paseo, request.workspaceId, request.agentId) : null;
            const agent = request.workspaceId ? owner?.agent : (await ctx.paseo.agents.ref(request.agentId).refresh())?.agent;
            const hostId = request.workspaceId ? owner?.hostId : (await readHostIdentity(ctx.paseo)).hostId;
            const labels = agent?.labels ?? {};
            if (!agent || agent.id !== request.agentId || (agent.workspaceId ?? null) !== (request.workspaceId ?? null) ||
                agent.background || agent.archivedAt || agent.status === "closed" || hostId !== host.hostId ||
                isFolioStageSession({ labels }) !== stage) throw new Error("无法核实画布工具的发起会话。");
            assertSession();
            const task = stageTaskIdSchema.safeParse(labels["folio.task_id"]);
            return runLocal(current.storageGeneration, async () => {
              const result = await run(task.success ? task.data : undefined);
              if (operation === "read") scoped.getStore()!.assertCurrent();
              return result;
            }, ctx.signal, assertSession);
          },
          async exportCard(input, ctx) {
            try {
              assertSession();
              if (!stage || ctx.agent.id !== request.agentId || ctx.agent.background || !request.workspaceId ||
                  ctx.agent.workspaceId !== request.workspaceId) throw new Error("invalid stage caller");
            } catch {
              return { state: "rejected", message: "阶段入库授权已改变；未发送。" };
            }
            return exportCard({ ...input, workspaceId: request.workspaceId, storageGeneration: state.storageGeneration },
              ctx.paseo, ctx.agent.id, ctx.signal);
          },
        });
        const attached = await toolsAndPromptForSession({ request, readPolicy: async () => state, tools });
        if (!attached || signal?.aborted || !settings.isCurrent(state.storageGeneration) || sessions.get(request.agentId) !== intent) return null;
        pendingCommit = true;
        return {
          ...attached,
          finish(commit) {
            if (sessions.get(request.agentId) !== intent) return;
            if (!commit || signal?.aborted || !settings.isCurrent(state.storageGeneration)) {
              sessions.delete(request.agentId);
              return;
            }
            intent.committed = true;
            exports.record(request, host.hostId!, state.storageGeneration, state.storageRoot!,
              attached.tools.some((tool) => tool.name === "canvas_export_folio_attachment"));
          },
        };
      } catch {
        return null;
      } finally {
        if (!pendingCommit && sessions.get(request.agentId) === intent) sessions.delete(request.agentId);
      }
    },
    close(agentId: string) {
      sessions.delete(agentId);
      exports.close(agentId);
    },
    closeWorkspace(workspaceId: string) {
      for (const [agentId, intent] of sessions) {
        if (intent.workspaceId === workspaceId) sessions.delete(agentId);
      }
      exports.closeWorkspace(workspaceId);
    },
    dispose() {
      unsubscribe();
      sessions.clear();
      invalidate();
    },
  };
}
