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

export const DEFAULT_HTML_VIEWPORT_PRESET_ID: HtmlViewportPresetId = "fit";

export function findHtmlViewportPreset(id: HtmlViewportPresetId): HtmlViewportPreset {
  return HTML_VIEWPORT_PRESETS.find((preset) => preset.id === id) ?? HTML_VIEWPORT_PRESETS[0]!;
}

export function htmlViewportPresetWidth(id: HtmlViewportPresetId): number | null {
  return findHtmlViewportPreset(id).widthPx;
}

/**
 * Controlled CSP for remote Folio attachment static preview copies. Emitted at the very first
 * byte of the `<HtmlFrame html>` input so the host parser (still in `<head>`) applies it before
 * any author node. Matches `server/static-preview.ts` `STATIC_PREVIEW_CSP`.
 */
export const STATIC_PREVIEW_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; media-src 'none'; connect-src 'none'; frame-src 'none'; child-src 'none'; worker-src 'none'; manifest-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

export const STATIC_PREVIEW_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${STATIC_PREVIEW_CSP}">`;

/** GPUI exposes a truthy placeholder HtmlFrame that never fires onLoad; probe with an honest timeout. */
export const HTML_FRAME_READY_TIMEOUT_MS = 3000;

/** Local Canvas disclosures: separate, always-visible notes; never rendered as remote disclaimers. */
export const LOCAL_PREVIEW_DISCLOSURES = [
  {
    id: "self-navigation",
    label: "自导航限制",
    text: "本机作者脚本触发的子帧自导航在 Paseo Web/Electron 仅于加载后熔断，不是发请求前拦截。",
  },
  {
    id: "webrtc",
    label: "WebRTC/ICE 限制",
    text: "公开 HtmlFrame 未提供可配置的网络级隔离，非导航 WebRTC/ICE 连接未被封禁；本机预览不承诺作者脚本整体零外联。",
  },
] as const;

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

/** Shared 13-variable `--paseo-*` theme style block for remote and local preview documents. */
export function buildPaseoThemeStyleFromColors(colors: SandboxThemeColors): string {
  return buildThemeStyleBlock(colors);
}

/**
 * Composes the actual `<HtmlFrame html>` input for a remote Folio attachment static preview.
 * Byte 0 is always the controlled `script-src 'none'` CSP meta so it lands in the host `<head>`
 * before any author node; the 13 theme variables follow, then the server-rebuilt static copy.
 * Never accepts or falls back to raw author HTML.
 */
export function buildRemotePreviewHtmlFromColors(
  controlledPreviewHtml: string,
  colors: SandboxThemeColors,
): string {
  if (typeof controlledPreviewHtml !== "string") return "";
  const preview = controlledPreviewHtml.startsWith("\uFEFF")
    ? controlledPreviewHtml.slice(1)
    : controlledPreviewHtml;
  if (preview.trim().length === 0) return "";
  return `${STATIC_PREVIEW_CSP_META}${buildThemeStyleBlock(colors)}${preview}`;
}
