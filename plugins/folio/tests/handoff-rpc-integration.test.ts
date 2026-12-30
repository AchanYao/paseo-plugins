import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CANVAS_CARD_TIMELINE_KIND } from "../shared/canvas/contract.js";
import {
  canvasHandoffAbandonRpc,
  canvasHandoffCandidatesRpc,
  canvasHandoffGetRpc,
  canvasHandoffPreflightRpc,
  canvasHandoffReconcileRpc,
  canvasHandoffRetryUploadsRpc,
  canvasHandoffStartRpc,
  canvasHandoffSubmitRpc,
  type CanvasHandoffGet,
  type CanvasHandoffPreflight,
  type CanvasHandoffSubmit,
} from "../shared/handoff.js";
import type { CanvasService } from "../server/canvas/contribute.js";
import { CanvasStore } from "../server/canvas/storage.js";
import type { HandoffAccessSettings } from "../server/handoff-access.js";
import { registerCanvasHandoff } from "../server/handoff-rpc.js";
import type { FetchLike } from "../server/handoff-transport.js";
import type { WakeService } from "../server/wake-service.js";

const HOST_ID = "host_fixture";
const WORKSPACE_ID = "wks_fixture";
const OTHER_WORKSPACE_ID = "wks_other";
const AGENT_ID = "agt_fixture";
const AGENT_B_ID = "agt_other";
const SITE_URL = "https://folio.example";
const TOKEN = "desk_fixture_token_123";
const ASSET_ID = "ast_0123456789ab";
const STORAGE_GEN = "gen_fixture_1";
const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
  0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
  0x0d, 0x0a, 0x2d, 0xb4,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44,
  0xae, 0x42, 0x60, 0x82,
]);
const PNG_DATA_URI = `data:image/png;base64,${Buffer.from(PNG_BYTES).toString("base64")}`;
const V2_HTML = `<!doctype html><html><body><h1>Chosen v2</h1><img data-canvas-asset="${ASSET_ID}" src="placeholder.png" alt="diagram"><p>Second version only</p></body></html>`;
const V3_HTML = "<!doctype html><html><body><h1>Unselected v3</h1><p>Latest version</p></body></html>";

const MANAGED_ENV = [
  "PASEO_HOME",
  "FOLIO_PLUGIN_TOKEN",
  "FOLIO_TOKEN",
  "FOLIO_PLUGIN_URL",
  "FOLIO_PLUGIN_HEALTH_URL",
  "FOLIO_BASE_URL",
  "FOLIO_CONFIG_PATH",
] as const;
const savedEnv = new Map<string, string | undefined>();
const initialFetch = globalThis.fetch;
const tempDirs: string[] = [];

beforeEach(() => {
  for (const key of MANAGED_ENV) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(async () => {
  globalThis.fetch = initialFetch;
  for (const key of MANAGED_ENV) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

type RpcHandler = (input: unknown, context: { paseo: unknown }) => unknown;

type RpcContract<Output> = {
  name: string;
  input: { parse(value: unknown): unknown };
  output: { parseAsync(value: unknown): Promise<Output> };
};

function createFakeServer() {
  const handlers = new Map<string, RpcHandler>();
  const server = {
    handle(contract: { name: string }, handler: RpcHandler) {
      handlers.set(contract.name, handler);
    },
  } as unknown as PluginServerContext;
  return { server, handlers };
}

async function callRpc<Output>(
  handlers: Map<string, RpcHandler>,
  contract: RpcContract<Output>,
  rawInput: unknown,
  paseo: PluginHandlerContext["paseo"],
): Promise<Output> {
  const handler = handlers.get(contract.name);
  if (!handler) throw new Error(`RPC handler not registered: ${contract.name}`);
  const parsedInput = contract.input.parse(rawInput);
  const output = await handler(parsedInput, { paseo });
  return contract.output.parseAsync(output);
}

type FakeWorkspace = {
  id: string;
  name: string;
  workspaceDirectory?: string;
  branch?: string;
  archivingAt?: string | null;
  background?: boolean;
};

type FakeAgent = {
  id: string;
  workspaceId: string;
  title: string;
  labels: Record<string, string>;
  background?: boolean;
  archivedAt?: string | null;
};

class FakePaseo {
  readonly workspaces = new Map<string, FakeWorkspace>();
  readonly agents = new Map<string, FakeAgent>();
  readonly timelines = new Map<string, unknown[]>();
  readonly appended: Array<{ agentId: string; item: unknown }> = [];
  readonly refetchCalls: Array<{ agentId: string; options: Record<string, unknown> }> = [];

  constructor(
    readonly hostId: string,
    readonly hostLabel: string,
  ) {}

  addWorkspace(input: FakeWorkspace): void {
    this.workspaces.set(input.id, {
      id: input.id,
      name: input.name,
      workspaceDirectory: input.workspaceDirectory ?? "/workspace",
      branch: input.branch ?? "main",
      ...(input.archivingAt !== undefined ? { archivingAt: input.archivingAt } : {}),
      ...(input.background !== undefined ? { background: input.background } : {}),
    });
  }

  addAgent(input: {
    id: string;
    workspaceId: string;
    title: string;
    labels?: Record<string, string>;
    background?: boolean;
    archivedAt?: string | null;
  }): void {
    this.agents.set(input.id, {
      id: input.id,
      workspaceId: input.workspaceId,
      title: input.title,
      labels: input.labels ?? {},
      background: input.background ?? false,
      archivedAt: input.archivedAt ?? null,
    });
  }

  setTimeline(agentId: string, entries: unknown[]): void {
    this.timelines.set(agentId, entries);
  }

  api(): PluginHandlerContext["paseo"] {
    const self = this;
    return {
      hosts: {
        list: async () => ({ self: { serverId: self.hostId, label: self.hostLabel } }),
      },
      workspaces: {
        ref: (workspaceId: string) => ({
          refresh: async () => self.workspaces.get(workspaceId) ?? null,
        }),
      },
      agents: {
        ref: (agentId: string) => ({
          refresh: async () => {
            const agent = self.agents.get(agentId);
            return agent ? { agent } : null;
          },
          timeline: {
            refetch: async (options: Record<string, unknown>) => {
              self.refetchCalls.push({ agentId, options });
              const entries = self.timelines.get(agentId) ?? [];
              return {
                epoch: "epoch_1",
                entries,
                hasOlder: false,
                startCursor: { epoch: "epoch_1", seq: entries.length + 1 },
                reset: false,
                staleCursor: false,
                gap: false,
              };
            },
            append: async (item: unknown) => {
              self.appended.push({ agentId, item });
              return { seq: self.appended.length, epoch: "epoch_1" };
            },
          },
        }),
      },
    } as unknown as PluginHandlerContext["paseo"];
  }
}

function jsonResponse(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function parseMultipart(bodyBytes: Uint8Array, contentType: string): { filename: string; mimeType: string; bytes: Uint8Array } {
  const boundaryMatch = /boundary=([^;]+)/.exec(contentType);
  if (!boundaryMatch?.[1]) throw new Error("missing multipart boundary");
  const boundary = boundaryMatch[1];
  const text = Buffer.from(bodyBytes).toString("latin1");
  const marker = 'name="file"; filename="';
  const markerIndex = text.indexOf(marker);
  if (markerIndex < 0) throw new Error("missing file field");
  const afterMarker = text.slice(markerIndex + marker.length);
  const nameEnd = afterMarker.indexOf('"');
  const filename = afterMarker
    .slice(0, nameEnd)
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\");
  const headerEnd = text.indexOf("\r\n\r\n");
  const partHeaders = text.slice(0, headerEnd);
  const mimeMatch = /Content-Type: ([^\r\n]+)/i.exec(partHeaders);
  const mimeType = (mimeMatch?.[1] ?? "").trim();
  const dataStart = headerEnd + 4;
  const endMarker = `\r\n--${boundary}--`;
  const dataEnd = text.indexOf(endMarker, dataStart);
  if (dataEnd < 0) throw new Error("missing multipart end");
  return { filename, mimeType, bytes: new Uint8Array(bodyBytes.subarray(dataStart, dataEnd)) };
}

type FakeAttachment = {
  id: string;
  taskId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  bytes: Uint8Array;
};

type FakeTask = {
  id: string;
  title: string;
  projectId: string;
  started: boolean;
  attachments: Map<string, FakeAttachment>;
};

type RecordedRequest = {
  method: string;
  url: string;
  origin: string;
  path: string;
  auth: string | undefined;
  headers: Record<string, string>;
  bodyText: string;
};

type UploadRecord = {
  taskId: string;
  attachmentId: string;
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
};

class FakeFolioSite {
  origin = SITE_URL;
  siteId = "site_1";
  tokenId = "tok_1";
  tokenValue = TOKEN;
  permissions = ["tasks:read", "tasks:write", "workflow:write"];
  tasks = new Map<string, FakeTask>();
  requests: RecordedRequest[] = [];
  createBodies: Array<{ body: Record<string, unknown>; headers: Record<string, string> }> = [];
  uploads: UploadRecord[] = [];
  startCalls: Array<{ taskId: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
  private taskSeq = 1;
  private attachmentSeq = 1;

  get posts(): RecordedRequest[] {
    return this.requests.filter((request) => request.method !== "GET");
  }

  fetchImpl: FetchLike = async (url, init) => {
    const method = (init.method ?? "GET").toUpperCase();
    const parsed = new URL(url);
    if (init.redirect !== "manual" || init.credentials !== "omit") {
      throw new Error("handoff transport must use manual redirects and omit credentials");
    }
    const headers: Record<string, string> = {};
    if (init.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers)) {
      for (const [key, value] of Object.entries(init.headers)) headers[key.toLowerCase()] = String(value);
    }
    const bodyBytes =
      init.body instanceof Uint8Array
        ? init.body
        : typeof init.body === "string"
          ? new TextEncoder().encode(init.body)
          : new Uint8Array();
    const bodyText =
      typeof init.body === "string"
        ? init.body
        : init.body instanceof Uint8Array
          ? Buffer.from(init.body).toString("utf8")
          : "";
    this.requests.push({
      method,
      url,
      origin: parsed.origin,
      path: parsed.pathname,
      auth: headers.authorization,
      headers,
      bodyText,
    });
    if (parsed.origin !== this.origin) {
      return jsonResponse(500, { error: { code: "unexpected_origin", message: "unexpected origin" } });
    }
    if (parsed.pathname === "/health") {
      if (headers.authorization) {
        return jsonResponse(401, { error: { code: "unexpected_auth", message: "health must not carry a token" } });
      }
      return jsonResponse(200, { ok: true, demo: false, sdk: "1.0.0", siteId: this.siteId });
    }
    if (parsed.pathname === "/api/agent/v1/token") {
      if (headers.authorization !== `Bearer ${this.tokenValue}`) {
        return jsonResponse(401, { error: { code: "agent_auth", message: "令牌无效" } });
      }
      return jsonResponse(200, { kind: "client", id: this.tokenId, permissions: [...this.permissions] });
    }
    if (parsed.pathname === "/api/agent/v1/tasks" && method === "POST") {
      if (headers.authorization !== `Bearer ${this.tokenValue}`) {
        return jsonResponse(401, { error: { code: "agent_auth", message: "令牌无效" } });
      }
      const body = JSON.parse(bodyText) as Record<string, unknown>;
      this.createBodies.push({ body, headers });
      const id = `tsk_${this.taskSeq++}`;
      const task: FakeTask = {
        id,
        title: String(body.title ?? ""),
        projectId: String(body.projectId ?? ""),
        started: false,
        attachments: new Map(),
      };
      this.tasks.set(id, task);
      return jsonResponse(201, {
        task: { id, title: task.title, projectId: task.projectId, projectName: "Project", status: "open", workflowState: "idle" },
        started: false,
      });
    }
    const uploadMatch = /^\/api\/agent\/v1\/tasks\/([^/]+)\/attachments$/.exec(parsed.pathname);
    if (uploadMatch && method === "POST") {
      if (headers.authorization !== `Bearer ${this.tokenValue}`) {
        return jsonResponse(401, { error: { code: "agent_auth", message: "令牌无效" } });
      }
      const taskId = decodeURIComponent(uploadMatch[1]!);
      const task = this.tasks.get(taskId);
      if (!task) return jsonResponse(404, { error: { code: "not_found", message: "任务不存在" } });
      const parsedUpload = parseMultipart(bodyBytes, headers["content-type"] ?? "");
      const mimeType = parsedUpload.mimeType.split(";")[0]!.trim().toLowerCase();
      const sha256 = createHash("sha256").update(parsedUpload.bytes).digest("hex");
      const id = `att_${this.attachmentSeq++}`;
      const attachment: FakeAttachment = {
        id,
        taskId,
        filename: parsedUpload.filename,
        mimeType,
        sizeBytes: parsedUpload.bytes.byteLength,
        sha256,
        bytes: parsedUpload.bytes,
      };
      task.attachments.set(id, attachment);
      this.uploads.push({ taskId, attachmentId: id, filename: attachment.filename, mimeType, bytes: parsedUpload.bytes });
      return jsonResponse(201, {
        attachment: {
          id,
          taskId,
          filename: attachment.filename,
          mimeType,
          sizeBytes: attachment.sizeBytes,
          sha256,
        },
      });
    }
    const startMatch = /^\/api\/agent\/v1\/tasks\/([^/]+)\/start$/.exec(parsed.pathname);
    if (startMatch && method === "POST") {
      if (headers.authorization !== `Bearer ${this.tokenValue}`) {
        return jsonResponse(401, { error: { code: "agent_auth", message: "令牌无效" } });
      }
      const taskId = decodeURIComponent(startMatch[1]!);
      const task = this.tasks.get(taskId);
      if (!task) return jsonResponse(404, { error: { code: "not_found", message: "任务不存在" } });
      const body = JSON.parse(bodyText) as Record<string, unknown>;
      this.startCalls.push({ taskId, body, headers });
      task.started = true;
      return jsonResponse(200, { task: { id: taskId, status: "open", workflowState: "running" } });
    }
    const downloadMatch = /^\/api\/agent\/v1\/tasks\/([^/]+)\/attachments\/([^/]+)$/.exec(parsed.pathname);
    if (downloadMatch && method === "GET") {
      if (headers.authorization !== `Bearer ${this.tokenValue}`) {
        return jsonResponse(401, { error: { code: "agent_auth", message: "令牌无效" } });
      }
      const taskId = decodeURIComponent(downloadMatch[1]!);
      const attachmentId = decodeURIComponent(downloadMatch[2]!);
      const attachment = this.tasks.get(taskId)?.attachments.get(attachmentId);
      if (!attachment) return jsonResponse(404, { error: { code: "not_found", message: "附件不存在" } });
      return new Response(new Uint8Array(attachment.bytes), {
        status: 200,
        headers: { "content-type": attachment.mimeType },
      });
    }
    const detailMatch = /^\/api\/agent\/v1\/tasks\/([^/]+)$/.exec(parsed.pathname);
    if (detailMatch && method === "GET") {
      if (headers.authorization !== `Bearer ${this.tokenValue}`) {
        return jsonResponse(401, { error: { code: "agent_auth", message: "令牌无效" } });
      }
      const taskId = decodeURIComponent(detailMatch[1]!);
      const task = this.tasks.get(taskId);
      if (!task) return jsonResponse(404, { error: { code: "not_found", message: "任务不存在" } });
      return jsonResponse(200, {
        task: {
          id: task.id,
          title: task.title,
          projectId: task.projectId,
          status: "open",
          workflowState: task.started ? "running" : "idle",
        },
        stages: task.started ? [{ id: "stg_1", kind: "agent", status: "active" }] : [],
        runs: [],
        attachments: [...task.attachments.values()].map((attachment) => ({
          id: attachment.id,
          taskId: attachment.taskId,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
          sha256: attachment.sha256,
        })),
      });
    }
    return jsonResponse(404, { error: { code: "not_found", message: "no route" } });
  };
}

type HarnessDirs = { home: string; paseoHome: string; canvasRoot: string };

type Harness = HarnessDirs & {
  store: CanvasStore;
  paseo: FakePaseo;
  site: FakeFolioSite;
  handlers: Map<string, RpcHandler>;
  wakeCalls: Array<Parameters<WakeService["registerWatch"]>[0]>;
  getAccess(): HandoffAccessSettings;
  setAccess(next: HandoffAccessSettings): void;
  getStorageGeneration(): string;
  setStorageGeneration(next: string): void;
  call<Output>(contract: RpcContract<Output>, input: unknown): Promise<Output>;
};

async function makeHarness(options: {
  permissions?: string[];
  token?: string;
  dirs?: HarnessDirs;
} = {}): Promise<Harness> {
  const dirs =
    options.dirs ??
    (await (async () => {
      const home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "folio-handoff-rpc-"));
      tempDirs.push(home);
      return {
        home,
        paseoHome: path.join(home, "paseo-home"),
        canvasRoot: path.join(home, "canvas-data"),
      };
    })());
  delete process.env.FOLIO_PLUGIN_TOKEN;
  delete process.env.FOLIO_TOKEN;
  delete process.env.FOLIO_PLUGIN_URL;
  delete process.env.FOLIO_PLUGIN_HEALTH_URL;
  delete process.env.FOLIO_BASE_URL;
  process.env.PASEO_HOME = dirs.paseoHome;
  process.env.FOLIO_CONFIG_PATH = path.join(dirs.home, "missing-folio-config.json");
  const store = new CanvasStore(() => ({ baseDir: dirs.canvasRoot, isCustom: false }));
  const site = new FakeFolioSite();
  if (options.permissions) site.permissions = [...options.permissions];
  globalThis.fetch = site.fetchImpl as unknown as typeof fetch;
  const paseo = new FakePaseo(HOST_ID, "Fixture Mac");
  paseo.addWorkspace({ id: WORKSPACE_ID, name: "Fixture Workspace" });
  paseo.addWorkspace({ id: OTHER_WORKSPACE_ID, name: "Other Workspace" });
  paseo.addAgent({ id: AGENT_ID, workspaceId: WORKSPACE_ID, title: "设计会话" });
  paseo.addAgent({ id: AGENT_B_ID, workspaceId: WORKSPACE_ID, title: "同区另一会话" });
  let access: HandoffAccessSettings = {
    url: SITE_URL,
    healthUrl: SITE_URL,
    token: options.token ?? TOKEN,
    authGeneration: 1,
  };
  let storageGeneration = STORAGE_GEN;
  const canvas: CanvasService = {
    withStore: async (_paseo, generation, run) => {
      if (generation !== storageGeneration) throw new Error("stale storage generation");
      return run(store);
    },
    isCurrent: (generation) => generation === storageGeneration,
    attach: async () => null,
    close: () => undefined,
    closeWorkspace: () => undefined,
    dispose: () => undefined,
  };
  const wakeCalls: Array<Parameters<WakeService["registerWatch"]>[0]> = [];
  const wakeService: Pick<WakeService, "registerWatch"> = {
    registerWatch: async (input) => {
      wakeCalls.push(input);
      return { registered: true, note: "已登记完成提醒。" };
    },
  };
  const { server, handlers } = createFakeServer();
  registerCanvasHandoff(server, canvas, {
    readAccessSettings: async () => access,
    wakeService,
  });
  return {
    ...dirs,
    store,
    paseo,
    site,
    handlers,
    wakeCalls,
    getAccess: () => access,
    setAccess: (next) => {
      access = next;
    },
    getStorageGeneration: () => storageGeneration,
    setStorageGeneration: (next) => {
      storageGeneration = next;
    },
    call: (contract, input) => callRpc(handlers, contract, input, paseo.api()),
  };
}

async function seedCard(
  store: CanvasStore,
  options: { workspaceId?: string; agentId?: string; title?: string; folioTaskId?: string } = {},
): Promise<string> {
  const workspaceId = options.workspaceId ?? WORKSPACE_ID;
  const agentId = options.agentId ?? AGENT_ID;
  const created = await store.createCard({
    workspaceId,
    agentId,
    title: options.title ?? "Prototype",
    html: "<!doctype html><html><body><h1>Initial v1</h1></body></html>",
    ...(options.folioTaskId ? { folioTaskId: options.folioTaskId } : {}),
    assets: [{ assetId: ASSET_ID, mimeType: "image/png", bytes: PNG_BYTES }],
  });
  await store.patchCard({ workspaceId, cardId: created.cardId, html: V2_HTML, summary: "第二版" });
  await store.patchCard({ workspaceId, cardId: created.cardId, html: V3_HTML, summary: "第三版" });
  return created.cardId;
}

async function addCardAnnotations(store: CanvasStore, cardId: string): Promise<void> {
  await store.addAnnotation({
    workspaceId: WORKSPACE_ID,
    cardId,
    version: 2,
    comment: "保留 v2 的导航栏",
    target: {
      kind: "box",
      label: "页头区域",
      rect: { x: 10, y: 20, width: 120, height: 32 },
    },
    timecodeSec: 12.5,
  });
  const resolved = await store.addAnnotation({
    workspaceId: WORKSPACE_ID,
    cardId,
    version: 2,
    comment: "已解决的旧意见",
    target: { kind: "semantic", label: "旧按钮", semanticId: "old-btn", rect: { x: 0, y: 0, width: 40, height: 20 } },
  });
  await store.updateAnnotation({
    workspaceId: WORKSPACE_ID,
    cardId,
    annotationId: resolved.annotation.id,
    status: "resolved",
  });
  await store.addAnnotation({
    workspaceId: WORKSPACE_ID,
    cardId,
    version: 3,
    comment: "v3 新增意见",
    target: { kind: "semantic", label: "v3 标题", semanticId: "v3-title", rect: { x: 0, y: 0, width: 100, height: 30 } },
  });
}

type ReadyPreflight = Extract<CanvasHandoffPreflight, { state: "ready" }>;

function readyPreflight(result: CanvasHandoffPreflight): ReadyPreflight {
  expect(result.state).toBe("ready");
  if (result.state !== "ready") throw new Error(`expected ready preflight, got ${result.state}: ${result.message}`);
  return result;
}

function readyOperation(result: CanvasHandoffSubmit): Extract<CanvasHandoffSubmit, { state: "ready" }>["operation"] {
  expect(result.state).toBe("ready");
  if (result.state !== "ready") throw new Error(`expected ready submission, got ${result.state}: ${result.message}`);
  return result.operation;
}

function readyGetOperation(result: CanvasHandoffGet): Extract<CanvasHandoffGet, { state: "ready" }>["operation"] {
  expect(result.state).toBe("ready");
  if (result.state !== "ready") throw new Error(`expected ready get, got ${result.state}: ${result.message}`);
  return result.operation;
}

function preflightInput(input: {
  cardId: string;
  version: number;
  includeNotes?: boolean;
  preflightGeneration?: number;
  storageGeneration?: string;
  source?: { workspaceId: string; agentId: string };
}) {
  return {
    ...(input.source ?? { workspaceId: WORKSPACE_ID, agentId: AGENT_ID }),
    preflightGeneration: input.preflightGeneration ?? 1,
    storageGeneration: input.storageGeneration ?? STORAGE_GEN,
    selections: [
      {
        cardId: input.cardId,
        version: input.version,
        includeNotes: input.includeNotes ?? false,
        originalAssetIds: [],
      },
    ],
  };
}

function submitInput(input: {
  id: string;
  cardId: string;
  version: number;
  includeNotes?: boolean;
  preflight: ReadyPreflight;
  preflightGeneration?: number;
  createInput?: Record<string, unknown>;
  expectedApiUrl?: string;
  expectedSiteUrl?: string;
  storageGeneration?: string;
  source?: { workspaceId: string; agentId: string };
}) {
  return {
    clientSubmissionId: input.id,
    source: input.source ?? { workspaceId: WORKSPACE_ID, agentId: AGENT_ID },
    storageGeneration: input.storageGeneration ?? STORAGE_GEN,
    preflightGeneration: input.preflightGeneration ?? 1,
    confirmationId: input.preflight.confirmationId!,
    expectedSiteUrl: input.expectedSiteUrl ?? SITE_URL,
    expectedApiUrl: input.expectedApiUrl ?? SITE_URL,
    createInput: input.createInput ?? { title: "Prototype handoff", projectId: "prj_1", autoStart: false },
    selections: [
      {
        cardId: input.cardId,
        version: input.version,
        includeNotes: input.includeNotes ?? false,
        originalAssetIds: [],
      },
    ],
    expectedSnapshotDigest: input.preflight.snapshotDigest,
  };
}

async function journalRecordFiles(paseoHome: string): Promise<string[]> {
  try {
    const dir = path.join(paseoHome, "folio-data", "canvas-handoff");
    const entries = await fs.readdir(dir);
    return entries.filter((name) => name.endsWith(".json") && !name.startsWith(".")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function timelineCardItem(pluginId: "folio" | "canvas", cardId: string, workspaceId = WORKSPACE_ID) {
  return {
    item: {
      type: "plugin",
      id: `canvas-card-${cardId}`,
      kind: CANVAS_CARD_TIMELINE_KIND,
      version: 1,
      pluginId,
      data: {
        cardId,
        workspaceId,
        title: "Card",
        initialVersion: 1,
        createdAt: "2026-12-28T00:00:00.000Z",
      },
    },
  };
}

describe("canvas handoff RPC integration", () => {
  it("delivers ordinary verified same-conversation old v2 HTML and version-scoped open notes end to end", async () => {
    const h = await makeHarness();
    const cardId = await seedCard(h.store);
    await addCardAnnotations(h.store, cardId);
    const preflight = readyPreflight(
      await h.call(canvasHandoffPreflightRpc, preflightInput({ cardId, version: 2, includeNotes: true, preflightGeneration: 7 })),
    );
    expect(preflight.source).toEqual({ workspaceId: WORKSPACE_ID, agentId: AGENT_ID });
    expect(preflight.preflightGeneration).toBe(7);
    expect(preflight.snapshotDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(preflight.confirmationId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(preflight.cards).toHaveLength(1);
    expect(preflight.cards[0]).toMatchObject({
      cardId,
      version: 2,
      title: "Prototype",
      state: "ready",
      openNoteCount: 1,
      imageCount: 1,
      originalImages: [],
    });
    const htmlFile = preflight.files.find((file) => file.kind === "html");
    const notesFile = preflight.files.find((file) => file.kind === "notes");
    expect(htmlFile).toBeTruthy();
    expect(notesFile).toBeTruthy();
    expect(htmlFile).toMatchObject({ cardId, version: 2, mimeType: "text/html" });
    expect(notesFile).toMatchObject({ cardId, version: 2, mimeType: "text/plain" });
    // Preflight only verifies the pinned site/token identity and never writes.
    expect(h.site.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      "GET /health",
      "GET /api/agent/v1/token",
    ]);
    expect(h.site.requests[0]?.auth).toBeUndefined();
    expect(h.site.requests[1]?.auth).toBe(`Bearer ${TOKEN}`);
    expect(await journalRecordFiles(h.paseoHome)).toEqual([]);

    const submitted = readyOperation(
      await h.call(
        canvasHandoffSubmitRpc,
        submitInput({
          id: "sub_old_v2_notes",
          cardId,
          version: 2,
          includeNotes: true,
          preflight,
          preflightGeneration: 7,
          createInput: {
            title: "Prototype v2 handoff",
            projectId: "prj_1",
            description: "请按选定的 v2 交付",
            acceptanceCriteria: "确认收到 v2 附件",
            priority: "high",
            templateId: "tpl_default",
            autoStart: true,
            wakeOnComplete: true,
          },
        }),
      ),
    );
    expect(submitted).toMatchObject({
      handoffId: "sub_old_v2_notes",
      clientSubmissionId: "sub_old_v2_notes",
      source: {
        workspaceId: WORKSPACE_ID,
        agentId: AGENT_ID,
        workspaceName: "Fixture Workspace",
        agentTitle: "设计会话",
      },
      site: { displayUrl: SITE_URL, apiUrl: SITE_URL, siteId: "site_1", projectId: "prj_1" },
      title: "Prototype v2 handoff",
      taskId: "tsk_1",
      taskUrl: `${SITE_URL}/tasks/tsk_1`,
      createState: "created",
      willStart: true,
      startState: "started",
      wakeRequested: true,
      wakeState: "registered",
      wakeMessage: "已登记完成提醒。",
      timelineMessage: "已写入来源对话。",
    });
    expect(submitted.files).toEqual([
      expect.objectContaining({
        kind: "html",
        cardId,
        version: 2,
        filename: htmlFile!.filename,
        mimeType: "text/html",
        byteLength: htmlFile!.byteLength,
        status: "uploaded",
        attachmentId: "att_1",
      }),
      expect.objectContaining({
        kind: "notes",
        cardId,
        version: 2,
        filename: notesFile!.filename,
        mimeType: "text/plain",
        byteLength: notesFile!.byteLength,
        status: "uploaded",
        attachmentId: "att_2",
      }),
    ]);

    expect(h.site.createBodies).toHaveLength(1);
    const createCall = h.site.createBodies[0]!;
    expect(createCall.headers["x-folio-source-server-id"]).toBe(HOST_ID);
    expect(createCall.headers["x-folio-source-agent-id"]).toBe(AGENT_ID);
    expect(createCall.body).toMatchObject({
      projectId: "prj_1",
      title: "Prototype v2 handoff",
      autoStart: false,
      acceptanceCriteria: "确认收到 v2 附件",
      priority: "high",
      templateId: "tpl_default",
    });
    expect(createCall.body).not.toHaveProperty("attachSession");
    expect(String(createCall.body.description)).toContain("请按选定的 v2 交付");
    expect(String(createCall.body.description)).toContain("Paseo 来源会话");
    expect(String(createCall.body.description)).toContain(`AgentId：${AGENT_ID}`);

    expect(h.site.uploads).toHaveLength(2);
    expect(h.site.uploads.map((upload) => upload.filename)).toEqual([htmlFile!.filename, notesFile!.filename]);
    const htmlUpload = h.site.uploads[0]!;
    const notesUpload = h.site.uploads[1]!;
    expect(htmlUpload.mimeType).toBe("text/html");
    expect(htmlUpload.bytes.byteLength).toBe(htmlFile!.byteLength);
    const htmlText = Buffer.from(htmlUpload.bytes).toString("utf8");
    expect(htmlText).toContain("Chosen v2");
    expect(htmlText).toContain(`src="${PNG_DATA_URI}"`);
    expect(htmlText).not.toContain("placeholder.png");
    expect(htmlText).not.toContain("Unselected v3");
    expect(notesUpload.mimeType).toBe("text/plain");
    expect(notesUpload.bytes.byteLength).toBe(notesFile!.byteLength);
    const notesText = Buffer.from(notesUpload.bytes).toString("utf8");
    expect(notesText).toContain(`cardId: ${cardId}`);
    expect(notesText).toContain("version: v2");
    expect(notesText).toContain("count: 1");
    expect(notesText).toContain("#1 [box] 页头区域");
    expect(notesText).toContain("定位: 区域=(10,20 120×32)");
    expect(notesText).toContain("时码: 00:12.5 (12.5s)");
    expect(notesText).toContain("正文: 保留 v2 的导航栏");
    expect(notesText).not.toContain("已解决的旧意见");
    expect(notesText).not.toContain("v3 新增意见");

    expect(h.site.startCalls).toHaveLength(1);
    expect(h.site.startCalls[0]).toMatchObject({ taskId: "tsk_1", body: { templateId: "tpl_default" } });
    expect(h.site.startCalls[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(h.site.startCalls[0]!.headers["x-folio-source-server-id"]).toBe(HOST_ID);
    expect(h.site.startCalls[0]!.headers["x-folio-source-agent-id"]).toBe(AGENT_ID);
    expect(h.site.posts.map((request) => request.path)).toEqual([
      "/api/agent/v1/tasks",
      "/api/agent/v1/tasks/tsk_1/attachments",
      "/api/agent/v1/tasks/tsk_1/attachments",
      "/api/agent/v1/tasks/tsk_1/start",
    ]);
    expect(
      h.site.requests.every((request) =>
        request.path === "/health" ? request.auth === undefined : request.auth === `Bearer ${TOKEN}`,
      ),
    ).toBe(true);

    expect(h.wakeCalls).toHaveLength(1);
    expect(h.wakeCalls[0]).toMatchObject({
      taskId: "tsk_1",
      title: "Prototype v2 handoff",
      projectName: "prj_1",
      sourceAgentId: AGENT_ID,
      hostId: HOST_ID,
      workspaceId: WORKSPACE_ID,
      siteUrl: SITE_URL,
      healthUrl: SITE_URL,
      wakeOnComplete: true,
    });
    expect(h.paseo.appended).toHaveLength(1);
    expect(h.paseo.appended[0]).toMatchObject({
      agentId: AGENT_ID,
      item: {
        type: "plugin",
        kind: "folio-task-created",
        data: {
          taskId: "tsk_1",
          title: "Prototype v2 handoff",
          projectName: "prj_1",
          folioUrl: SITE_URL,
          autoStart: true,
          started: false,
          startDeferredForAttachments: true,
          startError: "",
          wakeEnabled: true,
          wakeNote: "已登记完成提醒。",
        },
      },
    });

    const journalPath = path.join(h.paseoHome, "folio-data", "canvas-handoff", "sub_old_v2_notes.json");
    const journalText = await fs.readFile(journalPath, "utf8");
    expect(journalText).not.toContain(TOKEN);
    expect(journalText).not.toContain("Chosen v2");
    expect(JSON.parse(journalText)).toMatchObject({
      operationId: "sub_old_v2_notes",
      createState: "created",
      taskId: "tsk_1",
    });
  });

  it("lists candidates only from the chosen conversation and rejects cross-agent or stage-bound preflight with zero requests", async () => {
    const h = await makeHarness();
    const cardA = await seedCard(h.store);
    const cardB = await seedCard(h.store, { agentId: AGENT_B_ID, title: "Other Agent" });
    const stageCard = await seedCard(h.store, { title: "Stage Card", folioTaskId: "tsk_bound" });
    h.paseo.setTimeline(AGENT_ID, [
      timelineCardItem("canvas", cardA),
      timelineCardItem("folio", cardB),
      timelineCardItem("folio", stageCard),
      timelineCardItem("folio", cardA, OTHER_WORKSPACE_ID),
    ]);
    const candidates = await h.call(canvasHandoffCandidatesRpc, {
      workspaceId: WORKSPACE_ID,
      agentId: AGENT_ID,
      storageGeneration: STORAGE_GEN,
    });
    expect(candidates.state).toBe("ready");
    if (candidates.state !== "ready") return;
    expect(candidates.source).toEqual({
      workspaceId: WORKSPACE_ID,
      agentId: AGENT_ID,
      workspaceName: "Fixture Workspace",
      agentTitle: "设计会话",
    });
    expect(candidates.cards.map((card) => card.cardId)).toEqual([cardA]);
    expect(candidates.cards[0]).toMatchObject({
      cardId: cardA,
      title: "Prototype",
      latestVersion: 3,
      openAnnotationCount: 0,
    });
    expect(candidates.cards[0]!.versions.map((version) => version.version)).toEqual([1, 2, 3]);
    expect(h.paseo.refetchCalls).toHaveLength(1);
    expect(h.paseo.refetchCalls[0]).toMatchObject({
      agentId: AGENT_ID,
      options: { direction: "tail", limit: 80, projection: "projected" },
    });

    const crossAgent = await h.call(
      canvasHandoffPreflightRpc,
      preflightInput({ cardId: cardB, version: 1, source: { workspaceId: WORKSPACE_ID, agentId: AGENT_ID } }),
    );
    expect(crossAgent).toMatchObject({ state: "invalid_input", message: "未能安全预检选定版本。" });

    const reverseDirection = await h.call(
      canvasHandoffPreflightRpc,
      preflightInput({ cardId: cardA, version: 2, source: { workspaceId: WORKSPACE_ID, agentId: AGENT_B_ID } }),
    );
    expect(reverseDirection).toMatchObject({ state: "invalid_input", message: "未能安全预检选定版本。" });

    const stageBound = await h.call(canvasHandoffPreflightRpc, preflightInput({ cardId: stageCard, version: 1 }));
    expect(stageBound).toMatchObject({ state: "invalid_input", message: "未能安全预检选定版本。" });

    const forgedSource = await h.call(
      canvasHandoffPreflightRpc,
      preflightInput({ cardId: cardA, version: 2, source: { workspaceId: WORKSPACE_ID, agentId: "agt_missing" } }),
    );
    expect(forgedSource).toMatchObject({ state: "source_invalid" });
    expect(h.site.requests).toEqual([]);
    expect(h.site.posts).toEqual([]);
    expect(await journalRecordFiles(h.paseoHome)).toEqual([]);
  });

  it("rejects a forged cross-agent selection swap on submit with zero remote or journal writes", async () => {
    const h = await makeHarness();
    const cardA = await seedCard(h.store);
    const cardB = await seedCard(h.store, { agentId: AGENT_B_ID, title: "Other Agent" });
    const preflight = readyPreflight(
      await h.call(canvasHandoffPreflightRpc, preflightInput({ cardId: cardA, version: 2, preflightGeneration: 4 })),
    );
    expect(h.site.requests).toHaveLength(2);
    const forged = await h.call(
      canvasHandoffSubmitRpc,
      submitInput({
        id: "sub_forged_cross_agent",
        cardId: cardB,
        version: 1,
        preflight,
        preflightGeneration: 4,
        createInput: { title: "Forged", projectId: "prj_1", autoStart: false },
      }),
    );
    expect(forged).toMatchObject({
      state: "snapshot_changed",
      message: "确认的版本、批注或图片已变化，请重新预检。未创建任务。",
    });
    expect(forged).not.toHaveProperty("operation");
    expect(h.site.posts).toEqual([]);
    expect(h.site.requests).toHaveLength(2);
    expect(h.site.tasks.size).toBe(0);
    expect(await journalRecordFiles(h.paseoHome)).not.toContain("sub_forged_cross_agent.json");
  });

  it("fails closed with zero writes when submit site pins or access config change after preflight", async () => {
    // Client-supplied site pin disagrees with the pinned preflight identity.
    {
      const h = await makeHarness();
      const cardId = await seedCard(h.store);
      const preflight = readyPreflight(await h.call(canvasHandoffPreflightRpc, preflightInput({ cardId, version: 2 })));
      const rejected = await h.call(
        canvasHandoffSubmitRpc,
        submitInput({
          id: "sub_site_pin_mismatch",
          cardId,
          version: 2,
          preflight,
          expectedApiUrl: "https://evil.example",
        }),
      );
      expect(rejected).toMatchObject({ state: "site_changed", message: "目标站点已变更。未创建任务。" });
      expect(h.site.requests).toHaveLength(2);
      expect(h.site.posts).toEqual([]);
      expect(h.site.tasks.size).toBe(0);
      expect(await journalRecordFiles(h.paseoHome)).toEqual([]);
    }

    // Saved access URL changed between preflight and submit (same authGeneration).
    {
      const h = await makeHarness();
      const cardId = await seedCard(h.store);
      const preflight = readyPreflight(await h.call(canvasHandoffPreflightRpc, preflightInput({ cardId, version: 2 })));
      h.setAccess({ ...h.getAccess(), url: "https://evil.example", healthUrl: "https://evil.example" });
      const rejected = await h.call(
        canvasHandoffSubmitRpc,
        submitInput({ id: "sub_access_url_changed", cardId, version: 2, preflight }),
      );
      expect(rejected).toMatchObject({
        state: "site_changed",
        message: "站点或授权身份已变更，已停止对原交接的写入。",
      });
      expect(h.site.requests).toHaveLength(2);
      expect(h.site.requests.every((request) => request.origin === SITE_URL)).toBe(true);
      expect(h.site.posts).toEqual([]);
      expect(h.site.tasks.size).toBe(0);
      expect(await journalRecordFiles(h.paseoHome)).toEqual([]);
    }

    // Saved access generation changed between preflight and submit.
    {
      const h = await makeHarness();
      const cardId = await seedCard(h.store);
      const preflight = readyPreflight(await h.call(canvasHandoffPreflightRpc, preflightInput({ cardId, version: 2 })));
      h.setAccess({ ...h.getAccess(), authGeneration: 2 });
      const rejected = await h.call(
        canvasHandoffSubmitRpc,
        submitInput({ id: "sub_access_generation_changed", cardId, version: 2, preflight }),
      );
      expect(rejected).toMatchObject({ state: "site_changed", message: "站点设置已变；请重新预检。" });
      expect(h.site.requests).toHaveLength(2);
      expect(h.site.posts).toEqual([]);
      expect(h.site.tasks.size).toBe(0);
      expect(await journalRecordFiles(h.paseoHome)).toEqual([]);
    }
  });

  it("fails closed with zero writes when the pinned token or site identity rotates before submit", async () => {
    for (const mutate of [
      (site: FakeFolioSite) => {
        site.tokenId = "tok_rotated";
      },
      (site: FakeFolioSite) => {
        site.siteId = "site_2";
      },
    ]) {
      const h = await makeHarness();
      const cardId = await seedCard(h.store);
      const preflight = readyPreflight(
        await h.call(canvasHandoffPreflightRpc, preflightInput({ cardId, version: 2, preflightGeneration: 5 })),
      );
      expect(h.site.requests).toHaveLength(2);
      mutate(h.site);
      const rejected = await h.call(
        canvasHandoffSubmitRpc,
        submitInput({
          id: "sub_identity_rotated",
          cardId,
          version: 2,
          preflight,
          preflightGeneration: 5,
        }),
      );
      expect(rejected).toMatchObject({ state: "site_changed" });
      expect(h.site.posts).toEqual([]);
      expect(h.site.tasks.size).toBe(0);
      expect(h.site.requests.every((request) => request.method === "GET")).toBe(true);
      expect(await journalRecordFiles(h.paseoHome)).not.toContain("sub_identity_rotated.json");
    }
  });

  it("requires a desk_ token with strict tasks:read/write and workflow:write authority, with no site token fallback", async () => {
    // Non-desk environment token must not fall back to the saved desk token.
    {
      const h = await makeHarness();
      const cardId = await seedCard(h.store);
      process.env.FOLIO_TOKEN = "folio_run_site_fallback_token";
      const result = await h.call(canvasHandoffPreflightRpc, preflightInput({ cardId, version: 2 }));
      expect(result).toMatchObject({
        state: "missing_token",
        message: "没有当前站点的普通 Folio 客户端令牌。未发送画稿。",
      });
      expect(h.site.requests).toEqual([]);
      expect(await journalRecordFiles(h.paseoHome)).toEqual([]);
    }

    // Saved settings token must itself be a desk_ client token.
    {
      const h = await makeHarness({ token: "site_admin_token" });
      const cardId = await seedCard(h.store);
      const result = await h.call(canvasHandoffPreflightRpc, preflightInput({ cardId, version: 2 }));
      expect(result).toMatchObject({ state: "missing_token" });
      expect(h.site.requests).toEqual([]);
    }

    for (const permissions of [
      ["tasks:write", "workflow:write"],
      ["tasks:read", "workflow:write"],
      ["tasks:read", "tasks:write"],
    ]) {
      const h = await makeHarness({ permissions });
      const cardId = await seedCard(h.store);
      const preflight = readyPreflight(await h.call(canvasHandoffPreflightRpc, preflightInput({ cardId, version: 2 })));
      const rejected = await h.call(
        canvasHandoffSubmitRpc,
        submitInput({
          id: "sub_permission_denied",
          cardId,
          version: 2,
          preflight,
          createInput: { title: "Permission check", projectId: "prj_1", autoStart: true },
        }),
      );
      expect(rejected).toMatchObject({
        state: "forbidden",
        message: "当前 Folio 令牌权限不满足建单、附件核对或选定的启动意图。未发送。",
      });
      expect(h.site.posts).toEqual([]);
      expect(h.site.requests.every((request) => request.method === "GET")).toBe(true);
      expect(h.site.tasks.size).toBe(0);
      expect(await journalRecordFiles(h.paseoHome)).not.toContain("sub_permission_denied.json");
    }
  });

  it("replays duplicate submits and recovers the journal without rewriting or extra requests", async () => {
    const h = await makeHarness({ permissions: ["tasks:read", "tasks:write"] });
    const cardId = await seedCard(h.store);
    const preflight = readyPreflight(
      await h.call(canvasHandoffPreflightRpc, preflightInput({ cardId, version: 2, preflightGeneration: 2 })),
    );
    const submit = submitInput({
      id: "sub_replay_1",
      cardId,
      version: 2,
      preflight,
      preflightGeneration: 2,
      createInput: { title: "Replay", projectId: "prj_1", autoStart: false, wakeOnComplete: false },
    });
    const first = readyOperation(await h.call(canvasHandoffSubmitRpc, submit));
    expect(first).toMatchObject({
      handoffId: "sub_replay_1",
      taskId: "tsk_1",
      createState: "created",
      willStart: false,
      startState: "not_requested",
      wakeRequested: false,
      wakeState: "not_requested",
    });
    expect(first.files).toHaveLength(1);
    expect(first.files[0]).toMatchObject({ kind: "html", cardId, version: 2, status: "uploaded" });
    expect(h.site.tasks.size).toBe(1);
    expect(h.site.posts.map((request) => request.path)).toEqual([
      "/api/agent/v1/tasks",
      "/api/agent/v1/tasks/tsk_1/attachments",
    ]);
    expect(await journalRecordFiles(h.paseoHome)).toContain("sub_replay_1.json");
    const requestsAfterFirst = h.site.requests.length;
    const postsAfterFirst = h.site.posts.length;
    const uploadsAfterFirst = h.site.uploads.length;

    const replay = readyOperation(await h.call(canvasHandoffSubmitRpc, submit));
    expect(replay).toEqual(first);
    expect(await h.call(canvasHandoffAbandonRpc, { handoffId: first.handoffId })).toMatchObject({
      state: "invalid_input", message: expect.stringContaining("只有建单结果未知"), operation: { taskId: first.taskId },
    });
    for (const conflicting of [
      { ...submit, createInput: { ...submit.createInput, title: "Different title" } },
      { ...submit, selections: [{ ...submit.selections[0]!, version: 3 }] },
      { ...submit, expectedSnapshotDigest: "different" },
    ]) {
      const response = await h.call(canvasHandoffSubmitRpc, conflicting);
      expect(response).toMatchObject({ state: "invalid_input", message: "该操作编号已绑定不同的交接计划。" });
      expect(response).not.toHaveProperty("operation");
    }
    expect(h.site.tasks.size).toBe(1);
    expect(h.site.requests).toHaveLength(requestsAfterFirst);
    expect(h.site.posts).toHaveLength(postsAfterFirst);
    expect(h.site.uploads).toHaveLength(uploadsAfterFirst);

    expect(readyGetOperation(await h.call(canvasHandoffGetRpc, { clientSubmissionId: "sub_replay_1" }))).toEqual(first);
    expect(readyGetOperation(await h.call(canvasHandoffGetRpc, { handoffId: "sub_replay_1" }))).toEqual(first);
    expect(await h.call(canvasHandoffGetRpc, { handoffId: "sub_missing" })).toMatchObject({ state: "not_found" });

    // A fresh registration over the same PASEO_HOME recovers from the on-disk journal only.
    const restarted = await makeHarness({
      permissions: ["tasks:read", "tasks:write"],
      dirs: { home: h.home, paseoHome: h.paseoHome, canvasRoot: h.canvasRoot },
    });
    expect(readyGetOperation(await restarted.call(canvasHandoffGetRpc, { clientSubmissionId: "sub_replay_1" }))).toEqual(first);
    expect(readyOperation(await restarted.call(canvasHandoffSubmitRpc, submit))).toEqual(first);
    expect(restarted.site.requests).toEqual([]);
    expect(restarted.site.tasks.size).toBe(0);
    expect(h.site.requests).toHaveLength(requestsAfterFirst);
  });

  it("binds preflight confirmation to storageGeneration and cutover before first POST creates zero tasks", async () => {
    const h = await makeHarness({ permissions: ["tasks:read", "tasks:write"] });
    const cardId = await seedCard(h.store);
    const preflightA = readyPreflight(
      await h.call(canvasHandoffPreflightRpc, preflightInput({ cardId, version: 2, storageGeneration: STORAGE_GEN })),
    );
    const requestsBefore = h.site.requests.length;

    // Root changed before submit: old generation is rejected with zero POST and zero journal.
    h.setStorageGeneration("gen_fixture_2");
    const staleSubmit = await h.call(
      canvasHandoffSubmitRpc,
      submitInput({ id: "sub_storage_stale", cardId, version: 2, preflight: preflightA, storageGeneration: STORAGE_GEN }),
    );
    expect(staleSubmit).toMatchObject({ state: "storage_changed" });
    expect(h.site.posts).toEqual([]);
    expect(h.site.tasks.size).toBe(0);
    expect(h.site.requests).toHaveLength(requestsBefore);
    expect(await journalRecordFiles(h.paseoHome)).not.toContain("sub_storage_stale.json");

    // New generation preflight is ready, but the old confirmation is still bound to the old generation.
    const preflightB = readyPreflight(
      await h.call(canvasHandoffPreflightRpc, preflightInput({ cardId, version: 2, storageGeneration: "gen_fixture_2" })),
    );
    const mismatch = await h.call(
      canvasHandoffSubmitRpc,
      submitInput({
        id: "sub_storage_mismatch",
        cardId,
        version: 2,
        preflight: { ...preflightB, confirmationId: preflightA.confirmationId },
        storageGeneration: "gen_fixture_2",
      }),
    );
    expect(mismatch).toMatchObject({ state: "storage_changed" });
    expect(h.site.posts).toEqual([]);
    expect(h.site.tasks.size).toBe(0);

    const candidates = await h.call(canvasHandoffCandidatesRpc, {
      workspaceId: WORKSPACE_ID,
      agentId: AGENT_ID,
      storageGeneration: STORAGE_GEN,
    });
    expect(candidates).toMatchObject({ state: "storage_changed" });
    expect(canvasHandoffRetryUploadsRpc.input.safeParse({ handoffId: "op_1" }).success).toBe(false);
    expect(canvasHandoffRetryUploadsRpc.input.safeParse({ handoffId: "op_1", storageGeneration: "gen_fixture_2" }).success).toBe(true);
  });

  it("keeps get/reconcile/start/abandon independent of storageGeneration after cutover", async () => {
    const h = await makeHarness({ permissions: ["tasks:read", "tasks:write"] });
    const cardId = await seedCard(h.store);
    const preflight = readyPreflight(await h.call(canvasHandoffPreflightRpc, preflightInput({ cardId, version: 2 })));
    const submit = submitInput({
      id: "sub_storage_recovery",
      cardId,
      version: 2,
      preflight,
      createInput: { title: "Recovery", projectId: "prj_1", autoStart: false, wakeOnComplete: false },
    });
    const first = readyOperation(await h.call(canvasHandoffSubmitRpc, submit));
    expect(first.files.every((file) => file.status === "uploaded")).toBe(true);
    const postsAfterSubmit = h.site.posts.length;

    h.setStorageGeneration("gen_fixture_2");
    expect(readyGetOperation(await h.call(canvasHandoffGetRpc, { handoffId: first.handoffId }))).toEqual(first);
    const reconciled = await h.call(canvasHandoffReconcileRpc, { handoffId: first.handoffId });
    expect(reconciled).toMatchObject({ state: "ready", operation: { taskId: first.taskId } });
    const started = await h.call(canvasHandoffStartRpc, { handoffId: first.handoffId });
    expect(started).toMatchObject({ state: "ready", operation: { taskId: first.taskId } });
    const abandoned = await h.call(canvasHandoffAbandonRpc, { handoffId: first.handoffId });
    expect(abandoned).toMatchObject({ state: "invalid_input" });
    expect(abandoned).not.toMatchObject({ state: "storage_changed" });
    expect(h.site.posts).toHaveLength(postsAfterSubmit);
    expect(h.site.tasks.size).toBe(1);
  });
});
