import { createHash } from "node:crypto";
import type { PluginHandlerContext, PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { expect, it, vi } from "vitest";
import { StageCanvasExports } from "../server/canvas/stage-export.js";
import { registerCanvas } from "../server/canvas/contribute.js";
import { CanvasSettingsController, type CanvasSettingsRead } from "../server/canvas/settings.js";
import { DEFAULT_FOLIO_CANVAS_SETTINGS } from "../shared/canvas-settings.js";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";

const base = "https://folio.test";
const taskId = "tsk_original";
const old = "run_original";
const current = "run_following";
const agentId = "owner";
const stage = "tstg_physical";
const workspaceId = "wks_original";
const hostId = "srv_local";
const storageGeneration = "unchanged";
const storageRoot = "/test/canvas";
const filename = "crd_selected-v2.html";
const bytes = Buffer.from("<p>Second version</p>");
const payload = { filename, mimeType: "text/html", bytes };

function session(overrides: Partial<PluginSessionOpenRequest> = {}): PluginSessionOpenRequest {
  return {
    purpose: "interactive", reason: "resume", background: false, agentId, workspaceId, cwd: "/fixture", provider: "fixture",
    title: "Fixture", labels: { "folio.task_id": taskId, "folio.stage_id": "tstg_old_physical", "folio.run_id": old },
    metadata: {}, tools: [], mcpServers: {}, capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    env: { FOLIO_BASE_URL: base, FOLIO_TOKEN: "folio_run_fixture", FOLIO_TASK_ID: taskId, FOLIO_STAGE_RUN_ID: old }, ...overrides,
  };
}

function intent(overrides: { expectedRunId?: string; assetId?: string; storageGeneration?: string; signal?: AbortSignal; isStillAuthorized?: () => boolean; bindingRevision?: number } = {}) {
  return { workspaceId, taskId, agentId, hostId, storageGeneration, cardId: "crd_selected", version: 2, expectedRunId: old, bindingRevision: 1,
    checkOwner: async () => true, isStillAuthorized: () => true, prepare: async () => payload, ...overrides };
}

function site(options: {
  round?: string;
  owner?: string;
  injected?: boolean;
  postRound?: string;
  loseReceipt?: boolean;
  beforeCurrent?: () => void;
  postReject?: { status: number; code: string };
} = {}) {
  const sends: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (raw, init) => {
    const url = new URL(String(raw));
    expect(url.origin).toBe(base);
    expect(init).toMatchObject({ redirect: "manual", credentials: "omit" });
    expect(Object.entries(init?.headers ?? {}).find(([name]) => name.toLowerCase() === "authorization")?.[1]).toBe("Bearer folio_run_fixture");
    sends.push(url.pathname.split("/").at(-1)!);
    const round = options.round ?? old;
    const path = url.pathname.split("/");
    if (path.includes("runs")) return Response.json({ run: { id: path.at(-1), taskId, taskStageId: stage,
      kind: "agent", status: path.at(-1) === round ? "running" : "delivered", paseoAgentId: options.owner ?? agentId } });
    if (path.at(-1) === "context") {
      options.beforeCurrent?.();
      expect(url.search).toBe("?mode=stage");
      return Response.json({ task: { id: taskId, currentRunId: round, currentStageId: stage },
        currentRun: { id: round, taskStageId: stage, kind: "agent", status: "running" },
        currentStage: { id: stage, kind: "agent" }, rules: { folioMcpInjected: options.injected ?? true } });
    }
    expect(init?.method).toBe("POST");
    const multipart = Buffer.from(init?.body as Uint8Array).toString("utf8");
    expect(multipart).toContain(`name="file"; filename="${filename}"`);
    expect(multipart).toContain(bytes.toString());
    if (options.loseReceipt) throw new TypeError("synthetic disconnect");
    if (options.postReject) {
      return Response.json({ error: { code: options.postReject.code, message: "rejected" } }, { status: options.postReject.status });
    }
    return Response.json({ attachment: { id: "att_fixture", taskId, stageRunId: options.postRound ?? round, filename,
      mimeType: "text/html", sizeBytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } }, { status: 201 });
  });
  const service = new StageCanvasExports(fetch);
  service.record(session(), hostId, storageGeneration, storageRoot, true);
  return { service, sends };
}

it("issues one POST for concurrent same-round button/tool, preserves actual late-rebound attribution", async () => {
  const { service, sends } = site({ postRound: current });
  const a = service.submit(intent());
  const b = service.submit(intent());
  expect(await a).toEqual(await b);
  expect(await b).toMatchObject({ state: "uploaded", attachmentId: "att_fixture", expectedRunId: old, stageRunId: current });
  expect(sends).toEqual([old, "context", "attachments"]);
});

it("rejects known stale intent before a POST and allows a new explicit intent after verification", async () => {
  const { service, sends } = site({ round: current });
  expect(await service.submit(intent())).toMatchObject({ state: "rejected", currentRunId: current });
  expect(sends).toEqual([old, "context"]);
  expect(await service.submit(intent({ expectedRunId: current }))).toMatchObject({ state: "uploaded", stageRunId: current });
  expect(sends).toEqual([old, "context", current, "context", "attachments"]);
});

it.each([{ owner: "another-agent" }, { injected: false }])("zero POST for invalid proof %o", async (options) => {
  const { service, sends } = site(options);
  expect(await service.submit(intent())).toMatchObject({ state: "rejected" });
  expect(sends).toEqual([old, "context"]);
});

it("does not POST after local cancellation and never retries an unknown receipt on remount", async () => {
  const abort = new AbortController();
  const canceled = site({ beforeCurrent: () => abort.abort() });
  expect(await canceled.service.submit(intent({ signal: abort.signal }))).toMatchObject({ state: "rejected" });
  expect(canceled.sends).toEqual([old, "context"]);
  const lost = site({ loseReceipt: true });
  expect(await lost.service.submit(intent())).toMatchObject({ state: "unknown", taskId });
  lost.service.close(agentId);
  lost.service.record(session(), hostId, "new-generation", storageRoot, true);
  expect(await lost.service.submit(intent({ storageGeneration: "new-generation", bindingRevision: lost.service.revision }))).toMatchObject({ state: "unknown", taskId });
  expect(lost.sends).toEqual([old, "context", "attachments"]);
});

it("refuses only documented upload-route rejections and keeps gateway 4xx receipts unknown", async () => {
  const syntheticGateway = site({ postReject: { status: 422, code: "gateway_422" } });
  expect(await syntheticGateway.service.submit(intent())).toMatchObject({ state: "unknown", taskId });
  expect(syntheticGateway.sends).toEqual([old, "context", "attachments"]);

  const wrong403 = site({ postReject: { status: 403, code: "gateway_forbidden" } });
  expect(await wrong403.service.submit(intent())).toMatchObject({ state: "unknown", taskId });

  const wrong401 = site({ postReject: { status: 401, code: "gateway_auth" } });
  expect(await wrong401.service.submit(intent())).toMatchObject({ state: "unknown", taskId });

  const storageError = site({ postReject: { status: 502, code: "storage_unavailable" } });
  expect(await storageError.service.submit(intent())).toMatchObject({ state: "unknown", taskId });

  const forbidden = site({ postReject: { status: 403, code: "insufficient_permission" } });
  expect(await forbidden.service.submit(intent())).toMatchObject({ state: "rejected" });

  const unauthorized = site({ postReject: { status: 401, code: "agent_auth" } });
  expect(await unauthorized.service.submit(intent())).toMatchObject({ state: "rejected" });
});

it("has no network fallback for missing stage pair or forged card task", async () => {
  const { service, sends } = site();
  expect(await service.submit({ ...intent(), taskId: "tsk_forged" })).toMatchObject({ state: "rejected" });
  service.record(session({ env: {} }), hostId, storageGeneration, storageRoot, true);
  expect(await service.submit(intent())).toMatchObject({ state: "rejected" });
  expect(sends).toEqual([]);
});

it("reuses a settled item receipt but allows a different explicitly selected item", async () => {
  const { service, sends } = site();
  const original = await service.submit(intent());
  expect(original).toMatchObject({ state: "uploaded", expectedRunId: old });
  expect(await service.submit(intent())).toEqual(original);
  expect(await service.submit(intent({ assetId: "ast_aabbccddeeff" }))).toMatchObject({ state: "uploaded" });
  expect(sends).toEqual([old, "context", "attachments", old, "context", "attachments"]);
});

it("does not reuse an unrelated old-root receipt after switching storage", async () => {
  const { service, sends } = site();
  expect(await service.submit(intent())).toMatchObject({ state: "uploaded" });
  service.clear();
  service.record(session(), hostId, "other-root", "/test/other-canvas", true);
  expect(await service.submit(intent({ storageGeneration: "other-root", bindingRevision: service.revision }))).toMatchObject({ state: "uploaded" });
  expect(sends).toEqual([old, "context", "attachments", old, "context", "attachments"]);
});

it("does not attach tools from an open that completes after the same session closed", async () => {
  const storage = Promise.withResolvers<CanvasSettingsRead>();
  const settings = new CanvasSettingsController(() => storage.promise, { PASEO_HOME: await realpath(tmpdir()) });
  const handlers = { handle() {} } as unknown as PluginServerContext;
  const paseo = { hosts: { list: async () => ({ self: { serverId: hostId } }) } } as unknown as PluginHandlerContext["paseo"];
  const canvas = registerCanvas(handlers, settings);
  const waiting = canvas.attach(session(), paseo);
  canvas.close(agentId);
  storage.resolve({ status: "ready", values: { canvas: { ...DEFAULT_FOLIO_CANVAS_SETTINGS } } });
  try {
    expect(await waiting).toBeNull();
    expect((await canvas.attach(session(), paseo))?.tools.map((tool) => tool.name)).toContain("canvas_export_folio_attachment");
  } finally { canvas.dispose(); await settings.stop(); }
});
