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
      expect(res.result.html).toBe("<!doctype html><html><body>Hello</body></html>");
      expect(res.result.mimeType).toBe("text/html");
      expect(res.result.sizeBytes).toBe(htmlBytes.byteLength);
    }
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
});
