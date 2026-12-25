import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentToolContext, PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import {
  CANVAS_SYSTEM_PROMPT,
  FOLIO_STAGE_CANVAS_SYSTEM_PROMPT,
  buildCanvasTools,
  exportCanvasCardToFolio,
  toolsAndPromptForSession,
} from "../server/agent-tools.js";
import { CanvasEventBus } from "../server/events.js";
import {
  FolioStageSessionRegistry,
  MAX_FOLIO_CONFIG_BYTES,
  buildSafeExportFilename,
  normalizeFolioBaseUrl,
  prepareHtmlExportPayload,
  prepareImageExportPayload,
  redactFolioSecrets,
  resolveFolioCredentials,
  uploadFolioAttachment,
  validateFolioTaskId,
} from "../server/folio-export.js";
import { CanvasStore } from "../server/storage.js";
import { matchCanvasToolCall, transformCanvasToolCall } from "../client/tool-call-transform.js";
import {
  MAX_ASSET_BYTES,
  MAX_HTML_BYTES,
  canvasExportFolioAttachmentRpc,
  canvasToolCallTimelineDataSchema,
} from "../shared/contract.js";

const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
  0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
  0x0d, 0x0a, 0x2d, 0xb4,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

describe("Folio export pure validation & secret redaction", () => {
  it("validates task IDs strictly against traversal, separators, whitespace, and control chars", () => {
    expect(validateFolioTaskId("tsk_PoqVYFTXgWFO")).toEqual({ ok: true, value: "tsk_PoqVYFTXgWFO" });
    for (const bad of [
      undefined,
      null,
      "",
      "   ",
      ".",
      "..",
      "tsk_../x",
      "tsk/1",
      "tsk\\1",
      "tsk?a=1",
      "tsk#frag",
      "tsk 1",
      "tsk\n1",
      "tsk\u00001",
      "a".repeat(161),
    ]) {
      expect(validateFolioTaskId(bad as string).ok, String(bad)).toBe(false);
    }
  });

  it("normalizes Folio base URLs and rejects credentials, query, hash, and non-http protocols", () => {
    expect(normalizeFolioBaseUrl("https://folio.example.com/")).toEqual({
      ok: true,
      value: "https://folio.example.com",
    });
    expect(normalizeFolioBaseUrl("http://127.0.0.1:47321/sub///")).toEqual({
      ok: true,
      value: "http://127.0.0.1:47321/sub",
    });
    for (const bad of [
      "",
      "ftp://folio.example.com",
      "https://user:pass@folio.example.com",
      "https://folio.example.com?a=1",
      "https://folio.example.com#frag",
      "not-a-url",
    ]) {
      expect(normalizeFolioBaseUrl(bad).ok, bad).toBe(false);
    }
  });

  it("builds safe filenames and rejects traversal/control chars", () => {
    expect(
      buildSafeExportFilename({
        title: "定价页 / 方案:A?",
        cardId: "crd_abc123",
        kind: "html",
        version: 2,
      }),
    ).toEqual({ ok: true, value: "定价页-方案-A-v2.html" });

    expect(
      buildSafeExportFilename({
        title: "CON",
        cardId: "crd_abc123",
        kind: "image",
        assetId: "ast_112233445566",
        mimeType: "image/jpeg",
      }),
    ).toEqual({ ok: true, value: "canvas-crd_abc123-ast_112233445566.jpg" });

    expect(
      buildSafeExportFilename({
        explicitFilename: "../evil.html",
        title: "ok",
        cardId: "crd_abc123",
        kind: "html",
      }).ok,
    ).toBe(false);

    expect(
      buildSafeExportFilename({
        explicitFilename: "draft\n.html",
        title: "ok",
        cardId: "crd_abc123",
        kind: "html",
      }).ok,
    ).toBe(false);

    expect(
      buildSafeExportFilename({
        explicitFilename: "hero.png",
        title: "ok",
        cardId: "crd_abc123",
        kind: "html",
      }),
    ).toEqual({ ok: true, value: "hero.html" });
  });

  it("redacts known tokens, Bearer headers, and folio_run_/desk_ prefixes", () => {
    const out = redactFolioSecrets(
      "auth failed Bearer secret_xyz token=folio_run_abc123 other=desk_def456 raw=custom_tok_999",
      "custom_tok_999",
    );
    expect(out).not.toContain("secret_xyz");
    expect(out).not.toContain("folio_run_abc123");
    expect(out).not.toContain("desk_def456");
    expect(out).not.toContain("custom_tok_999");
    expect(out).toContain("[已脱敏]");
  });
});

describe("FolioStageSessionRegistry & credential resolution", () => {
  it("stores only paired env credentials per agent and blocks cross-task reuse", () => {
    const reg = new FolioStageSessionRegistry();
    reg.recordFromOpen({
      agentId: "agent_1",
      labels: { "folio.task_id": "tsk_A" },
      env: { FOLIO_BASE_URL: "https://folio.local/", FOLIO_TOKEN: "folio_run_tokA" },
    });
    expect(reg.getTaskId("agent_1")).toBe("tsk_A");
    expect(reg.getCredentials("agent_1", "tsk_A")).toEqual({
      baseUrl: "https://folio.local",
      token: "folio_run_tokA",
    });
    expect(reg.getCredentials("agent_1", "tsk_B")).toBeNull();

    // Unpaired env does not cache credentials
    reg.recordFromOpen({
      agentId: "agent_2",
      labels: { "folio.task_id": "tsk_C" },
      env: { FOLIO_TOKEN: "folio_run_orphan" },
    });
    expect(reg.getTaskId("agent_2")).toBe("tsk_C");
    expect(reg.getCredentials("agent_2", "tsk_C")).toBeNull();

    // Reopen without Folio labels clears previous credentials
    reg.recordFromOpen({ agentId: "agent_1", labels: {}, env: {} });
    expect(reg.getTaskId("agent_1")).toBeUndefined();
    expect(reg.getCredentials("agent_1", "tsk_A")).toBeNull();
  });

  it("resolves credentials in priority order and never guesses localhost:47321", async () => {
    const readSpy = vi.fn(async () =>
      JSON.stringify({ baseUrl: "https://cfg.folio.test/", token: "desk_cfg_tok" }),
    );

    // 1. Stage env wins over host env and config
    const fromStage = await resolveFolioCredentials({
      stageCredentials: { baseUrl: "https://stage.folio.test/", token: "folio_run_stage" },
      env: { FOLIO_PLUGIN_URL: "https://host.folio.test", FOLIO_PLUGIN_TOKEN: "desk_host" },
      readConfigFile: readSpy,
    });
    expect(fromStage).toEqual({
      ok: true,
      credentials: { baseUrl: "https://stage.folio.test", token: "folio_run_stage", source: "stage_env" },
    });
    expect(readSpy).not.toHaveBeenCalled();

    // 2. Host env wins over config when both present
    const fromHost = await resolveFolioCredentials({
      env: { FOLIO_PLUGIN_URL: "https://host.folio.test/", FOLIO_TOKEN: "desk_env_tok" },
      readConfigFile: readSpy,
    });
    expect(fromHost).toEqual({
      ok: true,
      credentials: { baseUrl: "https://host.folio.test", token: "desk_env_tok", source: "host_env" },
    });
    expect(readSpy).not.toHaveBeenCalled();

    // 3. Config file fills both when env missing
    const fromConfig = await resolveFolioCredentials({
      env: { FOLIO_CONFIG_PATH: "/custom/folio.json" },
      readConfigFile: readSpy,
    });
    expect(fromConfig).toEqual({
      ok: true,
      credentials: { baseUrl: "https://cfg.folio.test", token: "desk_cfg_tok", source: "config" },
    });
    expect(readSpy).toHaveBeenCalledWith("/custom/folio.json");

    // 4. Config token is REJECTED when normalized baseUrl differs from env baseUrl
    const mismatch = await resolveFolioCredentials({
      env: { FOLIO_BASE_URL: "https://other.folio.test" },
      readConfigFile: readSpy,
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error.code).toBe("missing_token");

    // 5. Missing config NEVER guesses http://127.0.0.1:47321
    const unconfigured = await resolveFolioCredentials({
      env: {},
      readConfigFile: async () => null,
    });
    expect(unconfigured.ok).toBe(false);
    if (!unconfigured.ok) {
      expect(unconfigured.error.code).toBe("missing_config");
      expect(unconfigured.error.message).not.toContain("47321");
    }

    // 6. Oversized or malformed config is safely ignored
    const oversized = await resolveFolioCredentials({
      env: {},
      readConfigFile: async () => "x".repeat(MAX_FOLIO_CONFIG_BYTES + 1),
    });
    expect(oversized.ok).toBe(false);
  });
});

describe("HTML & image payload preparation", () => {
  it("inlines managed data-canvas-asset images, skips script/style/comments, and caches duplicate reads", async () => {
    const assetId = "ast_112233445566";
    const loadAsset = vi.fn(async () => ({
      bytes: TINY_PNG,
      asset: { assetId, mimeType: "image/png" as const, byteLength: TINY_PNG.byteLength },
    }));
    const html = [
      `<!doctype html><html><body>`,
      `<!-- <img data-canvas-asset="ast_deadbeef0000" /> -->`,
      `<script>var x = '<img data-canvas-asset="ast_deadbeef0000" />';</script>`,
      `<img class="rv-img" data-canvas-asset="${assetId}" alt="first" />`,
      `<img src="placeholder" data-canvas-asset='${assetId}' alt="second">`,
      `</body></html>`,
    ].join("\n");

    const prepared = await prepareHtmlExportPayload({
      html,
      title: "原型草稿",
      cardId: "crd_test01",
      version: 3,
      loadAsset,
    });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(loadAsset).toHaveBeenCalledTimes(1);
    expect(prepared.payload.inlinedAssetCount).toBe(2);
    expect(prepared.payload.filename).toBe("原型草稿-v3.html");
    const outHtml = Buffer.from(prepared.payload.bytes).toString("utf8");
    const b64 = Buffer.from(TINY_PNG).toString("base64");
    expect(outHtml).toContain(`src="data:image/png;base64,${b64}"`);
    expect(outHtml).not.toContain('src="placeholder"');
    expect(outHtml).toContain("ast_deadbeef0000"); // untouched inside comment/script
  });

  it("rejects NUL bytes, missing assets, and HTML exceeding 2 MiB after inlining", async () => {
    const nul = await prepareHtmlExportPayload({
      html: "<div>bad\0html</div>",
      title: "bad",
      cardId: "crd_01",
      version: 1,
      loadAsset: async () => null,
    });
    expect(nul.ok).toBe(false);
    if (!nul.ok) expect(nul.error.message).toContain("空字节");

    const missing = await prepareHtmlExportPayload({
      html: `<img data-canvas-asset="ast_001122334455" />`,
      title: "miss",
      cardId: "crd_01",
      version: 1,
      loadAsset: async () => null,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error.message).toContain("未找到画布托管图片");

    const hugeRawHtml = "a".repeat(MAX_HTML_BYTES + 10);
    const tooLargeRaw = await prepareHtmlExportPayload({
      html: hugeRawHtml,
      title: "big",
      cardId: "crd_01",
      version: 1,
      loadAsset: async () => null,
    });
    expect(tooLargeRaw.ok).toBe(false);
    if (!tooLargeRaw.ok) expect(tooLargeRaw.error.code).toBe("too_large");

    const bigAsset = new Uint8Array(Math.floor(MAX_HTML_BYTES * 0.8));
    const tooLargeInline = await prepareHtmlExportPayload({
      html: `<img data-canvas-asset="ast_aabbccddeeff" />`,
      title: "big-inline",
      cardId: "crd_01",
      version: 1,
      loadAsset: async () => ({
        bytes: bigAsset,
        asset: { assetId: "ast_aabbccddeeff", mimeType: "image/png", byteLength: bigAsset.byteLength },
      }),
    });
    expect(tooLargeInline.ok).toBe(false);
    if (!tooLargeInline.ok) {
      expect(tooLargeInline.error.code).toBe("too_large");
      expect(tooLargeInline.error.message).toContain("单独导出");
    }
  });

  it("prepares single raster images and enforces 8 MiB limit", async () => {
    const ok = await prepareImageExportPayload({
      title: "封面",
      cardId: "crd_01",
      assetId: "ast_112233445566",
      loadAsset: async () => ({
        bytes: TINY_PNG,
        asset: { assetId: "ast_112233445566", mimeType: "image/png", byteLength: TINY_PNG.byteLength },
      }),
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.payload.filename).toBe("封面-ast_112233445566.png");
      expect(ok.payload.mimeType).toBe("image/png");
    }

    const tooBig = await prepareImageExportPayload({
      title: "太大",
      cardId: "crd_01",
      assetId: "ast_112233445566",
      loadAsset: async () => ({
        bytes: new Uint8Array(MAX_ASSET_BYTES + 1),
        asset: { assetId: "ast_112233445566", mimeType: "image/png", byteLength: MAX_ASSET_BYTES + 1 },
      }),
    });
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) expect(tooBig.error.code).toBe("too_large");
  });
});

describe("uploadFolioAttachment HTTP security contract", () => {
  const baseCreds = {
    baseUrl: "https://folio.example.com",
    token: "folio_run_super_secret_token",
    source: "stage_env" as const,
  };
  const htmlPayload = {
    kind: "html" as const,
    filename: "draft-v1.html",
    mimeType: "text/html",
    bytes: new TextEncoder().encode("<div>hello</div>"),
    inlinedAssetCount: 0,
  };

  it("uploads multipart/form-data with redirect:manual, credentials:omit, Bearer auth, and parses HTTP 201", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return new Response(
        JSON.stringify({
          attachment: { id: "att_987654", filename: "draft-v1.html", sizeBytes: 16, sha256: "abc" },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const res = await uploadFolioAttachment({
      credentials: baseCreds,
      taskId: "tsk_PoqVYFTXgWFO",
      payload: htmlPayload,
      version: 1,
      fetchImpl: fetchMock,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(capturedUrl).toBe("https://folio.example.com/api/agent/v1/tasks/tsk_PoqVYFTXgWFO/attachments");
    expect(capturedInit?.method).toBe("POST");
    expect(capturedInit?.redirect).toBe("manual");
    expect(capturedInit?.credentials).toBe("omit");
    expect((capturedInit?.headers as Record<string, string>)?.Authorization).toBe(
      `Bearer ${baseCreds.token}`,
    );
    expect(capturedInit?.body).toBeInstanceOf(FormData);
    expect((capturedInit?.body as unknown as { get: (name: string) => unknown }).get("file")).toBeInstanceOf(Blob);
    expect(res.result).toEqual({
      taskId: "tsk_PoqVYFTXgWFO",
      attachmentId: "att_987654",
      filename: "draft-v1.html",
      mimeType: "text/html",
      byteLength: 16,
      kind: "html",
      version: 1,
      inlinedAssetCount: 0,
    });
  });

  it("aborts immediately on 3xx redirects, 401/403 (no retry), 404, 413, 500, missing id, timeout, and network errors without leaking token", async () => {
    const cases: Array<{
      name: string;
      handler: () => Promise<Response>;
      expectedCode: string;
      textCheck: string;
    }> = [
      {
        name: "302 redirect",
        handler: async () => new Response("", { status: 302, headers: { location: "https://evil.test" } }),
        expectedCode: "redirect",
        textCheck: "重定向",
      },
      {
        name: "401 unauthorized",
        handler: async () => new Response("bad token", { status: 401 }),
        expectedCode: "unauthorized",
        textCheck: "401",
      },
      {
        name: "403 forbidden",
        handler: async () => new Response("denied", { status: 403 }),
        expectedCode: "forbidden",
        textCheck: "403",
      },
      {
        name: "404 not found",
        handler: async () => new Response("missing", { status: 404 }),
        expectedCode: "not_found",
        textCheck: "404",
      },
      {
        name: "413 too large",
        handler: async () => new Response("too big", { status: 413 }),
        expectedCode: "payload_too_large",
        textCheck: "413",
      },
      {
        name: "500 echoing token",
        handler: async () =>
          new Response(
            JSON.stringify({ message: `oops Bearer ${baseCreds.token} leaked` }),
            { status: 500 },
          ),
        expectedCode: "server_error",
        textCheck: "[已脱敏]",
      },
      {
        name: "201 missing attachment.id",
        handler: async () => new Response(JSON.stringify({ ok: true }), { status: 201 }),
        expectedCode: "server_error",
        textCheck: "attachment.id",
      },
      {
        name: "network error echoing token",
        handler: async () => {
          throw new Error(`fetch failed with ${baseCreds.token}`);
        },
        expectedCode: "network",
        textCheck: "[已脱敏]",
      },
    ];

    for (const c of cases) {
      const fetchMock = vi.fn(c.handler) as unknown as typeof fetch;
      const res = await uploadFolioAttachment({
        credentials: baseCreds,
        taskId: "tsk_1",
        payload: htmlPayload,
        fetchImpl: fetchMock,
      });
      expect(fetchMock, c.name).toHaveBeenCalledTimes(1);
      expect(res.ok, c.name).toBe(false);
      if (!res.ok) {
        expect(res.error.code, c.name).toBe(c.expectedCode);
        expect(res.error.message, c.name).toContain(c.textCheck);
        expect(res.error.message, c.name).not.toContain(baseCreds.token);
      }
    }

    const abortFetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    ) as unknown as typeof fetch;
    const timeoutRes = await uploadFolioAttachment({
      credentials: baseCreds,
      taskId: "tsk_1",
      payload: htmlPayload,
      fetchImpl: abortFetch,
      timeoutMs: 20,
    });
    expect(timeoutRes.ok).toBe(false);
    if (!timeoutRes.ok) {
      expect(timeoutRes.error.code).toBe("timeout");
      expect(timeoutRes.error.message).toContain("未受影响");
    }

    // [I2] Early exits cancel body stream and 500 error reader caps bytes at 16 KiB
    let canceledRedirect = false;
    const redirectFetch = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          canceledRedirect = true;
        },
      });
      return new Response(stream as unknown as string, { status: 302, headers: { location: "https://evil.test" } });
    }) as unknown as typeof fetch;
    const redirectRes = await uploadFolioAttachment({
      credentials: baseCreds,
      taskId: "tsk_1",
      payload: htmlPayload,
      fetchImpl: redirectFetch,
    });
    expect(redirectRes.ok).toBe(false);
    expect(canceledRedirect).toBe(true);

    let pulledChunks = 0;
    let canceledHuge = false;
    const hugeErrFetch = vi.fn(async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulledChunks += 1;
          if (pulledChunks > 20) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(8192).fill(0x41));
        },
        cancel() {
          canceledHuge = true;
        },
      });
      return new Response(stream as unknown as string, { status: 500 });
    }) as unknown as typeof fetch;
    const hugeErrRes = await uploadFolioAttachment({
      credentials: baseCreds,
      taskId: "tsk_1",
      payload: htmlPayload,
      fetchImpl: hugeErrFetch,
    });
    expect(hugeErrRes.ok).toBe(false);
    expect(canceledHuge).toBe(true);
    expect(pulledChunks).toBeLessThan(10);
  });
});

describe("End-to-end Folio stage binding, RPC, tool execution, cleanup, and zero workspace writes", () => {
  let tmpDir = "";
  let worktreeDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-canvas-folio-store-"));
    worktreeDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-canvas-folio-wt-"));
  });

  afterEach(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
    if (worktreeDir) await fs.rm(worktreeDir, { recursive: true, force: true });
  });

  it("binds folioTaskId on create, rejects cross-task upload, leaves draft/annotations/worktree untouched on failure, and clears stage creds on close/archive", async () => {
    const store = new CanvasStore(() => ({ baseDir: tmpDir, isCustom: true }));
    const events = new CanvasEventBus();
    const folioRegistry = new FolioStageSessionRegistry();
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ attachment: { id: "att_ok1", filename: "草稿-v1.html", sizeBytes: 32 } }),
        { status: 201 },
      ),
    ) as unknown as typeof fetch;

    folioRegistry.recordFromOpen({
      agentId: "agent_folio_a",
      labels: { "folio.task_id": "tsk_A" },
      env: { FOLIO_BASE_URL: "https://folio.test", FOLIO_TOKEN: "folio_run_tokenA" },
    });

    const tools = buildCanvasTools({
      store,
      events,
      folioRegistry,
      fetchImpl: fetchMock,
    });

    // Folio session gets refinement/export subset (NO canvas_create_review)
    const folioAttached = await toolsAndPromptForSession({
      request: { purpose: "interactive", background: false, labels: { "folio.task_id": "tsk_A" } },
      readPolicy: async () => ({ enableAgentTools: true, allowFolioStageAgents: true }),
      tools,
    });
    expect(folioAttached?.tools.map((t) => t.name)).toEqual([
      "canvas_create",
      "canvas_read",
      "canvas_patch",
      "canvas_get_annotations",
      "canvas_export_folio_attachment",
    ]);
    expect(folioAttached?.systemPrompt).toBe(FOLIO_STAGE_CANVAS_SYSTEM_PROMPT);

    // Non-Folio session gets original 5 tools (NO canvas_export_folio_attachment)
    const ordinaryAttached = await toolsAndPromptForSession({
      request: { purpose: "interactive", background: false, labels: {} },
      readPolicy: async () => ({ enableAgentTools: true, allowFolioStageAgents: true }),
      tools,
    });
    expect(ordinaryAttached?.tools.map((t) => t.name)).toEqual([
      "canvas_create",
      "canvas_create_review",
      "canvas_read",
      "canvas_patch",
      "canvas_get_annotations",
    ]);
    expect(ordinaryAttached?.systemPrompt).toBe(CANVAS_SYSTEM_PROMPT);

    const makeCtx = (agentId: string) =>
      ({
        agent: {
          id: agentId,
          workspaceId: "wks_f",
          parentAgentId: null,
          provider: "codex",
          cwd: worktreeDir,
          title: "stage",
          background: false,
          metadata: {},
        },
        paseo: {
          agents: {
            ref: () => ({
              current: () => null,
              refresh: async () => null,
              timeline: { append: vi.fn(async () => undefined) },
            }),
          },
        },
        notifications: { notify: vi.fn() },
        signal: new AbortController().signal,
      }) as unknown as AgentToolContext;

    const createTool = folioAttached!.tools.find((t) => t.name === "canvas_create")!;
    const created = (await createTool.execute(
      { title: "草稿", html: `<div data-canvas-id="hero">v1</div>` },
      makeCtx("agent_folio_a"),
    )) as { structuredContent: { cardId: string } };
    const cardId = created.structuredContent.cardId;

    const savedCard = await store.getCard("wks_f", cardId);
    expect(savedCard?.folioTaskId).toBe("tsk_A");

    // Add annotation and verify failure never touches card or worktree
    await store.addAnnotation({
      workspaceId: "wks_f",
      cardId,
      version: 1,
      comment: "保留这个批注",
      target: { kind: "semantic", label: "Hero", semanticId: "hero", rect: { x: 0, y: 0, width: 100, height: 40 } },
    });

    // Cross-task caller MUST be rejected before any network call
    folioRegistry.recordFromOpen({
      agentId: "agent_folio_b",
      labels: { "folio.task_id": "tsk_B" },
      env: { FOLIO_BASE_URL: "https://folio.test", FOLIO_TOKEN: "folio_run_tokenB" },
    });
    await expect(
      exportCanvasCardToFolio({
        store,
        workspaceId: "wks_f",
        cardId,
        callerAgentId: "agent_folio_b",
        folioRegistry,
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow("越权");
    expect(fetchMock).not.toHaveBeenCalled();

    // [B2] Legacy card created by agent_folio_a WITHOUT card.folioTaskId MUST still block agent_folio_b
    const legacyCard = await store.createCard({
      workspaceId: "wks_f",
      agentId: "agent_folio_a",
      title: "旧版卡片",
      html: "<div>legacy</div>",
    });
    expect(legacyCard.folioTaskId).toBeUndefined();
    await expect(
      exportCanvasCardToFolio({
        store,
        workspaceId: "wks_f",
        cardId: legacyCard.cardId,
        callerAgentId: "agent_folio_b",
        folioRegistry,
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow("越权");
    expect(fetchMock).not.toHaveBeenCalled();

    // Valid export succeeds with zero temp files written to worktree
    const exportTool = folioAttached!.tools.find((t) => t.name === "canvas_export_folio_attachment")!;
    const exported = (await exportTool.execute({ cardId }, makeCtx("agent_folio_a"))) as {
      isError?: boolean;
      text: string;
      structuredContent: { attachmentId: string; taskId: string };
    };
    expect(exported.isError).toBeUndefined();
    expect(exported.structuredContent.attachmentId).toBe("att_ok1");
    expect(exported.structuredContent.taskId).toBe("tsk_A");
    expect(exported.text).toContain("att_ok1");
    expect(await fs.readdir(worktreeDir)).toEqual([]);

    // Card HTML and annotations stay intact
    const afterCard = await store.getCard("wks_f", cardId);
    expect(afterCard?.html).toBe(`<div data-canvas-id="hero">v1</div>`);
    expect(afterCard?.annotations).toHaveLength(1);
    expect(afterCard?.annotations[0]?.comment).toBe("保留这个批注");

    // Verify [B3] agent.open.before credential hygiene & [I4] actual RPC handler invocation
    let settingsMode: "ready" | "invalid" = "ready";
    let settingsValues = { enableAgentTools: true, allowFolioStageAgents: true, storageDir: tmpDir };
    const hooks = new Map<string, (payload: Record<string, unknown>, ctx?: { signal?: AbortSignal }) => unknown>();
    const handlers = new Map<string, (input: unknown, ctx?: unknown) => Promise<unknown>>();
    const fakeServer = {
      registerSettings: () => ({
        read: async () =>
          settingsMode === "invalid"
            ? { status: "invalid", error: "bad" }
            : { status: "ready", values: settingsValues, revision: "1" },
      }),
      handle: (contract: { name: string }, handler: (input: unknown, ctx?: unknown) => Promise<unknown>) => {
        handlers.set(contract.name, handler);
        return () => handlers.delete(contract.name);
      },
      addHook: (name: string, handler: (payload: Record<string, unknown>, ctx?: { signal?: AbortSignal }) => unknown) => {
        hooks.set(name, handler);
        return () => hooks.delete(name);
      },
    } as unknown as PluginServerContext;

    const cleanup = contribute(fakeServer);
    const originalFetch = globalThis.fetch;
    const savedEnv: Record<string, string | undefined> = {};
    const envKeys = ["FOLIO_PLUGIN_URL", "FOLIO_BASE_URL", "FOLIO_PLUGIN_TOKEN", "FOLIO_TOKEN", "FOLIO_CONFIG_PATH", "HOME"];
    for (const k of envKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.HOME = tmpDir;
    const rpcFetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://folio.rpc.test/api/agent/v1/tasks/tsk_RPC/attachments");
      expect((init?.headers as Record<string, string>)?.Authorization).toBe("Bearer folio_run_rpc");
      return new Response(
        JSON.stringify({ attachment: { id: "att_rpc_ok", filename: "rpc-v1.html", sizeBytes: 24 } }),
        { status: 201 },
      );
    }) as unknown as typeof fetch;
    globalThis.fetch = rpcFetchMock;
    try {
      const openHook = hooks.get("agent.open.before")!;
      // Disabled policy / invalid settings / aborted signal MUST NOT cache credentials
      settingsValues = { ...settingsValues, allowFolioStageAgents: false };
      await openHook({
        request: {
          agentId: "agent_disabled",
          purpose: "interactive",
          background: false,
          labels: { "folio.task_id": "tsk_DISABLED" },
          env: { FOLIO_BASE_URL: "https://folio.rpc.test", FOLIO_TOKEN: "folio_run_should_not_cache" },
          tools: [],
          appendSystemPrompt: [],
        },
      });
      settingsMode = "invalid";
      await openHook({
        request: {
          agentId: "agent_invalid",
          purpose: "interactive",
          background: false,
          labels: { "folio.task_id": "tsk_INVALID" },
          env: { FOLIO_BASE_URL: "https://folio.rpc.test", FOLIO_TOKEN: "folio_run_invalid_cache" },
          tools: [],
          appendSystemPrompt: [],
        },
      });
      settingsMode = "ready";
      settingsValues = { ...settingsValues, allowFolioStageAgents: true };
      const ac = new AbortController();
      ac.abort();
      await openHook(
        {
          request: {
            agentId: "agent_aborted",
            purpose: "interactive",
            background: false,
            labels: { "folio.task_id": "tsk_ABORT" },
            env: { FOLIO_BASE_URL: "https://folio.rpc.test", FOLIO_TOKEN: "folio_run_aborted_cache" },
            tools: [],
            appendSystemPrompt: [],
          },
        },
        { signal: ac.signal },
      );

      // Active interactive Folio stage session caches paired credentials
      await openHook({
        request: {
          agentId: "agent_rpc",
          purpose: "interactive",
          background: false,
          labels: { "folio.task_id": "tsk_RPC" },
          env: { FOLIO_BASE_URL: "https://folio.rpc.test", FOLIO_TOKEN: "folio_run_rpc" },
          tools: [],
          appendSystemPrompt: [],
        },
      });
      // [B3] history / background open for SAME agentId MUST NOT evict active credentials
      await openHook({
        request: {
          agentId: "agent_rpc",
          purpose: "history",
          background: false,
          labels: { "folio.task_id": "tsk_RPC" },
          tools: [],
          appendSystemPrompt: [],
        },
      });
      await openHook({
        request: {
          agentId: "agent_rpc",
          purpose: "interactive",
          background: true,
          labels: { "folio.task_id": "tsk_RPC" },
          tools: [],
          appendSystemPrompt: [],
        },
      });

      // [I4] Invoke registered RPC handler directly for active agent_rpc
      const rpcCard = await store.createCard({
        workspaceId: "wks_rpc",
        agentId: "agent_rpc",
        title: "RPC 卡片",
        html: "<div>rpc test</div>",
        folioTaskId: "tsk_RPC",
      });
      const exportHandler = handlers.get(canvasExportFolioAttachmentRpc.name)!;
      const rpcRes = (await exportHandler(
        { workspaceId: "wks_rpc", cardId: rpcCard.cardId },
        { paseo: { agents: { ref: () => ({ current: () => null, refresh: async () => null }) } } },
      )) as { attachmentId: string; taskId: string };
      expect(rpcRes.attachmentId).toBe("att_rpc_ok");
      expect(rpcRes.taskId).toBe("tsk_RPC");
      expect(rpcFetchMock).toHaveBeenCalledTimes(1);

      // [B3] Disabled / invalid / aborted sessions MUST NOT have cached credentials
      for (const [aid, tid] of [
        ["agent_disabled", "tsk_DISABLED"],
        ["agent_invalid", "tsk_INVALID"],
        ["agent_aborted", "tsk_ABORT"],
      ] as const) {
        const uncachedCard = await store.createCard({
          workspaceId: "wks_rpc",
          agentId: aid,
          title: "不应缓存",
          html: "<div>no cache</div>",
          folioTaskId: tid,
        });
        await expect(
          exportHandler(
            { workspaceId: "wks_rpc", cardId: uncachedCard.cardId },
            { paseo: { agents: { ref: () => ({ current: () => null, refresh: async () => null }) } } },
          ),
        ).rejects.toThrow(/未配置 Folio 站点地址|未找到匹配的 Folio 访问令牌/);
      }

      // Close & archive hooks exist and clear credentials (subsequent RPC must fail without host config)
      expect(hooks.has("agent.close.after")).toBe(true);
      expect(hooks.has("agent.archive.after")).toBe(true);
      await hooks.get("agent.close.after")!({ agent: { id: "agent_rpc" } });
      await expect(
        exportHandler(
          { workspaceId: "wks_rpc", cardId: rpcCard.cardId },
          { paseo: { agents: { ref: () => ({ current: () => null, refresh: async () => null }) } } },
        ),
      ).rejects.toThrow(/未配置 Folio 站点地址|未找到匹配的 Folio 访问令牌/);
      await hooks.get("agent.archive.after")!({ agent: { id: "agent_rpc" } });

      // Client RPC schema must NOT expose taskId
      expect("taskId" in canvasExportFolioAttachmentRpc.input.shape).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      for (const k of envKeys) {
        if (savedEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedEnv[k];
      }
      cleanup();
    }
  });
});

describe("tool-call-transform for canvas_export_folio_attachment", () => {
  it("matches direct and MCP-prefixed export calls and redacts secrets in previews/errors", () => {
    expect(
      matchCanvasToolCall({
        type: "tool_call",
        callId: "c1",
        name: "mcp__paseo__canvas_export_folio_attachment",
        status: "completed",
        error: null,
        detail: { type: "unknown", input: {}, output: undefined },
      }),
    ).toEqual({ toolName: "canvas_export_folio_attachment", server: "paseo" });

    const res = transformCanvasToolCall({
      item: {
        type: "tool_call",
        callId: "c_exp_1",
        name: "canvas_export_folio_attachment",
        status: "failed",
        error: "HTTP 401 Bearer folio_run_secret_leak",
        detail: {
          type: "unknown",
          input: { cardId: "crd_exp01", version: 2 },
          output: {
            structuredContent: {
              cardId: "crd_exp01",
              taskId: "tsk_PoqVYFTXgWFO",
              attachmentId: "att_abc123",
              filename: "草稿-v2.html",
              kind: "html",
              version: 2,
              byteLength: 2048,
              inlinedAssetCount: 1,
            },
          },
        },
      },
      phase: "complete",
    });
    const parsed = canvasToolCallTimelineDataSchema.parse(res!.items[0]!.data);
    expect(parsed.actionLabel).toBe("入库 Folio 附件");
    expect(parsed.targetSummary).toContain("att_abc123");
    expect(parsed.targetSummary).toContain("草稿-v2.html");
    expect(parsed.errorMessage).not.toContain("folio_run_secret_leak");
    expect(parsed.errorMessage).toContain("[已脱敏]");
    expect(parsed.detailFields?.some((f) => f.label === "内联图片" && f.value === "1 张")).toBe(true);
  });
});
