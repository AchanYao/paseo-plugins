import { describe, expect, it } from "vitest";
import {
  HTML_PREVIEW_CSP,
  buildPaseoThemeVarsFromColors,
  buildSandboxedHtmlFromColors,
  detectThemeModeFromColors,
  stripDangerousHtml,
  type SandboxThemeColors,
} from "../shared/html-sandbox.js";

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
    expect(Object.keys(dark.vars)).toHaveLength(13);
    expect(dark.vars["--paseo-surface-0"]).toBe("#111418");
    expect(dark.vars["--paseo-accent"]).toBe("#2F9E66");

    const malicious = buildPaseoThemeVarsFromColors({
      ...LIGHT_COLORS,
      accent: "red; } body { background: url(https://evil.example)",
    });
    expect(malicious.mode).toBe("light");
    expect(malicious.vars["--paseo-accent"]).toBe("#227A4B");
  });

  it("strips dangerous base/object/embed/applet/frame/frameset/portal and refresh/set-cookie meta tags", () => {
    const dirty = [
      '<html><head><base href="https://evil.example/">',
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
      '<meta http-equiv="Set-Cookie" content="a=1">',
      '<meta name="viewport" content="width=device-width"></head>',
      '<body><object data="x">bad</object><embed src="y"><portal src="z">p</portal><p>Safe</p></body></html>',
    ].join("");
    const cleaned = stripDangerousHtml(dirty);
    expect(cleaned).not.toMatch(/<base\b/i);
    expect(cleaned).not.toMatch(/http-equiv="refresh"/i);
    expect(cleaned).not.toMatch(/Set-Cookie/i);
    expect(cleaned).not.toMatch(/<object\b/i);
    expect(cleaned).not.toMatch(/<embed\b/i);
    expect(cleaned).not.toMatch(/<portal\b/i);
    expect(cleaned).toContain('<meta name="viewport"');
    expect(cleaned).toContain("<p>Safe</p>");
  });

  it("injects zero-network CSP, 13 theme variables, and #anchor guard into full docs and fragments", () => {
    const wrappedDoc = buildSandboxedHtmlFromColors(
      "<!doctype html><html><head><title>Proto</title></head><body><h1>Hi</h1></body></html>",
      LIGHT_COLORS,
    );
    expect(wrappedDoc).toContain(HTML_PREVIEW_CSP);
    expect(wrappedDoc).toContain("color-scheme: light;");
    expect(wrappedDoc).toContain("--paseo-surface-0: #FFFFFF;");
    expect(wrappedDoc).toContain('data-folio-preview-nav="1"');
    expect(wrappedDoc).toContain("<title>Proto</title>");

    const wrappedFragment = buildSandboxedHtmlFromColors("<div>Fragment</div>", DARK_COLORS);
    expect(wrappedFragment.startsWith("<!doctype html>")).toBe(true);
    expect(wrappedFragment).toContain("color-scheme: dark;");
    expect(wrappedFragment).toContain("<div>Fragment</div>");
  });

  it("skips HTML comments, script literals, and quoted attributes when locating <head>/<html> and strips spaced http-equiv ([B4])", () => {
    const commented = [
      "<!-- <head><title>fake</title></head> -->",
      '<html><head data-x=">"><meta http-equiv=" refresh " content="0;url=https://evil.example">',
      "<meta http-equiv=' set-cookie ' content='a=1'><title>Real</title></head>",
      "<body><p>OK</p></body></html>",
    ].join("");
    const wrappedCommented = buildSandboxedHtmlFromColors(commented, DARK_COLORS);
    // Comment stays intact and CSP is NOT injected inside the comment.
    expect(wrappedCommented).toContain("<!-- <head><title>fake</title></head> -->");
    const realHeadIdx = wrappedCommented.indexOf('<head data-x=">">');
    const cspIdx = wrappedCommented.indexOf(HTML_PREVIEW_CSP);
    expect(realHeadIdx).toBeGreaterThan(-1);
    expect(cspIdx).toBeGreaterThan(realHeadIdx);
    expect(wrappedCommented).not.toMatch(/refresh|set-cookie/i);

    const scriptFragment = '<script>const s = "<head><html>";</script><main>App</main>';
    const wrappedScript = buildSandboxedHtmlFromColors(scriptFragment, LIGHT_COLORS);
    expect(wrappedScript).toContain('const s = "<head><html>";');
    expect(wrappedScript.indexOf(HTML_PREVIEW_CSP)).toBeLessThan(
      wrappedScript.indexOf('<script>const s = "<head><html>";</script>'),
    );
  });
});
