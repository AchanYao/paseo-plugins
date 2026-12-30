import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHandoffExecutor, type HandoffExecutor, type HandoffExecutorDeps, type PreparedHandoff } from "../server/handoff-executor.js";
import { createHandoffJournalStore, type HandoffJournalStore } from "../server/handoff-journal.js";
import type { FetchLike } from "../server/handoff-transport.js";

const encoder = new TextEncoder();
const SITE_URL = "https://folio.example";
const TOKEN = "desk_storage_fixture";
const STORAGE_A = "gen_storage_a";
const STORAGE_B = "gen_storage_b";

const HTML = encoder.encode("<!doctype html><html><body>draft v2</body></html>");
const TXT = encoder.encode("#1 open note\n");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const FILES = [
  { filename: "design-card_1-v2.html", mimeType: "text/html", bytes: HTML },
  { filename: "design-card_1-v2-annotations.txt", mimeType: "text/plain", bytes: TXT },
  { filename: "design-card_1-v2-1-ast_1.png", mimeType: "image/png", bytes: PNG },
];

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

type FakeSite = {
  requests: Array<{ method: string; path: string }>;
  attachments: Map<string, { id: string; taskId: string; filename: string; mimeType: string; bytes: Uint8Array; sha256: string }>;
  uploadHandler: (ctx: { attempt: number; filename: string; bytes: Uint8Array }) => Response | null;
  uploadCount: number;
  createCount: number;
  startCount: number;
  fetchImpl: FetchLike;
};

function makeFakeSite(): FakeSite {
  const site: FakeSite = {
    requests: [],
    attachments: new Map(),
    uploadHandler: () => null,
    uploadCount: 0,
    createCount: 0,
    startCount: 0,
    fetchImpl: async (url, init) => {
      const parsed = new URL(url);
      const method = (init?.method ?? "GET").toUpperCase();
      site.requests.push({ method, path: parsed.pathname });
      if (method === "GET" && parsed.pathname === "/health") return json(200, { ok: true, siteId: "site_1" });
      if (method === "GET" && parsed.pathname === "/api/agent/v1/token") {
        return json(200, { kind: "client", id: "tok_1", permissions: ["tasks:read", "tasks:write", "workflow:write"] });
      }
      if (method === "POST" && parsed.pathname === "/api/agent/v1/tasks") {
        site.createCount += 1;
        return json(201, { task: { id: "tsk_1" }, started: false });
      }
      const uploadMatch = /^\/api\/agent\/v1\/tasks\/([^/]+)\/attachments$/.exec(parsed.pathname);
      if (method === "POST" && uploadMatch) {
        const taskId = decodeURIComponent(uploadMatch[1]!);
        site.uploadCount += 1;
        const body = new TextDecoder().decode(init?.body as Uint8Array);
        const filename = /filename="([^"]+)"/.exec(body)?.[1] ?? "";
        const file = FILES.find((entry) => entry.filename === filename);
        if (!file) return json(400, { error: { code: "bad_file", message: "unknown file" } });
        const override = site.uploadHandler({ attempt: site.uploadCount, filename, bytes: file.bytes });
        if (override) return override;
        const id = `att_${site.attachments.size + 1}`;
        const attachment = { id, taskId, filename, mimeType: file.mimeType, bytes: file.bytes, sha256: sha256(file.bytes) };
        site.attachments.set(id, attachment);
        return json(201, {
          attachment: {
            id,
            taskId,
            filename,
            mimeType: file.mimeType,
            sizeBytes: file.bytes.byteLength,
            sha256: attachment.sha256,
          },
        });
      }
      const detailMatch = /^\/api\/agent\/v1\/tasks\/([^/]+)$/.exec(parsed.pathname);
      if (method === "GET" && detailMatch) {
        const taskId = decodeURIComponent(detailMatch[1]!);
        return json(200, {
          task: { id: taskId, title: "Design", projectId: "prj_1", status: "open", workflowState: "idle" },
          stages: [],
          runs: [],
          attachments: [...site.attachments.values()]
            .filter((att) => att.taskId === taskId)
            .map((att) => ({
              id: att.id,
              taskId: att.taskId,
              filename: att.filename,
              mimeType: att.mimeType,
              sizeBytes: att.bytes.byteLength,
              sha256: att.sha256,
            })),
        });
      }
      const startMatch = /^\/api\/agent\/v1\/tasks\/([^/]+)\/start$/.exec(parsed.pathname);
      if (method === "POST" && startMatch) {
        site.startCount += 1;
        return json(200, { task: { id: decodeURIComponent(startMatch[1]!), status: "open", workflowState: "running" } });
      }
      return json(404, { error: { code: "not_found", message: "no route" } });
    },
  };
  return site;
}

type Fixture = {
  site: FakeSite;
  executor: HandoffExecutor;
  journal: HandoffJournalStore;
  currentGeneration: { value: string };
  reconstructCalls: { count: number };
  sourceOverride: { value: { hostId: string; workspaceId: string; agentId: string } | null };
  prepare: (operationId: string, storageGeneration?: string) => Promise<PreparedHandoff>;
};

async function makeFixture(options: {
  autoStart?: boolean;
  onResolveAuth?: (call: number) => void;
  reconstruct?: () => Promise<{ ok: true; files: Array<{ filename: string; mimeType: string; bytes: Uint8Array }> }>;
} = {}): Promise<Fixture> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "folio-handoff-storage-"));
  tempDirs.push(dir);
  const site = makeFakeSite();
  const journal = createHandoffJournalStore({ dir });
  const currentGeneration = { value: STORAGE_A };
  const reconstructCalls = { count: 0 };
  const sourceOverride: { value: { hostId: string; workspaceId: string; agentId: string } | null } = { value: null };
  let authCalls = 0;
  const deps: HandoffExecutorDeps = {
    journal,
    fetchImpl: site.fetchImpl,
    timeoutMs: 50,
    log: () => undefined,
    isStorageCurrent: (generation) => generation === currentGeneration.value,
    resolveAuth: async () => {
      authCalls += 1;
      options.onResolveAuth?.(authCalls);
      return { ok: true, apiUrl: SITE_URL, displayUrl: SITE_URL, token: TOKEN, authGeneration: 1 };
    },
    validateSource: async (raw) => {
      if (sourceOverride.value) return { ok: true, source: sourceOverride.value };
      const record = raw as { hostId: string; workspaceId: string; agentId: string };
      return { ok: true, source: { hostId: record.hostId, workspaceId: record.workspaceId, agentId: record.agentId } };
    },
    reconstructSnapshot: async () => {
      reconstructCalls.count += 1;
      if (options.reconstruct) return options.reconstruct();
      return { ok: true, files: FILES };
    },
  };
  const executor = createHandoffExecutor(deps);
  const prepare = async (operationId: string, storageGeneration = STORAGE_A) => {
    const result = await executor.prepareHandoff({
      operationId,
      storageGeneration,
      source: { hostId: "host_1", workspaceId: "ws_1", agentId: "agent_1", label: "Design" },
      create: { title: "Design v2", projectId: "prj_1", autoStart: options.autoStart ?? false },
      selections: [{ cardId: "card_1", version: 2, includeAnnotations: true }],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.message);
    return result.prepared;
  };
  return { site, executor, journal, currentGeneration, reconstructCalls, sourceOverride, prepare };
}

describe("handoff storageGeneration fence", () => {
  it("cutover after journal prep and reauth sends zero create POST and records provably unissued", async () => {
    const fixture = await makeFixture({
      onResolveAuth: (call) => {
        if (call === 2) fixture.currentGeneration.value = STORAGE_B;
      },
    });
    const prepared = await fixture.prepare("op_cutover_create", STORAGE_A);
    const result = await fixture.executor.confirmHandoff(prepared, { storageGeneration: STORAGE_A });
    expect(result).toMatchObject({ ok: false, code: "storage_changed" });
    expect(fixture.site.createCount).toBe(0);
    expect(fixture.site.uploadCount).toBe(0);
    expect(fixture.site.startCount).toBe(0);
    const record = await fixture.journal.get("op_cutover_create");
    expect(record).toMatchObject({
      createState: "create_failed",
      createFailure: { code: "storage_changed" },
      taskId: null,
    });
    expect(record?.closedAt).not.toBeNull();
  });

  it("cutover after freeze before confirm sends zero create POST", async () => {
    const fixture = await makeFixture();
    const prepared = await fixture.prepare("op_cutover_before_confirm", STORAGE_A);
    fixture.currentGeneration.value = STORAGE_B;
    const result = await fixture.executor.confirmHandoff(prepared, { storageGeneration: STORAGE_A });
    expect(result).toMatchObject({ ok: false, code: "storage_changed" });
    expect(fixture.site.createCount).toBe(0);
    expect(fixture.site.requests.filter((req) => req.method === "POST")).toEqual([]);
    expect(await fixture.journal.get("op_cutover_before_confirm")).toBeNull();
  });

  it("first attachment uploaded then cutover never posts second and preserves original receipt", async () => {
    const fixture = await makeFixture();
    fixture.site.uploadHandler = ({ attempt }) => {
      if (attempt === 1) fixture.currentGeneration.value = STORAGE_B;
      return null;
    };
    const prepared = await fixture.prepare("op_cutover_upload", STORAGE_A);
    const result = await fixture.executor.confirmHandoff(prepared, { storageGeneration: STORAGE_A });
    expect(result).toMatchObject({ ok: false, code: "storage_changed" });
    expect(fixture.site.createCount).toBe(1);
    expect(fixture.site.uploadCount).toBe(1);
    expect(fixture.site.startCount).toBe(0);
    const receipt = result.handoff;
    expect(receipt?.create).toMatchObject({ state: "created", taskId: "tsk_1" });
    expect(receipt?.items.map((item) => item.status)).toEqual(["uploaded", "pending", "pending"]);
    expect(receipt?.items[0]?.attachmentId).toBe("att_1");
    expect(receipt?.items[1]?.attachmentId).toBeUndefined();
    expect(receipt?.items.some((item) => item.status === "unknown")).toBe(false);
    const stored = await fixture.executor.getHandoff("op_cutover_upload");
    expect(stored.handoff?.items[0]?.attachmentId).toBe("att_1");
  });

  it("reconcile claims unknown read-only after cutover; retry needs current local read even with frozen bytes in memory", async () => {
    const fixture = await makeFixture();
    fixture.site.uploadHandler = ({ attempt }) => {
      if (attempt === 2) {
        const file = FILES[1]!;
        const id = "att_late";
        fixture.site.attachments.set(id, { id, taskId: "tsk_1", filename: file.filename, mimeType: file.mimeType, bytes: file.bytes, sha256: sha256(file.bytes) });
        return json(500, { error: { code: "internal", message: "after commit" } });
      }
      return null;
    };
    const prepared = await fixture.prepare("op_recover_retry", STORAGE_A);
    const partial = await fixture.executor.confirmHandoff(prepared, { storageGeneration: STORAGE_A });
    expect(partial.ok).toBe(true);
    expect(partial.handoff?.items.map((item) => item.status)).toEqual(["uploaded", "unknown", "pending"]);

    fixture.currentGeneration.value = STORAGE_B;
    const reconciled = await fixture.executor.reconcileHandoff("op_recover_retry");
    expect(reconciled.ok).toBe(true);
    expect(reconciled.handoff?.items.map((item) => item.status)).toEqual(["uploaded", "uploaded", "pending"]);
    expect(fixture.reconstructCalls.count).toBe(1); // prepare only; reconcile never reads Canvas

    const staleRetry = await fixture.executor.retryUploadsHandoff("op_recover_retry", { storageGeneration: STORAGE_A });
    expect(staleRetry).toMatchObject({ ok: false, code: "storage_changed" });
    expect(fixture.site.uploadCount).toBe(2);
    expect(fixture.reconstructCalls.count).toBe(1);

    const retried = await fixture.executor.retryUploadsHandoff("op_recover_retry", { storageGeneration: STORAGE_B });
    expect(retried.ok).toBe(true);
    expect(fixture.reconstructCalls.count).toBe(2); // current local read required despite in-memory frozen bytes
    expect(fixture.site.createCount).toBe(1);
    expect(fixture.site.uploadCount).toBe(3);
    expect(fixture.site.attachments.get("att_1")?.taskId).toBe("tsk_1");
    expect(retried.handoff?.items.map((item) => item.status)).toEqual(["uploaded", "uploaded", "uploaded"]);
  });

  it("retry rejects a persisted manifest hash mismatch even when bytes were frozen in memory", async () => {
    const fixture = await makeFixture();
    fixture.site.uploadHandler = ({ attempt }) => {
      if (attempt === 2) return json(400, { error: { code: "bad_file", message: "reject" } });
      return null;
    };
    const prepared = await fixture.prepare("op_manifest_tamper", STORAGE_A);
    const partial = await fixture.executor.confirmHandoff(prepared, { storageGeneration: STORAGE_A });
    expect(partial.ok).toBe(true);
    expect(partial.handoff?.items.map((item) => item.status)).toEqual(["uploaded", "failed", "uploaded"]);

    const record = await fixture.journal.get("op_manifest_tamper");
    expect(record).not.toBeNull();
    await fixture.journal.write({ ...record!, snapshotDigest: "b".repeat(64) });
    const attemptsBefore = fixture.site.uploadCount;
    const result = await fixture.executor.retryUploadsHandoff("op_manifest_tamper", { storageGeneration: STORAGE_A });
    expect(result).toMatchObject({ ok: false, code: "snapshot_drifted" });
    expect(fixture.site.uploadCount).toBe(attemptsBefore);
    expect(fixture.reconstructCalls.count).toBe(2);
  });

  it("retry rejects a changed source provenance before local read or upload", async () => {
    const fixture = await makeFixture();
    fixture.site.uploadHandler = ({ attempt }) => {
      if (attempt === 2) return json(400, { error: { code: "bad_file", message: "reject" } });
      return null;
    };
    const prepared = await fixture.prepare("op_source_changed", STORAGE_A);
    const partial = await fixture.executor.confirmHandoff(prepared, { storageGeneration: STORAGE_A });
    expect(partial.ok).toBe(true);
    fixture.sourceOverride.value = { hostId: "host_1", workspaceId: "ws_other", agentId: "agent_1" };
    const attemptsBefore = fixture.site.uploadCount;
    const reconstructBefore = fixture.reconstructCalls.count;
    const result = await fixture.executor.retryUploadsHandoff("op_source_changed", { storageGeneration: STORAGE_A });
    expect(result).toMatchObject({ ok: false, code: "invalid_state" });
    expect(fixture.site.uploadCount).toBe(attemptsBefore);
    expect(fixture.reconstructCalls.count).toBe(reconstructBefore);
  });
});
