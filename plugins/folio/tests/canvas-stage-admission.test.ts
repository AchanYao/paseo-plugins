import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentToolContext, PluginHandlerContext, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { expect, it, vi } from "vitest";
import { registerCanvas, type CanvasOpenContribution } from "../server/canvas/contribute.js";
import { createCanvasTakeoverController } from "../server/canvas-takeover.js";
import { CANVAS_WRITER_LEASE_FILE } from "../shared/canvas-takeover.js";

const agentId = "agt_owner";
const workspaceId = "wks_source";
const taskId = "tsk_stage";
const runId = "run_stage";
const stageId = "tstg_stage";

async function withStage(test: (fixture: {
  open(): Promise<CanvasOpenContribution>;
  closeWorkspace(): void;
  stallStorage(): { waiting: Promise<void>; release(): void };
  loseLease(): Promise<void>;
  input: { cardId: string; version: number; expectedRunId: string };
  context(signal: AbortSignal): AgentToolContext;
}) => Promise<void>) {
  const home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "folio-stage-test-"));
  const agent = { id: agentId, workspaceId, status: "idle", labels: { "folio.task_id": taskId } };
  const paseo = {
    config: { get: async () => ({ config: { plugins: {} } }) },
    hosts: { list: async () => ({ self: { serverId: "srv_local" }, hosts: [] }) },
    agents: { ref: () => ({ refresh: async () => ({ agent }) }) },
    workspaces: { ref: () => ({ refresh: async () => ({ id: workspaceId }) }) },
  } as unknown as PluginHandlerContext["paseo"];
  const takeover = createCanvasTakeoverController({ env: { PASEO_HOME: home },
    readSettings: async () => ({ status: "ready", revision: "clean" }) });
  const canvas = registerCanvas({ handle() {} } as unknown as PluginServerContext, takeover);
  const request: PluginSessionOpenRequest = {
    purpose: "interactive", reason: "resume", background: false, agentId, workspaceId, cwd: home, provider: "fixture",
    title: "Stage", labels: { ...agent.labels, "folio.run_id": runId, "folio.stage_id": stageId },
    metadata: {}, tools: [], mcpServers: {}, capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    env: { FOLIO_BASE_URL: "https://folio.test", FOLIO_TOKEN: "folio_run_fixture", FOLIO_TASK_ID: taskId, FOLIO_STAGE_RUN_ID: runId },
  };
  try {
    const card = await canvas.withStore(paseo, (store) => store.createCard({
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
        const withStorage = takeover.withStorage;
        vi.spyOn(takeover, "withStorage").mockImplementationOnce(async (owner, action) => {
          waiting.resolve();
          await resume.promise;
          return withStorage(owner, action);
        });
        return { waiting: waiting.promise, release: resume.resolve };
      },
      async loseLease() {
        await fs.unlink(path.join(home, "canvas-data", ".runtime", CANVAS_WRITER_LEASE_FILE));
        expect(await takeover.getRuntimeState(paseo)).toMatchObject({ canWrite: false, reason: "writer_lease_conflict" });
      },
      input: { cardId: card.cardId, version: 1, expectedRunId: runId },
      context(signal) { return { paseo, signal, agent } as unknown as AgentToolContext; },
    });
  } finally {
    canvas.dispose();
    await takeover.stop();
    vi.unstubAllGlobals();
    await fs.rm(home, { recursive: true, force: true });
  }
}

it.each(["preflight", "sent", "lease loss"])("settles stage export honestly when invalidated during %s", async (timing) => {
  const sent = timing === "sent";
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
  await withStage(async ({ open, input, context, loseLease }) => {
    const opened = await open();
    opened.finish(true);
    const tool = opened.tools.find((tool) => tool.name === "canvas_export_folio_attachment")!;
    const abort = new AbortController();
    const result = tool.execute(input, context(abort.signal));
    await waiting.promise;
    try {
      if (timing === "lease loss") await loseLease();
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
    expect(await tool.execute(input, caller)).toMatchObject({ structuredContent: { state: "rejected" } });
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
