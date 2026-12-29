import { describe, expect, it } from "vitest";
import {
  HTML_VIEWPORT_PRESETS,
  LOCAL_PREVIEW_DISCLOSURES,
  STATIC_PREVIEW_CSP,
  buildPaseoThemeVarsFromColors,
  buildRemotePreviewHtmlFromColors,
  detectThemeModeFromColors,
  findHtmlViewportPreset,
  htmlViewportPresetWidth,
  type SandboxThemeColors,
} from "../shared/html-sandbox.js";
import { buildSandboxDocument } from "../shared/canvas/sandbox-document.js";
import {
  STATIC_PREVIEW_CSP as SERVER_STATIC_PREVIEW_CSP,
  buildStaticPreview,
} from "../server/static-preview.js";

const DARK_COLORS: SandboxThemeColors = {
  surface0: "#111418",
  surface1: "#181C21",
  surface2: "#22272E",
  border: "#2D333B",
  foreground: "#ECEFF4",
  foregroundMuted: "#9BA3AE",
  accent: "#2F9E66",
  accentForeground: "#FFFFFF",
  statusSuccess: "#3FB979",
  statusWarning: "#E5A54B",
  statusDanger: "#F07167",
};

const LIGHT_COLORS: SandboxThemeColors = {
  surface0: "#FFFFFF",
  surface1: "#F4F6F8",
  surface2: "#E8ECF0",
  border: "#D8DEE4",
  foreground: "#171A1F",
  foregroundMuted: "#626C78",
  accent: "#1F7A4C",
  accentForeground: "#FFFFFF",
  statusSuccess: "#1F7A4C",
  statusWarning: "#A15C07",
  statusDanger: "#C92A2A",
};

const THEME_VAR_NAMES = [
  "--paseo-surface-0",
  "--paseo-surface-1",
  "--paseo-surface-2",
  "--paseo-border",
  "--paseo-foreground",
  "--paseo-foreground-muted",
  "--paseo-accent",
  "--paseo-accent-foreground",
  "--paseo-status-success",
  "--paseo-success-foreground",
  "--paseo-status-warning",
  "--paseo-warning-foreground",
  "--paseo-status-danger",
] as const;

describe("cross-platform HTML sandbox wrapper", () => {
  it("detects dark vs light mode from hex, rgb, and hsl surface0 values", () => {
    expect(detectThemeModeFromColors({ surface0: "#111418" })).toBe("dark");
    expect(detectThemeModeFromColors({ surface0: "#FFFFFF" })).toBe("light");
    expect(detectThemeModeFromColors({ surface0: "rgb(245, 247, 250)" })).toBe("light");
    expect(detectThemeModeFromColors({ surface0: "hsl(220 10% 12%)" })).toBe("dark");
  });

  it("maps all 13 --paseo-* CSS variables and sanitizes invalid color values", () => {
    const dark = buildPaseoThemeVarsFromColors(DARK_COLORS);
    expect(dark.mode).toBe("dark");
    expect(Object.keys(dark.vars)).toEqual([...THEME_VAR_NAMES]);
    expect(dark.vars["--paseo-surface-0"]).toBe("#111418");
    expect(dark.vars["--paseo-accent"]).toBe("#2F9E66");

    const malicious = buildPaseoThemeVarsFromColors({
      ...LIGHT_COLORS,
      accent: "red; } body { background: url(https://evil.example)",
    });
    expect(malicious.mode).toBe("light");
    expect(malicious.vars["--paseo-accent"]).toBe("#227A4B");
  });

  it("uses the same 13 --paseo-* theme variable names as the local Canvas sandbox document", () => {
    const canvasDoc = buildSandboxDocument({
      frameId: "shell-fixture",
      html: "<div>Hi</div>",
      mode: "interact",
      theme: {
        surface0: DARK_COLORS.surface0,
        surface1: DARK_COLORS.surface1,
        surface2: DARK_COLORS.surface2,
        border: DARK_COLORS.border,
        foreground: DARK_COLORS.foreground,
        foregroundMuted: DARK_COLORS.foregroundMuted,
        accent: DARK_COLORS.accent,
        accentForeground: DARK_COLORS.accentForeground,
        statusSuccess: DARK_COLORS.statusSuccess,
        statusWarning: DARK_COLORS.statusWarning,
        statusDanger: DARK_COLORS.statusDanger,
      },
      annotations: [],
    });
    const declared = [...canvasDoc.matchAll(/(--paseo-[a-z0-9-]+)\s*:/g)].map((m) => m[1]);
    expect(new Set(declared)).toEqual(new Set(THEME_VAR_NAMES));
  });

  it("shares the Fit/1280/768/375 viewport preset mapping", () => {
    expect(HTML_VIEWPORT_PRESETS.map((preset) => [preset.id, preset.shortLabel, preset.widthPx])).toEqual([
      ["fit", "Fit", null],
      ["desktop", "1280", 1280],
      ["tablet", "768", 768],
      ["mobile", "375", 375],
    ]);
    expect(htmlViewportPresetWidth("fit")).toBeNull();
    expect(htmlViewportPresetWidth("desktop")).toBe(1280);
    expect(htmlViewportPresetWidth("tablet")).toBe(768);
    expect(htmlViewportPresetWidth("mobile")).toBe(375);
    expect(findHtmlViewportPreset("tablet").label).toContain("768");
  });

  it("uses the controlled script-src 'none' CSP shared with the server static preview builder", () => {
    expect(STATIC_PREVIEW_CSP).toBe(SERVER_STATIC_PREVIEW_CSP);
    expect(STATIC_PREVIEW_CSP).toContain("default-src 'none'");
    expect(STATIC_PREVIEW_CSP).toContain("script-src 'none'");
    expect(STATIC_PREVIEW_CSP).not.toContain("script-src 'unsafe-inline'");
    expect(STATIC_PREVIEW_CSP).not.toContain("script-src 'unsafe-eval'");
  });

  it("places the controlled CSP at byte 0 of the actual HtmlFrame input, then 13 theme vars, then the static copy", () => {
    const controlled = buildStaticPreview(
      '<!doctype html><html><head><title>Demo</title><script>window.__evil=1</script></head><body onclick="window.__evil=1"><p>Safe</p><img src="https://evil.example/x.png"></body></html>',
    );
    const input = buildRemotePreviewHtmlFromColors(controlled, LIGHT_COLORS);
    const expectedMeta = `<meta http-equiv="Content-Security-Policy" content="${STATIC_PREVIEW_CSP}">`;
    expect(input.startsWith(expectedMeta)).toBe(true);
    expect(input.charCodeAt(0)).toBe("<".charCodeAt(0));
    expect(input.indexOf("data-folio-preview-theme=\"1\"")).toBeGreaterThan(expectedMeta.length - 1);
    expect(input).toContain("color-scheme: light;");
    for (const name of THEME_VAR_NAMES) {
      expect(input).toContain(name);
    }
    expect(input).not.toContain("<script");
    expect(input).not.toContain("data-folio-preview-nav");
    expect(input).not.toContain("onclick");
    expect(input).not.toContain("https://evil.example");
    expect(input).toContain("<p>Safe</p>");
    // CSP meta precedes every author/preview node after the host prologue.
    expect(input.indexOf("Content-Security-Policy")).toBeLessThan(input.indexOf("<title>Demo</title>"));
  });

  it("recomposes theme variables live and never falls back to raw/empty source", () => {
    const controlled = buildStaticPreview("<!doctype html><html><body><main>Theme</main></body></html>");
    const darkInput = buildRemotePreviewHtmlFromColors(controlled, DARK_COLORS);
    const lightInput = buildRemotePreviewHtmlFromColors(controlled, LIGHT_COLORS);
    expect(darkInput).toContain("color-scheme: dark;");
    expect(darkInput).toContain("--paseo-surface-0: #111418;");
    expect(lightInput).toContain("color-scheme: light;");
    expect(lightInput).toContain("--paseo-surface-0: #FFFFFF;");

    expect(buildRemotePreviewHtmlFromColors("", DARK_COLORS)).toBe("");
    expect(buildRemotePreviewHtmlFromColors("   \n\t ", DARK_COLORS)).toBe("");
    // A BOM is stripped rather than rendered before the CSP meta.
    const withBom = buildRemotePreviewHtmlFromColors(`\uFEFF${controlled}`, DARK_COLORS);
    expect(withBom.startsWith(`<meta http-equiv="Content-Security-Policy"`)).toBe(true);
  });

  it("keeps local Canvas self-navigation and WebRTC/ICE disclosures separate", () => {
    expect(LOCAL_PREVIEW_DISCLOSURES.map((item) => item.id)).toEqual(["self-navigation", "webrtc"]);
    const selfNav = LOCAL_PREVIEW_DISCLOSURES.find((item) => item.id === "self-navigation")!;
    const webrtc = LOCAL_PREVIEW_DISCLOSURES.find((item) => item.id === "webrtc")!;
    expect(selfNav.text).toContain("自导航");
    expect(selfNav.text).toContain("加载后熔断");
    expect(selfNav.text).toContain("不是发请求前拦截");
    expect(webrtc.text).toContain("WebRTC");
    expect(webrtc.text).toContain("网络级隔离");
    expect(webrtc.text).toContain("未被封禁");
    expect(selfNav.text).not.toContain("WebRTC");
    expect(webrtc.text).not.toContain("自导航");
  });
});
