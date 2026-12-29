import { describe, expect, it } from "vitest";
import { decodeStrictHtmlBytes, fetchFolioAttachmentHtml } from "../server/attachment-html.js";
import { fetchFolioAttachmentBytes } from "../server/timeline-proxy.js";
import { MAX_HTML_PREVIEW_BYTES } from "../shared/review-brief.js";

function healthOk(): Response {
  return new Response(
    JSON.stringify({ ok: true, demo: false, sdk: "0.22.1", capabilities: { reviewBriefAttachments: 1 } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function healthWithSite(siteId: string): Response {
  return new Response(
    JSON.stringify({
      ok: true,
      demo: false,
      sdk: "0.22.1",
      siteId,
      capabilities: { reviewBriefAttachments: 1 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("attachment HTML streaming proxy security", () => {
  const baseAccess = {
    savedUrl: "http://127.0.0.1:47321",
    savedHealthUrl: "",
    savedToken: "desk_token_abc",
  };

  it("loads valid UTF-8 text/html attachments and strips UTF-8 BOM", async () => {
    const htmlBytes = new TextEncoder().encode("\uFEFF<!doctype html><html><body>Hello</body></html>");
    const res = await fetchFolioAttachmentHtml({
      ...baseAccess,
      taskId: "tsk_1",
      attachmentId: "att_1",
      fetchImpl: async (url, init) => {
        expect(init.redirect).toBe("manual");
        expect(init.credentials).toBe("omit");
        if (url.endsWith("/health")) return healthOk();
        return new Response(htmlBytes, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    });
    expect(res.result.state).toBe("ready");
    if (res.result.state === "ready") {
      expect(res.result.html.startsWith("<!doctype html>")).toBe(true);
      expect(res.result.html).toContain("script-src 'none'");
      expect(res.result.html).toContain("<body>Hello</body>");
      expect(res.result.mimeType).toBe("text/html");
      expect(res.result.sizeBytes).toBe(htmlBytes.byteLength);
    }
  });

  it("returns a separate non-executable static preview copy and strips author scripts/handlers/external URLs", async () => {
    const rawHtml = [
      "<!doctype html><html><head>",
      '<script>window.__evil = "ran"</script>',
      '<link rel="stylesheet" href="https://evil.example/x.css">',
      "</head><body>",
      '<button onclick="window.__evil = 1">Click</button>',
      '<img src="https://evil.example/tracker.png" alt="x">',
      '<a href="https://evil.example/go">Link</a>',
      "<style>.card { color: red; }</style>",
      '<main class="card">Safe body</main>',
      "</body></html>",
    ].join("");
    const rawBytes = new TextEncoder().encode(rawHtml);
    const res = await fetchFolioAttachmentHtml({
      ...baseAccess,
      taskId: "tsk_1",
      attachmentId: "att_static",
      fetchImpl: async (url) => {
        if (url.endsWith("/health")) return healthOk();
        return new Response(rawBytes, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    });
    expect(res.result.state).toBe("ready");
    if (res.result.state === "ready") {
      expect(res.result.sizeBytes).toBe(rawBytes.byteLength);
      expect(res.result.html).not.toContain("<script");
      expect(res.result.html).not.toContain("window.__evil");
      expect(res.result.html).not.toContain("onclick");
      expect(res.result.html).not.toContain("https://evil.example");
      expect(res.result.html).not.toContain("<link");
      expect(res.result.html).toContain("script-src 'none'");
      expect(res.result.html).toContain('<main class="card">Safe body</main>');
    }
  });

  it("degrades fail-closed when static preview cannot be built safely, without returning raw source", async () => {
    const rawHtml =
      '<!doctype html><html><head><style>@import url("https://evil.example/x.css");</style></head><body><p>RAW-SECRET-BODY</p></body></html>';
    const res = await fetchFolioAttachmentHtml({
      ...baseAccess,
      taskId: "tsk_1",
      attachmentId: "att_unsafe",
      fetchImpl: async (url) => {
        if (url.endsWith("/health")) return healthOk();
        return new Response(rawHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    });
    expect(res.result.state).toBe("error");
    if (res.result.state === "error") {
      expect(res.result.code).toBe("not_html");
      expect(res.result.message).toContain("样式");
    }
    const serialized = JSON.stringify(res.result);
    expect(serialized).not.toContain("RAW-SECRET-BODY");
    expect(serialized).not.toContain("@import");
    expect(res.result).not.toHaveProperty("html");
  });

  it("strictly rejects SVG, XHTML, non-HTML MIME, and SVG masquerading as text/html", async () => {
    for (const mime of ["image/svg+xml", "application/xhtml+xml", "text/plain"]) {
      const res = await fetchFolioAttachmentHtml({
        ...baseAccess,
        taskId: "tsk_1",
        attachmentId: "att_svg",
        fetchImpl: async (url) => {
          if (url.endsWith("/health")) return healthOk();
          return new Response("<svg></svg>", { status: 200, headers: { "content-type": mime } });
        },
      });
      expect(res.result.state).toBe("error");
      if (res.result.state === "error") {
        expect(res.result.code).toBe("not_html");
      }
    }

    const disguised = await fetchFolioAttachmentHtml({
      ...baseAccess,
      taskId: "tsk_1",
      attachmentId: "att_fake",
      fetchImpl: async (url) => {
        if (url.endsWith("/health")) return healthOk();
        return new Response('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"></svg>', {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      },
    });
    expect(disguised.result.state).toBe("error");
    if (disguised.result.state === "error") {
      expect(disguised.result.code).toBe("not_html");
    }
  });

  it("enforces hard 2 MiB streaming cap even when Content-Length lies or is missing", async () => {
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(64 * 1024).fill(65);
        for (let i = 0; i < 40; i += 1) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const res = await fetchFolioAttachmentHtml({
      ...baseAccess,
      taskId: "tsk_1",
      attachmentId: "att_big",
      maxBytes: MAX_HTML_PREVIEW_BYTES,
      fetchImpl: async (url) => {
        if (url.endsWith("/health")) return healthOk();
        return {
          status: 200,
          type: "basic",
          headers: new Headers({ "content-type": "text/html", "content-length": "100" }),
          body: oversizedStream,
        } as unknown as Response;
      },
    });
    expect(res.result.state).toBe("error");
    if (res.result.state === "error") {
      expect(res.result.code).toBe("too_large");
    }
  });

  it("rejects invalid UTF-8, NUL bytes, empty files, redirects, and handles HTTP 410 gone", async () => {
    expect(decodeStrictHtmlBytes(new Uint8Array([0xff, 0xfe]))).toMatchObject({
      ok: false,
      code: "invalid_utf8",
    });
    expect(decodeStrictHtmlBytes(new TextEncoder().encode("<html>\u0000</html>"))).toMatchObject({
      ok: false,
      code: "invalid_utf8",
    });
    expect(decodeStrictHtmlBytes(new TextEncoder().encode("   \n\t  "))).toMatchObject({
      ok: false,
      code: "empty",
    });

    const goneHtml = await fetchFolioAttachmentHtml({
      ...baseAccess,
      taskId: "tsk_1",
      attachmentId: "att_gone",
      fetchImpl: async (url) => (url.endsWith("/health") ? healthOk() : new Response("gone", { status: 410 })),
    });
    expect(goneHtml.result).toMatchObject({ state: "error", code: "gone" });

    const redirectHtml = await fetchFolioAttachmentHtml({
      ...baseAccess,
      taskId: "tsk_1",
      attachmentId: "att_redir",
      fetchImpl: async (url) =>
        url.endsWith("/health")
          ? healthOk()
          : new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
    });
    expect(redirectHtml.result).toMatchObject({ state: "error", code: "redirect" });

    await expect(
      fetchFolioAttachmentBytes({
        ...baseAccess,
        taskId: "tsk_1",
        attachmentId: "att_gone_img",
        fetchImpl: async (url) => (url.endsWith("/health") ? healthOk() : new Response("gone", { status: 410 })),
      }),
    ).rejects.toThrow("[GONE]");
  });

  it("exposes /health.siteId and the attachment id without weakening static preview safety", async () => {
    const htmlBytes = new TextEncoder().encode("<!doctype html><html><body>Identified</body></html>");
    const res = await fetchFolioAttachmentHtml({
      savedUrl: "http://127.0.0.1:47321/",
      savedHealthUrl: "http://127.0.0.1:47321",
      savedToken: "desk_token_abc",
      taskId: "tsk_1",
      attachmentId: "att_ident",
      fetchImpl: async (url) =>
        url.endsWith("/health")
          ? healthWithSite("site_same_addr")
          : new Response(htmlBytes, { status: 200, headers: { "content-type": "text/html" } }),
    });
    expect(res.result.state).toBe("ready");
    expect(res.site.siteId).toBe("site_same_addr");
    if (res.result.state === "ready") {
      expect(res.result.attachmentId).toBe("att_ident");
      expect(res.result.html).toContain("script-src 'none'");
    }
  });

  it("never sends a saved preview token when a health override changes the actual API base", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/health")) return healthWithSite("site_override");
      return new Response("<!doctype html><html><body>SHOULD-NOT-BE-READ</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    };

    // Saved site differs from saved health override.
    const savedOverride = await fetchFolioAttachmentHtml({
      savedUrl: "https://display.example",
      savedHealthUrl: "http://127.0.0.1:47321",
      savedToken: "desk_saved_secret",
      env: {},
      taskId: "tsk_1",
      attachmentId: "att_override",
      fetchImpl,
    });
    expect(savedOverride.result).toMatchObject({ state: "error", code: "site_changed" });
    expect(calls.map((c) => c.url)).toEqual(["http://127.0.0.1:47321/health"]);
    expect(calls.some((c) => new Headers(c.init.headers).get("authorization"))).toBe(false);
    expect(JSON.stringify(savedOverride)).not.toContain("desk_saved_secret");
    expect(JSON.stringify(savedOverride)).not.toContain("SHOULD-NOT-BE-READ");

    // Environment health override must not redirect the saved token either.
    calls.length = 0;
    const envOverride = await fetchFolioAttachmentHtml({
      savedUrl: "http://127.0.0.1:47321",
      savedHealthUrl: "",
      savedToken: "desk_saved_secret",
      env: { FOLIO_PLUGIN_HEALTH_URL: "http://127.0.0.1:49999" },
      taskId: "tsk_1",
      attachmentId: "att_env_override",
      fetchImpl,
    });
    expect(envOverride.result).toMatchObject({ state: "error", code: "site_changed" });
    expect(calls.map((c) => c.url)).toEqual(["http://127.0.0.1:49999/health"]);
    expect(calls.some((c) => new Headers(c.init.headers).get("authorization"))).toBe(false);

    // A personal-config token tied only to the display URL is not sent to a different API base.
    calls.length = 0;
    const configMismatch = await fetchFolioAttachmentHtml({
      savedUrl: "https://display.example",
      savedHealthUrl: "http://127.0.0.1:47321",
      savedToken: "",
      env: {},
      readFile: async () => JSON.stringify({ baseUrl: "https://display.example", token: "desk_config_secret" }),
      taskId: "tsk_1",
      attachmentId: "att_config_override",
      fetchImpl,
    });
    expect(configMismatch.result).toMatchObject({ state: "error", code: "site_changed" });
    expect(calls.map((c) => c.url)).toEqual(["http://127.0.0.1:47321/health"]);
    expect(calls.some((c) => new Headers(c.init.headers).get("authorization"))).toBe(false);
  });

  it("rejects stale config generation and mismatched expected base/siteId before sending the token", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url.endsWith("/health")) return healthWithSite("site_current");
      return new Response("<!doctype html><html><body>CURRENT</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    };
    const base = {
      ...baseAccess,
      taskId: "tsk_1",
      attachmentId: "att_expected",
      fetchImpl,
    };

    const staleRevision = await fetchFolioAttachmentHtml({
      ...base,
      configRevision: "rev_2",
      expectedConfigRevision: "rev_1",
    });
    expect(staleRevision.result).toMatchObject({ state: "error", code: "site_changed" });
    expect(calls).toHaveLength(0);

    const wrongApi = await fetchFolioAttachmentHtml({
      ...base,
      expectedApiUrl: "http://127.0.0.1:49999",
    });
    expect(wrongApi.result).toMatchObject({ state: "error", code: "site_changed" });
    expect(calls.map((c) => c.url)).toEqual(["http://127.0.0.1:47321/health"]);
    expect(calls.some((c) => new Headers(c.init.headers).get("authorization"))).toBe(false);

    calls.length = 0;
    const wrongSiteId = await fetchFolioAttachmentHtml({
      ...base,
      expectedSiteId: "site_other",
    });
    expect(wrongSiteId.result).toMatchObject({ state: "error", code: "site_changed" });
    expect(calls.map((c) => c.url)).toEqual(["http://127.0.0.1:47321/health"]);
    expect(calls.some((c) => new Headers(c.init.headers).get("authorization"))).toBe(false);

    calls.length = 0;
    const matched = await fetchFolioAttachmentHtml({
      ...base,
      configRevision: "rev_1",
      expectedConfigRevision: "rev_1",
      expectedSiteUrl: "http://127.0.0.1:47321",
      expectedApiUrl: "http://127.0.0.1:47321",
      expectedSiteId: "site_current",
    });
    expect(matched.result.state).toBe("ready");
    const attachmentCall = calls.find((c) => c.url.includes("/attachments/att_expected"));
    expect(attachmentCall).toBeDefined();
    expect(new Headers(attachmentCall!.init.headers).get("authorization")).toBe("Bearer desk_token_abc");
  });
});
