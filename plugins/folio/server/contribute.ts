import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import { createCanvasTakeoverController, registerCanvasTakeover } from "./canvas-takeover.js";
import { registerCanvas } from "./canvas/contribute.js";
import { registerCanvasHandoff } from "./handoff-rpc.js";
import { invalidSettingsStatus, probeFolioStatus } from "./probe.js";
import { buildFolioTools, sessionInjectionForOpen, type FolioToolDeps } from "./agent-tools.js";
import { createFolioTask, loadFolioCreateMeta } from "./create.js";
import { createTaskWithWake } from "./create-flow.js";
import { applyHostIdentity, readHostIdentity } from "./host.js";
import {
  classifyAgentArchiveAfterHook,
  classifyAgentCloseAfterHook,
  classifyAgentCreateAfterHook,
  classifyAgentTurnAfterHook,
  classifyWorkspaceArchiveAfterHook,
} from "./hook-filter.js";
import { CONFIG_URL_UNREADABLE, loadHostFolioConfig, needsConfigForUrl } from "./site.js";
import { createFolioSyncHub } from "./sync-hub.js";
import { appendTaskCard } from "./timeline.js";
import {
  addFolioTaskComment,
  closeFolioTask,
  loadFolioTaskDetail,
  updateFolioTask,
} from "./task-actions.js";
import { collectLocalTaskAgents, loadFolioTaskAgents, mergeTaskAgents } from "./task-agents.js";
import {
  buildTaskDetailViewModel,
  loadFolioTaskDetail as loadFolioTaskWorkbench,
} from "./task-detail.js";
import {
  fetchFolioAttachmentBytes,
  hydrateFolioTimelineItem,
} from "./timeline-proxy.js";
import { fetchFolioAttachmentHtml } from "./attachment-html.js";
import {
  decideFolioReviewBrief,
  executeOrdinaryTaskAction,
  loadFolioReviewBriefDetail,
  loadFolioReviewBriefList,
  updateFolioReviewBriefAnnotationStatus,
} from "./review-briefs.js";
import { createWakeService } from "./wake-service.js";
import { createWakeStore } from "./wake-store.js";
import { createWorkspaceStatesHub } from "./workspace-states.js";
import {
  folioBoardRpc,
  folioBoardStateSub,
  folioCreateMetaRpc,
  folioCreateTaskRpc,
  folioSettings,
  folioStatusRpc,
  folioTaskCloseRpc,
  folioTaskCommentRpc,
  folioTaskDetailRpc,
  folioTaskUpdateRpc,
  folioTemplateShortcutsSub,
  folioWakeAttachRpc,
} from "../shared/contract.js";
import { buildSlashCommandSnapshots } from "../shared/template-shortcuts.js";
import { folioTaskAgentsRpc } from "../shared/task-agents.js";
import { folioTaskWorkbenchRpc } from "../shared/task-detail.js";
import {
  folioAttachmentBytesRpc,
  folioTimelineHydrateRpc,
} from "../shared/timeline-cards.js";
import {
  folioAttachmentHtmlRpc,
  folioOrdinaryTaskActionRpc,
  folioReviewBriefAnnotationStatusRpc,
  folioReviewBriefDecideRpc,
  folioReviewBriefDetailRpc,
  folioReviewBriefListRpc,
} from "../shared/review-brief.js";
import { pickAttachFields, taskCardData } from "../shared/create.js";
import { folioWorkspaceStatesSub } from "../shared/workspace-states.js";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(folioSettings);
  let canvasSettingsSig: string | null = null;
  const takeover = createCanvasTakeoverController({ readSettings: async () => {
    const read = await settings.read();
    if (canvasSettingsSig === null) canvasSettingsSig = read.status === "ready" ? JSON.stringify(read.values.canvas ?? null) : "invalid";
    return read.status === "ready"
      ? { status: "ready", revision: createHash("sha256").update(JSON.stringify(read.values.canvas ?? null)).digest("hex"), canvas: read.values.canvas }
      : { status: "unavailable", error: read.error };
  } });
  const offCanvasRuntime = registerCanvasTakeover(server, takeover);
  const canvas = registerCanvas(server, takeover);
  const readSyncSettings = async () => {
    const read = await settings.read();
    if (read.status !== "ready") return { status: "invalid" as const, error: read.error };
    return {
      status: "ready" as const,
      values: {
        url: read.values.url,
        healthUrl: read.values.healthUrl,
        token: read.values.token,
      },
    };
  };
  const syncHub = createFolioSyncHub({
    readSettings: readSyncSettings,
    env: process.env,
  });
  let handoffAuthGeneration = 0;
  let handoffAuthSignature: string | undefined;
  const recordAuthSettings = (values: { url: string; healthUrl: string; token: string } | null) => {
    const signature = values ? JSON.stringify([values.url, values.healthUrl, values.token]) : "invalid";
    if (handoffAuthSignature !== signature) {
      handoffAuthSignature = signature;
      handoffAuthGeneration += 1;
    }
    return handoffAuthGeneration;
  };
  let observedAuthGeneration = 0;
  const offSettingsSync = settings.subscribe((state) => {
    const nextGeneration = recordAuthSettings(state.status === "ready" ? state.values : null);
    if (observedAuthGeneration && nextGeneration !== observedAuthGeneration) {
      syncHub.onSettingsChanged();
    }
    observedAuthGeneration = nextGeneration;
    const nextCanvas = state.status === "ready" ? JSON.stringify(state.values.canvas ?? null) : "invalid";
    if (canvasSettingsSig !== nextCanvas) {
      canvasSettingsSig = nextCanvas;
      canvas.invalidate();
      return takeover.onSettingsChanged();
    }
  });
  const workspaceStatesHub = createWorkspaceStatesHub({
    readSettings: readSyncSettings,
    syncHub,
    env: process.env,
  });
  const wakeStore = createWakeStore({ env: process.env });
  const wakeService = createWakeService({
    store: wakeStore,
    syncHub,
    env: process.env,
    resolveAccess: async () => {
      const access = await syncHub.getAccessForCurrentSite();
      if (!access.ok) {
        return { ok: false, message: access.problem.message };
      }
      return {
        ok: true,
        healthUrl: access.healthUrl,
        siteUrl: access.site.url,
        token: access.token,
      };
    },
  });
  const offHandoff = registerCanvasHandoff(server, canvas, { wakeService, readAccessSettings: async () => {
    const state = await settings.read();
    const values = state.status === "ready" ? state.values : null;
    const authGeneration = recordAuthSettings(values);
    return values ? { url: values.url, healthUrl: values.healthUrl, token: values.token, authGeneration } : null;
  } });
  void wakeService.start().catch((error: unknown) => {
    console.error("[folio] wake service start failed:", error instanceof Error ? error.message : String(error));
  });

  server.handle(folioWakeAttachRpc, async (_input, context) => {
    wakeService.capturePaseo(context.paseo);
    return { ok: true };
  });

  server.handle(folioStatusRpc, async (_input, context) => {
    wakeService.capturePaseo(context.paseo);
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
  server.handle(folioBoardRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    return syncHub.loadBoard({
      scope: input.scope,
      force: input.force,
    });
  });
  server.handle(folioBoardStateSub, (input, { paseo, push, signal }) => {
    wakeService.capturePaseo(paseo);
    const kind = input.kind === "board" ? "board" : "sidebar";
    return syncHub.subscribeBoardState(kind, (event) => {
      if (signal.aborted) return;
      void push(event).catch(() => {
        // Subscriber may have disconnected concurrently.
      });
    });
  });
  server.handle(folioCreateMetaRpc, async (_input, context) => {
    wakeService.capturePaseo(context.paseo);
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
  const createWithSettings = async (
    input: Parameters<typeof createFolioTask>[0]["input"],
    signal?: AbortSignal,
  ) => {
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, result: { state: "unavailable" as const, message: site.message } };
    }
    const outcome = await createFolioTask({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      input,
      signal,
    });
    if (outcome.result.state === "created") {
      syncHub.notifyMutation({ taskId: outcome.result.task.id });
    }
    return outcome;
  };
  server.handle(folioCreateTaskRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const enrichedInput = applyHostIdentity(input, await readHostIdentity(context.paseo));
    const outcome = await createTaskWithWake(
      { createTask: createWithSettings, wakeService },
      enrichedInput,
      { paseo: context.paseo, trustedToolCaller: false },
    );
    if (outcome.result.state !== "created" || !enrichedInput.agentId?.trim()) return outcome;
    const card = taskCardData({
      task: outcome.result.task,
      started: outcome.result.started,
      autoStart: outcome.result.autoStart,
      startError: outcome.result.startError,
      folioUrl: outcome.site.url,
      ...(outcome.result.wakeRegistered !== undefined ? { wakeEnabled: outcome.result.wakeRegistered } : {}),
      ...(outcome.result.wakeNote !== undefined ? { wakeNote: outcome.result.wakeNote } : {}),
      ...pickAttachFields(outcome.result),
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
  server.handle(folioTaskDetailRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, result: { state: "unavailable" as const, message: site.message } };
    }
    return loadFolioTaskDetail({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      taskId: input.taskId,
    });
  });
  server.handle(folioTaskCommentRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, result: { state: "unavailable" as const, message: site.message } };
    }
    const outcome = await addFolioTaskComment({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      taskId: input.taskId,
      body: input.body,
      kind: input.kind,
    });
    if (outcome.result.state === "ok") {
      syncHub.notifyMutation({ taskId: input.taskId });
    }
    return outcome;
  });
  server.handle(folioTaskUpdateRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, result: { state: "unavailable" as const, message: site.message } };
    }
    const outcome = await updateFolioTask({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      taskId: input.taskId,
      title: input.title,
      description: input.description,
      acceptanceCriteria: input.acceptanceCriteria,
      nextAction: input.nextAction,
      priority: input.priority,
    });
    if (outcome.result.state === "ok") {
      syncHub.notifyMutation({ taskId: input.taskId });
    }
    return outcome;
  });
  server.handle(folioTaskCloseRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, result: { state: "unavailable" as const, message: site.message } };
    }
    const outcome = await closeFolioTask({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      taskId: input.taskId,
      reason: input.reason,
      expectedRunId: input.expectedRunId,
    });
    if (outcome.result.state === "ok") {
      syncHub.notifyMutation({ taskId: input.taskId });
    }
    return outcome;
  });
  server.handle(folioTaskAgentsRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const taskId = input.taskId.trim();
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      const [localAgents, host] = await Promise.all([
        collectLocalTaskAgents({ paseo: context.paseo, taskId }).catch(() => []),
        readHostIdentity(context.paseo),
      ]);
      return mergeTaskAgents({
        taskId,
        currentAgentId: input.currentAgentId,
        hostLabel: host.hostLabel || host.hostId || "",
        folioUrl: "",
        folioState: "degraded",
        folioMessage: site.message,
        localAgents,
        folioDetail: null,
      });
    }
    return loadFolioTaskAgents({
      taskId,
      currentAgentId: input.currentAgentId,
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      paseo: context.paseo,
    });
  });

  server.handle(folioTaskWorkbenchRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const taskId = input.taskId.trim();
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      const [localAgents, host] = await Promise.all([
        collectLocalTaskAgents({ paseo: context.paseo, taskId }).catch(() => []),
        readHostIdentity(context.paseo),
      ]);
      return buildTaskDetailViewModel({
        taskId,
        hostLabel: host.hostLabel || host.hostId || "",
        folioUrl: "",
        folioState: "degraded",
        folioMessage: site.message,
        localAgents,
        folioDetail: null,
      });
    }
    return loadFolioTaskWorkbench({
      taskId,
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      paseo: context.paseo,
    });
  });

  server.handle(folioTimelineHydrateRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, result: { state: "unavailable" as const, message: site.message } };
    }
    return hydrateFolioTimelineItem({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      ...input,
      configRevision: read.revision,
    });
  });

  server.handle(folioAttachmentBytesRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const read = await settings.read();
    if (read.status !== "ready") {
      throw new Error(`[OFFLINE] ${invalidSettingsStatus(read.error).message}`);
    }
    return fetchFolioAttachmentBytes({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      ...input,
      configRevision: read.revision,
    });
  });

  server.handle(folioAttachmentHtmlRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, result: { state: "error" as const, code: "offline" as const, message: site.message } };
    }
    return fetchFolioAttachmentHtml({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      taskId: input.taskId,
      attachmentId: input.attachmentId,
      configRevision: read.revision,
      expectedSiteUrl: input.expectedSiteUrl,
      expectedApiUrl: input.expectedApiUrl,
      expectedSiteId: input.expectedSiteId,
      expectedConfigRevision: input.expectedConfigRevision,
    });
  });

  server.handle(folioReviewBriefListRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, result: { state: "unavailable" as const, message: site.message } };
    }
    return loadFolioReviewBriefList({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      taskId: input.taskId,
    });
  });

  server.handle(folioReviewBriefDetailRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, result: { state: "unavailable" as const, message: site.message } };
    }
    return loadFolioReviewBriefDetail({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      taskId: input.taskId,
      briefId: input.briefId,
      rev: input.rev,
      annotationFilter: input.annotationFilter,
    });
  });

  server.handle(folioReviewBriefDecideRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, result: { state: "unavailable" as const, message: site.message } };
    }
    const outcome = await decideFolioReviewBrief({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      ...input,
    });
    if (outcome.result.state === "ok") {
      syncHub.notifyMutation({ taskId: input.taskId });
    }
    return outcome;
  });

  server.handle(folioReviewBriefAnnotationStatusRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, result: { state: "unavailable" as const, message: site.message } };
    }
    const outcome = await updateFolioReviewBriefAnnotationStatus({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      taskId: input.taskId,
      briefId: input.briefId,
      annotationId: input.annotationId,
      status: input.status,
      expectedApiUrl: input.expectedApiUrl,
    });
    if (outcome.result.state === "ok") {
      syncHub.notifyMutation({ taskId: input.taskId });
    }
    return outcome;
  });

  server.handle(folioOrdinaryTaskActionRpc, async (input, context) => {
    wakeService.capturePaseo(context.paseo);
    const read = await settings.read();
    if (read.status !== "ready") {
      const site = invalidSettingsStatus(read.error);
      return { site, result: { state: "unavailable" as const, message: site.message } };
    }
    const outcome = await executeOrdinaryTaskAction({
      savedUrl: read.values.url,
      savedHealthUrl: read.values.healthUrl,
      savedToken: read.values.token,
      env: process.env,
      ...input,
    });
    if (outcome.result.state === "ok") {
      syncHub.notifyMutation({ taskId: input.taskId });
    }
    return outcome;
  });

  server.handle(folioWorkspaceStatesSub, (_input, { paseo, push, signal }) => {
    wakeService.capturePaseo(paseo);
    const unsubscribe = workspaceStatesHub.subscribe(paseo, (event) => {
      if (signal.aborted) return;
      void push(event).catch(() => {
        // Subscriber may have disconnected concurrently.
      });
    });
    return () => {
      unsubscribe();
    };
  });

  server.handle(folioTemplateShortcutsSub, async (_input, { paseo, push, signal }) => {
    wakeService.capturePaseo(paseo);
    let lastSignature = "";
    const emit = async (state: Awaited<ReturnType<typeof settings.read>>) => {
      if (signal.aborted) return;
      const shortcuts =
        state.status === "ready"
          ? buildSlashCommandSnapshots(state.values.templateShortcuts)
          : [];
      const signature = JSON.stringify(shortcuts);
      if (signature === lastSignature && lastSignature !== "") return;
      lastSignature = signature;
      try {
        await push({ shortcuts });
      } catch {
        // Subscriber may have disconnected concurrently.
      }
    };
    const unsubscribe = settings.subscribe((state) => {
      void emit(state);
    });
    await emit(await settings.read());
    return () => {
      unsubscribe();
    };
  });

  const toolDeps: FolioToolDeps = {
    onPaseo: (paseo) => wakeService.capturePaseo(paseo),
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
    createTask: (input, signal, paseo) =>
      createTaskWithWake(
        { createTask: createWithSettings, wakeService },
        input,
        { signal, paseo, trustedToolCaller: true },
      ),
  };
  const baseTools = buildFolioTools(toolDeps);
  const offOpen = server.addHook("agent.open.before", async ({ request }, context) => {
    wakeService.capturePaseo(context?.paseo);
    const attaching = context?.paseo ? canvas.attach(request, context.paseo, context.signal) : Promise.resolve(null);
    const ordinary = sessionInjectionForOpen({
      request,
      readSettings: async () => {
        const read = await settings.read();
        if (read.status !== "ready") return null;
        return {
          enabled: read.values.enableAgentTools,
          shortcuts: read.values.templateShortcuts,
        };
      },
      deps: toolDeps,
      baseTools,
    });
    const [injection, localCanvas] = await Promise.all([ordinary, attaching]).catch((error) => {
      void attaching.then((pending) => pending?.finish(false));
      throw error;
    });
    if (context?.signal?.aborted) {
      localCanvas?.finish(false);
      return;
    }
    if (!injection && !localCanvas) return;
    const tools = [...request.tools];
    const names = new Set(tools.map((tool) => tool.name));
    for (const group of [localCanvas, injection]) {
      for (const tool of group?.tools ?? []) {
        if (names.has(tool.name)) continue;
        names.add(tool.name);
        tools.push(tool);
      }
    }
    const prompts = [localCanvas?.systemPrompt, injection?.systemPrompt].filter((value): value is string => Boolean(value));
    localCanvas?.finish(true);
    return {
      ...request,
      tools,
      ...(prompts.length
        ? {
            appendSystemPrompt: [
              ...(request.appendSystemPrompt ?? []),
              ...prompts,
            ],
          }
        : {}),
    };
  });
  const isKnownFolioWorkspace = (workspaceId: string) =>
    workspaceStatesHub.hasKnownWorkspace(workspaceId);
  const offCreate = server.addHook("agent.create.after", async (payload, context) => {
    wakeService.capturePaseo(context?.paseo);
    workspaceStatesHub.capturePaseo(context?.paseo);
    if (classifyAgentCreateAfterHook({ agent: payload.agent }) === "check_associations") {
      workspaceStatesHub.triggerAssociationCheck({ debounced: true });
    }
  });
  const offTurnBefore = server.addHook("agent.turn.before", async (_payload, context) => {
    wakeService.capturePaseo(context?.paseo);
    workspaceStatesHub.capturePaseo(context?.paseo);
  });
  const offTurnAfter = server.addHook("agent.turn.after", async (payload, context) => {
    wakeService.capturePaseo(context?.paseo);
    workspaceStatesHub.capturePaseo(context?.paseo);
    const decision = classifyAgentTurnAfterHook({
      agent: payload.agent,
      isKnownFolioWorkspace,
      isSseHealthy: syncHub.isSseHealthy(),
    });
    if (decision === "refresh_if_fallback") {
      syncHub.requestRefresh({ debounced: true });
    }
  });
  const offArchive = server.addHook("agent.archive.after", async (payload, context) => {
    canvas.close(payload.agent.id);
    wakeService.capturePaseo(context?.paseo);
    workspaceStatesHub.capturePaseo(context?.paseo);
    if (classifyAgentArchiveAfterHook({ agent: payload.agent, isKnownFolioWorkspace }) === "check_associations") {
      workspaceStatesHub.triggerAssociationCheck({ debounced: true });
    }
    await wakeService.onAgentArchived(payload.agent.id);
  });
  const offClose = server.addHook("agent.close.after", async (payload, context) => {
    canvas.close(payload.agent.id);
    wakeService.capturePaseo(context?.paseo);
    workspaceStatesHub.capturePaseo(context?.paseo);
    if (classifyAgentCloseAfterHook({ agent: payload.agent, isKnownFolioWorkspace }) === "check_associations") {
      workspaceStatesHub.triggerAssociationCheck({ debounced: true });
    }
  });
  const offWorkspaceCreate = server.addHook("workspace.create.after", async (_payload, context) => {
    wakeService.capturePaseo(context?.paseo);
    workspaceStatesHub.capturePaseo(context?.paseo);
    // An empty workspace has no Folio-labeled agent yet; agent.create.after handles association discovery.
  });
  const offWorkspaceArchive = server.addHook("workspace.archive.after", async (payload, context) => {
    canvas.closeWorkspace(payload.workspace.id);
    wakeService.capturePaseo(context?.paseo);
    workspaceStatesHub.capturePaseo(context?.paseo);
    if (classifyWorkspaceArchiveAfterHook({ workspaceId: payload.workspace.id, isKnownFolioWorkspace }) === "check_associations") {
      workspaceStatesHub.triggerAssociationCheck({ debounced: true });
    }
  });
  return async () => {
    offHandoff();
    offCanvasRuntime();
    canvas.dispose();
    offSettingsSync();
    offOpen();
    offCreate();
    offTurnBefore();
    offTurnAfter();
    offArchive();
    offClose();
    offWorkspaceCreate();
    offWorkspaceArchive();
    workspaceStatesHub.stop();
    wakeService.stop();
    syncHub.stop();
    await takeover.stop();
  };
}
