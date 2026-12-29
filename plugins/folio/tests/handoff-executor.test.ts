import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createHandoffExecutor,
  type HandoffCreatedInfo,
  type HandoffExecutor,
  type HandoffReceipt,
  type HandoffActionResult,
  type PrepareHandoffInput,
} from "../server/handoff-executor.js";
import {
  createHandoffJournalStore,
  type HandoffJournalRecord,
  type HandoffJournalStore,
} from "../server/handoff-journal.js";
import type { FetchLike } from "../server/handoff-transport.js";

const encoder = new TextEncoder();
const TOKEN = "folio_secret_token_value";
const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "folio-handoff-exec-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

function json(status: number, value: unknown): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

function hangUntilAbort(signal: AbortSignal | null | undefined): Promise<Response> {
  const { promise, reject } = Promise.withResolvers<Response>();
  const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  return promise;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

type RecordedRequest = {
  method: string;
  path: string;
  url: string;
  headers: Record<string, string>;
  bodyText: string;
};

type FakeAttachment = {
  id: string;
  taskId: string;
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  sizeBytes: number;
  sha256: string;
  downloadName?: string;
  omitSha?: boolean;
};

type FakeTask = {
  id: string;
  title: string;
  projectId: string;
  status: string;
  workflowState: string;
  closedAt?: string;
  completedAt?: string;
  attachments: Map<string, FakeAttachment>;
  stages: unknown[];
  runs: unknown[];
};

type UploadContext = {
  taskId: string;
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  attempt: number;
  signal: AbortSignal | null | undefined;
  commit: (overrides?: Partial<FakeAttachment>) => FakeAttachment;
  receipt: (attachment: FakeAttachment, overrides?: { omitSha?: boolean }) => Response;
};

function parseMultipart(bodyBytes: Uint8Array, contentType: string): {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
} {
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
  const bytes = new Uint8Array(bodyBytes.subarray(dataStart, dataEnd));
  return { filename, mimeType, bytes };
}

class FakeFolioSite {
  apiUrl = "https://folio.example";
  siteId = "site_1";
  tokenId = "tok_1";
  tokenValue = TOKEN;
  tokenPermissions = ["tasks:read", "tasks:write", "workflow:write"];
  healthOverride: ((init: RequestInit) => Response | null) | null = null;
  tokenOverride: (() => Response | null) | null = null;
  createOverride:
    | ((
        body: Record<string, unknown>,
        signal: AbortSignal | null | undefined,
      ) => Response | Promise<Response> | null)
    | null = null;
  uploadOverride: ((ctx: UploadContext) => Response | Promise<Response> | null) | null = null;
  startOverride:
    | ((ctx: { taskId: string; body: Record<string, unknown>; attempt: number; signal: AbortSignal | null | undefined }) => Response | Promise<Response> | null)
    | null = null;
  detailOverride: ((ctx: { task: FakeTask; attempt: number }) => Response | Promise<Response> | null) | null = null;
  omitAttachmentSha = false;

  requests: RecordedRequest[] = [];
  tasks = new Map<string, FakeTask>();
  taskSeq = 1;
  attachmentSeq = 1;
  createBodies: Record<string, unknown>[] = [];
  uploadAttempts: Array<{ taskId: string; filename: string; mimeType: string; bytes: Uint8Array; attempt: number }> = [];
  startBodies: Record<string, unknown>[] = [];
  downloadHits: string[] = [];
  detailHits = 0;
  startAttempts = 0;
  uploadAttemptCounts = new Map<string, number>();

  private headers(init: RequestInit): Record<string, string> {
    const out: Record<string, string> = {};
    if (init.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers)) {
      for (const [key, value] of Object.entries(init.headers)) out[key.toLowerCase()] = String(value);
    }
    return out;
  }

  fetchImpl: FetchLike = async (url, init) => {
    const method = (init.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(url);
    const headers = this.headers(init);
    let bodyBytes: Uint8Array;
    if (init.body instanceof Uint8Array) bodyBytes = init.body;
    else if (typeof init.body === "string") bodyBytes = encoder.encode(init.body);
    else bodyBytes = new Uint8Array();
    const bodyText = new TextDecoder().decode(bodyBytes);
    this.requests.push({ method, path: parsedUrl.pathname, url, headers, bodyText });
    if (init.redirect !== "manual" || init.credentials !== "omit") {
      throw new Error("transport must use manual redirects and omit credentials");
    }

    if (parsedUrl.pathname === "/health") {
      const override = this.healthOverride?.(init);
      if (override) return override;
      return json(200, { ok: true, demo: false, sdk: "1.0.0", siteId: this.siteId });
    }
    if (parsedUrl.pathname === "/api/agent/v1/token") {
      const override = this.tokenOverride?.();
      if (override) return override;
      if (headers.authorization !== `Bearer ${this.tokenValue}`) {
        return json(401, { error: { code: "agent_auth", message: "令牌无效" } });
      }
      return json(200, { kind: "client", id: this.tokenId, permissions: [...this.tokenPermissions] });
    }
    if (parsedUrl.pathname === "/api/agent/v1/tasks" && method === "POST") {
      const body = JSON.parse(bodyText) as Record<string, unknown>;
      this.createBodies.push(body);
      const override = await this.createOverride?.(body, init.signal);
      if (override) return override;
      const id = `tsk_${this.taskSeq++}`;
      const task: FakeTask = {
        id,
        title: String(body.title ?? ""),
        projectId: String(body.projectId ?? ""),
        status: "open",
        workflowState: "idle",
        attachments: new Map(),
        stages: [],
        runs: [],
      };
      this.tasks.set(id, task);
      return json(201, {
        task: { id, title: task.title, projectId: task.projectId, projectName: "Project", status: "open", workflowState: "idle" },
        started: false,
      });
    }
    const uploadMatch = /^\/api\/agent\/v1\/tasks\/([^/]+)\/attachments$/.exec(parsedUrl.pathname);
    if (uploadMatch && method === "POST") {
      const taskId = decodeURIComponent(uploadMatch[1]!);
      const task = this.tasks.get(taskId);
      if (!task) return json(404, { error: { code: "not_found", message: "任务不存在" } });
      const parsed = parseMultipart(bodyBytes, headers["content-type"] ?? "");
      const attempt = (this.uploadAttemptCounts.get(parsed.filename) ?? 0) + 1;
      this.uploadAttemptCounts.set(parsed.filename, attempt);
      this.uploadAttempts.push({ taskId, filename: parsed.filename, mimeType: parsed.mimeType, bytes: parsed.bytes, attempt });
      const commit = (overrides: Partial<FakeAttachment> = {}): FakeAttachment => {
        const id = `att_${this.attachmentSeq++}`;
        const attachment: FakeAttachment = {
          id,
          taskId,
          filename: parsed.filename,
          mimeType: parsed.mimeType.split(";")[0]!.trim().toLowerCase(),
          bytes: parsed.bytes,
          sizeBytes: parsed.bytes.byteLength,
          sha256: sha256(parsed.bytes),
          ...overrides,
        };
        task.attachments.set(id, attachment);
        return attachment;
      };
      const receipt = (attachment: FakeAttachment, overrides: { omitSha?: boolean } = {}): Response =>
        json(201, {
          attachment: {
            id: attachment.id,
            taskId: attachment.taskId,
            filename: attachment.filename,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
            ...(overrides.omitSha ? {} : { sha256: attachment.sha256 }),
          },
        });
      if (this.uploadOverride) {
        const override = await this.uploadOverride({
          taskId,
          filename: parsed.filename,
          mimeType: parsed.mimeType,
          bytes: parsed.bytes,
          attempt,
          signal: init.signal,
          commit,
          receipt,
        });
        if (override) return override;
      }
      return receipt(commit());
    }
    const startMatch = /^\/api\/agent\/v1\/tasks\/([^/]+)\/start$/.exec(parsedUrl.pathname);
    if (startMatch && method === "POST") {
      const taskId = decodeURIComponent(startMatch[1]!);
      const task = this.tasks.get(taskId);
      if (!task) return json(404, { error: { code: "not_found", message: "任务不存在" } });
      const body = JSON.parse(bodyText) as Record<string, unknown>;
      this.startAttempts += 1;
      this.startBodies.push(body);
      if (this.startOverride) {
        const override = await this.startOverride({
          taskId,
          body,
          attempt: this.startAttempts,
          signal: init.signal,
        });
        if (override) return override;
      }
      task.stages = [{ id: "stg_1", kind: "agent", status: "active" }];
      task.workflowState = "running";
      return json(200, { task: { id: taskId, status: task.status, workflowState: task.workflowState } });
    }
    const attachmentMatch = /^\/api\/agent\/v1\/tasks\/([^/]+)\/attachments\/([^/]+)$/.exec(parsedUrl.pathname);
    if (attachmentMatch && method === "GET") {
      const taskId = decodeURIComponent(attachmentMatch[1]!);
      const attId = decodeURIComponent(attachmentMatch[2]!);
      this.downloadHits.push(attId);
      const attachment = this.tasks.get(taskId)?.attachments.get(attId);
      if (!attachment) return json(404, { error: { code: "not_found", message: "附件不存在" } });
      return new Response(new Uint8Array(attachment.bytes), {
        status: 200,
        headers: { "content-type": attachment.mimeType },
      });
    }
    const detailMatch = /^\/api\/agent\/v1\/tasks\/([^/]+)$/.exec(parsedUrl.pathname);
    if (detailMatch && method === "GET") {
      const taskId = decodeURIComponent(detailMatch[1]!);
      const task = this.tasks.get(taskId);
      this.detailHits += 1;
      if (!task) return json(404, { error: { code: "not_found", message: "任务不存在" } });
      const override = await this.detailOverride?.({ task, attempt: this.detailHits });
      if (override) return override;
      return json(200, {
        task: {
          id: task.id,
          title: task.title,
          projectId: task.projectId,
          status: task.status,
          workflowState: task.workflowState,
          ...(task.closedAt ? { closedAt: task.closedAt } : {}),
          ...(task.completedAt ? { completedAt: task.completedAt } : {}),
        },
        stages: task.stages,
        runs: task.runs,
        attachments: [...task.attachments.values()].map((att) => ({
          id: att.id,
          taskId: att.taskId,
          filename: att.filename,
          ...(att.downloadName ? { downloadName: att.downloadName } : {}),
          mimeType: att.mimeType,
          sizeBytes: att.sizeBytes,
          ...(this.omitAttachmentSha || att.omitSha ? {} : { sha256: att.sha256 }),
        })),
      });
    }
    return json(404, { error: { code: "not_found", message: "no route" } });
  };
}

type Fixture = {
  site: FakeFolioSite;
  executor: HandoffExecutor;
  journal: HandoffJournalStore;
  dir: string;
  files: Array<{ filename: string; mimeType: string; bytes: Uint8Array }>;
  auth: { apiUrl: string; token: string; authGeneration: string | number; tokenId?: string };
  now: { current: number };
  journalOptions: { maxEntries?: number; ttlMs?: number };
  onCreatedCalls: HandoffCreatedInfo[];
  reconstructCalls: number;
  createNewExecutor: (overrides?: { reconstruct?: () => Promise<{ ok: true; files: Array<{ filename: string; mimeType: string; bytes: Uint8Array }> }>; auth?: Partial<{ apiUrl: string; token: string; authGeneration: string | number; tokenId: string }> }) => HandoffExecutor;
};

const HTML = encoder.encode("<!doctype html><html><body>hello draft v2</body></html>");
const TXT = encoder.encode("#1 annotation open\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function defaultFiles(): Array<{ filename: string; mimeType: string; bytes: Uint8Array }> {
  return [
    { filename: "design-card_1-v2.html", mimeType: "text/html; charset=utf-8", bytes: HTML },
    { filename: "design-card_1-v2-annotations.txt", mimeType: "text/plain; charset=utf-8", bytes: TXT },
    { filename: "design-card_1-v2-1-ast_1.png", mimeType: "image/png", bytes: PNG },
  ];
}

async function makeFixture(options: {
  journalOptions?: { maxEntries?: number; ttlMs?: number };
  withOnCreated?: boolean;
  onCreatedHook?: (info: HandoffCreatedInfo) => Promise<void> | void;
  onResolveAuth?: () => void;
  wrapJournal?: (store: HandoffJournalStore) => HandoffJournalStore;
} = {}): Promise<Fixture> {
  const site = new FakeFolioSite();
  const dir = await tempDir();
  const now = { current: Date.parse("2026-12-28T00:00:00.000Z") };
  const journalOptions = options.journalOptions ?? {};
  const journal = createHandoffJournalStore({
    dir,
    now: () => new Date(now.current),
    ...journalOptions,
  });
  const files = defaultFiles();
  const auth = { apiUrl: site.apiUrl, token: site.tokenValue, authGeneration: 1 as string | number };
  const onCreatedCalls: HandoffCreatedInfo[] = [];
  const fixture: Fixture = {
    site,
    executor: null as unknown as HandoffExecutor,
    journal,
    dir,
    files,
    auth,
    now,
    journalOptions,
    onCreatedCalls,
    reconstructCalls: 0,
    createNewExecutor: () => null as unknown as HandoffExecutor,
  };
  const build = (overrides?: {
    reconstruct?: () => Promise<{ ok: true; files: Array<{ filename: string; mimeType: string; bytes: Uint8Array }> }>;
    auth?: Partial<{ apiUrl: string; token: string; authGeneration: string | number; tokenId: string }>;
  }): HandoffExecutor => {
    const store = createHandoffJournalStore({
      dir,
      now: () => new Date(now.current),
      ...journalOptions,
    });
    const effectiveOverrides = overrides?.auth ?? {};
    const readAuth = () => ({ ...auth, ...effectiveOverrides });
    const executor = createHandoffExecutor({
      journal: options.wrapJournal ? options.wrapJournal(store) : store,
      fetchImpl: site.fetchImpl,
      now: () => new Date(now.current),
      timeoutMs: 35,
      log: () => undefined,
      resolveAuth: async () => {
        options.onResolveAuth?.();
        const current = readAuth();
        return {
          ok: true,
          apiUrl: current.apiUrl,
          displayUrl: "https://folio.example/",
          token: current.token,
          authGeneration: current.authGeneration,
        };
      },
      validateSource: async (raw) => {
        const record = raw as Record<string, unknown> | null;
        if (!record || typeof record !== "object") return { ok: false, message: "source must be object" };
        if (record.hostId === "bad") return { ok: false, message: "来源不可用。" };
        return {
          ok: true,
          source: {
            hostId: String(record.hostId ?? ""),
            workspaceId: String(record.workspaceId ?? ""),
            agentId: String(record.agentId ?? ""),
            ...(typeof record.label === "string" ? { label: record.label } : {}),
          },
        };
      },
      reconstructSnapshot: async () => {
        fixture.reconstructCalls += 1;
        if (overrides?.reconstruct) return overrides.reconstruct();
        return { ok: true, files: fixture.files };
      },
      ...(options.withOnCreated || options.onCreatedHook
        ? {
            onCreated: async (info: HandoffCreatedInfo) => {
              onCreatedCalls.push(info);
              await options.onCreatedHook?.(info);
            },
          }
        : {}),
    });
    return executor;
  };
  fixture.executor = build();
  fixture.createNewExecutor = (overrides) => build(overrides);
  return fixture;
}

function basePrepareInput(operationId: string, overrides: Partial<PrepareHandoffInput> = {}): PrepareHandoffInput {
  return {
    operationId,
    source: { hostId: "host_1", workspaceId: "ws_1", agentId: "agent_1", label: "Design session" },
    create: {
      title: "Design v2 review",
      projectId: "proj_1",
      description: "From canvas card_1 v2",
      autoStart: true,
    },
    selections: [{ cardId: "card_1", version: 2, includeAnnotations: true }],
    ...overrides,
  };
}

async function prepared(fixture: Fixture, operationId: string, overrides: Partial<PrepareHandoffInput> = {}) {
  const result = await fixture.executor.prepareHandoff(basePrepareInput(operationId, overrides));
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.message);
  return result.prepared;
}

function expectOk(result: HandoffActionResult): HandoffReceipt {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  return result.handoff;
}

function posts(fixture: Fixture, pathname: string): RecordedRequest[] {
  return fixture.site.requests.filter((req) => req.method === "POST" && req.path === pathname);
}

// Drain pending promise continuations without any wall-clock wait.
async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 100; index += 1) await Promise.resolve();
}

describe("handoff executor INV-5/INV-6 ordinary flow", () => {
  it("happy path: create autoStart:false, serial uploads, default start, affinity headers, no secrets persisted", async () => {
    const fixture = await makeFixture({ withOnCreated: true });
    const prep = await prepared(fixture, "op_happy_1");
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(0);
    const handoff = expectOk(await fixture.executor.confirmHandoff(prep));

    expect(handoff.state).toBe("started");
    expect(handoff.create).toMatchObject({ state: "created", taskId: "tsk_1" });
    expect(handoff.create.notifiedAt).toBeTruthy();
    expect(handoff.items.map((item) => item.status)).toEqual(["uploaded", "uploaded", "uploaded"]);
    expect(handoff.items.every((item) => typeof item.attachmentId === "string")).toBe(true);
    expect(handoff.start).toMatchObject({ state: "started" });
    expect(handoff.site).toMatchObject({
      apiUrl: "https://folio.example",
      displayUrl: "https://folio.example/",
      siteId: "site_1",
      tokenKind: "client",
      tokenId: "tok_1",
      authGeneration: 1,
    });
    expect(handoff.baselineAttachmentIds).toEqual([]);

    // Create body: autoStart forced false, templateId omitted for default, no attachSession.
    expect(fixture.site.createBodies).toHaveLength(1);
    const createBody = fixture.site.createBodies[0]!;
    expect(createBody).toMatchObject({
      projectId: "proj_1",
      title: "Design v2 review",
      description: "From canvas card_1 v2",
      autoStart: false,
    });
    expect(createBody).not.toHaveProperty("templateId");
    expect(createBody).not.toHaveProperty("attachSession");

    // Upload order is serial and exact; single multipart file field verified by fake.
    expect(fixture.site.uploadAttempts.map((entry) => entry.filename)).toEqual([
      "design-card_1-v2.html",
      "design-card_1-v2-annotations.txt",
      "design-card_1-v2-1-ast_1.png",
    ]);
    expect(fixture.site.uploadAttempts[0]!.bytes).toEqual(HTML);
    expect(fixture.site.uploadAttempts[1]!.bytes).toEqual(TXT);
    expect(fixture.site.uploadAttempts[2]!.bytes).toEqual(PNG);
    expect(fixture.site.uploadAttempts[0]!.mimeType).toBe("text/html");

    // Start body omits templateId for default; start POST happened after all 3 uploads.
    expect(fixture.site.startBodies).toEqual([{}]);
    const sequence = fixture.site.requests
      .filter((req) => req.method === "POST")
      .map((req) => req.path);
    expect(sequence).toEqual([
      "/api/agent/v1/tasks",
      "/api/agent/v1/tasks/tsk_1/attachments",
      "/api/agent/v1/tasks/tsk_1/attachments",
      "/api/agent/v1/tasks/tsk_1/attachments",
      "/api/agent/v1/tasks/tsk_1/start",
    ]);

    // Soft affinity headers preserved on create, every upload, and start.
    const writeRequests = fixture.site.requests.filter((req) => req.method === "POST");
    for (const req of writeRequests) {
      expect(req.headers["x-folio-source-server-id"]).toBe("host_1");
      expect(req.headers["x-folio-source-agent-id"]).toBe("agent_1");
      expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
    }

    // onCreated fired once with persisted task id; receipt never carries token or payload.
    expect(fixture.onCreatedCalls).toHaveLength(1);
    expect(fixture.onCreatedCalls[0]).toMatchObject({ operationId: "op_happy_1", taskId: "tsk_1" });
    const receiptText = JSON.stringify(handoff);
    expect(receiptText).not.toContain(TOKEN);
    expect(receiptText).not.toContain("hello draft v2");

    const journalText = await fs.readFile(path.join(fixture.dir, "op_happy_1.json"), "utf8");
    expect(journalText).not.toContain(TOKEN);
    expect(journalText).not.toContain("hello draft v2");
    expect(journalText).not.toContain("From canvas card_1");
    const journalRecord = JSON.parse(journalText) as HandoffJournalRecord;
    expect(journalRecord.items).toHaveLength(3);
    expect(journalRecord.pinned.tokenId).toBe("tok_1");
    expect(journalRecord.createdNotifiedAt).toBeTruthy();
  });

  it("double-click confirm submits once; replay returns existing receipt and does not refire onCreated", async () => {
    const fixture = await makeFixture({ withOnCreated: true });
    const prep = await prepared(fixture, "op_double_1");
    const [first, second] = await Promise.all([
      fixture.executor.confirmHandoff(prep),
      fixture.executor.confirmHandoff(prep),
    ]);
    expectOk(first);
    expectOk(second);
    expect(first).toEqual(second);
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(1);
    expect(fixture.site.createBodies).toHaveLength(1);
    expect(fixture.site.uploadAttempts).toHaveLength(3);
    expect(fixture.site.startAttempts).toBe(1);
    expect(fixture.onCreatedCalls).toHaveLength(1);

    // Same prepared instance is one-shot: replay returns same result, zero new POSTs.
    const replayPrepared = await fixture.executor.confirmHandoff(prep);
    expectOk(replayPrepared);
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(1);
    expect(fixture.site.startAttempts).toBe(1);

    // Fresh prepare with same operationId + plan hits journal existing receipt (no create/upload/start).
    const sameAgain = await prepared(fixture, "op_double_1");
    const existing = expectOk(await fixture.executor.confirmHandoff(sameAgain));
    expect(existing.create.taskId).toBe("tsk_1");
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(1);
    expect(fixture.site.uploadAttempts).toHaveLength(3);
    expect(fixture.site.startAttempts).toBe(1);
    expect(fixture.onCreatedCalls).toHaveLength(1);
  });

  it("prepare rejects attachSession, unknown keys, bad source, empty selections and snapshot digest mismatch", async () => {
    const fixture = await makeFixture();
    const attach = await fixture.executor.prepareHandoff(
      basePrepareInput("op_bad_1", {
        create: { title: "t", projectId: "p1", attachSession: { agentId: "agent_1" } },
      }),
    );
    expect(attach).toMatchObject({ ok: false, code: "invalid_input" });
    const unknownKey = await fixture.executor.prepareHandoff(
      basePrepareInput("op_bad_2", { create: { title: "t", projectId: "p1", hostId: "evil" } }),
    );
    expect(unknownKey).toMatchObject({ ok: false, code: "invalid_input" });
    const badSource = await fixture.executor.prepareHandoff(
      basePrepareInput("op_bad_3", { source: { hostId: "bad", workspaceId: "ws_1", agentId: "a" } }),
    );
    expect(badSource).toMatchObject({ ok: false, code: "invalid_input" });
    const emptySelections = await fixture.executor.prepareHandoff(
      basePrepareInput("op_bad_4", { selections: [] }),
    );
    expect(emptySelections).toMatchObject({ ok: false, code: "invalid_input" });
    const mismatch = await fixture.executor.prepareHandoff(
      basePrepareInput("op_bad_5", { expectedSnapshotDigest: "0".repeat(64) }),
    );
    expect(mismatch).toMatchObject({ ok: false, code: "snapshot_changed" });
    expect(fixture.site.requests).toHaveLength(0);
  });

  it("explicit template passes templateId to create/start; templateId '' and autoStart false skip /start", async () => {
    const explicitFixture = await makeFixture();
    const explicit = await prepared(explicitFixture, "op_tpl_explicit", {
      create: { title: "t", projectId: "p1", templateId: "tpl_2", autoStart: true },
    });
    const explicitHandoff = expectOk(await explicitFixture.executor.confirmHandoff(explicit));
    expect(explicitHandoff.start.state).toBe("started");
    expect(explicitFixture.site.createBodies[0]).toMatchObject({ templateId: "tpl_2", autoStart: false });
    expect(explicitFixture.site.startBodies).toEqual([{ templateId: "tpl_2" }]);

    const noneFixture = await makeFixture();
    const none = await prepared(noneFixture, "op_tpl_none", {
      create: { title: "t", projectId: "p1", templateId: "", autoStart: true },
    });
    const noneHandoff = expectOk(await noneFixture.executor.confirmHandoff(none));
    expect(noneHandoff.start.state).toBe("skipped_no_template");
    expect(noneHandoff.state).toBe("uploaded_no_start");
    expect(noneFixture.site.createBodies[0]).not.toHaveProperty("templateId");
    expect(noneFixture.site.startAttempts).toBe(0);

    const todoFixture = await makeFixture();
    const todo = await prepared(todoFixture, "op_todo_1", {
      create: { title: "t", projectId: "p1", autoStart: false, templateId: "tpl_3" },
    });
    const todoHandoff = expectOk(await todoFixture.executor.confirmHandoff(todo));
    expect(todoHandoff.start.state).toBe("skipped_todo");
    expect(todoFixture.site.createBodies[0]).toMatchObject({ autoStart: false, templateId: "tpl_3" });
    expect(todoFixture.site.startAttempts).toBe(0);
  });

  it("create timeout becomes create_unknown, never rebuilds/recreates, cannot claim, abandon is explicit and closed ids never become new", async () => {
    const fixture = await makeFixture();
    fixture.site.createOverride = (_body, signal) => hangUntilAbort(signal);
    const prep = await prepared(fixture, "op_create_unknown_1");
    const unknown = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(unknown.state).toBe("create_unknown");
    expect(unknown.create.state).toBe("create_unknown");
    expect(unknown.create.taskId).toBeNull();
    expect(unknown.items.every((item) => item.status === "pending")).toBe(true);
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(1);
    expect(fixture.site.uploadAttempts).toHaveLength(0);

    // Replay with a new prepared instance for the same operation never re-creates.
    const replay = await prepared(fixture, "op_create_unknown_1");
    const replayHandoff = expectOk(await fixture.executor.confirmHandoff(replay));
    expect(replayHandoff.state).toBe("create_unknown");
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(1);
    expect(fixture.site.uploadAttempts).toHaveLength(0);

    // Reconcile cannot claim a task by title/time; remains create_unknown without task detail GET.
    const detailBefore = fixture.site.detailHits;
    const reconciled = expectOk(await fixture.executor.reconcileHandoff("op_create_unknown_1"));
    expect(reconciled.state).toBe("create_unknown");
    expect(fixture.site.detailHits).toBe(detailBefore);
    expect(expectOk(await fixture.executor.abandonHandoff("op_create_unknown_1")).state).toBe("abandoned");

    // Closed replay never reopens/creates.
    fixture.site.createOverride = null;
    const afterAbandon = await prepared(fixture, "op_create_unknown_1");
    expect(await fixture.executor.confirmHandoff(afterAbandon)).toMatchObject({ ok: false, code: "invalid_state" });
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(1);

    // Expired closed record fails as operation_expired, never treated as new.
    fixture.now.current += fixture.journal.ttlMs + 1000;
    const expiredPrep = await prepared(fixture, "op_create_unknown_1");
    const expired = await fixture.executor.confirmHandoff(expiredPrep);
    expect(expired).toMatchObject({ ok: false, code: "operation_expired" });
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(1);

    // A distinct clientSubmissionId with identical inputs is a new submission and creates a new task.
    const distinct = await prepared(fixture, "op_create_unknown_2");
    const distinctHandoff = expectOk(await fixture.executor.confirmHandoff(distinct));
    expect(distinctHandoff.create.taskId).toBe("tsk_1");
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(2);
  });

  it("create authoritative rejection becomes create_failed and is never retried under the same id", async () => {
    const fixture = await makeFixture();
    fixture.site.createOverride = () => json(400, { error: { code: "bad_field", message: "invalid title" } });
    const prep = await prepared(fixture, "op_create_failed_1");
    const failed = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(failed.state).toBe("create_failed");
    expect(failed.create).toMatchObject({ state: "create_failed", taskId: null, failure: { status: 400, code: "bad_field" } });
    expect(failed.closedAt).not.toBeNull();
    expect(fixture.site.uploadAttempts).toHaveLength(0);
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(1);

    const replay = await prepared(fixture, "op_create_failed_1");
    const replayResult = expectOk(await fixture.executor.confirmHandoff(replay));
    expect(replayResult.state).toBe("create_failed");
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(1);
  });

  it("item 2 returns 500 -> unknown stops item 3, retry blocked until reconcile claims unique sha, then retry uploads only pending item and starts", async () => {
    const fixture = await makeFixture();
    fixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 1) {
        ctx.commit(); // committed remotely, but client sees 500
        return json(500, { error: { code: "internal", message: "storage hiccup" } });
      }
      return null;
    };
    const prep = await prepared(fixture, "op_500_1");
    const partial = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(partial.state).toBe("needs_reconcile");
    expect(partial.items.map((item) => item.status)).toEqual(["uploaded", "unknown", "pending"]);
    expect(partial.start.state).toBe("pending");
    expect(fixture.site.startAttempts).toBe(0);
    expect(fixture.site.uploadAttempts.map((entry) => entry.filename)).toEqual([
      "design-card_1-v2.html",
      "design-card_1-v2-annotations.txt",
    ]);

    // Unknown blocks blind retry.
    const blocked = await fixture.executor.retryUploadsHandoff("op_500_1");
    expect(blocked).toMatchObject({ ok: false, code: "unknown_items" });
    expect(fixture.site.uploadAttempts).toHaveLength(2);

    // Reconcile matches by exact dedicated filename + mime + size + sha256; never by title/time.
    const reconciled = expectOk(await fixture.executor.reconcileHandoff("op_500_1"));
    expect(reconciled.items.map((item) => item.status)).toEqual(["uploaded", "uploaded", "pending"]);
    expect(reconciled.items[1]!.attachmentId).toBe("att_2");
    expect(reconciled.items[1]!.reconciledAt).toBeTruthy();
    expect(reconciled.state).toBe("needs_retry");

    // Retry uploads only the never-sent item 3 (never 1 or 2), then starts.
    const retried = expectOk(await fixture.executor.retryUploadsHandoff("op_500_1"));
    expect(retried.items.map((item) => item.status)).toEqual(["uploaded", "uploaded", "uploaded"]);
    expect(retried.start.state).toBe("started");
    expect(fixture.site.uploadAttempts.map((entry) => entry.filename)).toEqual([
      "design-card_1-v2.html",
      "design-card_1-v2-annotations.txt",
      "design-card_1-v2-1-ast_1.png",
    ]);
    expect(fixture.site.startAttempts).toBe(1);
    expect(fixture.site.startBodies).toEqual([{}]);
  });

  it.each([
    { start: { autoStart: false }, skipped: "skipped_todo" },
    { start: { autoStart: true, templateId: "" }, skipped: "skipped_no_template" },
  ])("closes a reconciled no-start operation as $skipped without sending another request to write", async ({ start, skipped }) => {
    const fixture = await makeFixture();
    fixture.site.uploadOverride = (ctx) => {
      if (!ctx.filename.endsWith(".png") || ctx.attempt !== 1) return null;
      ctx.commit();
      return json(502, { error: { code: "storage_unavailable" } });
    };
    const operationId = `op_reconciled_${skipped}`;
    const prep = await prepared(fixture, operationId, { create: { title: "t", projectId: "p1", ...start } });
    const partial = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(partial.closedAt).toBeNull();
    expect(partial.items.map((item) => item.status)).toEqual(["uploaded", "uploaded", "unknown"]);
    const reconciled = expectOk(await fixture.executor.reconcileHandoff(operationId));
    expect(reconciled.items.every((item) => item.status === "uploaded")).toBe(true);
    expect(reconciled.start.state).toBe(skipped);
    expect(reconciled.closedAt).not.toBeNull();
    expect(reconciled.expiresAt).not.toBeNull();
    expect(fixture.site.uploadAttempts).toHaveLength(3);
    expect(fixture.site.startAttempts).toBe(0);
  });

  it("item 2 authoritative 400 bad_file marks failed, continues item 3; retry uploads only failed item then starts", async () => {
    const fixture = await makeFixture();
    fixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 1) {
        return json(400, { error: { code: "bad_file", message: "rejected before commit" } });
      }
      return null;
    };
    const prep = await prepared(fixture, "op_422_1");
    const partial = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(partial.state).toBe("needs_retry");
    expect(partial.items.map((item) => item.status)).toEqual(["uploaded", "failed", "uploaded"]);
    expect(partial.items[1]!.failure).toMatchObject({ status: 400, code: "bad_file" });
    expect(partial.start.state).toBe("pending");
    expect(fixture.site.startAttempts).toBe(0);

    const retried = expectOk(await fixture.executor.retryUploadsHandoff("op_422_1"));
    expect(retried.start.state).toBe("started");
    expect(fixture.site.uploadAttempts.map((entry) => entry.filename)).toEqual([
      "design-card_1-v2.html",
      "design-card_1-v2-annotations.txt",
      "design-card_1-v2-1-ast_1.png",
      "design-card_1-v2-annotations.txt",
    ]);
    expect(fixture.site.uploadAttemptCounts.get("design-card_1-v2.html")).toBe(1);
    expect(fixture.site.uploadAttemptCounts.get("design-card_1-v2-1-ast_1.png")).toBe(1);
    expect(fixture.site.uploadAttemptCounts.get("design-card_1-v2-annotations.txt")).toBe(2);
    expect(fixture.site.startAttempts).toBe(1);
  });

  it("late commit after timeout + GET missing stays unknown (never failed); commit later is claimed uniquely, then retry uploads pending and starts", async () => {
    const fixture = await makeFixture();
    let pending: { taskId: string; filename: string; mimeType: string; bytes: Uint8Array } | null = null;
    fixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 1) {
        pending = { taskId: ctx.taskId, filename: ctx.filename, mimeType: ctx.mimeType, bytes: ctx.bytes };
        return hangUntilAbort(ctx.signal);
      }
      return null;
    };
    const prep = await prepared(fixture, "op_late_1");
    const partial = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(partial.items.map((item) => item.status)).toEqual(["uploaded", "unknown", "pending"]);
    expect(pending).not.toBeNull();

    // First reconcile: original upload has not committed yet -> detail misses it.
    const firstReconcile = expectOk(await fixture.executor.reconcileHandoff("op_late_1"));
    expect(firstReconcile.items[1]!.status).toBe("unknown");
    expect(firstReconcile.items[1]!.status).not.toBe("failed");
    expect(firstReconcile.start.state).toBe("pending");
    const blocked = await fixture.executor.retryUploadsHandoff("op_late_1");
    expect(blocked).toMatchObject({ ok: false, code: "unknown_items" });

    // Late commit lands on the server; second reconcile proves unique match by exact filename+mime+size+sha.
    const nowPending = pending!;
    const task = fixture.site.tasks.get(nowPending.taskId)!;
    const attId = `att_${fixture.site.attachmentSeq++}`;
    task.attachments.set(attId, {
      id: attId,
      taskId: nowPending.taskId,
      filename: nowPending.filename,
      mimeType: nowPending.mimeType.split(";")[0]!.trim().toLowerCase(),
      bytes: nowPending.bytes,
      sizeBytes: nowPending.bytes.byteLength,
      sha256: sha256(nowPending.bytes),
    });
    const secondReconcile = expectOk(await fixture.executor.reconcileHandoff("op_late_1"));
    expect(secondReconcile.items.map((item) => item.status)).toEqual(["uploaded", "uploaded", "pending"]);
    expect(secondReconcile.items[1]!.attachmentId).toBe(attId);

    const retried = expectOk(await fixture.executor.retryUploadsHandoff("op_late_1"));
    expect(retried.start.state).toBe("started");
    expect(fixture.site.uploadAttemptCounts.get("design-card_1-v2.html")).toBe(1);
    expect(fixture.site.uploadAttemptCounts.get("design-card_1-v2-annotations.txt")).toBe(1);
    expect(fixture.site.uploadAttemptCounts.get("design-card_1-v2-1-ast_1.png")).toBe(1);
    expect(fixture.site.startAttempts).toBe(1);
  });

  it("201 receipt mismatch becomes unknown (not failed), stops, and never starts", async () => {
    const fixture = await makeFixture();
    fixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".html")) {
        return json(201, {
          attachment: {
            id: "att_fake",
            taskId: ctx.taskId,
            filename: ctx.filename,
            mimeType: "text/html",
            sizeBytes: ctx.bytes.byteLength,
            sha256: "0".repeat(64),
          },
        });
      }
      return null;
    };
    const prep = await prepared(fixture, "op_mismatch_1");
    const partial = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(partial.items.map((item) => item.status)).toEqual(["unknown", "pending", "pending"]);
    expect(partial.start.state).toBe("pending");
    expect(fixture.site.uploadAttempts).toHaveLength(1);
    expect(fixture.site.startAttempts).toBe(0);
    const blocked = await fixture.executor.retryUploadsHandoff("op_mismatch_1");
    expect(blocked).toMatchObject({ ok: false, code: "unknown_items" });
    const reconciled = expectOk(await fixture.executor.reconcileHandoff("op_mismatch_1"));
    expect(reconciled.items[0]!.status).toBe("unknown");
    expect(reconciled.items[0]!.status).not.toBe("failed");
  });

  it("403 on upload marks failed, stops remaining pending items, and does not start", async () => {
    const fixture = await makeFixture();
    fixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt")) {
        return json(403, { error: { code: "forbidden", message: "missing tasks:write" } });
      }
      return null;
    };
    const prep = await prepared(fixture, "op_403_1");
    const partial = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(partial.items.map((item) => item.status)).toEqual(["uploaded", "failed", "pending"]);
    expect(fixture.site.uploadAttempts).toHaveLength(2);
    expect(fixture.site.startAttempts).toBe(0);
  });

  it("requires workflow:write before creating with start intent and does not retry a later stage 403", async () => {
    const fixture = await makeFixture();
    fixture.site.tokenPermissions = ["tasks:read", "tasks:write"];
    const prep = await prepared(fixture, "op_start_forbidden_1");
    expect(await fixture.executor.confirmHandoff(prep)).toMatchObject({ ok: false, code: "forbidden" });
    expect(fixture.site.createBodies).toHaveLength(0);
    expect(fixture.site.startAttempts).toBe(0);
    expect(fixture.site.uploadAttempts).toHaveLength(0);

    const server403 = await makeFixture();
    server403.site.startOverride = () => json(403, { error: { code: "forbidden", message: "workflow:write revoked" } });
    const prep2 = await prepared(server403, "op_start_forbidden_2");
    const handoff2 = expectOk(await server403.executor.confirmHandoff(prep2));
    expect(handoff2.start.state).toBe("start_forbidden");
    expect(handoff2.start.failure).toMatchObject({ status: 403, code: "forbidden" });
    expect(server403.site.startAttempts).toBe(1);
    const retried2 = expectOk(await server403.executor.startHandoff("op_start_forbidden_2"));
    expect(retried2.start.state).toBe("start_forbidden");
    expect(server403.site.startAttempts).toBe(1);
  });

  it("start 409 -> start_unknown; idle+empty detail never confirms; positive stages observe started_observed and never re-POST /start", async () => {
    const fixture = await makeFixture();
    fixture.site.startOverride = () => json(409, { error: { code: "already_bound", message: "bound" } });
    const prep = await prepared(fixture, "op_start_409_1");
    const handoff = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(handoff.start.state).toBe("start_unknown");
    expect(fixture.site.startAttempts).toBe(1);

    const stillUnknown = expectOk(await fixture.executor.startHandoff("op_start_409_1"));
    expect(stillUnknown.start.state).toBe("start_unknown");
    expect(fixture.site.startAttempts).toBe(1);

    const task = fixture.site.tasks.get("tsk_1")!;
    task.stages = [{ id: "stg_1", kind: "agent", status: "running" }];
    const observed = expectOk(await fixture.executor.startHandoff("op_start_409_1"));
    expect(observed.start.state).toBe("started_observed");
    expect(observed.start.observed).toMatchObject({ stages: 1 });
    expect(fixture.site.startAttempts).toBe(1);

    const again = expectOk(await fixture.executor.startHandoff("op_start_409_1"));
    expect(again.start.state).toBe("started_observed");
    expect(fixture.site.startAttempts).toBe(1);
  });

  it("start truncated 200 and timeout become start_unknown without retrying /start", async () => {
    const truncatedFixture = await makeFixture();
    truncatedFixture.site.startOverride = () =>
      new Response('{"task":{"id":"tsk_1"', { status: 200 });
    const truncatedPrep = await prepared(truncatedFixture, "op_start_trunc_1");
    const truncated = expectOk(await truncatedFixture.executor.confirmHandoff(truncatedPrep));
    expect(truncated.start.state).toBe("start_unknown");
    expect(truncatedFixture.site.startAttempts).toBe(1);
    const retried = expectOk(await truncatedFixture.executor.startHandoff("op_start_trunc_1"));
    expect(retried.start.state).toBe("start_unknown");
    expect(truncatedFixture.site.startAttempts).toBe(1);

    const timeoutFixture = await makeFixture();
    timeoutFixture.site.startOverride = (ctx) => hangUntilAbort(ctx.signal);
    const timeoutPrep = await prepared(timeoutFixture, "op_start_timeout_1");
    const timedOut = expectOk(await timeoutFixture.executor.confirmHandoff(timeoutPrep));
    expect(timedOut.start.state).toBe("start_unknown");
    expect(timeoutFixture.site.startAttempts).toBe(1);
    const afterTimeout = expectOk(await timeoutFixture.executor.startHandoff("op_start_timeout_1"));
    expect(afterTimeout.start.state).toBe("start_unknown");
    expect(timeoutFixture.site.startAttempts).toBe(1);
  });

  it("start precheck verifies claimed attachments: deleted/replaced/unverifiable blocks /start, unrelated additions allowed", async () => {
    const fixture = await makeFixture();
    let startAttempt = 0;
    fixture.site.startOverride = () => {
      startAttempt += 1;
      if (startAttempt === 1) return json(400, { error: { code: "bad_template", message: "template deleted" } });
      return null;
    };
    const prep = await prepared(fixture, "op_precheck_1");
    const failedStart = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(failedStart.start.state).toBe("start_failed");
    expect(fixture.site.startAttempts).toBe(1);

    const task = fixture.site.tasks.get("tsk_1")!;
    const savedTxt = [...task.attachments.values()].find((att) => att.filename.endsWith(".txt"))!;
    const htmlAtt = [...task.attachments.values()].find((att) => att.filename.endsWith(".html"))!;
    task.attachments.delete(savedTxt.id);

    const missingCheck = expectOk(await fixture.executor.startHandoff("op_precheck_1"));
    expect(missingCheck.start.state).toBe("start_failed");
    expect(missingCheck.start.failure).toMatchObject({ code: "attachments_unverified" });
    expect(fixture.site.startAttempts).toBe(1);
    expect(fixture.site.uploadAttempts).toHaveLength(3);

    // Restore txt but replace html content digest -> unverifiable, still no /start and no re-upload.
    task.attachments.set(savedTxt.id, savedTxt);
    const originalSha = htmlAtt.sha256;
    htmlAtt.sha256 = "f".repeat(64);
    const replacedCheck = expectOk(await fixture.executor.startHandoff("op_precheck_1"));
    expect(replacedCheck.start.state).toBe("start_failed");
    expect(replacedCheck.start.failure).toMatchObject({ code: "attachments_unverified" });
    expect(fixture.site.startAttempts).toBe(1);
    expect(fixture.site.uploadAttempts).toHaveLength(3);

    // Restore html digest, add an unrelated extra attachment: start proceeds.
    htmlAtt.sha256 = originalSha;
    const unrelatedId = `att_${fixture.site.attachmentSeq++}`;
    task.attachments.set(unrelatedId, {
      id: unrelatedId,
      taskId: "tsk_1",
      filename: "other-unrelated.txt",
      mimeType: "text/plain",
      bytes: encoder.encode("unrelated"),
      sizeBytes: 9,
      sha256: sha256(encoder.encode("unrelated")),
    });
    const started = expectOk(await fixture.executor.startHandoff("op_precheck_1"));
    expect(started.start.state).toBe("started");
    expect(fixture.site.startAttempts).toBe(2);
    expect(fixture.site.uploadAttempts).toHaveLength(3);
  });

  it("old server without sha256 verifies <=5 same-name candidates via bounded byte read; wrong bytes or >5 candidates stay unknown", async () => {
    const fixture = await makeFixture();
    fixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 1) {
        ctx.commit();
        return json(500, { error: { code: "internal", message: "after commit" } });
      }
      return null;
    };
    const prep = await prepared(fixture, "op_oldsha_1");
    const partial = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(partial.items[1]!.status).toBe("unknown");

    fixture.site.omitAttachmentSha = true;
    const reconciled = expectOk(await fixture.executor.reconcileHandoff("op_oldsha_1"));
    expect(reconciled.items[1]!.status).toBe("uploaded");
    expect(reconciled.items[1]!.attachmentId).toBe("att_2");
    expect(fixture.site.downloadHits).toEqual(["att_2"]);

    // Wrong bytes for the single same-name/size/mime candidate -> stays unknown.
    const wrongFixture = await makeFixture();
    wrongFixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 1) {
        return hangUntilAbort(ctx.signal);
      }
      return null;
    };
    const prepWrong = await prepared(wrongFixture, "op_oldsha_2");
    const partialWrong = expectOk(await wrongFixture.executor.confirmHandoff(prepWrong));
    expect(partialWrong.items[1]!.status).toBe("unknown");
    const wrongTask = wrongFixture.site.tasks.get("tsk_1")!;
    const wrongBytes = new Uint8Array(TXT.byteLength);
    wrongBytes.fill(0x41);
    wrongTask.attachments.set("att_wrong", {
      id: "att_wrong",
      taskId: "tsk_1",
      filename: "design-card_1-v2-annotations.txt",
      mimeType: "text/plain",
      bytes: wrongBytes,
      sizeBytes: wrongBytes.byteLength,
      sha256: sha256(wrongBytes),
      omitSha: true,
    });
    const wrongReconciled = expectOk(await wrongFixture.executor.reconcileHandoff("op_oldsha_2"));
    expect(wrongReconciled.items[1]!.status).toBe("unknown");
    expect(wrongFixture.site.downloadHits).toEqual(["att_wrong"]);

    // More than 5 same-name candidates -> no byte reads, stays unknown.
    const manyFixture = await makeFixture();
    manyFixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 1) {
        return hangUntilAbort(ctx.signal);
      }
      return null;
    };
    const prepMany = await prepared(manyFixture, "op_oldsha_3");
    const partialMany = expectOk(await manyFixture.executor.confirmHandoff(prepMany));
    expect(partialMany.items[1]!.status).toBe("unknown");
    const manyTask = manyFixture.site.tasks.get("tsk_1")!;
    for (let index = 0; index < 6; index += 1) {
      const fakeId = `att_many_${index}`;
      manyTask.attachments.set(fakeId, {
        id: fakeId,
        taskId: "tsk_1",
        filename: "design-card_1-v2-annotations.txt",
        mimeType: "text/plain",
        bytes: TXT,
        sizeBytes: TXT.byteLength,
        sha256: sha256(TXT),
        omitSha: true,
      });
    }
    const manyReconciled = expectOk(await manyFixture.executor.reconcileHandoff("op_oldsha_3"));
    expect(manyReconciled.items[1]!.status).toBe("unknown");
    expect(manyFixture.site.downloadHits).toEqual([]);
  });

  it("recovery re-proves pinned base/site/token; generation reset after restart resumes; changed site/siteId/tokenId conflicts with zero writes", async () => {
    const fixture = await makeFixture();
    fixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 1) {
        ctx.commit();
        return json(500, { error: { code: "internal", message: "after commit" } });
      }
      return null;
    };
    const prep = await prepared(fixture, "op_restart_1");
    const partial = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(partial.items.map((item) => item.status)).toEqual(["uploaded", "unknown", "pending"]);

    // New executor instance (restart) with empty byte cache and generation counter reset: still same durable identity.
    const restarted = fixture.createNewExecutor({ auth: { authGeneration: 99 } });
    const reconciled = expectOk(await restarted.reconcileHandoff("op_restart_1"));
    expect(reconciled.items[1]!.status).toBe("uploaded");
    const beforeAttempts = fixture.site.uploadAttempts.length;
    const retried = expectOk(await restarted.retryUploadsHandoff("op_restart_1"));
    expect(retried.start.state).toBe("started");
    expect(fixture.site.uploadAttempts.length).toBe(beforeAttempts + 1);
    expect(fixture.site.uploadAttempts[beforeAttempts]!.filename).toBe("design-card_1-v2-1-ast_1.png");
    expect(fixture.reconstructCalls).toBeGreaterThanOrEqual(1);

    // Changed siteId -> conflict, no task detail read/upload/start.
    const authFixture = await makeFixture();
    authFixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 1) {
        return json(400, { error: { code: "bad_file", message: "reject" } });
      }
      return null;
    };
    const authPrep = await prepared(authFixture, "op_auth_1");
    const authPartial = expectOk(await authFixture.executor.confirmHandoff(authPrep));
    expect(authPartial.items.map((item) => item.status)).toEqual(["uploaded", "failed", "uploaded"]);
    const writeAttemptsBefore = authFixture.site.uploadAttempts.length;
    const detailHitsBefore = authFixture.site.detailHits;

    authFixture.auth.authGeneration = 2;
    authFixture.site.siteId = "site_other";
    const conflict = await authFixture.executor.retryUploadsHandoff("op_auth_1");
    expect(conflict).toMatchObject({ ok: false, code: "site_or_auth_changed" });
    expect(authFixture.site.uploadAttempts).toHaveLength(writeAttemptsBefore);
    expect(authFixture.site.detailHits).toBe(detailHitsBefore);

    // Same siteId but changed tokenId -> conflict too.
    authFixture.site.siteId = "site_1";
    authFixture.site.tokenId = "tok_other";
    const tokenConflict = await authFixture.executor.retryUploadsHandoff("op_auth_1");
    expect(tokenConflict).toMatchObject({ ok: false, code: "site_or_auth_changed" });
    expect(authFixture.site.uploadAttempts).toHaveLength(writeAttemptsBefore);

    // Changed api base with same token/siteId never sends the saved token to the new base.
    authFixture.site.tokenId = "tok_1";
    const otherBaseRequests: RecordedRequest[] = [];
    const originalFetch = authFixture.site.fetchImpl;
    authFixture.executor = createHandoffExecutor({
      journal: authFixture.journal,
      fetchImpl: (url, init) => {
        if (url.startsWith("https://other.example")) {
          otherBaseRequests.push({
            method: (init.method ?? "GET").toUpperCase(),
            path: new URL(url).pathname,
            url,
            headers: {},
            bodyText: "",
          });
          return Promise.resolve(json(200, { ok: true, siteId: "site_1" }));
        }
        return originalFetch(url, init);
      },
      resolveAuth: async () => ({
        ok: true,
        apiUrl: "https://other.example",
        token: TOKEN,
        authGeneration: 3,
      }),
      now: () => new Date(authFixture.now.current),
      timeoutMs: 35,
      validateSource: async () => ({ ok: true, source: { hostId: "h", workspaceId: "w", agentId: "a" } }),
      reconstructSnapshot: async () => ({ ok: true, files: authFixture.files }),
    });
    const baseConflict = await authFixture.executor.retryUploadsHandoff("op_auth_1");
    expect(baseConflict).toMatchObject({ ok: false, code: "site_or_auth_changed" });
    expect(authFixture.site.uploadAttempts).toHaveLength(writeAttemptsBefore);
    // Base mismatch is detected before any network request: no token and no write reaches the other base.
    expect(otherBaseRequests).toEqual([]);
  });

  it("retry_uploads after restart rebuilds from snapshot and rejects digest drift with snapshot_drifted and zero uploads", async () => {
    const fixture = await makeFixture();
    fixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 1) {
        return json(400, { error: { code: "bad_file", message: "reject" } });
      }
      return null;
    };
    const prep = await prepared(fixture, "op_drift_1");
    const partial = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(partial.items.map((item) => item.status)).toEqual(["uploaded", "failed", "uploaded"]);

    const drifted = fixture.createNewExecutor({
      reconstruct: async () => ({
        ok: true,
        files: [
          { filename: "design-card_1-v2.html", mimeType: "text/html", bytes: encoder.encode("changed bytes") },
          fixture.files[1]!,
          fixture.files[2]!,
        ],
      }),
    });
    const attemptsBefore = fixture.site.uploadAttempts.length;
    const result = await drifted.retryUploadsHandoff("op_drift_1");
    expect(result).toMatchObject({ ok: false, code: "snapshot_drifted" });
    expect(fixture.site.uploadAttempts).toHaveLength(attemptsBefore);
    expect(fixture.site.startAttempts).toBe(0);
    const receipt = await drifted.getHandoff("op_drift_1");
    expect(receipt).toMatchObject({ ok: true, handoff: { state: "needs_retry" } });
  });

  it("journal capacity rejects a new operation before any POST; unresolved records are not pruned", async () => {
    const fixture = await makeFixture({ journalOptions: { maxEntries: 1, ttlMs: 10 } });
    fixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 1) {
        return hangUntilAbort(ctx.signal);
      }
      return null;
    };
    const first = await prepared(fixture, "op_capacity_1");
    const partial = expectOk(await fixture.executor.confirmHandoff(first));
    expect(partial.items[1]!.status).toBe("unknown");
    fixture.now.current += 100_000;

    const second = await prepared(fixture, "op_capacity_2");
    const rejected = await fixture.executor.confirmHandoff(second);
    expect(rejected).toMatchObject({ ok: false, code: "journal_full" });
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(1);
    expect(fixture.site.uploadAttempts.filter((entry) => entry.taskId === "tsk_1")).toHaveLength(2);
  });

  it("pruned expired closed operation ids are tombstoned and never become a new confirmation", async () => {
    const fixture = await makeFixture({ journalOptions: { maxEntries: 1, ttlMs: 10 } });
    fixture.site.createOverride = () => json(400, { error: { code: "bad_field", message: "reject" } });
    const first = await prepared(fixture, "op_pruned_1");
    const failed = expectOk(await fixture.executor.confirmHandoff(first));
    expect(failed.state).toBe("create_failed");
    expect(failed.closedAt).not.toBeNull();
    fixture.now.current += 1000;
    fixture.site.createOverride = null;

    const second = await prepared(fixture, "op_pruned_2");
    const created = expectOk(await fixture.executor.confirmHandoff(second));
    expect(created.state).toBe("started");
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(2);
    expect(await fixture.journal.get("op_pruned_1")).toBeNull();
    expect(await fixture.journal.isTombstoned("op_pruned_1")).toBe(true);

    const replayPrep = await prepared(fixture, "op_pruned_1");
    const replay = await fixture.executor.confirmHandoff(replayPrep);
    expect(replay).toMatchObject({ ok: false, code: "operation_expired" });
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(2);
  });

  it("first confirm and recovery actions share per-operation exclusion: alive get reads while retry waits and never repeats uploads", async () => {
    const createdEntered = Promise.withResolvers<void>();
    const releaseCreated = Promise.withResolvers<void>();
    let authCalls = 0;
    const fixture = await makeFixture({
      onCreatedHook: async () => {
        createdEntered.resolve();
        await releaseCreated.promise;
      },
      onResolveAuth: () => {
        authCalls += 1;
      },
    });
    const prep = await prepared(fixture, "op_confirm_race_1");
    const confirmPromise = fixture.executor.confirmHandoff(prep);
    let confirmSettled = false;
    void confirmPromise.then(() => {
      confirmSettled = true;
    });
    await createdEntered.promise;

    // Original request is alive mid-flight: get reads without taking the operation lock.
    const alive = expectOk(await fixture.executor.getHandoff("op_confirm_race_1"));
    expect(alive.create).toMatchObject({ state: "created", taskId: "tsk_1" });
    expect(alive.items.map((item) => item.status)).toEqual(["pending", "pending", "pending"]);
    expect(confirmSettled).toBe(false);

    // Recovery actions on the same operation must wait behind the in-flight confirm.
    const authCallsWhileBlocked = authCalls;
    let retrySettled = false;
    let reconcileSettled = false;
    let startSettled = false;
    const retryPromise = fixture.executor.retryUploadsHandoff("op_confirm_race_1");
    const reconcilePromise = fixture.executor.reconcileHandoff("op_confirm_race_1");
    const startPromise = fixture.executor.startHandoff("op_confirm_race_1");
    void retryPromise.then(() => {
      retrySettled = true;
    });
    void reconcilePromise.then(() => {
      reconcileSettled = true;
    });
    void startPromise.then(() => {
      startSettled = true;
    });
    await flushMicrotasks();
    const authCallsAfterDrain = authCalls;
    const retrySettledWhileBlocked = retrySettled;
    const reconcileSettledWhileBlocked = reconcileSettled;
    const startSettledWhileBlocked = startSettled;
    const uploadsWhileBlocked = fixture.site.uploadAttempts.length;
    const startsWhileBlocked = fixture.site.startAttempts;

    releaseCreated.resolve();
    const handoff = expectOk(await confirmPromise);
    expect(handoff.state).toBe("started");
    expect(authCallsAfterDrain).toBe(authCallsWhileBlocked);
    expect(retrySettledWhileBlocked).toBe(false);
    expect(reconcileSettledWhileBlocked).toBe(false);
    expect(startSettledWhileBlocked).toBe(false);
    expect(uploadsWhileBlocked).toBe(0);
    expect(startsWhileBlocked).toBe(0);
    expect(handoff.closedAt).not.toBeNull();

    const retried = await retryPromise;
    expect(retried).toMatchObject({ ok: false, code: "invalid_state" });
    expect(expectOk(await reconcilePromise).start.state).toBe("started");
    expect(expectOk(await startPromise).start.state).toBe("started");

    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(1);
    expect(fixture.site.uploadAttempts.map((entry) => entry.filename)).toEqual([
      "design-card_1-v2.html",
      "design-card_1-v2-annotations.txt",
      "design-card_1-v2-1-ast_1.png",
    ]);
    expect(fixture.site.uploadAttemptCounts.get("design-card_1-v2.html")).toBe(1);
    expect(fixture.site.uploadAttemptCounts.get("design-card_1-v2-annotations.txt")).toBe(1);
    expect(fixture.site.uploadAttemptCounts.get("design-card_1-v2-1-ast_1.png")).toBe(1);
    expect(fixture.site.startAttempts).toBe(1);
  });

  it("confirm waits behind an in-flight retry, fresh-reads after the lock, and never re-creates or re-uploads", async () => {
    const fixture = await makeFixture();
    const retryEntered = Promise.withResolvers<void>();
    const releaseRetry = Promise.withResolvers<void>();
    fixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 1) {
        return json(400, { error: { code: "bad_file", message: "reject before commit" } });
      }
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 2) {
        retryEntered.resolve();
        return releaseRetry.promise.then(() => ctx.receipt(ctx.commit()));
      }
      return null;
    };
    const prep = await prepared(fixture, "op_confirm_after_retry_1");
    const partial = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(partial.state).toBe("needs_retry");
    expect(partial.closedAt).toBeNull();

    const retryPromise = fixture.executor.retryUploadsHandoff("op_confirm_after_retry_1");
    await retryEntered.promise;
    const alive = expectOk(await fixture.executor.getHandoff("op_confirm_after_retry_1"));
    expect(alive.items.map((item) => item.status)).toEqual(["uploaded", "uploading", "uploaded"]);

    const freshPrep = await prepared(fixture, "op_confirm_after_retry_1");
    let confirmSettled = false;
    const confirmPromise = fixture.executor.confirmHandoff(freshPrep);
    void confirmPromise.then(() => {
      confirmSettled = true;
    });
    await flushMicrotasks();
    const confirmSettledWhileBlocked = confirmSettled;
    expect(fixture.site.uploadAttempts.map((entry) => entry.filename)).toEqual([
      "design-card_1-v2.html",
      "design-card_1-v2-annotations.txt",
      "design-card_1-v2-1-ast_1.png",
      "design-card_1-v2-annotations.txt",
    ]);

    releaseRetry.resolve();
    const retried = expectOk(await retryPromise);
    expect(retried.start.state).toBe("started");
    expect(retried.closedAt).not.toBeNull();
    expect(confirmSettledWhileBlocked).toBe(false);
    const confirmed = expectOk(await confirmPromise);
    expect(confirmed.start.state).toBe("started");
    expect(confirmed.closedAt).not.toBeNull();
    expect(confirmed.create.taskId).toBe("tsk_1");
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(1);
    expect(fixture.site.uploadAttempts.map((entry) => entry.filename)).toEqual([
      "design-card_1-v2.html",
      "design-card_1-v2-annotations.txt",
      "design-card_1-v2-1-ast_1.png",
      "design-card_1-v2-annotations.txt",
    ]);
    expect(fixture.site.uploadAttemptCounts.get("design-card_1-v2.html")).toBe(1);
    expect(fixture.site.uploadAttemptCounts.get("design-card_1-v2-annotations.txt")).toBe(2);
    expect(fixture.site.uploadAttemptCounts.get("design-card_1-v2-1-ast_1.png")).toBe(1);
    expect(fixture.site.startAttempts).toBe(1);
  });

  it("closes successful start, observed start, and no-start completions with ttl; unknown and pending stay open", async () => {
    const startedFixture = await makeFixture({ journalOptions: { ttlMs: 5000 } });
    const startedPrep = await prepared(startedFixture, "op_close_started_1");
    const started = expectOk(await startedFixture.executor.confirmHandoff(startedPrep));
    expect(started.state).toBe("started");
    expect(started.closedAt).not.toBeNull();
    expect(started.expiresAt).toBe(new Date(Date.parse(started.closedAt!) + 5000).toISOString());
    const startedOnDisk = JSON.parse(
      await fs.readFile(path.join(startedFixture.dir, "op_close_started_1.json"), "utf8"),
    ) as HandoffJournalRecord;
    expect(startedOnDisk.closedAt).toBe(started.closedAt);
    expect(startedOnDisk.expiresAt).toBe(started.expiresAt);
    expect(started.expired).toBe(false);

    const noStartFixture = await makeFixture({ journalOptions: { ttlMs: 5000 } });
    const noStartPrep = await prepared(noStartFixture, "op_close_nostart_1", {
      create: { title: "t", projectId: "p1", autoStart: false },
    });
    const noStart = expectOk(await noStartFixture.executor.confirmHandoff(noStartPrep));
    expect(noStart.state).toBe("uploaded_no_start");
    expect(noStart.closedAt).not.toBeNull();
    expect(noStart.expiresAt).toBe(new Date(Date.parse(noStart.closedAt!) + 5000).toISOString());

    const observedFixture = await makeFixture({ journalOptions: { ttlMs: 5000 } });
    observedFixture.site.startOverride = () => json(409, { error: { code: "already_bound", message: "bound" } });
    const observedPrep = await prepared(observedFixture, "op_close_observed_1");
    const unknownStart = expectOk(await observedFixture.executor.confirmHandoff(observedPrep));
    expect(unknownStart.start.state).toBe("start_unknown");
    expect(unknownStart.closedAt).toBeNull();
    expect(unknownStart.expiresAt).toBeNull();
    const observedTask = observedFixture.site.tasks.get("tsk_1")!;
    observedTask.stages = [{ id: "stg_1", kind: "agent", status: "running" }];
    const observed = expectOk(await observedFixture.executor.startHandoff("op_close_observed_1"));
    expect(observed.start.state).toBe("started_observed");
    expect(observed.closedAt).not.toBeNull();
    expect(observed.expiresAt).toBe(new Date(Date.parse(observed.closedAt!) + 5000).toISOString());

    const unknownFixture = await makeFixture({ journalOptions: { ttlMs: 10 } });
    unknownFixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 1) {
        return hangUntilAbort(ctx.signal);
      }
      return null;
    };
    const unknownPrep = await prepared(unknownFixture, "op_close_unknown_1");
    const unknown = expectOk(await unknownFixture.executor.confirmHandoff(unknownPrep));
    expect(unknown.state).toBe("needs_reconcile");
    expect(unknown.closedAt).toBeNull();
    expect(unknown.expiresAt).toBeNull();
    unknownFixture.now.current += 100_000;
    const laidOverUnknown = expectOk(await unknownFixture.executor.getHandoff("op_close_unknown_1"));
    expect(laidOverUnknown.closedAt).toBeNull();
    expect(laidOverUnknown.expired).toBe(false);
  });

  it("expired closed successful records are pruned at capacity without old-id resurrection; unresolved records stay", async () => {
    const fixture = await makeFixture({ journalOptions: { maxEntries: 1, ttlMs: 10 } });
    const firstPrep = await prepared(fixture, "op_prune_success_1");
    const first = expectOk(await fixture.executor.confirmHandoff(firstPrep));
    expect(first.state).toBe("started");
    expect(first.closedAt).not.toBeNull();
    expect(first.expiresAt).not.toBeNull();
    fixture.now.current += 1000;

    const secondPrep = await prepared(fixture, "op_prune_success_2");
    const second = expectOk(await fixture.executor.confirmHandoff(secondPrep));
    expect(second.state).toBe("started");
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(2);
    expect(await fixture.executor.getHandoff("op_prune_success_1")).toMatchObject({
      ok: false,
      code: "not_found",
    });
    await expect(fs.stat(path.join(fixture.dir, "op_prune_success_1.json"))).rejects.toThrow();
    expect(await fixture.journal.count()).toBe(1);

    // Restart/load sees the durable tombstone: the pruned id cannot be resurrected.
    const reloaded = createHandoffJournalStore({
      dir: fixture.dir,
      now: () => new Date(fixture.now.current),
    });
    await reloaded.init();
    expect(await reloaded.get("op_prune_success_1")).toBeNull();
    expect(await reloaded.isTombstoned("op_prune_success_1")).toBe(true);
    const oldAgain = await prepared(fixture, "op_prune_success_1");
    const oldReplay = await fixture.executor.confirmHandoff(oldAgain);
    expect(oldReplay).toMatchObject({ ok: false, code: "operation_expired" });
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(2);

    // Unresolved records are never pruned and still occupy the single capacity slot.
    fixture.now.current += 1000;
    fixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt")) {
        return hangUntilAbort(ctx.signal);
      }
      return null;
    };
    const unresolvedPrep = await prepared(fixture, "op_prune_success_3");
    const unresolved = expectOk(await fixture.executor.confirmHandoff(unresolvedPrep));
    expect(unresolved.state).toBe("needs_reconcile");
    expect(unresolved.closedAt).toBeNull();
    fixture.now.current += 100_000;

    const fourthPrep = await prepared(fixture, "op_prune_success_4");
    const rejected = await fixture.executor.confirmHandoff(fourthPrep);
    expect(rejected).toMatchObject({ ok: false, code: "journal_full" });
    expect(posts(fixture, "/api/agent/v1/tasks")).toHaveLength(3);
    expect(expectOk(await fixture.executor.getHandoff("op_prune_success_3")).state).toBe("needs_reconcile");
    expect(await fixture.journal.isTombstoned("op_prune_success_3")).toBe(false);
  });

  it("baseline detail failure stops before any upload, keeps the created task id, and retry captures the baseline", async () => {
    const fixture = await makeFixture();
    fixture.site.detailOverride = ({ attempt }) => {
      if (attempt === 1) return json(500, { error: { code: "internal", message: "detail unavailable" } });
      return null;
    };
    const prep = await prepared(fixture, "op_baseline_detail_1");
    const failed = await fixture.executor.confirmHandoff(prep);
    expect(failed.ok).toBe(false);
    if (failed.ok) throw new Error("expected baseline failure");
    expect(failed.code).toBe("unexpected");
    expect(failed.handoff?.create).toMatchObject({ state: "created", taskId: "tsk_1" });
    expect(failed.handoff?.items.map((item) => item.status)).toEqual(["pending", "pending", "pending"]);
    expect(failed.handoff?.closedAt).toBeNull();
    expect(fixture.site.uploadAttempts).toHaveLength(0);
    expect(posts(fixture, "/api/agent/v1/tasks/tsk_1/attachments")).toHaveLength(0);

    const inspect = createHandoffJournalStore({ dir: fixture.dir, now: () => new Date(fixture.now.current) });
    await inspect.init();
    const stopped = await inspect.get("op_baseline_detail_1");
    expect(stopped?.createState).toBe("created");
    expect(stopped?.taskId).toBe("tsk_1");
    expect(stopped?.baselineCaptured).not.toBe(true);

    fixture.site.detailOverride = null;
    const retried = expectOk(await fixture.executor.retryUploadsHandoff("op_baseline_detail_1"));
    expect(retried.state).toBe("started");
    expect(retried.baselineAttachmentIds).toEqual([]);
    expect(fixture.site.uploadAttempts).toHaveLength(3);
    const after = createHandoffJournalStore({ dir: fixture.dir, now: () => new Date(fixture.now.current) });
    await after.init();
    const captured = await after.get("op_baseline_detail_1");
    expect(captured?.baselineCaptured).toBe(true);
    expect(captured?.baselineCapturedAt).toBeTruthy();
    expect(captured?.baselineAttachmentIds).toEqual([]);
    expect(captured?.closedAt).not.toBeNull();
  });

  it("baseline detail 404 also stops with zero uploads and keeps the created record", async () => {
    const fixture = await makeFixture();
    fixture.site.detailOverride = ({ attempt }) =>
      attempt === 1 ? json(404, { error: { code: "not_found", message: "task gone" } }) : null;
    const prep = await prepared(fixture, "op_baseline_404_1");
    const failed = await fixture.executor.confirmHandoff(prep);
    expect(failed).toMatchObject({ ok: false, code: "not_found" });
    if (failed.ok) throw new Error("expected baseline 404");
    expect(failed.handoff?.create).toMatchObject({ state: "created", taskId: "tsk_1" });
    expect(failed.handoff?.items.every((item) => item.status === "pending")).toBe(true);
    expect(fixture.site.uploadAttempts).toHaveLength(0);
  });

  it("baseline WAL write failure retains created task id with zero uploads; retry persists baseline then uploads", async () => {
    let failOnce = true;
    const fixture = await makeFixture({
      wrapJournal: (store) => ({
        ...store,
        write: async (record) => {
          if (failOnce && record.baselineCaptured === true) {
            failOnce = false;
            throw new Error("disk full");
          }
          await store.write(record);
        },
      }),
    });
    const prep = await prepared(fixture, "op_baseline_wal_1");
    const failed = await fixture.executor.confirmHandoff(prep);
    expect(failed).toMatchObject({ ok: false, code: "journal_io" });
    if (failed.ok) throw new Error("expected baseline WAL failure");
    expect(failed.handoff?.create).toMatchObject({ state: "created", taskId: "tsk_1" });
    expect(failed.handoff?.items.every((item) => item.status === "pending")).toBe(true);
    expect(failed.handoff?.closedAt).toBeNull();
    expect(fixture.site.uploadAttempts).toHaveLength(0);

    const retried = expectOk(await fixture.executor.retryUploadsHandoff("op_baseline_wal_1"));
    expect(retried.state).toBe("started");
    expect(fixture.site.uploadAttempts).toHaveLength(3);
    const inspect = createHandoffJournalStore({ dir: fixture.dir, now: () => new Date(fixture.now.current) });
    await inspect.init();
    const captured = await inspect.get("op_baseline_wal_1");
    expect(captured?.baselineCaptured).toBe(true);
    expect(captured?.baselineCapturedAt).toBeTruthy();
  });

  it("retry re-reads the original task with tasks:read and verifies claimed attachments before any upload", async () => {
    const fixture = await makeFixture();
    fixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 1) {
        return json(400, { error: { code: "bad_file", message: "reject" } });
      }
      return null;
    };
    const prep = await prepared(fixture, "op_retry_check_1");
    const partial = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(partial.items.map((item) => item.status)).toEqual(["uploaded", "failed", "uploaded"]);
    const uploadsBefore = fixture.site.uploadAttempts.length;
    const task = fixture.site.tasks.get("tsk_1")!;
    const html = [...task.attachments.values()].find((att) => att.filename.endsWith(".html"))!;
    const savedHtml = { ...html };

    fixture.site.tokenPermissions = ["tasks:write"];
    const missingRead = await fixture.executor.retryUploadsHandoff("op_retry_check_1");
    expect(missingRead).toMatchObject({ ok: false, code: "forbidden" });
    expect(fixture.site.uploadAttempts).toHaveLength(uploadsBefore);
    fixture.site.tokenPermissions = ["tasks:read", "tasks:write", "workflow:write"];

    fixture.site.detailOverride = () =>
      json(200, {
        task: { id: "tsk_1", status: "open", workflowState: "" },
        stages: [],
        runs: [],
        attachments: [...task.attachments.values()].map((att) => ({
          id: att.id,
          taskId: att.taskId,
          filename: att.filename,
          mimeType: att.mimeType,
          sizeBytes: att.sizeBytes,
          sha256: att.sha256,
        })),
      });
    const untrustedDetail = await fixture.executor.retryUploadsHandoff("op_retry_check_1");
    expect(untrustedDetail).toMatchObject({ ok: false, code: "invalid_state" });
    expect(fixture.site.uploadAttempts).toHaveLength(uploadsBefore);
    fixture.site.detailOverride = null;

    task.attachments.delete(html.id);
    const missingClaim = await fixture.executor.retryUploadsHandoff("op_retry_check_1");
    expect(missingClaim).toMatchObject({ ok: false, code: "invalid_state" });
    expect(fixture.site.uploadAttempts).toHaveLength(uploadsBefore);
    const kept = expectOk(await fixture.executor.getHandoff("op_retry_check_1"));
    expect(kept.create.taskId).toBe("tsk_1");
    expect(kept.items[0]).toMatchObject({ status: "uploaded", attachmentId: html.id });

    task.attachments.set(html.id, savedHtml);
    task.status = "closed";
    const closed = await fixture.executor.retryUploadsHandoff("op_retry_check_1");
    expect(closed).toMatchObject({ ok: false, code: "invalid_state" });
    expect(fixture.site.uploadAttempts).toHaveLength(uploadsBefore);
    task.status = "open";

    fixture.site.tasks.delete("tsk_1");
    const missingTask = await fixture.executor.retryUploadsHandoff("op_retry_check_1");
    expect(missingTask).toMatchObject({ ok: false, code: "not_found" });
    expect(fixture.site.uploadAttempts).toHaveLength(uploadsBefore);
    const preserved = expectOk(await fixture.executor.getHandoff("op_retry_check_1"));
    expect(preserved.create.taskId).toBe("tsk_1");
    expect(preserved.items[0]).toMatchObject({ status: "uploaded", attachmentId: html.id });

    fixture.site.tasks.set("tsk_1", task);
    const retried = expectOk(await fixture.executor.retryUploadsHandoff("op_retry_check_1"));
    expect(retried.start.state).toBe("started");
    expect(fixture.site.uploadAttempts.slice(uploadsBefore).map((entry) => entry.filename)).toEqual([
      "design-card_1-v2-annotations.txt",
    ]);
  });

  it("upload WAL is written before the fresh auth gate; guard mismatch rolls back to not-sent with zero POSTs", async () => {
    let authCalls = 0;
    let bumpAuth: (() => void) | undefined;
    const writes: HandoffJournalRecord[] = [];
    const fixture = await makeFixture({
      onResolveAuth: () => {
        authCalls += 1;
        if (authCalls === 3) bumpAuth?.();
      },
      wrapJournal: (store) => ({
        ...store,
        write: async (record) => {
          writes.push(JSON.parse(JSON.stringify(record)) as HandoffJournalRecord);
          await store.write(record);
        },
      }),
    });
    bumpAuth = () => {
      fixture.auth.authGeneration = 2;
    };
    const prep = await prepared(fixture, "op_upload_gate_1", {
      create: { title: "t", projectId: "p1", autoStart: false },
    });
    const result = await fixture.executor.confirmHandoff(prep);
    expect(result).toMatchObject({ ok: false, code: "site_or_auth_changed" });
    if (result.ok) throw new Error("expected upload guard mismatch");
    expect(result.handoff?.items.map((item) => item.status)).toEqual(["pending", "pending", "pending"]);
    expect(result.handoff?.items.every((item) => item.attempts === 0)).toBe(true);
    expect(result.handoff?.closedAt).toBeNull();
    expect(fixture.site.uploadAttempts).toHaveLength(0);
    expect(posts(fixture, "/api/agent/v1/tasks/tsk_1/attachments")).toHaveLength(0);
    const uploadWal = writes.filter((record) => record.items.some((item) => item.status === "uploading"));
    expect(uploadWal.length).toBeGreaterThanOrEqual(1);
    expect(uploadWal[0]!.items[0]).toMatchObject({ status: "uploading", attempts: 1 });
    const last = writes[writes.length - 1]!;
    expect(last.items[0]).toMatchObject({ status: "pending", attempts: 0 });
    expect(last.startState).toBe("pending");
  });

  it("start WAL is written before the fresh auth gate; guard mismatch rolls back start to pending with zero /start POSTs", async () => {
    let authCalls = 0;
    let bumpAuth: (() => void) | undefined;
    const writes: HandoffJournalRecord[] = [];
    const fixture = await makeFixture({
      onResolveAuth: () => {
        authCalls += 1;
        if (authCalls === 7) bumpAuth?.();
      },
      wrapJournal: (store) => ({
        ...store,
        write: async (record) => {
          writes.push(JSON.parse(JSON.stringify(record)) as HandoffJournalRecord);
          await store.write(record);
        },
      }),
    });
    bumpAuth = () => {
      fixture.auth.authGeneration = 2;
    };
    const prep = await prepared(fixture, "op_start_gate_1");
    const result = await fixture.executor.confirmHandoff(prep);
    expect(result).toMatchObject({ ok: false, code: "site_or_auth_changed" });
    if (result.ok) throw new Error("expected start guard mismatch");
    expect(result.handoff?.items.every((item) => item.status === "uploaded")).toBe(true);
    expect(result.handoff?.start.state).toBe("pending");
    expect(result.handoff?.start.failure).toBeUndefined();
    expect(result.handoff?.closedAt).toBeNull();
    expect(fixture.site.startAttempts).toBe(0);
    const startWalIndex = writes.findIndex((record) => record.startState === "starting");
    expect(startWalIndex).toBeGreaterThanOrEqual(0);
    expect(writes[startWalIndex]!.items.every((item) => item.status === "uploaded")).toBe(true);
    const last = writes[writes.length - 1]!;
    expect(last.startState).toBe("pending");
    expect(last.startFailure).toBeUndefined();
  });

  it("reconcile verifies known-sha and old no-sha candidates together; ambiguity or unverifiable stays unknown", async () => {
    const fixture = await makeFixture();
    fixture.site.uploadOverride = (ctx) => {
      if (ctx.filename.endsWith(".txt") && ctx.attempt === 1) {
        return json(500, { error: { code: "internal", message: "unknown upload" } });
      }
      return null;
    };
    const prep = await prepared(fixture, "op_reconcile_old_1");
    const partial = expectOk(await fixture.executor.confirmHandoff(prep));
    expect(partial.items.map((item) => item.status)).toEqual(["uploaded", "unknown", "pending"]);
    const task = fixture.site.tasks.get("tsk_1")!;
    const txtName = "design-card_1-v2-annotations.txt";
    const shaCandidateId = `att_${fixture.site.attachmentSeq++}`;
    task.attachments.set(shaCandidateId, {
      id: shaCandidateId,
      taskId: "tsk_1",
      filename: txtName,
      mimeType: "text/plain",
      bytes: TXT,
      sizeBytes: TXT.byteLength,
      sha256: sha256(TXT),
    });
    const oldCandidateId = `att_${fixture.site.attachmentSeq++}`;
    task.attachments.set(oldCandidateId, {
      id: oldCandidateId,
      taskId: "tsk_1",
      filename: txtName,
      mimeType: "text/plain",
      bytes: TXT,
      sizeBytes: TXT.byteLength,
      sha256: sha256(TXT),
      omitSha: true,
    });
    const ambiguous = expectOk(await fixture.executor.reconcileHandoff("op_reconcile_old_1"));
    expect(ambiguous.items[1]!.status).toBe("unknown");
    expect(fixture.site.downloadHits).toContain(oldCandidateId);

    task.attachments.delete(oldCandidateId);
    fixture.site.detailOverride = () =>
      json(200, {
        task: { id: "tsk_1", status: "open", workflowState: "idle" },
        stages: [],
        runs: [],
        attachments: [
          {
            id: shaCandidateId,
            taskId: "tsk_1",
            filename: txtName,
            mimeType: "text/plain",
            sizeBytes: TXT.byteLength,
            sha256: sha256(TXT),
          },
          {
            id: "att_ghost_old",
            taskId: "tsk_1",
            filename: txtName,
            mimeType: "text/plain",
            sizeBytes: TXT.byteLength,
          },
        ],
      });
    const unverifiable = expectOk(await fixture.executor.reconcileHandoff("op_reconcile_old_1"));
    expect(unverifiable.items[1]!.status).toBe("unknown");
    expect(fixture.site.downloadHits).toContain("att_ghost_old");

    fixture.site.detailOverride = null;
    const claimed = expectOk(await fixture.executor.reconcileHandoff("op_reconcile_old_1"));
    expect(claimed.items[1]).toMatchObject({ status: "uploaded", attachmentId: shaCandidateId });
  });

  it("start observation requires typed same-task stage/run evidence and start requires trusted workflow detail", async () => {
    const observedFixture = await makeFixture();
    observedFixture.site.startOverride = () => json(409, { error: { code: "already_bound", message: "bound" } });
    const observedPrep = await prepared(observedFixture, "op_observe_typed_1");
    const pending = expectOk(await observedFixture.executor.confirmHandoff(observedPrep));
    expect(pending.start.state).toBe("start_unknown");
    const observedTask = observedFixture.site.tasks.get("tsk_1")!;
    observedTask.stages = [null];
    observedTask.runs = [{}];
    const malformed = expectOk(await observedFixture.executor.startHandoff("op_observe_typed_1"));
    expect(malformed.start.state).toBe("start_unknown");
    observedTask.stages = [{ id: "stg_1", kind: "agent", status: "running", taskId: "tsk_other" }];
    observedTask.runs = [{ id: "run_1", taskStageId: "stg_1", status: "active", taskId: "tsk_other" }];
    const foreign = expectOk(await observedFixture.executor.startHandoff("op_observe_typed_1"));
    expect(foreign.start.state).toBe("start_unknown");
    observedTask.stages = [{ id: "stg_1", kind: "agent", status: "running", taskId: "tsk_1" }];
    observedTask.runs = [{ id: "run_1", taskStageId: "stg_1", status: "active", taskId: "tsk_1" }];
    const observed = expectOk(await observedFixture.executor.startHandoff("op_observe_typed_1"));
    expect(observed.start.state).toBe("started_observed");
    expect(observed.start.observed).toMatchObject({ stages: 1, runs: 1 });
    expect(observed.closedAt).not.toBeNull();

    const untrustedFixture = await makeFixture();
    const detailFor = (input: { status: string; workflowState: string; stages: unknown[]; runs: unknown[] }): Response => {
      const task = untrustedFixture.site.tasks.get("tsk_1")!;
      return json(200, {
        task: { id: task.id, title: task.title, projectId: task.projectId, status: input.status, workflowState: input.workflowState },
        stages: input.stages,
        runs: input.runs,
        attachments: [...task.attachments.values()].map((att) => ({
          id: att.id,
          taskId: att.taskId,
          filename: att.filename,
          mimeType: att.mimeType,
          sizeBytes: att.sizeBytes,
          sha256: att.sha256,
        })),
      });
    };
    untrustedFixture.site.detailOverride = ({ attempt }) => {
      if (attempt === 1) return null;
      if (attempt === 2) return detailFor({ status: "open", workflowState: "", stages: [], runs: [] });
      if (attempt === 3) return detailFor({ status: "open", workflowState: "idle", stages: [null], runs: [{}] });
      return null;
    };
    const untrustedPrep = await prepared(untrustedFixture, "op_untrusted_detail_1");
    const first = expectOk(await untrustedFixture.executor.confirmHandoff(untrustedPrep));
    expect(first.start.state).toBe("start_failed");
    expect(first.start.failure).toMatchObject({ code: "detail_untrusted" });
    expect(untrustedFixture.site.startAttempts).toBe(0);
    const malformedDetail = expectOk(await untrustedFixture.executor.startHandoff("op_untrusted_detail_1"));
    expect(malformedDetail.start.state).toBe("start_failed");
    expect(malformedDetail.start.failure).toMatchObject({ code: "detail_untrusted" });
    expect(untrustedFixture.site.startAttempts).toBe(0);
    const started = expectOk(await untrustedFixture.executor.startHandoff("op_untrusted_detail_1"));
    expect(started.start.state).toBe("started");
    expect(started.closedAt).not.toBeNull();
    expect(untrustedFixture.site.startAttempts).toBe(1);
  });

  it("non-authoritative gateway 422 and wrong-route codes stay unknown instead of failed or forbidden", async () => {
    const createFixture = await makeFixture();
    createFixture.site.createOverride = () => json(422, { error: { code: "bad_file", message: "gateway 422" } });
    const createPrep = await prepared(createFixture, "op_gateway_create_1");
    const created = expectOk(await createFixture.executor.confirmHandoff(createPrep));
    expect(created.create.state).toBe("create_unknown");
    expect(created.closedAt).toBeNull();
    expect(createFixture.site.uploadAttempts).toHaveLength(0);

    for (const [index, response] of [
      json(422, { error: { code: "bad_file", message: "gateway 422" } }),
      json(400, { error: { code: "bad_field", message: "wrong route code" } }),
      json(502, { error: { code: "storage_unavailable", message: "storage backend receipt lost" } }),
    ].entries()) {
      const fixture = await makeFixture();
      fixture.site.uploadOverride = (ctx) =>
        ctx.filename.endsWith(".txt") && ctx.attempt === 1 ? response.clone() : null;
      const prep = await prepared(fixture, `op_gateway_upload_${index + 1}`);
      const partial = expectOk(await fixture.executor.confirmHandoff(prep));
      expect(partial.items.map((item) => item.status)).toEqual(["uploaded", "unknown", "pending"]);
      expect(partial.start.state).toBe("pending");
      expect(partial.closedAt).toBeNull();
      expect(fixture.site.startAttempts).toBe(0);
      const blocked = await fixture.executor.retryUploadsHandoff(`op_gateway_upload_${index + 1}`);
      expect(blocked).toMatchObject({ ok: false, code: "unknown_items" });
      expect(fixture.site.uploadAttempts).toHaveLength(2);
    }

    for (const [index, response] of [
      json(422, { error: { code: "bad_template", message: "gateway 422" } }),
      json(401, { error: { message: "proxy 401 without route code" } }),
      json(403, { error: { code: "admin_required", message: "code not on start route" } }),
    ].entries()) {
      const fixture = await makeFixture();
      fixture.site.startOverride = () => response.clone();
      const prep = await prepared(fixture, `op_gateway_start_${index + 1}`);
      const handoff = expectOk(await fixture.executor.confirmHandoff(prep));
      expect(handoff.start.state).toBe("start_unknown");
      expect(handoff.start.state).not.toBe("start_failed");
      expect(handoff.closedAt).toBeNull();
      expect(fixture.site.startAttempts).toBe(1);
    }
  });
});
