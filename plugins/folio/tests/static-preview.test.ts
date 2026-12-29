import { describe, expect, it } from "vitest";
import { STATIC_PREVIEW_CSP, StaticPreviewError, buildStaticPreview } from "../server/static-preview.js";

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

function expectStaticError(fn: () => string, code: string): StaticPreviewError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(StaticPreviewError);
  const error = caught as StaticPreviewError;
  expect(error.code).toBe(code);
  return error;
}

describe("buildStaticPreview positive whitelist rebuild", () => {
  it("injects a script-src 'none' CSP at the very start of head before any author node", () => {
    const out = buildStaticPreview(
      '<!doctype html><html><head><title>Demo</title><style>div > p { color: red; }</style></head><body><main><p>Hi</p></main></body></html>',
    );
    expect(out.startsWith("<!doctype html>")).toBe(true);
    expect(STATIC_PREVIEW_CSP).toContain("script-src 'none'");
    expect(STATIC_PREVIEW_CSP).toContain("default-src 'none'");
    const cspIdx = out.indexOf(`<meta http-equiv="Content-Security-Policy" content="${STATIC_PREVIEW_CSP}">`);
    expect(cspIdx).toBeGreaterThan(-1);
    expect(cspIdx).toBeLessThan(out.indexOf("<title>Demo</title>"));
    expect(cspIdx).toBeLessThan(out.indexOf("<style>"));
    expect(cspIdx).toBeLessThan(out.indexOf("<main>"));
    // Safe CSS including child combinator must survive intact (not HTML-escaped).
    expect(out).toContain("<style>div > p { color: red; }</style>");
    expect(out).toContain("<title>Demo</title>");
    expect(out).toContain("<main><p>Hi</p></main>");
  });

  it("keeps safe positive HTML/style/data raster and removes scripts, handlers, frames, navigation and external URLs", () => {
    const source = [
      "<!doctype html><html><head>",
      "<title>安全稿</title>",
      '<meta http-equiv="refresh" content="0;url=https://evil.example/">',
      '<base href="https://evil.example/">',
      '<link rel="stylesheet" href="https://evil.example/a.css">',
      "<script>window.location='https://evil.example/auto'</script>",
      "</head><body>",
      '<main class="app" id="top" data-canvas-id="card" aria-label="demo">',
      '<h1 id="heading" style="color: #123456">Title</h1>',
      "<p>Text &amp; more</p>",
      '<a href="#section">jump</a>',
      '<a href="https://evil.example/path" target="_blank" ping="https://evil.example/ping" onclick="alert(1)">out</a>',
      '<a href="javascript:alert(1)">js</a>',
      `<img src="${PNG_DATA_URI}" alt="dot" width="1" height="1" onerror="alert(1)" srcset="https://evil.example/x.png 2x">`,
      '<img src="https://evil.example/remote.png" alt="remote">',
      '<img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="svg">',
      '<picture><source srcset="https://evil.example/p.webp 1x"><img src="data:image/png;base64,' +
        Buffer.from(PNG_BYTES).toString("base64") +
        '" alt="pic"></picture>',
      '<iframe src="https://evil.example/frame"></iframe>',
      '<object data="https://evil.example/o"></object>',
      '<embed src="https://evil.example/e">',
      '<applet code="x"></applet><portal src="https://evil.example/p"></portal>',
      '<form action="https://evil.example/post"><input name="x"><button>Send</button></form>',
      '<svg><script>alert(1)</script><a xlink:href="https://evil.example/svg">svg link</a><circle r="2"/></svg>',
      "<template><script>alert(1)</script><img src=\"https://evil.example/t.png\"></template>",
      "<noscript><img src=\"https://evil.example/n.png\"></noscript>",
      '<div srcdoc="<script>alert(1)</script>" formaction="https://evil.example/f" ping="https://evil.example/p" target="_blank">attrs</div>',
      "</main></body></html>",
    ].join("");
    const out = buildStaticPreview(source);

    // Positive content preserved.
    expect(out).toContain('<main class="app" id="top" data-canvas-id="card" aria-label="demo">');
    expect(out).toContain('<h1 id="heading" style="color: #123456">Title</h1>');
    expect(out).toContain("<p>Text &amp; more</p>");
    expect(out).toContain('<a href="#section">jump</a>');
    expect(out).toContain(`<img src="${PNG_DATA_URI}" alt="dot" width="1" height="1">`);
    expect(out).toContain("<picture>");
    expect(out.match(new RegExp(PNG_DATA_URI.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))?.length).toBe(2);

    // No executable/network/navigation surface survives.
    expect(out).not.toMatch(/<script\b/i);
    expect(out).not.toMatch(/<style[^>]*>[\s\S]*url\(/i);
    expect(out).not.toMatch(/https?:\/\//i);
    expect(out).not.toMatch(/javascript:/i);
    expect(out).not.toMatch(/\bon[a-z]+\s*=/i);
    expect(out).not.toMatch(/<iframe\b|<object\b|<embed\b|<applet\b|<portal\b|<form\b|<input\b|<button\b|<svg\b|<math\b|<template\b|<noscript\b/i);
    expect(out).not.toMatch(/<base\b|<link\b|<meta[^>]+http-equiv="refresh"/i);
    expect(out).not.toMatch(/xlink:href|srcdoc|formaction|\bping=|\btarget=/i);
    expect(out).not.toContain("evil.example");
    expect(out).not.toContain("data:image/svg+xml");
    // Non-# href is neutralized, anchor text stays.
    expect(out).toContain(">out</a>");
    expect(out).toContain(">js</a>");
    // Remote and SVG <img> keep alt text but lose src.
    expect(out).toContain('<img alt="remote">');
    expect(out).toContain('<img alt="svg">');
    // picture/source cannot override the raster img.
    expect(out).not.toContain("<source");
  });

  it("supports fragments and strips BOM", () => {
    const out = buildStaticPreview("\uFEFF<div>Fragment</div>");
    expect(out.startsWith("<!doctype html>")).toBe(true);
    expect(out.indexOf(STATIC_PREVIEW_CSP)).toBeLessThan(out.indexOf("<div>Fragment</div>"));
    expect(out).not.toContain("\uFEFF");
    expect(out).toContain("<body><div>Fragment</div></body>");
  });

  it("degrades (throws typed error) for unsafe CSS, SVG/XHTML, invalid input, deep nesting, and size overflow", () => {
    expectStaticError(() => buildStaticPreview(""), "empty");
    expectStaticError(() => buildStaticPreview("   \n\t"), "empty");
    expectStaticError(() => buildStaticPreview("<div>a\u0000b</div>"), "invalid_input");
    expectStaticError(
      () => buildStaticPreview('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      "not_html",
    );
    expectStaticError(
      () => buildStaticPreview('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><body>x</body></html>'),
      "not_html",
    );
    for (const css of [
      "@import url(https://evil.example/a.css);",
      "@font-face { src: url(https://evil.example/f.woff2); }",
      "body { background: url(https://evil.example/b.png); }",
      "body { background: url(data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=); }",
      "body { width: expression(alert(1)); }",
      "body { behavior: url(#default#time2); }",
      "div { color: red; } @unknown { x: y; }",
      "div { content: '\\75 rl(https://evil.example)'; }",
    ]) {
      expectStaticError(() => buildStaticPreview(`<style>${css}</style><p>x</p>`), "unsafe_style");
      expectStaticError(() => buildStaticPreview(`<p style="${css}">x</p>`), "unsafe_style");
    }
    expectStaticError(() => buildStaticPreview(`<style>div { background: url(${"a".repeat(2 * 1024 * 1024 + 1)}) }</style>`), "too_large");
    expectStaticError(
      () => buildStaticPreview(`<div>${"&".repeat(600_000)}</div>`),
      "too_large",
    );
    expectStaticError(
      () => buildStaticPreview(`<div>${"<span>".repeat(400)}x${"</span>".repeat(400)}</div>`),
      "too_complex",
    );
  });

  it("allows safe data raster CSS url() and rejects malformed/fake raster payloads", () => {
    const safe = buildStaticPreview(`<style>div { background-image: url(${PNG_DATA_URI}); }</style><div>x</div>`);
    expect(safe).toContain(`background-image: url(${PNG_DATA_URI})`);

    const fakePng = `data:image/png;base64,${Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>").toString("base64")}`;
    expectStaticError(
      () => buildStaticPreview(`<style>div { background-image: url(${fakePng}); }</style><div>x</div>`),
      "unsafe_style",
    );
  });
});
