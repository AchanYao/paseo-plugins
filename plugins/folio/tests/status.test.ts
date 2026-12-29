import { describe, expect, it } from "vitest";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { probeFolioStatus, type FetchLike } from "../server/probe.js";

const NOW = () => new Date("2026-01-02T03:04:05.000Z");
const CHECKED = "2026-01-02T03:04:05.000Z";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function capture(response: Response | (() => Promise<Response> | Response)): { fetchImpl: FetchLike; calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    return typeof response === "function" ? response() : response;
  };
  return { fetchImpl, calls };
}

function probe(overrides: Partial<Parameters<typeof probeFolioStatus>[0]> = {}, response?: Response) {
  const captured = capture(response ?? json(200, { ok: true, demo: false, sdk: "0.17.1" }));
  return {
    calls: captured.calls,
    result: probeFolioStatus({
      savedUrl: "",
      savedHealthUrl: "",
      env: {},
      fetchImpl: captured.fetchImpl,
      now: NOW,
      ...overrides,
    }),
  };
}

describe("probeFolioStatus", () => {
  it("probes the default address and reports a daily site", async () => {
    const { calls, result } = probe();
    await expect(result).resolves.toEqual({
      state: "online",
      url: "http://127.0.0.1:47321",
      healthUrl: "http://127.0.0.1:47321",
      demo: false,
      sdk: "0.17.1",
      message: "",
      checkedAt: CHECKED,
      urlSource: "default",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://127.0.0.1:47321/health");
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.get("accept")).toBe("application/json");
    expect(headers.get("cookie")).toBeNull();
    expect(headers.get("authorization")).toBeNull();
    expect([...headers.keys()]).toEqual(["accept"]);
    expect(calls[0]?.init.method).toBe("GET");
    expect(calls[0]?.init.redirect).toBe("manual");
    expect(calls[0]?.init.credentials).toBe("omit");
  });

  it("reports demo mode and keeps extra health fields", async () => {
    const { result } = probe({}, json(200, { ok: true, demo: true, sdk: "0.17.1", extra: true }));
    await expect(result).resolves.toMatchObject({ state: "online", demo: true, sdk: "0.17.1", message: "" });
  });

  it("keeps optional /health.siteId observable at the same address while remaining compatible when absent", async () => {
    const withSiteA = await probe({ savedUrl: "http://127.0.0.1:47321" }, json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_a" })).result;
    expect(withSiteA).toMatchObject({
      state: "online",
      url: "http://127.0.0.1:47321",
      healthUrl: "http://127.0.0.1:47321",
      siteId: "site_a",
    });
    const withSiteB = await probe({ savedUrl: "http://127.0.0.1:47321" }, json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_b" })).result;
    expect(withSiteB.state).toBe("online");
    expect(withSiteB.siteId).toBe("site_b");
    expect(withSiteB.siteId).not.toBe(withSiteA.siteId);

    const legacy = await probe({ savedUrl: "http://127.0.0.1:47321" }, json(200, { ok: true, demo: false, sdk: "0.17.1" })).result;
    expect(legacy.state).toBe("online");
    expect("siteId" in legacy).toBe(false);

    const blank = await probe({ savedUrl: "http://127.0.0.1:47321" }, json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "   " })).result;
    expect(blank.state).toBe("online");
    expect("siteId" in blank).toBe(false);
  });

  it("uses a separate health URL and strips trailing slashes", async () => {
    const saved = Object.freeze({ url: "https://example.com/folio/", healthUrl: "http://127.0.0.1:9/" });
    const { calls, result } = probe({ savedUrl: saved.url, savedHealthUrl: saved.healthUrl });
    await expect(result).resolves.toMatchObject({
      state: "online",
      url: "https://example.com/folio",
      healthUrl: "http://127.0.0.1:9",
    });
    expect(calls[0]?.url).toBe("http://127.0.0.1:9/health");
    expect(saved).toEqual({ url: "https://example.com/folio/", healthUrl: "http://127.0.0.1:9/" });
  });

  it("lets env override the saved addresses without rewriting them", async () => {
    const savedUrl = "http://example.com/app/";
    const savedHealthUrl = "";
    const { calls, result } = probe({
      savedUrl,
      savedHealthUrl,
      env: { FOLIO_PLUGIN_URL: "http://10.1.2.3:47321/", FOLIO_PLUGIN_HEALTH_URL: "http://127.0.0.1:47321/" },
    });
    await expect(result).resolves.toMatchObject({
      url: "http://10.1.2.3:47321",
      healthUrl: "http://127.0.0.1:47321",
    });
    expect(calls[0]?.url).toBe("http://127.0.0.1:47321/health");
    expect(savedUrl).toBe("http://example.com/app/");
    expect(savedHealthUrl).toBe("");
  });

  it("sends no request when the address is illegal", async () => {
    const cases = [
      { savedUrl: "ftp://example.com", savedHealthUrl: "" },
      { savedUrl: "javascript:alert(1)", savedHealthUrl: "" },
      { savedUrl: "http://user:secret@example.com", savedHealthUrl: "" },
      { savedUrl: "http://example.com/folio?x=1", savedHealthUrl: "" },
      { savedUrl: "http://example.com/folio#panel", savedHealthUrl: "" },
      { savedUrl: "http://example.com", savedHealthUrl: "http://127.0.0.1:47321/?x=1" },
      { savedUrl: "http://127.0.0.1:47824/?", savedHealthUrl: "" },
      { savedUrl: "http://127.0.0.1:47824/#", savedHealthUrl: "" },
      { savedUrl: "http://127.0.0.1:47321", savedHealthUrl: "http://127.0.0.1:47824/?" },
      { savedUrl: "http://127.0.0.1:47321", savedHealthUrl: "http://127.0.0.1:47824/#" },
      { savedUrl: "http://127.0.0.1:47321", savedHealthUrl: "", env: { FOLIO_PLUGIN_URL: "http://127.0.0.1:47824/?" } },
      { savedUrl: "http://127.0.0.1:47321", savedHealthUrl: "", env: { FOLIO_PLUGIN_URL: "http://127.0.0.1:47824/#" } },
      { savedUrl: "http://127.0.0.1:47321", savedHealthUrl: "", env: { FOLIO_PLUGIN_HEALTH_URL: "http://127.0.0.1:47824/?" } },
      { savedUrl: "http://127.0.0.1:47321", savedHealthUrl: "", env: { FOLIO_PLUGIN_HEALTH_URL: "http://127.0.0.1:47824/#" } },
    ];
    for (const item of cases) {
      const { calls, result } = probe(item);
      const status = await result;
      expect(status.state).toBe("error");
      expect(status.url).toBe("");
      expect(status.healthUrl).toBe("");
      expect(status.message.length).toBeGreaterThan(0);
      expect(calls).toHaveLength(0);
    }
  });

  it("treats a non-Folio 200, a redirect, and 403 as errors", async () => {
    const bad = probe({}, json(200, { ok: true, service: "other" }));
    await expect(bad.result).resolves.toMatchObject({
      state: "error",
      url: "http://127.0.0.1:47321",
      message: "健康检查的响应不是 Folio 的 /health。",
    });

    const text = capture(() => new Response("nope", { status: 200 }));
    await expect(probeFolioStatus({
      savedUrl: "",
      savedHealthUrl: "",
      env: {},
      fetchImpl: text.fetchImpl,
      now: NOW,
    })).resolves.toMatchObject({ state: "error", message: "健康检查的响应不是 Folio 的 /health。" });

    const redirect = capture(() => new Response(null, { status: 302, headers: { location: "https://example.com/health" } }));
    await expect(probeFolioStatus({
      savedUrl: "",
      savedHealthUrl: "",
      env: {},
      fetchImpl: redirect.fetchImpl,
      now: NOW,
    })).resolves.toMatchObject({
      state: "error",
      message: "健康检查返回了重定向（HTTP 302）。插件不会跟随重定向。",
    });
    expect(redirect.calls).toHaveLength(1);

    const denied = probe({}, json(403, { code: "loopback_only" }));
    await expect(denied.result).resolves.toMatchObject({
      state: "error",
      message: "Folio 拒绝了这次健康检查（HTTP 403）。请检查 DESK_ALLOWED_HOSTS 或 Host 白名单。",
    });
  });

  it("reports connection failure, timeout, and 5xx as offline while keeping a legal URL", async () => {
    const refused = capture(() => {
      throw new TypeError("fetch failed");
    });
    await expect(probeFolioStatus({
      savedUrl: "http://example.com/",
      savedHealthUrl: "",
      env: {},
      fetchImpl: refused.fetchImpl,
      now: NOW,
    })).resolves.toMatchObject({
      state: "offline",
      url: "http://example.com",
      healthUrl: "http://example.com",
      demo: null,
      sdk: "",
      message: "无法连接到指定的 Folio 站点（http://example.com）。请检查站点地址、网络连通性或远端服务状态。",
    });

    const hanging: FetchLike = (_url, init) => {
      const { promise, reject } = Promise.withResolvers<Response>();
      init.signal?.addEventListener("abort", () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        reject(error);
      });
      return promise;
    };
    await expect(probeFolioStatus({
      savedUrl: "",
      savedHealthUrl: "",
      env: {},
      fetchImpl: hanging,
      now: NOW,
      timeoutMs: 20,
    })).resolves.toMatchObject({ state: "offline", url: "http://127.0.0.1:47321" });

    const gateway = probe({}, json(502, { message: "bad gateway" }));
    await expect(gateway.result).resolves.toMatchObject({
      state: "offline",
      url: "http://127.0.0.1:47321",
      message: "当前指向默认本机地址 http://127.0.0.1:47321，未检测到 Folio（HTTP 502）。请点击「指定站点」填写远程或自定义站点地址。",
    });
  });

  it("asks the network again on every call", async () => {
    const captured = capture(json(200, { ok: true, demo: false, sdk: "0.17.1" }));
    const input = {
      savedUrl: "",
      savedHealthUrl: "",
      env: {},
      fetchImpl: captured.fetchImpl,
      now: NOW,
    };
    await probeFolioStatus(input);
    await probeFolioStatus(input);
    expect(captured.calls).toHaveLength(2);
  });
});

describe("probe deadline against a real loopback server", () => {
  // Real sockets: fake timers do not abort Node fetch or a delayed response body.
  async function serve(respond: (response: ServerResponse) => void): Promise<{ port: number; close: () => Promise<void> }> {
    const server = createServer((request, response) => {
      respond(response);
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

  it("goes offline when the 200 body arrives after the deadline", async () => {
    const server = await serve((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      setTimeout(() => {
        response.end(JSON.stringify({ ok: true, demo: false, sdk: "0.17.1" }));
      }, 500);
    });
    try {
      const started = Date.now();
      const status = await probeFolioStatus({
        savedUrl: `http://127.0.0.1:${server.port}`,
        savedHealthUrl: "",
        env: {},
        now: NOW,
        timeoutMs: 150,
      });
      expect(status.state).toBe("offline");
      expect(status.url).toBe(`http://127.0.0.1:${server.port}`);
      expect(Date.now() - started).toBeLessThan(400);
    } finally {
      await server.close();
    }
  });

  it("goes offline when headers return immediately and the body misses the deadline", async () => {
    const started = Date.now();
    const fetchImpl: FetchLike = (_url, init) => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      const body = new ReadableStream({
        start(controller) {
          const late = setTimeout(() => {
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ ok: true, demo: false, sdk: "0.17.1" })));
            controller.close();
          }, 500);
          init.signal?.addEventListener("abort", () => {
            clearTimeout(late);
            controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        },
      });
      resolve(new Response(body as unknown as ConstructorParameters<typeof Response>[0], {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      return promise;
    };
    const status = await probeFolioStatus({
      savedUrl: "http://127.0.0.1:47321",
      savedHealthUrl: "",
      env: {},
      fetchImpl,
      now: NOW,
      timeoutMs: 150,
    });
    expect(status.state).toBe("offline");
    expect(status.message).toBe("未检测到运行中的 Folio。请先独立执行 folio start，或用容器启动。");
    expect(Date.now() - started).toBeLessThan(400);
  });

  it("goes offline when the response headers arrive after the deadline", async () => {
    const server = await serve((response) => {
      setTimeout(() => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, demo: false, sdk: "0.17.1" }));
      }, 500);
    });
    try {
      const started = Date.now();
      const status = await probeFolioStatus({
        savedUrl: `http://127.0.0.1:${server.port}`,
        savedHealthUrl: "",
        env: {},
        now: NOW,
        timeoutMs: 150,
      });
      expect(status.state).toBe("offline");
      expect(Date.now() - started).toBeLessThan(400);
    } finally {
      await server.close();
    }
  });

  it("keeps a timely valid body online and a timely invalid body an error", async () => {
    const valid = await serve((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, demo: false, sdk: "0.17.1" }));
    });
    try {
      await expect(probeFolioStatus({
        savedUrl: `http://127.0.0.1:${valid.port}`,
        savedHealthUrl: "",
        env: {},
        now: NOW,
        timeoutMs: 1000,
      })).resolves.toMatchObject({ state: "online", demo: false, sdk: "0.17.1" });
    } finally {
      await valid.close();
    }
    const invalid = await serve((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    try {
      await expect(probeFolioStatus({
        savedUrl: `http://127.0.0.1:${invalid.port}`,
        savedHealthUrl: "",
        env: {},
        now: NOW,
        timeoutMs: 1000,
      })).resolves.toMatchObject({ state: "error", message: "健康检查的响应不是 Folio 的 /health。" });
    } finally {
      await invalid.close();
    }
  });

  it("treats a dropped 200 body as offline and a complete bad body as an error", async () => {
    const full = JSON.stringify({ ok: true, demo: false, sdk: "0.17.1" });
    const dropped = createServer((request, response) => {
      response.writeHead(200, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(full)),
      });
      response.flushHeaders();
      response.write(full.slice(0, 12));
      // The peer closes after the client has the 200 and a partial body.
      setTimeout(() => request.socket.destroy(), 40);
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    dropped.listen(0, "127.0.0.1", () => resolve());
    await promise;
    const port = (dropped.address() as AddressInfo).port;
    try {
      const status = await probeFolioStatus({
        savedUrl: `http://127.0.0.1:${port}`,
        savedHealthUrl: "",
        env: {},
        now: NOW,
        timeoutMs: 2000,
      });
      expect(status).toMatchObject({
        state: "offline",
        url: `http://127.0.0.1:${port}`,
        healthUrl: `http://127.0.0.1:${port}`,
        message: "未检测到运行中的 Folio。请先独立执行 folio start，或用容器启动。",
      });
    } finally {
      const { promise: closed, resolve: done } = Promise.withResolvers<void>();
      dropped.closeAllConnections();
      dropped.close(() => done());
      await closed;
    }

    const bad = await serve((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true, service: "other" }));
    });
    try {
      await expect(probeFolioStatus({
        savedUrl: `http://127.0.0.1:${bad.port}`,
        savedHealthUrl: "",
        env: {},
        now: NOW,
        timeoutMs: 1000,
      })).resolves.toMatchObject({
        state: "error",
        url: `http://127.0.0.1:${bad.port}`,
        message: "健康检查的响应不是 Folio 的 /health。",
      });
    } finally {
      await bad.close();
    }
  });
});
