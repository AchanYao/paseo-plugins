import { describe, expect, it } from "vitest";
import {
  boundedFetch,
  createTaskHttp,
  downloadAttachmentBytesHttp,
  getTaskDetailHttp,
  hasPermission,
  normalizeMime,
  pinSiteIdentity,
  samePinnedIdentity,
  startTaskHttp,
  uploadAttachmentHttp,
  verifySiteIdentity,
  type FetchLike,
} from "../server/handoff-transport.js";
import { createHash } from "node:crypto";

const encoder = new TextEncoder();
const TOKEN = "folio_secret_token_value";

function jsonResponse(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function recordInit(init: RequestInit): { headers: Record<string, string>; redirect: string | undefined; credentials: string | undefined } {
  const headers: Record<string, string> = {};
  if (init.headers && !Array.isArray(init.headers) && !(init.headers instanceof Headers)) {
    for (const [key, value] of Object.entries(init.headers)) headers[key.toLowerCase()] = String(value);
  }
  return { headers, redirect: init.redirect, credentials: init.credentials };
}

function uploadFixture() {
  const bytes = encoder.encode("<html>draft</html>");
  return {
    item: {
      filename: "design-card_1-v2.html",
      mimeType: "text/html",
      bytes,
      byteLength: bytes.byteLength,
      contentSha256: createHash("sha256").update(bytes).digest("hex"),
    },
  };
}

describe("handoff transport boundedFetch", () => {
  it("refuses redirects without following and always uses manual redirects/omitted credentials", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async (_url, init) => {
      calls += 1;
      const info = recordInit(init);
      expect(info.redirect).toBe("manual");
      expect(info.credentials).toBe("omit");
      return new Response("redirect", { status: 302, headers: { location: "https://evil.example" } });
    };
    const result = await boundedFetch({ fetchImpl, method: "GET", url: "https://folio.example/x", maxBytes: 100 });
    expect(result).toMatchObject({ ok: false, kind: "redirect", status: 302 });
    expect(calls).toBe(1);
  });

  it("caps Content-Length and streamed bodies at maxBytes", async () => {
    const byLength = await boundedFetch({
      fetchImpl: async () => new Response("x", { status: 200, headers: { "content-length": "999" } }),
      method: "GET",
      url: "https://folio.example/a",
      maxBytes: 10,
    });
    expect(byLength).toMatchObject({ ok: false, kind: "too_large" });

    const streamed = await boundedFetch({
      fetchImpl: async () => new Response("0123456789abcdef", { status: 200 }),
      method: "GET",
      url: "https://folio.example/b",
      maxBytes: 10,
    });
    expect(streamed).toMatchObject({ ok: false, kind: "too_large" });
  });

  it("times out a stalled request and honors external abort before sending", async () => {
    const stalled: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init.signal;
        const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      });
    const timeout = await boundedFetch({
      fetchImpl: stalled,
      method: "GET",
      url: "https://folio.example/slow",
      timeoutMs: 10,
    });
    expect(timeout).toMatchObject({ ok: false, kind: "timeout" });

    const controller = new AbortController();
    controller.abort();
    let called = false;
    const aborted = await boundedFetch({
      fetchImpl: async (_url, init) => {
        called = true;
        if (init.signal?.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
        return jsonResponse({ ok: true });
      },
      method: "GET",
      url: "https://folio.example/canceled",
      signal: controller.signal,
    });
    expect(called).toBe(false);
    expect(aborted).toMatchObject({ ok: false, kind: "aborted" });
  });

  it("does not trust a parseable response prefix when the declared body is incomplete", async () => {
    const prefix = JSON.stringify({ task: { id: "tsk_partial" } });
    const result = await boundedFetch({
      fetchImpl: async () => new Response(prefix, { status: 200, headers: { "content-length": String(prefix.length + 30) } }),
      method: "POST",
      url: "https://folio.example/api/agent/v1/tasks/tsk_partial/start",
    });
    expect(result).toMatchObject({ ok: false, kind: "network", status: 200 });
  });
});

describe("handoff transport identity pinning", () => {
  it("verifies /health without auth and /api/agent/v1/token with Bearer, then pins non-secret identity", async () => {
    const seen: Array<{ path: string; auth: string | undefined }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const info = recordInit(init);
      const path = new URL(url).pathname;
      seen.push({ path, auth: info.headers.authorization });
      if (path === "/health") return jsonResponse({ ok: true, demo: false, sdk: "1.0.0", siteId: "site_1" });
      if (path === "/api/agent/v1/token") {
        expect(info.headers.authorization).toBe(`Bearer ${TOKEN}`);
        return jsonResponse({
          kind: "client",
          id: "tok_1",
          name: "plugin",
          permissions: ["tasks:read", "tasks:write"],
        });
      }
      return jsonResponse({ error: { code: "not_found", message: "no" } }, 404);
    };
    const verified = await verifySiteIdentity({
      fetchImpl,
      apiUrl: "https://folio.example",
      token: TOKEN,
      authGeneration: 7,
    });
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(seen).toEqual([
      { path: "/health", auth: undefined },
      { path: "/api/agent/v1/token", auth: `Bearer ${TOKEN}` },
    ]);
    expect(verified.identity).toEqual({
      apiUrl: "https://folio.example",
      siteId: "site_1",
      tokenKind: "client",
      tokenId: "tok_1",
      permissions: ["tasks:read", "tasks:write"],
      authGeneration: 7,
    });
    expect(hasPermission(verified.identity, "tasks:write")).toBe(true);
    expect(hasPermission(verified.identity, "workflow:write")).toBe(false);
    const pinned = pinSiteIdentity(verified.identity, "https://folio.example/");
    expect(pinned).toEqual({
      apiUrl: "https://folio.example",
      displayUrl: "https://folio.example/",
      siteId: "site_1",
      tokenKind: "client",
      tokenId: "tok_1",
      authGeneration: 7,
    });
    // Durable match ignores process-local authGeneration and displayUrl.
    const regeneratedIdentity = { ...verified.identity, authGeneration: 99 };
    expect(samePinnedIdentity(pinned, regeneratedIdentity)).toBe(true);
    expect(samePinnedIdentity(pinned, { ...verified.identity, siteId: "site_2" })).toBe(false);
    expect(samePinnedIdentity(pinned, { ...verified.identity, tokenId: "tok_2" })).toBe(false);
    expect(samePinnedIdentity(pinned, { ...verified.identity, apiUrl: "https://other.example" })).toBe(false);
  });

  it("fails closed when /health lacks siteId or token returns 401/403/non-client", async () => {
    const missingSite = await verifySiteIdentity({
      fetchImpl: async () => jsonResponse({ ok: true, demo: false, sdk: "1" }),
      apiUrl: "https://folio.example",
      token: TOKEN,
      authGeneration: 1,
    });
    expect(missingSite).toMatchObject({ ok: false, kind: "site_identity_unavailable" });

    const unauthorized = await verifySiteIdentity({
      fetchImpl: async (url) =>
        new URL(url).pathname === "/health"
          ? jsonResponse({ ok: true, siteId: "site_1" })
          : jsonResponse({ error: { code: "agent_auth", message: "令牌无效" } }, 401),
      apiUrl: "https://folio.example",
      token: TOKEN,
      authGeneration: 1,
    });
    expect(unauthorized).toMatchObject({ ok: false, kind: "unauthorized", status: 401 });

    const wrongKind = await verifySiteIdentity({
      fetchImpl: async (url) =>
        new URL(url).pathname === "/health"
          ? jsonResponse({ ok: true, siteId: "site_1" })
          : jsonResponse({ kind: "run", id: "run_1", permissions: [] }),
      apiUrl: "https://folio.example",
      token: TOKEN,
      authGeneration: 1,
    });
    expect(wrongKind).toMatchObject({ ok: false, kind: "token_identity_unavailable" });
  });
});

describe("handoff transport ordinary DTOs", () => {
  it("createTaskHttp accepts only complete 201 {task:{id}, started:false}", async () => {
    let bodyText = "";
    let auth = "";
    const okFetch: FetchLike = async (_url, init) => {
      const info = recordInit(init);
      auth = info.headers.authorization ?? "";
      bodyText = String(init.body);
      return jsonResponse({ task: { id: "tsk_1", title: "t" }, started: false }, 201);
    };
    const accepted = await createTaskHttp({
      fetchImpl: okFetch,
      apiUrl: "https://folio.example",
      token: TOKEN,
      body: { projectId: "p1", title: "t", autoStart: false },
    });
    expect(accepted).toEqual({ kind: "accepted", taskId: "tsk_1" });
    expect(auth).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(bodyText)).toMatchObject({ autoStart: false, projectId: "p1" });

    const startedTrue = await createTaskHttp({
      fetchImpl: async () => jsonResponse({ task: { id: "tsk_1" }, started: true }, 201),
      apiUrl: "https://folio.example",
      token: TOKEN,
      body: { title: "t" },
    });
    expect(startedTrue.kind).toBe("malformed");

    const truncated = await createTaskHttp({
      fetchImpl: async () => new Response('{"task":{"id":"tsk_1"', { status: 201 }),
      apiUrl: "https://folio.example",
      token: TOKEN,
      body: { title: "t" },
    });
    expect(truncated.kind).toBe("malformed");

    const rejected = await createTaskHttp({
      fetchImpl: async () => jsonResponse({ error: { code: "bad_field", message: `bad ${TOKEN}` } }, 400),
      apiUrl: "https://folio.example",
      token: TOKEN,
      body: { title: "t" },
    });
    expect(rejected).toMatchObject({ kind: "status", status: 400, code: "bad_field", authoritative: true });
    if (rejected.kind === "status") {
      expect(rejected.message).not.toContain(TOKEN);
      expect(rejected.message).toContain("[redacted]");
    }

    const serverError = await createTaskHttp({
      fetchImpl: async () => jsonResponse({ error: { code: "boom", message: "later" } }, 500),
      apiUrl: "https://folio.example",
      token: TOKEN,
      body: { title: "t" },
    });
    expect(serverError).toMatchObject({ kind: "status", status: 500, authoritative: false });
  });

  it("uploadAttachmentHttp sends one multipart file field and requires exact 201 receipt", async () => {
    const bytes = encoder.encode("<html>draft</html>");
    const sha = createHash("sha256").update(bytes).digest("hex");
    let multipartText = "";
    let contentType = "";
    let auth = "";
    const fetchImpl: FetchLike = async (_url, init) => {
      const info = recordInit(init);
      contentType = info.headers["content-type"] ?? "";
      auth = info.headers.authorization ?? "";
      multipartText = new TextDecoder().decode(init.body as Uint8Array);
      return jsonResponse(
        {
          attachment: {
            id: "att_1",
            taskId: "tsk_1",
            filename: "design-card_1-v2.html",
            mimeType: "text/html; charset=utf-8",
            sizeBytes: bytes.byteLength,
            sha256: sha,
          },
        },
        201,
      );
    };
    const uploaded = await uploadAttachmentHttp({
      fetchImpl,
      apiUrl: "https://folio.example",
      token: TOKEN,
      taskId: "tsk_1",
      item: {
        filename: "design-card_1-v2.html",
        mimeType: "text/html",
        bytes,
        byteLength: bytes.byteLength,
        contentSha256: sha,
      },
    });
    expect(uploaded).toEqual({ kind: "uploaded", attachmentId: "att_1" });
    expect(contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(auth).toBe(`Bearer ${TOKEN}`);
    expect(multipartText).toContain('name="file"; filename="design-card_1-v2.html"');
    expect(multipartText).toContain("<html>draft</html>");

    const wrongSha = await uploadAttachmentHttp({
      fetchImpl: async () =>
        jsonResponse(
          {
            attachment: {
              id: "att_1",
              taskId: "tsk_1",
              filename: "design-card_1-v2.html",
              mimeType: "text/html",
              sizeBytes: bytes.byteLength,
              sha256: "0".repeat(64),
            },
          },
          201,
        ),
      apiUrl: "https://folio.example",
      token: TOKEN,
      taskId: "tsk_1",
      item: { filename: "design-card_1-v2.html", mimeType: "text/html", bytes, byteLength: bytes.byteLength, contentSha256: sha },
    });
    expect(wrongSha.kind).toBe("malformed");

    const rejected = await uploadAttachmentHttp({
      fetchImpl: async () => jsonResponse({ error: { code: "bad_file", message: "too big" } }, 400),
      apiUrl: "https://folio.example",
      token: TOKEN,
      taskId: "tsk_1",
      item: { filename: "design-card_1-v2.html", mimeType: "text/html", bytes, byteLength: bytes.byteLength, contentSha256: sha },
    });
    expect(rejected).toMatchObject({ kind: "status", status: 400, code: "bad_file", authoritative: true });
  });

  it("startTaskHttp accepts only full bounded 200 for the original task", async () => {
    let bodyText = "";
    const ok = await startTaskHttp({
      fetchImpl: async (_url, init) => {
        bodyText = String(init.body);
        return jsonResponse({ task: { id: "tsk_1", workflowState: "running" } }, 200);
      },
      apiUrl: "https://folio.example",
      token: TOKEN,
      taskId: "tsk_1",
      body: {},
    });
    expect(ok).toEqual({ kind: "started", taskId: "tsk_1" });
    expect(JSON.parse(bodyText)).toEqual({});

    const wrongTask = await startTaskHttp({
      fetchImpl: async () => jsonResponse({ task: { id: "tsk_2" } }, 200),
      apiUrl: "https://folio.example",
      token: TOKEN,
      taskId: "tsk_1",
      body: {},
    });
    expect(wrongTask.kind).toBe("malformed");

    const truncated = await startTaskHttp({
      fetchImpl: async () => new Response('{"task":{"id":"tsk_1"', { status: 200 }),
      apiUrl: "https://folio.example",
      token: TOKEN,
      taskId: "tsk_1",
      body: {},
    });
    expect(truncated.kind).toBe("malformed");

    const forbidden = await startTaskHttp({
      fetchImpl: async () => jsonResponse({ error: { code: "forbidden", message: "missing workflow:write" } }, 403),
      apiUrl: "https://folio.example",
      token: TOKEN,
      taskId: "tsk_1",
      body: {},
    });
    expect(forbidden).toMatchObject({ kind: "status", status: 403, code: "forbidden", authoritative: true });

    const conflict = await startTaskHttp({
      fetchImpl: async () => jsonResponse({ error: { code: "already_bound", message: "bound" } }, 409),
      apiUrl: "https://folio.example",
      token: TOKEN,
      taskId: "tsk_1",
      body: {},
    });
    expect(conflict).toMatchObject({ kind: "status", status: 409, code: "already_bound", authoritative: true });
  });

  it("marks create rejections authoritative only for exact route+status+normative codes", async () => {
    const cases: Array<[number, string, boolean]> = [
      [400, "bad_field", true],
      [400, "bad_project", true],
      [400, "bad_template", true],
      [400, "no_template", true],
      [400, "bad_json", true],
      [400, "bad_file", false],
      [400, "made_up_code", false],
      [401, "agent_auth", true],
      [401, "gateway_auth", false],
      [403, "insufficient_permission", true],
      [403, "admin_required", true],
      [403, "gateway_forbidden", false],
      [413, "too_large", true],
      [413, "made_up_code", false],
      [422, "bad_field", false],
    ];
    for (const [status, code, authoritative] of cases) {
      const result = await createTaskHttp({
        fetchImpl: async () => jsonResponse({ error: { code, message: "rejected" } }, status),
        apiUrl: "https://folio.example",
        token: TOKEN,
        body: { title: "t" },
      });
      expect(result, `${status} ${code}`).toMatchObject({ kind: "status", status, code, authoritative });
    }
  });

  it("marks upload rejections authoritative only for exact route+status+normative codes", async () => {
    const cases: Array<[number, string, boolean]> = [
      [400, "bad_file", true],
      [400, "bad_multipart", true],
      [400, "bad_field", false],
      [400, "made_up_code", false],
      [401, "agent_auth", true],
      [401, "gateway_auth", false],
      [403, "insufficient_permission", true],
      [403, "forbidden", true],
      [403, "gateway_forbidden", false],
      [404, "not_found", true],
      [404, "made_up_code", false],
      [409, "task_closed", true],
      [409, "not_active", true],
      [409, "made_up_code", false],
      [413, "too_large", true],
      [413, "made_up_code", false],
      [422, "bad_file", false],
      [502, "storage_unavailable", false],
      [502, "made_up_code", false],
    ];
    for (const [status, code, authoritative] of cases) {
      const { item } = uploadFixture();
      const result = await uploadAttachmentHttp({
        fetchImpl: async () => jsonResponse({ error: { code, message: "rejected" } }, status),
        apiUrl: "https://folio.example",
        token: TOKEN,
        taskId: "tsk_1",
        item,
      });
      expect(result, `${status} ${code}`).toMatchObject({ kind: "status", status, code, authoritative });
    }
  });

  it("marks start rejections authoritative only for exact route+status+normative codes", async () => {
    const cases: Array<[number, string, boolean]> = [
      [400, "bad_field", true],
      [400, "no_template", true],
      [400, "bad_json", true],
      [400, "bad_file", false],
      [400, "made_up_code", false],
      [401, "agent_auth", true],
      [401, "gateway_auth", false],
      [403, "forbidden", true],
      [403, "insufficient_permission", true],
      [403, "admin_required", false],
      [403, "gateway_forbidden", false],
      [404, "not_found", true],
      [404, "made_up_code", false],
      [409, "already_bound", true],
      [409, "workflow_busy", true],
      [409, "task_closed", true],
      [409, "made_up_code", false],
      [413, "too_large", true],
      [422, "bad_field", false],
    ];
    for (const [status, code, authoritative] of cases) {
      const result = await startTaskHttp({
        fetchImpl: async () => jsonResponse({ error: { code, message: "rejected" } }, status),
        apiUrl: "https://folio.example",
        token: TOKEN,
        taskId: "tsk_1",
        body: {},
      });
      expect(result, `${status} ${code}`).toMatchObject({ kind: "status", status, code, authoritative });
    }
  });

  it("validates detail/download 404 error codes and detail 401/403 authority against the route table", async () => {
    const detail = async (status: number, code: string) =>
      getTaskDetailHttp({
        fetchImpl: async () => jsonResponse({ error: { code, message: "rejected" } }, status),
        apiUrl: "https://folio.example",
        token: TOKEN,
        taskId: "tsk_1",
      });
    expect(await detail(404, "not_found")).toEqual({ kind: "not_found" });
    expect(await detail(404, "gateway_404")).toMatchObject({
      kind: "status",
      status: 404,
      code: "gateway_404",
      authoritative: false,
    });
    expect(await detail(401, "agent_auth")).toMatchObject({ kind: "status", status: 401, authoritative: true });
    expect(await detail(401, "gateway_auth")).toMatchObject({ kind: "status", status: 401, authoritative: false });
    expect(await detail(403, "insufficient_permission")).toMatchObject({ kind: "status", status: 403, authoritative: true });
    expect(await detail(403, "forbidden")).toMatchObject({ kind: "status", status: 403, authoritative: true });
    expect(await detail(403, "gateway_forbidden")).toMatchObject({ kind: "status", status: 403, authoritative: false });

    const download = async (status: number, code: string) =>
      downloadAttachmentBytesHttp({
        fetchImpl: async () => jsonResponse({ error: { code, message: "rejected" } }, status),
        apiUrl: "https://folio.example",
        token: TOKEN,
        taskId: "tsk_1",
        attachmentId: "att_1",
      });
    expect(await download(404, "not_found")).toEqual({ kind: "not_found" });
    expect(await download(404, "gateway_404")).toMatchObject({
      kind: "export_failed",
      reason: "status",
      status: 404,
      code: "gateway_404",
    });
  });

  it("does not follow 3xx for ordinary create/upload/start calls", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls += 1;
      return new Response("redirect", { status: 302, headers: { location: "https://evil.example/next" } });
    };
    const { item } = uploadFixture();
    const [created, uploaded, started] = await Promise.all([
      createTaskHttp({ fetchImpl, apiUrl: "https://folio.example", token: TOKEN, body: { title: "t" } }),
      uploadAttachmentHttp({ fetchImpl, apiUrl: "https://folio.example", token: TOKEN, taskId: "tsk_1", item }),
      startTaskHttp({ fetchImpl, apiUrl: "https://folio.example", token: TOKEN, taskId: "tsk_1", body: {} }),
    ]);
    for (const result of [created, uploaded, started]) {
      expect(result).toMatchObject({ kind: "redirect", status: 302 });
    }
    expect(calls).toBe(3);
  });

  it("getTaskDetailHttp parses attachments/stages/runs and downloadAttachmentBytesHttp bounds bytes", async () => {
    const detailFetch: FetchLike = async (url) => {
      const path = new URL(url).pathname;
      if (path === "/api/agent/v1/tasks/tsk_1") {
        return jsonResponse({
          task: { id: "tsk_1", status: "open", workflowState: "idle", closedAt: null, completedAt: null },
          stages: [],
          runs: [],
          attachments: [
            { id: "att_1", taskId: "tsk_1", filename: "a.html", mimeType: "text/html", sizeBytes: 5, sha256: "a".repeat(64) },
            { id: "att_2", filename: "b.txt", downloadName: "b-plain.txt", mimeType: "text/plain", sizeBytes: 3 },
          ],
        });
      }
      if (path === "/api/agent/v1/tasks/tsk_1/attachments/att_2") {
        return new Response("abc", { status: 200 });
      }
      if (path === "/api/agent/v1/tasks/tsk_missing") {
        return jsonResponse({ error: { code: "not_found", message: "missing" } }, 404);
      }
      return jsonResponse({ error: { code: "agent_auth", message: "bad" } }, 401);
    };
    const detail = await getTaskDetailHttp({
      fetchImpl: detailFetch,
      apiUrl: "https://folio.example",
      token: TOKEN,
      taskId: "tsk_1",
    });
    expect(detail.kind).toBe("ok");
    if (detail.kind === "ok") {
      expect(detail.detail.workflowState).toBe("idle");
      expect(detail.detail.attachments).toHaveLength(2);
      expect(detail.detail.attachments[1]).toMatchObject({ id: "att_2", downloadName: "b-plain.txt" });
    }

    const malformed = await getTaskDetailHttp({
      fetchImpl: async () => jsonResponse({ task: { id: "tsk_1" }, attachments: "nope" }),
      apiUrl: "https://folio.example",
      token: TOKEN,
      taskId: "tsk_1",
    });
    expect(malformed.kind).toBe("malformed");

    const missing = await getTaskDetailHttp({
      fetchImpl: detailFetch,
      apiUrl: "https://folio.example",
      token: TOKEN,
      taskId: "tsk_missing",
    });
    expect(missing.kind).toBe("not_found");

    const downloaded = await downloadAttachmentBytesHttp({
      fetchImpl: detailFetch,
      apiUrl: "https://folio.example",
      token: TOKEN,
      taskId: "tsk_1",
      attachmentId: "att_2",
      maxBytes: 10,
    });
    expect(downloaded.kind).toBe("ok");
    if (downloaded.kind === "ok") expect(new TextDecoder().decode(downloaded.bytes)).toBe("abc");

    const tooLarge = await downloadAttachmentBytesHttp({
      fetchImpl: detailFetch,
      apiUrl: "https://folio.example",
      token: TOKEN,
      taskId: "tsk_1",
      attachmentId: "att_2",
      maxBytes: 2,
    });
    expect(tooLarge).toMatchObject({ kind: "export_failed", reason: "too_large" });
  });

  it("normalizes MIME parameters", () => {
    expect(normalizeMime("Text/HTML; charset=utf-8")).toBe("text/html");
    expect(normalizeMime(" image/png ")).toBe("image/png");
    expect(normalizeMime("")).toBe("");
  });
});
