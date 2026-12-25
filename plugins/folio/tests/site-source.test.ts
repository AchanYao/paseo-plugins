import { describe, expect, it } from "vitest";
import { loadFolioBoard } from "../server/board.js";
import { probeFolioStatus } from "../server/probe.js";
import { nextSavedToken, SITE_TOKEN_CLEARED } from "../shared/site-change.js";
import { resolveEndpoints, unreachableMessage } from "../shared/url.js";

const NOW = () => new Date("2026-01-02T03:04:05.000Z");
const TOKEN = "folio-plugin-test-token";
const OTHER = "folio-plugin-other-token";

function health(): Response {
  return new Response(JSON.stringify({ ok: true, demo: false, sdk: "0.17.1" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("site address priority", () => {
  it("uses plugin env, then settings, then FOLIO_BASE_URL, then config, then the local default", () => {
    expect(resolveEndpoints({
      savedUrl: "https://settings.example",
      savedHealthUrl: "",
      envUrl: "https://plugin.example",
      folioBaseUrl: "https://env.example",
      configBaseUrl: "https://config.example",
    })).toMatchObject({ ok: true, url: "https://plugin.example", urlSource: "plugin_env" });

    expect(resolveEndpoints({
      savedUrl: "https://settings.example/",
      savedHealthUrl: "",
      folioBaseUrl: "https://env.example",
      configBaseUrl: "https://config.example",
    })).toMatchObject({ ok: true, url: "https://settings.example", urlSource: "settings" });

    expect(resolveEndpoints({
      savedUrl: " ",
      savedHealthUrl: "",
      folioBaseUrl: "https://env.example/",
      configBaseUrl: "https://config.example",
    })).toMatchObject({ ok: true, url: "https://env.example", urlSource: "folio_env" });

    expect(resolveEndpoints({
      savedUrl: "",
      savedHealthUrl: "",
      configBaseUrl: "https://config.example/folio/",
    })).toMatchObject({ ok: true, url: "https://config.example/folio", urlSource: "config" });

    expect(resolveEndpoints({ savedUrl: "", savedHealthUrl: "" })).toMatchObject({
      ok: true,
      url: "http://127.0.0.1:47321",
      urlSource: "default",
    });
  });

  it("does not fall through when a higher-priority address is illegal", () => {
    const resolved = resolveEndpoints({
      savedUrl: "",
      savedHealthUrl: "",
      folioBaseUrl: "ftp://env.example",
      configBaseUrl: "https://config.example",
    });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.urlSource).toBe("folio_env");
  });
});

describe("configured site reads", () => {
  it("probes the personal-config address instead of localhost when no site is saved", async () => {
    const calls: string[] = [];
    const status = await probeFolioStatus({
      savedUrl: "",
      savedHealthUrl: "",
      env: {},
      configBaseUrl: "https://folio.example/",
      fetchImpl: async (url) => {
        calls.push(url);
        return health();
      },
      now: NOW,
    });
    expect(status).toMatchObject({
      state: "online",
      url: "https://folio.example",
      healthUrl: "https://folio.example",
      urlSource: "config",
    });
    expect(calls).toEqual(["https://folio.example/health"]);
  });

  it("loads tasks from the config site and does not send that token to a different saved site", async () => {
    const fromConfig = loadFolioBoard({
      savedUrl: "",
      savedHealthUrl: "",
      savedToken: "",
      env: {},
      now: NOW,
      readFile: async () => JSON.stringify({ baseUrl: "https://folio.example/", token: TOKEN }),
      fetchImpl: async (url) => {
        if (url.endsWith("/health")) return health();
        if (new URL(url).pathname === "/api/agent/v1/tasks") return new Response(JSON.stringify({ tasks: [] }), { status: 200 });
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      },
    });
    const loaded = await fromConfig;
    expect(loaded.site).toMatchObject({ url: "https://folio.example", urlSource: "config", state: "online" });
    expect(loaded.tasks.state).toBe("ready");
    expect(JSON.stringify(loaded)).not.toContain(TOKEN);

    const calls: { url: string; authorization: string | null }[] = [];
    const otherSite = await loadFolioBoard({
      savedUrl: "https://other.example",
      savedHealthUrl: "",
      savedToken: "",
      env: {},
      now: NOW,
      readFile: async () => JSON.stringify({ baseUrl: "https://folio.example", token: OTHER }),
      fetchImpl: async (url, init) => {
        calls.push({ url, authorization: new Headers(init.headers).get("authorization") });
        if (url.endsWith("/health")) return health();
        return new Response(JSON.stringify({ tasks: [], items: [] }), { status: 200 });
      },
    });
    expect(otherSite.site.url).toBe("https://other.example");
    expect(otherSite.tasks.state).toBe("missing_token");
    expect(calls.map((call) => call.url)).toEqual(["https://other.example/health"]);
    expect(JSON.stringify(otherSite)).not.toContain(OTHER);
  });

  it("does not pretend the default localhost is configured when the personal config cannot be read", async () => {
    const calls: string[] = [];
    const loaded = await loadFolioBoard({
      savedUrl: "",
      savedHealthUrl: "",
      savedToken: "",
      env: {},
      now: NOW,
      readFile: async () => "{",
      fetchImpl: async (url) => {
        calls.push(url);
        return health();
      },
    });
    expect(loaded.site.state).toBe("error");
    expect(loaded.site.urlSource).toBe("config");
    expect(loaded.tasks.state).toBe("unavailable");
    expect(loaded.site.message).toContain("无法读取");
    expect(calls).toEqual([]);
  });
});

describe("unreachable copy", () => {
  it("does not tell a remote site to run folio start, and points the default address at 指定站点", async () => {
    expect(unreachableMessage("https://folio.example", "settings")).not.toContain("folio start");
    expect(unreachableMessage("https://folio.example", "config", 502)).toContain("远端服务状态");
    expect(unreachableMessage("http://127.0.0.1:47321", "default")).toContain("指定站点");
    expect(unreachableMessage("http://127.0.0.1:47321", "default")).not.toContain("folio start");
    expect(unreachableMessage("http://127.0.0.1:9", "settings")).toContain("folio start");

    const remote = await probeFolioStatus({
      savedUrl: "https://folio.example",
      savedHealthUrl: "",
      env: {},
      fetchImpl: async () => {
        throw new TypeError("fetch failed");
      },
      now: NOW,
    });
    expect(remote.urlSource).toBe("settings");
    expect(remote.message).toContain("https://folio.example");
    expect(remote.message).not.toContain("folio start");
  });
});

describe("changing sites", () => {
  it("drops a saved token when the site changes and the field was not edited", () => {
    expect(nextSavedToken({
      previousUrl: "https://a.example/",
      nextUrl: "https://b.example",
      previousToken: TOKEN,
      typedToken: "",
      tokenEdited: false,
    })).toEqual({ token: "", cleared: true });
    expect(SITE_TOKEN_CLEARED).not.toContain(TOKEN);

    expect(nextSavedToken({
      previousUrl: "https://a.example/",
      nextUrl: "https://a.example",
      previousToken: TOKEN,
      typedToken: "",
      tokenEdited: false,
    })).toEqual({ token: TOKEN, cleared: false });

    expect(nextSavedToken({
      previousUrl: "https://a.example",
      nextUrl: "https://b.example",
      previousToken: TOKEN,
      typedToken: "fresh-token",
      tokenEdited: true,
    })).toEqual({ token: "fresh-token", cleared: false });

    expect(nextSavedToken({
      previousUrl: "https://a.example",
      nextUrl: "https://a.example",
      previousHealthUrl: "",
      nextHealthUrl: "https://probe.example",
      previousToken: TOKEN,
      typedToken: "",
      tokenEdited: false,
    })).toEqual({ token: "", cleared: true });
  });
});
