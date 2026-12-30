import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { loadFolioBoard } from "../server/board.js";
import type { FetchLike } from "../server/tasks.js";

const NOW = () => new Date("2026-01-02T03:04:05.000Z");
const TOKEN = "folio-plugin-test-token";
const OTHER = "folio-plugin-other-token";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function health(): Response {
  return json(200, { ok: true, demo: false, sdk: "0.17.1" });
}

function capture(handler: (url: string, init: RequestInit) => Response | Promise<Response>): {
  fetchImpl: FetchLike;
  calls: { url: string; init: RequestInit }[];
} {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetchImpl, calls };
}

function absentFile(): (path: string) => Promise<string> {
  return () => {
    return Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
  };
}

function board(input: Partial<Parameters<typeof loadFolioBoard>[0]> = {}, handler?: (url: string) => Response | Promise<Response>) {
  const captured = capture((url) => {
    if (handler) return handler(url);
    if (url.endsWith("/health")) return health();
    if (url.includes("/api/agent/v1/tasks?")) {
      return json(200, {
        tasks: [{
          id: "tsk_1",
          title: "看任务",
          projectName: "paseo-plugin",
          status: "in_progress",
          workflowState: "running",
          nextAction: "继续",
          updatedAt: "2026-01-02T03:04:05.000Z",
          description: "SECRET-DESCRIPTION-NOT-FOR-LIST",
        }, {
          id: "tsk_closed",
          title: "已关",
          projectName: "paseo-plugin",
          status: "closed",
          workflowState: "closed",
          nextAction: "",
          updatedAt: "2026-01-01T00:00:00.000Z",
        }],
      });
    }
    return json(200, {
      items: [{
        taskId: "tsk_1",
        reason: "permission",
        stageName: "实现与自测",
        stageKind: "agent",
        detail: "人来处理",
      }],
    });
  });
  return {
    calls: captured.calls,
    result: loadFolioBoard({
      savedUrl: "",
      savedHealthUrl: "",
      savedToken: "",
      env: {},
      fetchImpl: captured.fetchImpl,
      now: NOW,
      readFile: absentFile(),
      home: "/tmp/folio-plugin-test-home",
      ...input,
    }),
  };
}

function header(init: RequestInit, name: string): string | null {
  return new Headers(init.headers).get(name);
}

describe("loadFolioBoard", () => {
  it("probes health without a token, then reads tasks and inbox with the bearer token", async () => {
    const { calls, result } = board({
      savedUrl: "http://127.0.0.1:47321",
      env: { FOLIO_PLUGIN_URL: "http://127.0.0.1:47321", FOLIO_PLUGIN_TOKEN: `  ${TOKEN}  ` },
      readFile: () => Promise.reject(new Error("should not read config")),
    });
    const loaded = await result;
    expect(loaded.tasks).toEqual({
      state: "ready",
      items: [
        {
          id: "tsk_1",
          title: "看任务",
          projectName: "paseo-plugin",
          status: "in_progress",
          workflowState: "running",
          nextAction: "继续",
          updatedAt: "2026-01-02T03:04:05.000Z",
          attention: { reason: "permission", stageName: "实现与自测", stageKind: "agent" },
        },
        {
          id: "tsk_closed",
          title: "已关",
          projectName: "paseo-plugin",
          status: "closed",
          workflowState: "closed",
          nextAction: "",
          updatedAt: "2026-01-01T00:00:00.000Z",
          attention: null,
        },
      ],
    });
    expect(JSON.stringify(loaded)).not.toContain("SECRET-DESCRIPTION-NOT-FOR-LIST");
    expect(JSON.stringify(loaded)).not.toContain(TOKEN);
    expect(calls.map((call) => call.url)).toEqual([
      "http://127.0.0.1:47321/health",
      "http://127.0.0.1:47321/api/agent/v1/tasks?summary=true&activeOnly=true",
      "http://127.0.0.1:47321/api/agent/v1/inbox",
    ]);
    expect(header(calls[0]!.init, "authorization")).toBeNull();
    expect(header(calls[1]!.init, "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(header(calls[1]!.init, "cookie")).toBeNull();
    expect(calls[1]!.init.redirect).toBe("manual");
    expect(calls[1]!.init.credentials).toBe("omit");
    expect([...new Headers(calls[1]!.init.headers).keys()].sort()).toEqual(["accept", "authorization"]);
  });

  it("uses the first available token and does not read the config file when one is already set", async () => {
    const saved = Object.freeze({ token: OTHER });
    const { calls, result } = board({
      savedUrl: "http://127.0.0.1:47321",
      savedToken: saved.token,
      env: { FOLIO_PLUGIN_URL: "http://127.0.0.1:47321", FOLIO_PLUGIN_TOKEN: TOKEN, FOLIO_TOKEN: "env-folio" },
      readFile: () => Promise.reject(new Error("should not read config")),
    });
    await expect(result).resolves.toMatchObject({ tasks: { state: "ready" } });
    expect(header(calls[1]!.init, "authorization")).toBe(`Bearer ${TOKEN}`);
    expect(saved.token).toBe(OTHER);
  });

  it("sends a matching personal-config token to the health URL and ignores a different site", async () => {
    const matched = board({
      savedUrl: "https://example.com/folio/",
      savedHealthUrl: "http://127.0.0.1:9/",
      readFile: async () => JSON.stringify({ baseUrl: "http://127.0.0.1:9/", token: TOKEN }),
    });
    await expect(matched.result).resolves.toMatchObject({
      site: { url: "https://example.com/folio", healthUrl: "http://127.0.0.1:9" },
      tasks: { state: "ready" },
    });
    expect(matched.calls[1]?.url).toBe("http://127.0.0.1:9/api/agent/v1/tasks?summary=true&activeOnly=true");
    expect(header(matched.calls[1]!.init, "authorization")).toBe(`Bearer ${TOKEN}`);

    const skipped = board({
      savedUrl: "http://127.0.0.1:47321",
      readFile: async () => JSON.stringify({ baseUrl: "https://elsewhere.example", token: OTHER }),
    });
    const skippedResult = await skipped.result;
    expect(skippedResult.tasks.state).toBe("missing_token");
    expect(skippedResult.tasks.state === "missing_token" ? skippedResult.tasks.message : "").toContain("baseUrl");
    expect(JSON.stringify(skippedResult)).not.toContain(OTHER);
    expect(skipped.calls).toHaveLength(1);
  });

  it("explains a missing token, an unreadable config, 401, and both 403 codes without echoing the token", async () => {
    const missing = await board().result;
    expect(missing.tasks.state).toBe("missing_token");
    if (missing.tasks.state === "missing_token") {
      expect(missing.tasks.message).toContain("FOLIO_PLUGIN_TOKEN");
      expect(missing.tasks.message).toContain("~/.config/folio/config.json");
    }

    const broken = await board({ savedUrl: "http://127.0.0.1:47321", readFile: async () => "{" }).result;
    expect(broken.tasks.state).toBe("missing_token");
    if (broken.tasks.state === "missing_token") {
      expect(broken.tasks.message).toContain("无法读取");
      expect(broken.tasks.message).not.toContain("SyntaxError");
    }

    const denied = board({ env: { FOLIO_PLUGIN_TOKEN: TOKEN } }, (url) => {
      if (url.endsWith("/health")) return health();
      return json(401, { error: { code: "agent_auth", message: `令牌 ${TOKEN} 无效` } });
    });
    const deniedResult = await denied.result;
    expect(deniedResult.tasks).toEqual({ state: "unauthorized", message: "令牌无效或已吊销。" });
    expect(JSON.stringify(deniedResult)).not.toContain(TOKEN);

    const worker = board({ env: { FOLIO_PLUGIN_TOKEN: TOKEN } }, (url) => {
      if (url.endsWith("/health")) return health();
      if (url.endsWith("/tasks")) return json(200, { tasks: [{ id: "tsk_1", title: "隐藏", status: "ready" }] });
      return json(403, { error: { code: "admin_required", message: "admin" } });
    });
    const workerResult = await worker.result;
    expect(workerResult.tasks.state).toBe("forbidden");
    if (workerResult.tasks.state === "forbidden") {
      expect(workerResult.tasks.message).toContain("admin");
      expect(workerResult.tasks.message).toContain("task_worker");
    }
    expect(JSON.stringify(workerResult)).not.toContain("隐藏");

    const loopback = board({ env: { FOLIO_PLUGIN_TOKEN: TOKEN } }, (url) => {
      if (url.endsWith("/health")) return health();
      return json(403, { error: { code: "loopback_only", message: "no" } });
    });
    await expect(loopback.result).resolves.toMatchObject({
      tasks: { state: "forbidden", message: expect.stringContaining("loopback_only") },
    });
  });

  it("does not keep tasks when the API redirects, returns 5xx, is unreadable, or the site is offline", async () => {
    const redirect = board({ env: { FOLIO_PLUGIN_TOKEN: TOKEN } }, (url) => {
      if (url.endsWith("/health")) return health();
      return new Response(null, { status: 302, headers: { location: "https://example.com/stolen" } });
    });
    const redirectResult = await redirect.result;
    expect(redirectResult.tasks.state).toBe("unexpected");
    if (redirectResult.tasks.state === "unexpected") expect(redirectResult.tasks.message).toContain("重定向");
    expect(redirect.calls).toHaveLength(3);

    const down = board({ env: { FOLIO_PLUGIN_TOKEN: TOKEN } }, (url) => {
      if (url.endsWith("/health")) return health();
      return json(502, { error: { message: TOKEN } });
    });
    const downResult = await down.result;
    expect(downResult.tasks).toEqual({ state: "unavailable", message: "Folio 任务接口暂时不可用（HTTP 502）。" });
    expect(JSON.stringify(downResult)).not.toContain(TOKEN);

    const garbled = board({ env: { FOLIO_PLUGIN_TOKEN: TOKEN } }, (url) => {
      if (url.endsWith("/health")) return health();
      if (url.endsWith("/tasks")) return json(200, { tasks: [{ id: "", title: "x" }] });
      return json(200, { items: [] });
    });
    await expect(garbled.result).resolves.toMatchObject({ tasks: { state: "unexpected" } });

    const offline = board({}, () => {
      throw new TypeError("fetch failed");
    });
    const offlineResult = await offline.result;
    expect(offlineResult.site.state).toBe("offline");
    expect(offlineResult.tasks).toEqual({ state: "unavailable", message: offlineResult.site.message });
    expect(offline.calls).toHaveLength(1);
  });

  it("stops waiting when the task body misses the deadline", async () => {
    const hanging: FetchLike = (url, init) => {
      if (url.endsWith("/health")) return Promise.resolve(health());
      const { promise, reject } = Promise.withResolvers<Response>();
      init.signal?.addEventListener("abort", () => {
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      });
      return promise;
    };
    const result = await loadFolioBoard({
      savedUrl: "",
      savedHealthUrl: "",
      savedToken: TOKEN,
      env: {},
      fetchImpl: hanging,
      now: NOW,
      taskTimeoutMs: 20,
      readFile: absentFile(),
    });
    expect(result.tasks.state).toBe("unavailable");
    if (result.tasks.state === "unavailable") expect(result.tasks.message).toContain("超时");
  });
});

describe("task body deadline against a real loopback server", () => {
  // Real sockets: fake timers do not abort Node fetch or a delayed response body.
  async function serve(respond: (request: IncomingMessage, response: ServerResponse) => void): Promise<{ port: number; close: () => Promise<void> }> {
    const server = createServer((request, response) => {
      respond(request, response);
      request.resume();
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    server.listen(0, "127.0.0.1", () => resolve());
    await promise;
    const address = server.address() as AddressInfo;
    return {
      port: address.port,
      close: () => {
        const { promise: closed, resolve: done } = Promise.withResolvers<void>();
        server.closeAllConnections();
        server.close(() => done());
        return closed;
      },
    };
  }

  it("does not follow a redirect that would carry the bearer token", async () => {
    const hits: string[] = [];
    const server = await serve((request, response) => {
      const path = request.url ?? "";
      hits.push(path);
      if (path === "/health") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, demo: false, sdk: "0.17.1" }));
        return;
      }
      if (path === "/stolen") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ tasks: [], leaked: TOKEN }));
        return;
      }
      response.writeHead(302, { location: "/stolen" });
      response.end();
    });
    try {
      const result = await loadFolioBoard({
        savedUrl: `http://127.0.0.1:${server.port}`,
        savedHealthUrl: "",
        savedToken: TOKEN,
        env: {},
        now: NOW,
        readFile: absentFile(),
      });
      expect(result.tasks.state).toBe("unexpected");
      expect(hits).not.toContain("/stolen");
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    } finally {
      await server.close();
    }
  });

  it("does not treat a late 200 body as a current task list", async () => {
    const server = await serve((request, response) => {
      if (request.url === "/health") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, demo: false, sdk: "0.17.1" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      setTimeout(() => {
        response.end(JSON.stringify({ tasks: [{ id: "late", title: "迟到" }], items: [] }));
      }, 500);
    });
    try {
      const started = Date.now();
      const result = await loadFolioBoard({
        savedUrl: `http://127.0.0.1:${server.port}`,
        savedHealthUrl: "",
        savedToken: TOKEN,
        env: {},
        now: NOW,
        taskTimeoutMs: 150,
        readFile: absentFile(),
      });
      expect(result.tasks.state).toBe("unavailable");
      expect(JSON.stringify(result)).not.toContain("迟到");
      expect(Date.now() - started).toBeLessThan(400);
    } finally {
      await server.close();
    }
  });
});
