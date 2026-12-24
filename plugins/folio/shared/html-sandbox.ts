export type PreviewThemeMode = "light" | "dark";

export type HtmlViewportPresetId = "fit" | "desktop" | "tablet" | "mobile";

export interface HtmlViewportPreset {
  id: HtmlViewportPresetId;
  label: string;
  shortLabel: string;
  widthPx: number | null;
}

export interface SandboxThemeColors {
  surface0: string;
  surface1: string;
  surface2: string;
  border: string;
  foreground: string;
  foregroundMuted: string;
  accent: string;
  accentForeground: string;
  statusSuccess: string;
  statusWarning: string;
  statusDanger: string;
}

export const HTML_VIEWPORT_PRESETS: readonly HtmlViewportPreset[] = [
  { id: "fit", label: "适应 Fit", shortLabel: "Fit", widthPx: null },
  { id: "desktop", label: "1280 桌面", shortLabel: "1280", widthPx: 1280 },
  { id: "tablet", label: "768 平板", shortLabel: "768", widthPx: 768 },
  { id: "mobile", label: "375 手机", shortLabel: "375", widthPx: 375 },
] as const;

export const HTML_PREVIEW_CSP =
  "default-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; connect-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:;";

const SAFE_COLOR_RE =
  /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla|oklch)\([0-9a-zA-Z.,%\s/+-]+\))$/;

const THEME_FALLBACKS: Record<PreviewThemeMode, Record<string, string>> = {
  light: {
    "--paseo-surface-0": "#FFFFFF",
    "--paseo-surface-1": "#F4F5F7",
    "--paseo-surface-2": "#E9ECF0",
    "--paseo-border": "#DCE0E6",
    "--paseo-foreground": "#161A20",
    "--paseo-foreground-muted": "#66707D",
    "--paseo-accent": "#227A4B",
    "--paseo-accent-foreground": "#FFFFFF",
    "--paseo-status-success": "#1E7E4A",
    "--paseo-success-foreground": "#FFFFFF",
    "--paseo-status-warning": "#9A5B13",
    "--paseo-warning-foreground": "#FFFFFF",
    "--paseo-status-danger": "#B42318",
  },
  dark: {
    "--paseo-surface-0": "#121518",
    "--paseo-surface-1": "#181C20",
    "--paseo-surface-2": "#22272D",
    "--paseo-border": "#2C3239",
    "--paseo-foreground": "#E9EDF2",
    "--paseo-foreground-muted": "#98A2AE",
    "--paseo-accent": "#2F9E66",
    "--paseo-accent-foreground": "#0B1610",
    "--paseo-status-success": "#3FB979",
    "--paseo-success-foreground": "#0B1610",
    "--paseo-status-warning": "#E5A54B",
    "--paseo-warning-foreground": "#1C1408",
    "--paseo-status-danger": "#F07167",
  },
};

const NAV_GUARD_SCRIPT = [
  'document.addEventListener("click",function(e){',
  "if(e.defaultPrevented)return;",
  'var t=e.target;if(!t||typeof t.closest!=="function")return;',
  'var a=t.closest("a[href]");if(!a)return;',
  'var raw=a.getAttribute("href");if(raw===null)return;',
  "var h=raw.trim();",
  'if(h.charAt(0)==="#"){',
  "e.preventDefault();",
  "var id=h.slice(1);",
  'if(!id){window.scrollTo({top:0,behavior:"smooth"});return;}',
  "try{id=decodeURIComponent(id);}catch(_){}",
  "var el=document.getElementById(id)||document.getElementsByName(id)[0];",
  'if(el&&typeof el.scrollIntoView==="function")el.scrollIntoView({behavior:"smooth"});',
  "return;}",
  "e.preventDefault();",
  "},false);",
].join("");

function parseColorLuminance(raw: string): number | null {
  const value = raw.trim().toLowerCase();
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(value);
  if (hexMatch && hexMatch[1]) {
    const hex = hexMatch[1];
    const r =
      hex.length === 3
        ? Number.parseInt(hex[0]! + hex[0]!, 16)
        : Number.parseInt(hex.slice(0, 2), 16);
    const g =
      hex.length === 3
        ? Number.parseInt(hex[1]! + hex[1]!, 16)
        : Number.parseInt(hex.slice(2, 4), 16);
    const b =
      hex.length === 3
        ? Number.parseInt(hex[2]! + hex[2]!, 16)
        : Number.parseInt(hex.slice(4, 6), 16);
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  }
  const rgbMatch =
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)/.exec(value);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    }
  }
  const hslMatch = /^hsla?\(\s*[\d.]+\s*[,\s]\s*[\d.]+%\s*[,\s]\s*([\d.]+)%/.exec(value);
  if (hslMatch) {
    const l = Number(hslMatch[1]);
    if (Number.isFinite(l)) return l / 100;
  }
  return null;
}

/** Detects whether the active Paseo theme is light or dark from `surface0` luminance. */
export function detectThemeModeFromColors(colors: Pick<SandboxThemeColors, "surface0">): PreviewThemeMode {
  const lum = parseColorLuminance(colors.surface0);
  if (lum === null) return "dark";
  return lum < 0.5 ? "dark" : "light";
}

function sanitizeColor(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const trimmed = value.trim();
  if (!trimmed || !SAFE_COLOR_RE.test(trimmed)) return fallback;
  return trimmed;
}

/** Maps Paseo theme colors onto the 13 `--paseo-*` CSS variables used by self-contained HTML prototypes. */
export function buildPaseoThemeVarsFromColors(colors: SandboxThemeColors): {
  mode: PreviewThemeMode;
  vars: Record<string, string>;
} {
  const mode = detectThemeModeFromColors(colors);
  const fb = THEME_FALLBACKS[mode];
  return {
    mode,
    vars: {
      "--paseo-surface-0": sanitizeColor(colors.surface0, fb["--paseo-surface-0"]!),
      "--paseo-surface-1": sanitizeColor(colors.surface1, fb["--paseo-surface-1"]!),
      "--paseo-surface-2": sanitizeColor(colors.surface2, fb["--paseo-surface-2"]!),
      "--paseo-border": sanitizeColor(colors.border, fb["--paseo-border"]!),
      "--paseo-foreground": sanitizeColor(colors.foreground, fb["--paseo-foreground"]!),
      "--paseo-foreground-muted": sanitizeColor(colors.foregroundMuted, fb["--paseo-foreground-muted"]!),
      "--paseo-accent": sanitizeColor(colors.accent, fb["--paseo-accent"]!),
      "--paseo-accent-foreground": sanitizeColor(colors.accentForeground, fb["--paseo-accent-foreground"]!),
      "--paseo-status-success": sanitizeColor(colors.statusSuccess, fb["--paseo-status-success"]!),
      "--paseo-success-foreground": fb["--paseo-success-foreground"]!,
      "--paseo-status-warning": sanitizeColor(colors.statusWarning, fb["--paseo-status-warning"]!),
      "--paseo-warning-foreground": fb["--paseo-warning-foreground"]!,
      "--paseo-status-danger": sanitizeColor(colors.statusDanger, fb["--paseo-status-danger"]!),
    },
  };
}

const PAIRED_DANGEROUS_TAG_RE = /<(object|applet|frameset|portal)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const VOID_OR_STRAY_DANGEROUS_TAG_RE = /<\/?(?:base|object|embed|applet|frame|frameset|portal)\b[^>]*>/gi;
const DANGEROUS_META_RE =
  /<meta\b[^>]*http-equiv\s*=\s*(?:"\s*(?:refresh|set-cookie)\s*"|'\s*(?:refresh|set-cookie)\s*'|(?:refresh|set-cookie))[^>]*>/gi;

/** Removes dangerous navigation/plugin tags and refresh/cookie meta tags without relying on DOM globals. */
export function stripDangerousHtml(rawHtml: string): string {
  return rawHtml
    .replace(PAIRED_DANGEROUS_TAG_RE, "")
    .replace(VOID_OR_STRAY_DANGEROUS_TAG_RE, "")
    .replace(DANGEROUS_META_RE, "");
}

function buildThemeStyleBlock(colors: SandboxThemeColors): string {
  const { mode, vars } = buildPaseoThemeVarsFromColors(colors);
  const declarations = Object.entries(vars)
    .map(([name, value]) => `  ${name}: ${value};`)
    .join("\n");
  return [
    `<style data-folio-preview-theme="1">`,
    `:root {`,
    `  color-scheme: ${mode};`,
    declarations,
    `}`,
    `:where(html, body) {`,
    `  background-color: var(--paseo-surface-0);`,
    `  color: var(--paseo-foreground);`,
    `}`,
    `</style>`,
  ].join("\n");
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45 || code === 58;
}

/**
 * Linear zero-DOM HTML scanner that skips HTML comments, raw `<script>`/`<style>` bodies,
 * and quoted attribute values, returning the end index (right after `>`) of the first real
 * opening tag matching `targetTag` (case-insensitive), or `-1` if absent.
 */
export function findRealTagOpenEnd(html: string, targetTag: string): number {
  const wanted = targetTag.toLowerCase();
  const len = html.length;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) return -1;

    // Skip HTML comments: <!-- ... -->
    if (html.startsWith("<!--", lt)) {
      const endComment = html.indexOf("-->", lt + 4);
      if (endComment === -1) return -1;
      i = endComment + 3;
      continue;
    }

    // Skip <!doctype ...>, <![CDATA[...]]>, <?xml ...?>
    const nextChar = html.charCodeAt(lt + 1);
    if (nextChar === 33 || nextChar === 63) {
      if (html.startsWith("<![CDATA[", lt)) {
        const endCdata = html.indexOf("]]>", lt + 9);
        if (endCdata === -1) return -1;
        i = endCdata + 3;
        continue;
      }
      const gt = html.indexOf(">", lt + 2);
      if (gt === -1) return -1;
      i = gt + 1;
      continue;
    }

    // Closing tag </...>
    if (nextChar === 47) {
      const gt = html.indexOf(">", lt + 2);
      if (gt === -1) return -1;
      i = gt + 1;
      continue;
    }

    if (!isAsciiLetter(nextChar)) {
      i = lt + 1;
      continue;
    }

    // Parse opening tag name
    let nameEnd = lt + 1;
    while (nameEnd < len && isTagNameChar(html.charCodeAt(nameEnd))) {
      nameEnd += 1;
    }
    const tagName = html.slice(lt + 1, nameEnd).toLowerCase();

    // Advance to the end of the opening tag while respecting quoted attribute values
    let cursor = nameEnd;
    let quote: number | null = null;
    while (cursor < len) {
      const ch = html.charCodeAt(cursor);
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === 34 || ch === 39) {
        quote = ch;
      } else if (ch === 62) {
        break;
      }
      cursor += 1;
    }
    if (cursor >= len) return -1;
    const tagEnd = cursor + 1;

    if (tagName === wanted) {
      return tagEnd;
    }

    // Skip raw text bodies of <script> and <style> so string literals inside them never match tags
    if (tagName === "script" || tagName === "style") {
      const closeRe = new RegExp(`</${tagName}\\s*>`, "gi");
      closeRe.lastIndex = tagEnd;
      const closeMatch = closeRe.exec(html);
      if (!closeMatch) return -1;
      i = closeMatch.index + closeMatch[0].length;
      continue;
    }

    i = tagEnd;
  }

  return -1;
}

/**
 * Produces a cross-platform sandboxed HTML document for Paseo's `<HtmlFrame>` with zero external
 * network permissions, 13 `--paseo-*` theme variables, dangerous-tag stripping, and `#anchor` nav guard.
 */
export function buildSandboxedHtmlFromColors(rawHtml: string, colors: SandboxThemeColors): string {
  const sanitized = stripDangerousHtml(rawHtml);
  const headInjection = [
    `<meta charset="utf-8">`,
    `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`,
    buildThemeStyleBlock(colors),
    `<script data-folio-preview-nav="1">${NAV_GUARD_SCRIPT}</script>`,
  ].join("\n");

  const headEnd = findRealTagOpenEnd(sanitized, "head");
  if (headEnd !== -1) {
    const merged = `${sanitized.slice(0, headEnd)}\n${headInjection}\n${sanitized.slice(headEnd)}`;
    return /^\s*<!doctype\s+html/i.test(merged) ? merged : `<!doctype html>\n${merged}`;
  }

  const htmlEnd = findRealTagOpenEnd(sanitized, "html");
  if (htmlEnd !== -1) {
    const merged = `${sanitized.slice(0, htmlEnd)}\n<head>\n${headInjection}\n</head>\n${sanitized.slice(htmlEnd)}`;
    return /^\s*<!doctype\s+html/i.test(merged) ? merged : `<!doctype html>\n${merged}`;
  }

  return [
    "<!doctype html>",
    "<html>",
    "<head>",
    headInjection,
    "</head>",
    "<body>",
    sanitized,
    "</body>",
    "</html>",
  ].join("\n");
}
