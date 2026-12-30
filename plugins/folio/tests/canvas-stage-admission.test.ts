import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentToolContext, PluginHandlerContext, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { expect, it, vi } from "vitest";
import { registerCanvas, type CanvasOpenContribution } from "../server/canvas/contribute.js";
import { CanvasSettingsController } from "../server/canvas/settings.js";
import { CanvasStore } from "../server/canvas/storage.js";
import { DEFAULT_FOLIO_CANVAS_SETTINGS } from "../shared/canvas-settings.js";

const agentId = "agt_owner";
const workspaceId = "wks_source";
const taskId = "tsk_stage";
const runId = "run_stage";
const stageId = "tstg_stage";

async function withStage(test: (fixture: {
  open(): Promise<CanvasOpenContribution>;
  closeWorkspace(): void;
  stallStorage(): { waiting: Promise<void>; release(): void };
  revokeStage(): Promise<void>;
  input: { cardId: string; version: number; expectedRunId: string };
  context(signal: AbortSignal): AgentToolContext;
}) => Promise<void>) {
  const home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "folio-stage-test-"));
  const agent = { id: agentId, workspaceId, status: "idle", labels: { "folio.task_id": taskId } };
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "srv_local" }, hosts: [] }) },
    agents: { ref: () => ({ refresh: async () => ({ agent }) }) },
    workspaces: { ref: () => ({ refresh: async () => ({ id: workspaceId }) }) },
  } as unknown as PluginHandlerContext["paseo"];
  const values = { canvas: { ...DEFAULT_FOLIO_CANVAS_SETTINGS } };
  const read = async () => ({ status: "ready" as const, values });
  const settings = new CanvasSettingsController(read, { PASEO_HOME: home });
  const canvas = registerCanvas({ handle() {} } as unknown as PluginServerContext, settings);
  const request: PluginSessionOpenRequest = {
    purpose: "interactive", reason: "resume", background: false, agentId, workspaceId, cwd: home, provider: "fixture",
    title: "Stage", labels: { ...agent.labels, "folio.run_id": runId, "folio.stage_id": stageId },
    metadata: {}, tools: [], mcpServers: {}, capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    env: { FOLIO_BASE_URL: "https://folio.test", FOLIO_TOKEN: "folio_run_fixture", FOLIO_TASK_ID: taskId, FOLIO_STAGE_RUN_ID: runId },
  };
  try {
    const generation = (await settings.refresh()).storageGeneration;
    const card = await canvas.withStore(paseo, generation, (store) => store.createCard({
      workspaceId, agentId, folioTaskId: taskId, title: "Stage draft", html: "<p>Selected</p>",
    }));
    await test({
      async open() {
        const attached = await canvas.attach(request, paseo);
        if (!attached) throw new Error("fixture registration refused");
        return attached;
      },
      closeWorkspace() { canvas.closeWorkspace(workspaceId); },
      stallStorage() {
        const waiting = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        const withStorage = settings.withStorage.bind(settings);
        vi.spyOn(settings, "withStorage").mockImplementationOnce(async (generation, action, signal) => {
          waiting.resolve();
          await resume.promise;
          return withStorage(generation, action, signal);
        });
        return { waiting: waiting.promise, release: resume.resolve };
      },
      async revokeStage() {
        values.canvas.allowFolioStageAgents = false;
        await settings.apply(await read());
        expect(settings.snapshot()).toMatchObject({ state: "ready", allowFolioStageAgents: false });
      },
      input: { cardId: card.cardId, version: 1, expectedRunId: runId },
      context(signal) { return { paseo, signal, agent } as unknown as AgentToolContext; },
    });
  } finally {
    canvas.dispose();
    await settings.stop();
    vi.unstubAllGlobals();
    await fs.rm(home, { recursive: true, force: true });
  }
}

it.each(["preflight", "sent", "settings before POST", "settings after POST"])("settles stage export honestly when invalidated during %s", async (timing) => {
  const sent = timing === "sent" || timing === "settings after POST";
  const waiting = Promise.withResolvers<void>();
  const fetchGate = Promise.withResolvers<Response>();
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (raw: string, init: RequestInit) => {
    requests.push(init.method ?? "GET");
    const route = new URL(raw).pathname;
    if (!sent || route.endsWith("/attachments")) {
      waiting.resolve();
      return fetchGate.promise;
    }
    if (route.includes("/runs/")) return Response.json({ run: { id: runId, taskId, taskStageId: stageId, kind: "agent", status: "running", paseoAgentId: agentId } });
    return Response.json({ task: { id: taskId, currentRunId: runId, currentStageId: stageId },
      currentRun: { id: runId, taskStageId: stageId, kind: "agent", status: "running" }, currentStage: { id: stageId, kind: "agent" }, rules: { folioMcpInjected: true } });
  });
  await withStage(async ({ open, input, context, revokeStage }) => {
    const opened = await open();
    opened.finish(true);
    const tool = opened.tools.find((tool) => tool.name === "canvas_export_folio_attachment")!;
    const abort = new AbortController();
    const result = tool.execute(input, context(abort.signal));
    await waiting.promise;
    try {
      if (timing.startsWith("settings")) await revokeStage();
      else abort.abort();
      expect(await result).toMatchObject({ structuredContent: sent ? { state: "unknown", taskId } : { state: "rejected" } });
      expect(requests).toEqual(sent ? ["GET", "GET", "POST"] : ["GET"]);
    } finally { fetchGate.resolve(Response.json({}, { status: 503 })); }
  });
});

it("does not admit a prepared open until the hook commits it, and drops it on workspace archive", async () => {
  const fetch = vi.fn(async () => Response.json({ error: { code: "not_found" } }, { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  await withStage(async ({ open, closeWorkspace, input, context }) => {
    const pending = await open();
    const tool = pending.tools.find((entry) => entry.name === "canvas_export_folio_attachment")!;
    const caller = context(new AbortController().signal);
    expect(await tool.execute(input, caller)).toMatchObject({ structuredContent: { state: "rejected" } });
    pending.finish(false);
    const opened = await open();
    opened.finish(true);
    closeWorkspace();
    const committedTool = opened.tools.find((entry) => entry.name === "canvas_export_folio_attachment")!;
    expect(await committedTool.execute(input, caller)).toMatchObject({ structuredContent: { state: "rejected" } });
    expect(fetch).not.toHaveBeenCalled();
  });
});

it("does not borrow a replacement binding after a request paused in local storage", async () => {
  const fetch = vi.fn(async () => Response.json({ error: { code: "not_found" } }, { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  await withStage(async ({ open, closeWorkspace, stallStorage, input, context }) => {
    const opened = await open();
    opened.finish(true);
    const tool = opened.tools.find((entry) => entry.name === "canvas_export_folio_attachment")!;
    const gate = stallStorage();
    const request = tool.execute(input, context(new AbortController().signal));
    try {
      await gate.waiting;
      closeWorkspace();
      (await open()).finish(true);
    } finally { gate.release(); }
    expect(await request).toMatchObject({ structuredContent: { state: "rejected" } });
    expect(fetch).not.toHaveBeenCalled();
  });
});

it("never returns private HTML when the session closes during a local tool read", async () => {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const getCard = CanvasStore.prototype.getCard;
  const spy = vi.spyOn(CanvasStore.prototype, "getCard").mockImplementationOnce(async function (this: CanvasStore, ...input) {
    const result = await getCard.apply(this, input);
    reading.resolve();
    await release.promise;
    return result;
  });
  try {
    await withStage(async ({ open, closeWorkspace, input, context }) => {
      const opened = await open();
      opened.finish(true);
      const tool = opened.tools.find((entry) => entry.name === "canvas_read")!;
      const waiting = tool.execute({ cardId: input.cardId, version: 1 }, context(new AbortController().signal));
      await reading.promise;
      closeWorkspace();
      release.resolve();
      const result = await waiting;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.text).not.toContain("Selected");
    });
  } finally {
    release.resolve();
    spy.mockRestore();
  }
});
