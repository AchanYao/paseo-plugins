import type { SandboxBadgeItem, SandboxThemeTokens } from "./bridge.js";
import type { CanvasMode } from "./contract.js";

export interface SandboxDocumentInput {
  frameId: string;
  html: string;
  mode: CanvasMode;
  theme: SandboxThemeTokens;
  annotations: readonly SandboxBadgeItem[];
  selectedAnnotationId?: string | null;
  viewportWidth?: number | null;
}

const SAFE_CSS_COLOR_RE = /^[#a-zA-Z0-9(),.%\s/+_-]{1,80}$/;

/**
 * Sanitizes theme color strings before interpolating into CSS custom properties.
 * Rejects `;`, `{`, `}`, `<`, `>`, and `\` to prevent CSS/HTML injection.
 */
export function sanitizeCssColor(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[;{}<>\\]/.test(trimmed) || !SAFE_CSS_COLOR_RE.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

/**
 * Linear-time host-side pre-pass. Does NOT use backtracking regexes and does NOT require DOMParser
 * (which does not exist in React Native). Full DOM tree sanitization of dangerous tags, `on*`
 * handlers, and `javascript:` URLs happens inside the iframe via `DOMParser` in `mountAgentHtml`.
 */
export function sanitizeAgentHtml(rawHtml: string): string {
  if (!rawHtml) return "";
  return rawHtml.replace(/\0/g, "");
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function parseHexLuminance(color: string): number | null {
  const trimmed = color.trim();
  const hex = trimmed.startsWith("#") ? trimmed.slice(1) : "";
  if (hex.length !== 3 && hex.length !== 6) return null;
  const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
  const r = Number.parseInt(full.slice(0, 2), 16);
  const g = Number.parseInt(full.slice(2, 4), 16);
  const b = Number.parseInt(full.slice(4, 6), 16);
  if ([r, g, b].some((n) => Number.isNaN(n))) return null;
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/**
 * Picks whichever theme candidate (`surface0` or `foreground`) yields higher WCAG contrast
 * against `bgColor`, without introducing any hardcoded hex colors outside `theme.colors`.
 */
export function pickThemeContrastForeground(
  bgColor: string,
  candidates: readonly [string, string],
): string {
  const bgLum = parseHexLuminance(bgColor);
  const lumA = parseHexLuminance(candidates[0]);
  const lumB = parseHexLuminance(candidates[1]);
  if (bgLum === null || lumA === null || lumB === null) {
    return candidates[0];
  }
  const ratio = (l1: number, l2: number) => (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  return ratio(bgLum, lumA) >= ratio(bgLum, lumB) ? candidates[0] : candidates[1];
}

function sanitizeThemeTokens(theme: SandboxThemeTokens): SandboxThemeTokens {
  return {
    surface0: sanitizeCssColor(theme.surface0, "Canvas"),
    surface1: sanitizeCssColor(theme.surface1, "Canvas"),
    surface2: sanitizeCssColor(theme.surface2, "Canvas"),
    border: sanitizeCssColor(theme.border, "GrayText"),
    foreground: sanitizeCssColor(theme.foreground, "CanvasText"),
    foregroundMuted: sanitizeCssColor(theme.foregroundMuted, "GrayText"),
    accent: sanitizeCssColor(theme.accent, "Highlight"),
    accentForeground: sanitizeCssColor(theme.accentForeground, "HighlightText"),
    statusSuccess: sanitizeCssColor(theme.statusSuccess, "Highlight"),
    statusWarning: sanitizeCssColor(theme.statusWarning, "Mark"),
    statusDanger: sanitizeCssColor(theme.statusDanger, "Mark"),
  };
}

function themeCssVars(theme: SandboxThemeTokens): string {
  const safe = sanitizeThemeTokens(theme);
  const warningFg = pickThemeContrastForeground(safe.statusWarning, [
    safe.surface0,
    safe.foreground,
  ]);
  const successFg = pickThemeContrastForeground(safe.statusSuccess, [
    safe.accentForeground,
    safe.surface0,
  ]);
  return [
    `--paseo-surface-0:${safe.surface0}`,
    `--paseo-surface-1:${safe.surface1}`,
    `--paseo-surface-2:${safe.surface2}`,
    `--paseo-border:${safe.border}`,
    `--paseo-foreground:${safe.foreground}`,
    `--paseo-foreground-muted:${safe.foregroundMuted}`,
    `--paseo-accent:${safe.accent}`,
    `--paseo-accent-foreground:${safe.accentForeground}`,
    `--paseo-status-success:${safe.statusSuccess}`,
    `--paseo-success-foreground:${successFg}`,
    `--paseo-status-warning:${safe.statusWarning}`,
    `--paseo-warning-foreground:${warningFg}`,
    `--paseo-status-danger:${safe.statusDanger}`,
  ].join(";");
}

/**
 * Builds the self-contained HTML shell loaded inside Paseo's sandboxed `HtmlFrame`.
 * Security boundary: Paseo's `HtmlFrame` iframe sandbox + CSP isolates untrusted agent HTML
 * from the Paseo host app. Inside the frame, Shadow DOM provides CSS/style isolation between
 * the agent's markup and the annotation overlay UI.
 */
export function buildSandboxDocument(input: SandboxDocumentInput): string {
  const safeTheme = sanitizeThemeTokens(input.theme);
  const initialState = {
    frameId: input.frameId,
    html: sanitizeAgentHtml(input.html),
    mode: input.mode,
    theme: safeTheme,
    annotations: input.annotations,
    selectedAnnotationId: input.selectedAnnotationId ?? null,
    draftRect: null,
    viewportWidth: input.viewportWidth ?? null,
  };

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  :root {
    ${themeCssVars(safeTheme)};
    color-scheme: light dark;
  }
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--paseo-surface-0);
    color: var(--paseo-foreground);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    overflow-x: hidden;
  }
  #paseo-canvas-outer {
    width: 100%;
    min-height: 120px;
    padding: 12px;
    display: flex;
    justify-content: center;
    background: var(--paseo-surface-0);
  }
  #paseo-canvas-viewport {
    position: relative;
    contain: layout paint;
    isolation: isolate;
    width: 100%;
    min-width: 0;
    min-height: 96px;
    border-radius: 10px;
    background: var(--paseo-surface-1);
    border: 1px solid var(--paseo-border);
    overflow: hidden;
    transition: max-width 180ms ease;
  }
  #paseo-canvas-shadow-host {
    display: block !important;
    position: relative !important;
    z-index: 1 !important;
    isolation: isolate !important;
    width: 100%;
    min-width: 0;
    min-height: 96px;
  }
  #paseo-canvas-box-layer {
    position: absolute;
    inset: 0;
    z-index: 15;
    display: none;
    cursor: crosshair;
    touch-action: none;
  }
  #paseo-canvas-overlay {
    position: absolute;
    inset: 0;
    pointer-events: none;
    z-index: 20;
    overflow: hidden;
  }
  .pc-hover-box, .pc-draft-box, .pc-marquee-box {
    position: absolute;
    display: none;
    border-radius: 6px;
    pointer-events: none;
  }
  .pc-hover-box {
    border: 1.5px dashed var(--paseo-accent);
    background: color-mix(in srgb, var(--paseo-accent) 10%, transparent);
  }
  .pc-hover-box[data-kind="dom"] {
    border-color: var(--paseo-status-warning);
    background: color-mix(in srgb, var(--paseo-status-warning) 10%, transparent);
  }
  .pc-draft-box {
    border: 2px dashed var(--paseo-status-warning);
    background: color-mix(in srgb, var(--paseo-status-warning) 10%, transparent);
    box-shadow: 0 0 0 2px var(--paseo-surface-0);
  }
  .pc-marquee-box {
    border: 1.5px dashed var(--paseo-status-warning);
    background: color-mix(in srgb, var(--paseo-status-warning) 14%, transparent);
  }
  .pc-pill {
    position: absolute;
    left: 0;
    top: -22px;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 11px;
    line-height: 16px;
    font-weight: 600;
    white-space: nowrap;
    max-width: 240px;
    overflow: hidden;
    text-overflow: ellipsis;
    background: var(--paseo-accent);
    color: var(--paseo-accent-foreground);
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.25);
  }
  .pc-hover-box[data-kind="dom"] .pc-pill,
  .pc-marquee-box .pc-pill {
    background: var(--paseo-status-warning);
    color: var(--paseo-warning-foreground);
  }
  .pc-badge {
    position: absolute;
    pointer-events: auto;
    min-width: 22px;
    height: 22px;
    padding: 0 6px;
    border-radius: 999px;
    border: 2px solid var(--paseo-surface-0);
    background: var(--paseo-status-warning);
    color: var(--paseo-warning-foreground);
    font-size: 11px;
    font-weight: 700;
    line-height: 18px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    box-shadow: 0 2px 6px rgba(0, 0, 0, 0.3);
    transform: translate(-50%, -50%);
    transition: transform 120ms ease, box-shadow 120ms ease;
    z-index: 30;
  }
  .pc-badge:hover {
    transform: translate(-50%, -50%) scale(1.12);
  }
  .pc-badge[data-status="resolved"] {
    background: var(--paseo-status-success);
    color: var(--paseo-success-foreground);
    opacity: 0.9;
  }
  .pc-badge[data-selected="true"] {
    box-shadow: 0 0 0 3px var(--paseo-accent), 0 2px 8px rgba(0, 0, 0, 0.35);
    transform: translate(-50%, -50%) scale(1.14);
  }
  .pc-badge-frame {
    position: absolute;
    border: 1.5px dashed color-mix(in srgb, var(--paseo-status-warning) 80%, transparent);
    border-radius: 6px;
    pointer-events: none;
    z-index: 22;
  }
  .pc-badge-frame[data-status="resolved"] {
    border-color: color-mix(in srgb, var(--paseo-status-success) 60%, transparent);
  }
  .pc-badge-frame[data-selected="true"] {
    border-width: 2px;
    border-color: var(--paseo-status-warning);
    box-shadow: 0 0 0 2px var(--paseo-surface-0);
  }
  .pc-badge-frame[data-status="resolved"][data-selected="true"] {
    border-color: var(--paseo-status-success);
  }
  body[data-mode="annotate"] #paseo-canvas-shadow-host {
    cursor: crosshair;
  }
  .pc-media-pin-float {
    position: absolute;
    top: 8px;
    right: 8px;
    z-index: 32;
    pointer-events: auto;
    display: none;
    align-items: center;
    gap: 5px;
    padding: 5px 10px;
    border-radius: 999px;
    border: 1px solid var(--paseo-border);
    background: var(--paseo-accent);
    color: var(--paseo-accent-foreground);
    font-size: 11px;
    font-weight: 600;
    line-height: 16px;
    cursor: pointer;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
  }
  .pc-media-pin-float:hover {
    filter: brightness(1.06);
  }
  .pc-asset-error {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    padding: 12px;
    border-radius: 6px;
    border: 1px solid var(--paseo-status-danger);
    background: var(--paseo-surface-2);
    color: var(--paseo-status-danger);
    font-size: 12px;
  }
  .pc-asset-error-btn {
    border: 1px solid var(--paseo-accent);
    background: var(--paseo-surface-1);
    color: var(--paseo-accent);
    border-radius: 6px;
    padding: 4px 10px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
</style>
</head>
<body data-mode="${input.mode}">
  <div id="paseo-canvas-outer">
    <div id="paseo-canvas-viewport">
      <div id="paseo-canvas-shadow-host"></div>
      <div id="paseo-canvas-box-layer"></div>
      <div id="paseo-canvas-overlay">
        <div id="pc-hover" class="pc-hover-box"><span id="pc-hover-pill" class="pc-pill"></span></div>
        <div id="pc-draft" class="pc-draft-box"></div>
        <div id="pc-marquee" class="pc-marquee-box"><span id="pc-marquee-pill" class="pc-pill"></span></div>
        <button id="pc-media-pin" type="button" class="pc-media-pin-float">📌 打点当前时间码</button>
        <div id="pc-badges"></div>
      </div>
    </div>
  </div>
<script>
(function () {
  var hostParent = window.parent;
  var hostPostMessage = (hostParent && typeof hostParent.postMessage === "function")
    ? hostParent.postMessage.bind(hostParent)
    : null;
  var state = ${escapeScriptJson(initialState)};
  var viewport = document.getElementById("paseo-canvas-viewport");
  var shadowHost = document.getElementById("paseo-canvas-shadow-host");
  var hoverEl = document.getElementById("pc-hover");
  var hoverPill = document.getElementById("pc-hover-pill");
  var draftEl = document.getElementById("pc-draft");
  var marqueeEl = document.getElementById("pc-marquee");
  var marqueePill = document.getElementById("pc-marquee-pill");
  var badgesRoot = document.getElementById("pc-badges");
  var boxLayer = document.getElementById("paseo-canvas-box-layer");
  var mediaPinFloat = document.getElementById("pc-media-pin");
  var activeMediaEl = null;

  function postToHost(payload) {
    try {
      if (hostPostMessage) {
        hostPostMessage(Object.assign(payload, { frameId: state.frameId }), "*");
      }
    } catch (err) {}
  }

  function safeCssColor(value, fallback) {
    if (typeof value !== "string") return fallback;
    var trimmed = value.trim();
    if (!trimmed || /[;{}<>\\\\]/.test(trimmed) || !/^[#a-zA-Z0-9(),.%\\s/+_-]{1,80}$/.test(trimmed)) {
      return fallback;
    }
    return trimmed;
  }

  function hexLuminance(color) {
    if (typeof color !== "string") return null;
    var trimmed = color.trim();
    var hex = trimmed.charAt(0) === "#" ? trimmed.slice(1) : "";
    if (hex.length !== 3 && hex.length !== 6) return null;
    var full = hex.length === 3 ? hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2] : hex;
    var r = parseInt(full.slice(0, 2), 16);
    var g = parseInt(full.slice(2, 4), 16);
    var b = parseInt(full.slice(4, 6), 16);
    if (isNaN(r) || isNaN(g) || isNaN(b)) return null;
    function lin(c) {
      var s = c / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    }
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  }

  function pickContrastFg(bg, c1, c2) {
    var bl = hexLuminance(bg);
    var l1 = hexLuminance(c1);
    var l2 = hexLuminance(c2);
    if (bl === null || l1 === null || l2 === null) return c1;
    var r1 = (Math.max(bl, l1) + 0.05) / (Math.min(bl, l1) + 0.05);
    var r2 = (Math.max(bl, l2) + 0.05) / (Math.min(bl, l2) + 0.05);
    return r1 >= r2 ? c1 : c2;
  }

  function cleanTheme(raw) {
    var t = raw || {};
    return {
      surface0: safeCssColor(t.surface0, "Canvas"),
      surface1: safeCssColor(t.surface1, "Canvas"),
      surface2: safeCssColor(t.surface2, "Canvas"),
      border: safeCssColor(t.border, "GrayText"),
      foreground: safeCssColor(t.foreground, "CanvasText"),
      foregroundMuted: safeCssColor(t.foregroundMuted, "GrayText"),
      accent: safeCssColor(t.accent, "Highlight"),
      accentForeground: safeCssColor(t.accentForeground, "HighlightText"),
      statusSuccess: safeCssColor(t.statusSuccess, "Highlight"),
      statusWarning: safeCssColor(t.statusWarning, "Mark"),
      statusDanger: safeCssColor(t.statusDanger, "Mark")
    };
  }

  function applyTheme(rawTheme) {
    if (!rawTheme) return;
    var theme = cleanTheme(rawTheme);
    var warningFg = pickContrastFg(theme.statusWarning, theme.surface0, theme.foreground);
    var successFg = pickContrastFg(theme.statusSuccess, theme.accentForeground, theme.surface0);
    var rootStyle = document.documentElement.style;
    var map = {
      "--paseo-surface-0": theme.surface0,
      "--paseo-surface-1": theme.surface1,
      "--paseo-surface-2": theme.surface2,
      "--paseo-border": theme.border,
      "--paseo-foreground": theme.foreground,
      "--paseo-foreground-muted": theme.foregroundMuted,
      "--paseo-accent": theme.accent,
      "--paseo-accent-foreground": theme.accentForeground,
      "--paseo-status-success": theme.statusSuccess,
      "--paseo-success-foreground": successFg,
      "--paseo-status-warning": theme.statusWarning,
      "--paseo-warning-foreground": warningFg,
      "--paseo-status-danger": theme.statusDanger
    };
    Object.keys(map).forEach(function (key) {
      rootStyle.setProperty(key, map[key]);
    });
    if (shadowStyleEl) {
      shadowStyleEl.textContent = buildShadowBaseCss(theme, warningFg, successFg);
    }
  }

  function buildShadowBaseCss(theme, warningFg, successFg) {
    return [
      ":host {",
      "  display: block !important;",
      "  position: relative !important;",
      "  z-index: 1 !important;",
      "  box-sizing: border-box;",
      "  --paseo-surface-0: " + theme.surface0 + ";",
      "  --paseo-surface-1: " + theme.surface1 + ";",
      "  --paseo-surface-2: " + theme.surface2 + ";",
      "  --paseo-border: " + theme.border + ";",
      "  --paseo-foreground: " + theme.foreground + ";",
      "  --paseo-foreground-muted: " + theme.foregroundMuted + ";",
      "  --paseo-accent: " + theme.accent + ";",
      "  --paseo-accent-foreground: " + theme.accentForeground + ";",
      "  --paseo-status-success: " + theme.statusSuccess + ";",
      "  --paseo-success-foreground: " + (successFg || theme.accentForeground) + ";",
      "  --paseo-status-warning: " + theme.statusWarning + ";",
      "  --paseo-warning-foreground: " + (warningFg || theme.surface0) + ";",
      "  --paseo-status-danger: " + theme.statusDanger + ";",
      "  color: " + theme.foreground + ";",
      "  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'PingFang SC', 'Microsoft YaHei', sans-serif;",
      "}",
      "#paseo-canvas-content { position: relative; contain: layout style; width: 100%; box-sizing: border-box; }"
    ].join("\\n");
  }

  var shadowRoot = shadowHost.attachShadow({ mode: "open" });
  var shadowStyleEl = document.createElement("style");
  var initTheme = cleanTheme(state.theme);
  shadowStyleEl.textContent = buildShadowBaseCss(
    initTheme,
    pickContrastFg(initTheme.statusWarning, initTheme.surface0, initTheme.foreground),
    pickContrastFg(initTheme.statusSuccess, initTheme.accentForeground, initTheme.surface0)
  );
  shadowRoot.appendChild(shadowStyleEl);

  var stageContainer = document.createElement("div");
  stageContainer.id = "paseo-canvas-content";
  shadowRoot.appendChild(stageContainer);

  var FORBIDDEN_TAGS = {
    iframe: 1,
    frame: 1,
    frameset: 1,
    base: 1,
    meta: 1,
    object: 1,
    embed: 1,
    applet: 1,
    form: 1,
    link: 1,
    portal: 1
  };
  var URL_ATTRS = {
    href: 1,
    src: 1,
    "xlink:href": 1,
    action: 1,
    formaction: 1,
    poster: 1,
    data: 1
  };

  function isUnsafeUrl(raw) {
    if (typeof raw !== "string") return false;
    var normalized = raw.replace(/[\\u0000-\\u0020]+/g, "").toLowerCase();
    return (
      normalized.indexOf("javascript:") === 0 ||
      normalized.indexOf("vbscript:") === 0 ||
      normalized.indexOf("data:text/html") === 0
    );
  }

  function sanitizeSubtree(rootNode) {
    if (!rootNode) return;
    var stack = [rootNode];
    while (stack.length > 0) {
      var cur = stack.pop();
      if (!cur || !cur.children) continue;
      var children = Array.prototype.slice.call(cur.children);
      for (var i = 0; i < children.length; i += 1) {
        var child = children[i];
        var tag = (child.localName || child.tagName || "").toLowerCase();
        if (FORBIDDEN_TAGS[tag]) {
          if (child.parentNode) child.parentNode.removeChild(child);
          continue;
        }
        if (child.attributes) {
          var attrs = Array.prototype.slice.call(child.attributes);
          for (var a = 0; a < attrs.length; a += 1) {
            var attrName = (attrs[a].name || "").toLowerCase();
            if (attrName.indexOf("on") === 0 || attrName === "srcdoc") {
              child.removeAttribute(attrs[a].name);
            } else if (URL_ATTRS[attrName] && isUnsafeUrl(attrs[a].value)) {
              child.removeAttribute(attrs[a].name);
            }
          }
        }
        stack.push(child);
      }
    }
  }

  function isClassicJsScript(node) {
    if (node.getAttribute("src")) return false;
    var rawType = (node.getAttribute("type") || "").trim().toLowerCase();
    return (
      rawType === "" ||
      rawType === "text/javascript" ||
      rawType === "application/javascript" ||
      rawType === "text/ecmascript" ||
      rawType === "application/ecmascript"
    );
  }

  function reportScriptError(err) {
    var msg = err && err.message ? String(err.message) : String(err);
    postToHost({
      type: "canvas:error",
      message: msg.slice(0, 1000)
    });
  }

  function randomSlotKey() {
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      var bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      var hex = "";
      for (var i = 0; i < bytes.length; i += 1) {
        hex += bytes[i].toString(16).padStart(2, "0");
      }
      return "__pc_" + hex;
    }
    return "__pc_" + Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  // Note: Do NOT forward any host script nonce to untrusted agent scripts.
  // Security boundary is Paseo HtmlFrame's iframe sandbox + CSP; Shadow DOM provides style isolation.
  function runScopedScript(code, scopedDoc) {
    if (!code || !code.trim()) return;
    var slot = randomSlotKey();
    var bridge = Object.freeze({
      doc: scopedDoc,
      root: stageContainer,
      shadowRoot: shadowRoot,
      reportError: reportScriptError
    });
    Object.defineProperty(window, slot, {
      configurable: true,
      enumerable: false,
      writable: false,
      value: bridge
    });
    var scriptEl = document.createElement("script");
    scriptEl.textContent =
      "(function(){var __b=window[" + JSON.stringify(slot) + "];if(!__b)return;try{(function(document,root,shadowRoot){\\n" +
      code +
      "\\n})(__b.doc,__b.root,__b.shadowRoot);}catch(err){__b.reportError(err);}})();";
    try {
      document.body.appendChild(scriptEl);
    } catch (err) {
      reportScriptError(err);
    } finally {
      if (scriptEl.parentNode) scriptEl.parentNode.removeChild(scriptEl);
      try { delete window[slot]; } catch (e) {}
    }
  }

  function mountAgentHtml(rawHtml) {
    var parser = new DOMParser();
    var parsed = parser.parseFromString(rawHtml || "", "text/html");
    var scripts = [];

    if (parsed.head) {
      sanitizeSubtree(parsed.head);
      Array.prototype.slice.call(parsed.head.children).forEach(function (node) {
        var tag = (node.localName || node.tagName || "").toLowerCase();
        if (tag === "style") {
          var st = document.createElement("style");
          st.textContent = node.textContent || "";
          shadowRoot.appendChild(st);
        } else if (tag === "script" && isClassicJsScript(node)) {
          scripts.push(node.textContent || "");
        }
      });
    }

    if (parsed.body) {
      sanitizeSubtree(parsed.body);
      Array.prototype.slice.call(parsed.body.querySelectorAll("script")).forEach(function (scriptNode) {
        if (scriptNode.getAttribute("src")) {
          if (scriptNode.parentNode) scriptNode.parentNode.removeChild(scriptNode);
          return;
        }
        if (!isClassicJsScript(scriptNode)) return;
        scripts.push(scriptNode.textContent || "");
        if (scriptNode.parentNode) {
          scriptNode.parentNode.removeChild(scriptNode);
        }
      });
      stageContainer.innerHTML = parsed.body.innerHTML;
    } else {
      stageContainer.textContent = "";
    }

    var scopedDoc = new Proxy(document, {
      get: function (target, prop) {
        if (prop === "getElementById") {
          return function (id) {
            return shadowRoot.getElementById(id);
          };
        }
        if (prop === "querySelector") {
          return function (sel) {
            return stageContainer.querySelector(sel);
          };
        }
        if (prop === "querySelectorAll") {
          return function (sel) {
            return stageContainer.querySelectorAll(sel);
          };
        }
        if (prop === "getElementsByClassName") {
          return function (cls) {
            return stageContainer.getElementsByClassName(cls);
          };
        }
        if (prop === "getElementsByTagName") {
          return function (tag) {
            return stageContainer.getElementsByTagName(tag);
          };
        }
        if (prop === "body") return stageContainer;
        if (prop === "head") return shadowRoot;
        if (prop === "documentElement") return stageContainer;
        if (prop === "addEventListener") {
          return function (type, listener, options) {
            if (type === "DOMContentLoaded" && typeof listener === "function") {
              Promise.resolve().then(function () {
                try { listener(new Event("DOMContentLoaded")); } catch (err) { reportScriptError(err); }
              });
              return;
            }
            return stageContainer.addEventListener(type, listener, options);
          };
        }
        var value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      }
    });

    scripts.forEach(function (code) {
      runScopedScript(code, scopedDoc);
    });
  }

  function safeTrim(text, maxLen) {
    if (!text) return "";
    var normalized = String(text).replace(/\\s+/g, " ").trim();
    return normalized.length > maxLen ? normalized.slice(0, maxLen) : normalized;
  }

  function escapeIdent(value) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(value);
    }
    var str = String(value);
    var out = "";
    for (var i = 0; i < str.length; i += 1) {
      var code = str.charCodeAt(i);
      var ch = str.charAt(i);
      if (i === 0 && code >= 48 && code <= 57) {
        out += "\\\\3" + ch + " ";
      } else if ((code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || ch === "_" || ch === "-") {
        out += ch;
      } else {
        out += "\\\\" + ch;
      }
    }
    return out;
  }

  function parseSemanticMeta(raw) {
    if (!raw || !raw.trim()) return undefined;
    try {
      var parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
      var out = {};
      var count = 0;
      Object.keys(parsed).forEach(function (k) {
        if (count >= 24) return;
        var v = parsed[k];
        if (typeof v === "string") {
          out[k.slice(0, 64)] = v.slice(0, 240);
          count += 1;
        } else if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v))) {
          out[k.slice(0, 64)] = v;
          count += 1;
        }
      });
      return count > 0 ? out : undefined;
    } catch (e) {
      return undefined;
    }
  }

  function hasSemanticAttrs(el) {
    return (
      el.hasAttribute("data-canvas-id") ||
      el.hasAttribute("data-canvas-label") ||
      el.hasAttribute("data-canvas-role") ||
      el.hasAttribute("data-canvas-meta")
    );
  }

  function findSemanticAncestor(el) {
    var cur = el;
    while (cur && cur !== stageContainer && cur !== shadowRoot) {
      if (cur.nodeType === 1 && hasSemanticAttrs(cur)) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function buildCssSelector(el) {
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur !== stageContainer && cur !== shadowRoot && cur.nodeType === 1 && depth < 5) {
      var tag = (cur.tagName || "div").toLowerCase();
      if (cur.id) {
        parts.unshift(tag + "#" + escapeIdent(cur.id));
        break;
      }
      var part = tag;
      var cls = typeof cur.className === "string"
        ? cur.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2)
        : [];
      if (cls.length > 0) {
        part += "." + cls.map(escapeIdent).join(".");
      }
      if (cur.parentElement) {
        var siblings = Array.prototype.filter.call(cur.parentElement.children, function (c) {
          return c.tagName === cur.tagName;
        });
        if (siblings.length > 1) {
          var idx = siblings.indexOf(cur) + 1;
          part += ":nth-of-type(" + idx + ")";
        }
      }
      parts.unshift(part);
      cur = cur.parentElement;
      depth += 1;
    }
    return parts.join(" > ").slice(0, 400) || "div";
  }

  function relativeRect(el) {
    var vpRect = viewport.getBoundingClientRect();
    var rect = el.getBoundingClientRect();
    var rawLeft = rect.left - vpRect.left;
    var rawTop = rect.top - vpRect.top;
    var clampedLeft = Math.max(0, rawLeft);
    var clampedTop = Math.max(0, rawTop);
    var clippedWidth = Math.max(0, rect.width - (clampedLeft - rawLeft));
    var clippedHeight = Math.max(0, rect.height - (clampedTop - rawTop));
    return {
      x: Math.round(clampedLeft),
      y: Math.round(clampedTop),
      width: Math.round(clippedWidth),
      height: Math.round(clippedHeight)
    };
  }

  function buildTargetFromElement(hitEl) {
    if (!hitEl || hitEl === stageContainer || hitEl.nodeType !== 1) return null;
    var semEl = findSemanticAncestor(hitEl);
    var targetEl = semEl || hitEl;
    var rect = relativeRect(targetEl);
    var selector = buildCssSelector(targetEl);
    var tagName = (targetEl.tagName || "div").toLowerCase();
    var textExcerpt = safeTrim(targetEl.textContent || "", 160);

    if (semEl) {
      var semanticId = safeTrim(semEl.getAttribute("data-canvas-id") || "", 160) || undefined;
      var semanticLabel = safeTrim(semEl.getAttribute("data-canvas-label") || "", 160);
      var semanticRole = safeTrim(semEl.getAttribute("data-canvas-role") || "", 120) || undefined;
      var semanticMeta = parseSemanticMeta(semEl.getAttribute("data-canvas-meta") || "");
      var label = semanticLabel || semanticId || textExcerpt || selector;
      return {
        kind: "semantic",
        label: safeTrim(label, 200) || "语义组件",
        semanticId: semanticId,
        semanticRole: semanticRole,
        semanticMeta: semanticMeta,
        selector: selector,
        tagName: tagName,
        textExcerpt: textExcerpt || undefined,
        rect: rect
      };
    }

    var fallbackLabel = textExcerpt ? (tagName + " · " + safeTrim(textExcerpt, 36)) : selector;
    return {
      kind: "dom",
      label: safeTrim(fallbackLabel, 200) || selector,
      selector: selector,
      tagName: tagName,
      textExcerpt: textExcerpt || undefined,
      rect: rect
    };
  }

  function resolveHitElement(event) {
    if (typeof event.clientX === "number" && typeof event.clientY === "number" && (event.clientX !== 0 || event.clientY !== 0)) {
      if (typeof shadowRoot.elementsFromPoint === "function") {
        var list = shadowRoot.elementsFromPoint(event.clientX, event.clientY);
        for (var i = 0; i < list.length; i += 1) {
          var cand = list[i];
          if (cand && cand !== stageContainer && stageContainer.contains(cand)) return cand;
        }
      } else if (typeof shadowRoot.elementFromPoint === "function") {
        var one = shadowRoot.elementFromPoint(event.clientX, event.clientY);
        if (one && one !== stageContainer && stageContainer.contains(one)) return one;
      }
    }
    if (typeof event.composedPath === "function") {
      var path = event.composedPath();
      for (var j = 0; j < path.length; j += 1) {
        var node = path[j];
        if (node && node.nodeType === 1 && node !== stageContainer && stageContainer.contains(node)) {
          return node;
        }
      }
    }
    var t = event.target;
    if (t && t.nodeType === 1 && t !== stageContainer && stageContainer.contains(t)) return t;
    return null;
  }

  function setBoxPosition(el, rect) {
    el.style.left = rect.x + "px";
    el.style.top = rect.y + "px";
    el.style.width = Math.max(4, rect.width) + "px";
    el.style.height = Math.max(4, rect.height) + "px";
  }

  function positionPill(pillEl, rect) {
    var vpWidth = Math.max(120, viewport.clientWidth || viewport.getBoundingClientRect().width || 360);
    var insideTop = rect.y < 26;
    pillEl.style.top = insideTop ? "4px" : "-22px";
    if (rect.x + 200 > vpWidth) {
      pillEl.style.left = "auto";
      pillEl.style.right = insideTop ? "4px" : "0";
    } else {
      pillEl.style.right = "auto";
      pillEl.style.left = insideTop ? "4px" : "0";
    }
  }

  function hideHover() {
    hoverEl.style.display = "none";
  }

  function showDraft(rect) {
    if (!rect) {
      draftEl.style.display = "none";
      return;
    }
    setBoxPosition(draftEl, rect);
    draftEl.style.display = "block";
  }

  function formatMediaTimecode(seconds) {
    var safe = (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) ? seconds : 0;
    var tenthsTotal = Math.round(safe * 10);
    var tenths = tenthsTotal % 10;
    var wholeSeconds = Math.floor(tenthsTotal / 10);
    var secs = wholeSeconds % 60;
    var totalMinutes = Math.floor(wholeSeconds / 60);
    var mins = totalMinutes % 60;
    var hours = Math.floor(totalMinutes / 60);
    var pad2 = function (n) { return n < 10 ? "0" + n : String(n); };
    if (hours > 0) {
      return pad2(hours) + ":" + pad2(mins) + ":" + pad2(secs) + "." + tenths;
    }
    return pad2(mins) + ":" + pad2(secs) + "." + tenths;
  }

  function isMediaElement(el) {
    if (!el || el.nodeType !== 1) return false;
    var tag = (el.tagName || "").toLowerCase();
    return tag === "video" || tag === "audio";
  }

  function listMediaElements() {
    return Array.prototype.slice.call(stageContainer.querySelectorAll("video, audio"));
  }

  function isElementVisible(el) {
    var cur = el;
    while (cur && cur !== stageContainer && cur !== shadowRoot) {
      if (cur.nodeType === 1) {
        if (cur.hidden) return false;
        if (cur.style && cur.style.display === "none") return false;
        if (typeof window.getComputedStyle === "function") {
          try {
            var cs = window.getComputedStyle(cur);
            if (cs && (cs.display === "none" || cs.visibility === "hidden")) return false;
          } catch (e) {}
        }
      }
      cur = cur.parentElement;
    }
    return true;
  }

  function findActiveMedia(preferredId) {
    if (preferredId) {
      var byId = shadowRoot.getElementById(preferredId);
      if (byId && stageContainer.contains(byId) && isMediaElement(byId)) return byId;
    }
    var list = listMediaElements();
    var visibleList = list.filter(isElementVisible);
    var pool = visibleList.length > 0 ? visibleList : list;
    if (activeMediaEl && stageContainer.contains(activeMediaEl) && isMediaElement(activeMediaEl)) {
      if (visibleList.length === 0 || isElementVisible(activeMediaEl)) {
        return activeMediaEl;
      }
    }
    for (var i = 0; i < pool.length; i += 1) {
      if (!pool[i].paused) return pool[i];
    }
    return pool.length > 0 ? pool[0] : null;
  }

  function syncMediaPinOverlay() {
    var mediaList = listMediaElements();
    var hasInlinePinBtn = Boolean(stageContainer.querySelector("[data-canvas-pin-timecode]"));
    if (mediaPinFloat) {
      mediaPinFloat.style.display = mediaList.length > 0 && !hasInlinePinBtn ? "inline-flex" : "none";
    }
    return mediaList.length;
  }

  function pinMediaTimecode(explicitMedia) {
    var media = explicitMedia || findActiveMedia(null);
    if (!media) {
      postToHost({
        type: "canvas:error",
        message: "当前画布中未检测到可打点的视频或音频元素。"
      });
      return;
    }
    activeMediaEl = media;
    var rawTime = (typeof media.currentTime === "number" && Number.isFinite(media.currentTime) && media.currentTime >= 0)
      ? media.currentTime
      : 0;
    var timecodeSec = Math.round(rawTime * 10) / 10;
    var timecodeLabel = formatMediaTimecode(timecodeSec);
    if (typeof media.pause === "function") {
      try { media.pause(); } catch (e) {}
    }
    var target = buildTargetFromElement(media);
    if (!target) return;
    state.draftRect = target.rect;
    showDraft(target.rect);
    hideHover();
    postToHost({
      type: "canvas:select",
      target: target,
      timecodeSec: timecodeSec,
      timecodeLabel: timecodeLabel
    });
  }

  function findPinButtonAncestor(el) {
    var cur = el;
    while (cur && cur !== stageContainer && cur !== shadowRoot) {
      if (cur.nodeType === 1 && cur.hasAttribute("data-canvas-pin-timecode")) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function resolveMediaForPinButton(pinBtn) {
    if (!pinBtn) return findActiveMedia(null);
    var forId = safeTrim(pinBtn.getAttribute("data-canvas-media-for") || "", 120);
    if (forId) {
      var found = findActiveMedia(forId);
      if (found) return found;
    }
    var cur = pinBtn.parentElement;
    while (cur && cur !== stageContainer && cur !== shadowRoot) {
      var scopedMedia = cur.querySelector("video, audio");
      if (scopedMedia) return scopedMedia;
      cur = cur.parentElement;
    }
    return findActiveMedia(null);
  }

  function findDecisionAncestor(el) {
    var cur = el;
    var matched = null;
    var matchedId = "";
    while (cur && cur !== stageContainer && cur !== shadowRoot) {
      if (cur.nodeType === 1 && cur.hasAttribute("data-canvas-decision-option")) {
        var optId = safeTrim(cur.getAttribute("data-canvas-decision-option") || "", 120);
        if (optId) {
          if (!matched) {
            matched = cur;
            matchedId = optId;
          } else if (optId === matchedId) {
            matched = cur;
          } else {
            break;
          }
        }
      }
      cur = cur.parentElement;
    }
    return matched;
  }

  function buildDecisionChoice(decisionEl) {
    if (!decisionEl) return null;
    var optionId = safeTrim(decisionEl.getAttribute("data-canvas-decision-option") || "", 120);
    if (!optionId) return null;
    var optionLabel = safeTrim(
      decisionEl.getAttribute("data-canvas-label") ||
      decisionEl.getAttribute("data-canvas-decision-label") ||
      decisionEl.textContent ||
      optionId,
      200
    ) || optionId;
    return {
      optionId: optionId,
      optionLabel: optionLabel
    };
  }

  function highlightDecisionSelection(optionId) {
    var nodes = stageContainer.querySelectorAll("[data-canvas-decision-option]");
    for (var i = 0; i < nodes.length; i += 1) {
      var node = nodes[i];
      if (safeTrim(node.getAttribute("data-canvas-decision-option") || "", 120) === optionId) {
        node.setAttribute("data-canvas-decision-selected", "true");
      } else {
        node.removeAttribute("data-canvas-decision-selected");
      }
    }
  }

  function clearDecisionSelection() {
    var nodes = stageContainer.querySelectorAll("[data-canvas-decision-selected]");
    for (var i = 0; i < nodes.length; i += 1) {
      nodes[i].removeAttribute("data-canvas-decision-selected");
    }
  }

  function hasInteractiveControlBetween(hit, decisionEl) {
    var cur = hit;
    while (cur && cur !== stageContainer && cur !== shadowRoot) {
      if (cur.nodeType === 1) {
        var tag = (cur.tagName || "").toLowerCase();
        if (
          tag === "video" ||
          tag === "audio" ||
          tag === "input" ||
          tag === "textarea" ||
          tag === "select"
        ) {
          return true;
        }
        if (cur === decisionEl) break;
        if (tag === "a" || tag === "summary" || tag === "label") {
          return true;
        }
        if (tag === "button" && !cur.hasAttribute("data-canvas-decision-option")) {
          return true;
        }
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function seekMediaForAnnotation(annotationId, timecodeSec) {
    if (typeof timecodeSec !== "number" || !Number.isFinite(timecodeSec) || timecodeSec < 0) return;
    var media = null;
    var list = Array.isArray(state.annotations) ? state.annotations : [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].id !== annotationId) continue;
      var targetEl = null;
      if (list[i].semanticId) {
        targetEl = findSemanticElement(String(list[i].semanticId));
      }
      if (!targetEl && list[i].selector) {
        try { targetEl = stageContainer.querySelector(list[i].selector); } catch (e) {}
      }
      if (targetEl) {
        if (isMediaElement(targetEl)) media = targetEl;
        else media = targetEl.querySelector("video, audio");
      }
      break;
    }
    if (!media) media = findActiveMedia(null);
    if (!media) return;
    activeMediaEl = media;
    try {
      media.currentTime = timecodeSec;
      if (typeof media.pause === "function") media.pause();
    } catch (e) {}
  }

  function findSemanticElement(semanticId) {
    var nodes = stageContainer.querySelectorAll("[data-canvas-id]");
    for (var i = 0; i < nodes.length; i += 1) {
      if (nodes[i].getAttribute("data-canvas-id") === semanticId) return nodes[i];
    }
    return null;
  }

  function resolveBadgeRect(item) {
    if (item.kind !== "box") {
      var liveEl = null;
      if (item.semanticId) {
        liveEl = findSemanticElement(String(item.semanticId));
      }
      if (!liveEl && item.selector) {
        try { liveEl = stageContainer.querySelector(item.selector); } catch (e) {}
      }
      if (liveEl) {
        var liveRect = relativeRect(liveEl);
        if (liveRect.width > 0 || liveRect.height > 0) {
          return liveRect;
        }
      }
    }
    return item.rect || { x: 0, y: 0, width: 0, height: 0 };
  }

  function renderBadges() {
    badgesRoot.innerHTML = "";
    var vpWidth = Math.max(48, viewport.clientWidth || viewport.getBoundingClientRect().width || 360);
    var vpHeight = Math.max(48, viewport.clientHeight || viewport.getBoundingClientRect().height || 200);
    var clamp = 18;
    var list = Array.isArray(state.annotations) ? state.annotations : [];
    list.forEach(function (item) {
      var rect = resolveBadgeRect(item);
      if (rect.width > 4 && rect.height > 4) {
        var frame = document.createElement("div");
        frame.className = "pc-badge-frame";
        frame.setAttribute("data-status", item.status);
        if (state.selectedAnnotationId === item.id) {
          frame.setAttribute("data-selected", "true");
        }
        setBoxPosition(frame, rect);
        badgesRoot.appendChild(frame);
      }

      var badge = document.createElement("button");
      badge.type = "button";
      badge.className = "pc-badge";
      badge.setAttribute("data-badge-id", item.id);
      badge.setAttribute("data-status", item.status);
      if (state.selectedAnnotationId === item.id) {
        badge.setAttribute("data-selected", "true");
      }
      var titleParts = ["#" + item.number];
      if (item.timecodeLabel) titleParts.push("[" + item.timecodeLabel + "]");
      if (item.tag) titleParts.push("[" + item.tag + "]");
      if (item.label) titleParts.push(item.label);
      badge.title = titleParts.join(" ");
      badge.textContent = item.status === "resolved" ? "✓" + item.number : String(item.number);
      var rawX = rect.x + (rect.width > 0 ? rect.width : 0);
      var bx = Math.min(Math.max(clamp, rawX), Math.max(clamp, vpWidth - clamp));
      var by = Math.min(Math.max(clamp, rect.y), Math.max(clamp, vpHeight - clamp));
      badge.style.left = bx + "px";
      badge.style.top = by + "px";
      badge.addEventListener("click", function (ev) {
        ev.preventDefault();
        ev.stopPropagation();
        postToHost({ type: "canvas:badge-click", annotationId: item.id });
      });
      badgesRoot.appendChild(badge);
    });
  }

  function findBadgeNode(annotationId) {
    var nodes = badgesRoot.querySelectorAll("[data-badge-id]");
    for (var i = 0; i < nodes.length; i += 1) {
      if (nodes[i].getAttribute("data-badge-id") === annotationId) return nodes[i];
    }
    return null;
  }

  function syncUi() {
    document.body.setAttribute("data-mode", state.mode);
    boxLayer.style.display = state.mode === "box" ? "block" : "none";
    if (state.mode !== "annotate") hideHover();
    if (state.viewportWidth && state.viewportWidth > 0) {
      viewport.style.maxWidth = state.viewportWidth + "px";
    } else {
      viewport.style.maxWidth = "100%";
    }
    applyTheme(state.theme);
    showDraft(state.draftRect);
    renderBadges();
  }

  shadowRoot.addEventListener("mousemove", function (ev) {
    if (state.mode !== "annotate") return;
    var hit = resolveHitElement(ev);
    var target = buildTargetFromElement(hit);
    if (!target) {
      hideHover();
      return;
    }
    setBoxPosition(hoverEl, target.rect);
    hoverEl.setAttribute("data-kind", target.kind);
    positionPill(hoverPill, target.rect);
    hoverPill.textContent = (target.kind === "semantic" ? "语义组件 · " : "DOM 降级 · ") + target.label;
    hoverEl.style.display = "block";
  }, true);

  shadowHost.addEventListener("mouseleave", function () {
    hideHover();
  });

  ["play", "pause", "seeking", "timeupdate", "focusin"].forEach(function (evName) {
    shadowRoot.addEventListener(evName, function (ev) {
      var hit = resolveHitElement(ev);
      if (hit && isMediaElement(hit)) {
        activeMediaEl = hit;
      }
    }, true);
  });

  if (mediaPinFloat) {
    mediaPinFloat.addEventListener("click", function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      pinMediaTimecode(null);
    });
  }

  shadowRoot.addEventListener("click", function (ev) {
    var hit = resolveHitElement(ev);
    if (hit && isMediaElement(hit)) {
      activeMediaEl = hit;
    }

    var pinBtn = findPinButtonAncestor(hit);
    if (pinBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      pinMediaTimecode(resolveMediaForPinButton(pinBtn));
      return;
    }

    if (state.mode === "interact") {
      if (hit) {
        var decisionEl = findDecisionAncestor(hit);
        if (decisionEl && !hasInteractiveControlBetween(hit, decisionEl)) {
          var choice = buildDecisionChoice(decisionEl);
          var decisionTarget = buildTargetFromElement(decisionEl);
          if (choice && decisionTarget) {
            ev.preventDefault();
            ev.stopPropagation();
            highlightDecisionSelection(choice.optionId);
            state.draftRect = decisionTarget.rect;
            showDraft(decisionTarget.rect);
            postToHost({
              type: "canvas:decision-select",
              target: decisionTarget,
              decisionChoice: choice
            });
          }
        }
      }
      return;
    }

    if (state.mode !== "annotate") return;
    ev.preventDefault();
    ev.stopPropagation();
    var target = buildTargetFromElement(hit);
    if (!target) return;
    var annotateDecisionEl = findDecisionAncestor(hit);
    var annotateChoice = buildDecisionChoice(annotateDecisionEl);
    if (annotateChoice) {
      highlightDecisionSelection(annotateChoice.optionId);
    }
    state.draftRect = target.rect;
    showDraft(target.rect);
    hideHover();
    var selectPayload = { type: "canvas:select", target: target };
    if (annotateChoice) {
      selectPayload.decisionChoice = annotateChoice;
    }
    postToHost(selectPayload);
  }, true);

  var dragStart = null;
  var dragRect = null;
  var activeTouchId = null;

  function findTrackedTouch(touchList, id) {
    if (!touchList) return null;
    for (var i = 0; i < touchList.length; i += 1) {
      if (touchList[i].identifier === id) return touchList[i];
    }
    return null;
  }

  function pointFromEvent(ev, isStart) {
    if (ev.touches || ev.changedTouches) {
      if (isStart && ev.changedTouches && ev.changedTouches.length > 0) {
        activeTouchId = ev.changedTouches[0].identifier;
        return { x: ev.changedTouches[0].clientX, y: ev.changedTouches[0].clientY };
      }
      var tracked = findTrackedTouch(ev.touches, activeTouchId) || findTrackedTouch(ev.changedTouches, activeTouchId);
      if (!tracked) return null;
      return { x: tracked.clientX, y: tracked.clientY };
    }
    return { x: ev.clientX || 0, y: ev.clientY || 0 };
  }

  function clampToViewport(pt, vpRect) {
    var maxW = vpRect.width > 0 ? vpRect.width : Infinity;
    var maxH = vpRect.height > 0 ? vpRect.height : Infinity;
    return {
      x: Math.min(maxW, Math.max(0, pt.x - vpRect.left)),
      y: Math.min(maxH, Math.max(0, pt.y - vpRect.top))
    };
  }

  function startBox(ev) {
    if (state.mode !== "box") return;
    if (dragStart) return;
    ev.preventDefault();
    var pt = pointFromEvent(ev, true);
    if (!pt) return;
    var vpRect = viewport.getBoundingClientRect();
    dragStart = clampToViewport(pt, vpRect);
    dragRect = { x: Math.round(dragStart.x), y: Math.round(dragStart.y), width: 0, height: 0 };
    marqueeEl.style.display = "block";
    setBoxPosition(marqueeEl, dragRect);
    positionPill(marqueePill, dragRect);
    marqueePill.textContent = "框选 0×0";
  }

  function moveBox(ev) {
    if (!dragStart || state.mode !== "box") return;
    var pt = pointFromEvent(ev, false);
    if (!pt) return;
    if (typeof ev.preventDefault === "function") ev.preventDefault();
    var vpRect = viewport.getBoundingClientRect();
    var clamped = clampToViewport(pt, vpRect);
    var x = Math.min(dragStart.x, clamped.x);
    var y = Math.min(dragStart.y, clamped.y);
    var w = Math.abs(clamped.x - dragStart.x);
    var h = Math.abs(clamped.y - dragStart.y);
    dragRect = { x: Math.round(x), y: Math.round(y), width: Math.round(w), height: Math.round(h) };
    setBoxPosition(marqueeEl, dragRect);
    positionPill(marqueePill, dragRect);
    marqueePill.textContent = "框选 " + dragRect.width + "×" + dragRect.height;
  }

  function cancelBox() {
    dragStart = null;
    dragRect = null;
    activeTouchId = null;
    marqueeEl.style.display = "none";
  }

  function findBoxLabel(rect) {
    var vpRect = viewport.getBoundingClientRect();
    var candidates = stageContainer.querySelectorAll("[data-canvas-label],[data-canvas-id],h1,h2,h3,button");
    for (var i = 0; i < candidates.length; i += 1) {
      var el = candidates[i];
      var r = el.getBoundingClientRect();
      var ex = r.left - vpRect.left;
      var ey = r.top - vpRect.top;
      var overlaps = ex < rect.x + rect.width && ex + r.width > rect.x && ey < rect.y + rect.height && ey + r.height > rect.y;
      if (overlaps) {
        var lbl = safeTrim(el.getAttribute("data-canvas-label") || el.getAttribute("data-canvas-id") || el.textContent || "", 40);
        if (lbl) return lbl;
      }
    }
    return "框选区域 " + rect.width + "×" + rect.height;
  }

  function endBox(ev) {
    if (!dragStart) return;
    if (ev && ev.changedTouches && activeTouchId !== null && !findTrackedTouch(ev.changedTouches, activeTouchId)) {
      return;
    }
    var finalRect = dragRect;
    cancelBox();
    if (!finalRect || finalRect.width < 8 || finalRect.height < 8) return;
    state.draftRect = finalRect;
    showDraft(finalRect);
    postToHost({
      type: "canvas:select",
      target: {
        kind: "box",
        label: findBoxLabel(finalRect),
        rect: finalRect
      }
    });
  }

  boxLayer.addEventListener("mousedown", startBox);
  window.addEventListener("mousemove", moveBox);
  window.addEventListener("mouseup", endBox);
  boxLayer.addEventListener("touchstart", startBox, { passive: false });
  window.addEventListener("touchmove", moveBox, { passive: false });
  window.addEventListener("touchend", endBox);
  window.addEventListener("touchcancel", cancelBox);

  var ALLOWED_ASSET_ID_RE = /^ast_[a-f0-9]{12}$/;
  var ALLOWED_ASSET_MIMES = {
    "image/png": 1,
    "image/jpeg": 1,
    "image/webp": 1,
    "image/gif": 1,
    "image/avif": 1
  };
  var MAX_ASSET_CHUNKS = 64;
  var MAX_ASSET_TOTAL_BYTES = 8 * 1024 * 1024;
  var assetAssemblies = Object.create(null);
  var assetCompleted = Object.create(null);
  var assetObjectUrls = [];
  var assetUrlsRevoked = false;

  function revokeAssetUrls() {
    if (assetObjectUrls.length > 0) {
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        for (var i = 0; i < assetObjectUrls.length; i += 1) {
          try { URL.revokeObjectURL(assetObjectUrls[i]); } catch (e) {}
        }
      }
      assetObjectUrls = [];
      assetUrlsRevoked = true;
    }
  }
  window.addEventListener("pagehide", function (ev) {
    // Keep Blob URLs alive when entering bfcache (ev.persisted === true).
    if (ev && ev.persisted) return;
    revokeAssetUrls();
  });
  window.addEventListener("beforeunload", revokeAssetUrls);
  window.addEventListener("pageshow", function () {
    if (!assetUrlsRevoked) return;
    assetUrlsRevoked = false;
    assetAssemblies = Object.create(null);
    assetCompleted = Object.create(null);
    var imgs = stageContainer.querySelectorAll("img[data-canvas-asset]");
    for (var i = 0; i < imgs.length; i += 1) {
      imgs[i].removeAttribute("data-asset-loaded");
    }
    postToHost({ type: "canvas:ready" });
  });

  function decodeBase64ToBytes(b64) {
    if (typeof atob === "function") {
      var bin = atob(b64);
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i += 1) {
        out[i] = bin.charCodeAt(i) & 0xff;
      }
      return out;
    }
    var alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    var clean = String(b64).replace(/=+$/, "");
    var outLen = Math.floor((clean.length * 3) / 4);
    var res = new Uint8Array(outLen);
    var buf = 0;
    var bits = 0;
    var pos = 0;
    for (var j = 0; j < clean.length; j += 1) {
      var idx = alphabet.indexOf(clean.charAt(j));
      if (idx < 0) throw new Error("invalid base64");
      buf = (buf << 6) | idx;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        res[pos++] = (buf >>> bits) & 0xff;
      }
    }
    return pos === outLen ? res : res.subarray(0, pos);
  }

  function applyHydratedAsset(assetId, mimeType, bytes, rawChunks) {
    var src = "";
    var usedBlob = false;
    if (typeof Blob === "function" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      try {
        var blob = new Blob([bytes], { type: mimeType });
        var objUrl = URL.createObjectURL(blob);
        if (typeof objUrl === "string" && objUrl.indexOf("blob:") === 0) {
          src = objUrl;
          usedBlob = true;
          assetObjectUrls.push(objUrl);
        }
      } catch (e) {}
    }
    if (!usedBlob) {
      src = "data:" + mimeType + ";base64," + rawChunks.join("");
    }
    var imgs = stageContainer.querySelectorAll("img[data-canvas-asset]");
    for (var i = 0; i < imgs.length; i += 1) {
      var img = imgs[i];
      if (img.getAttribute("data-canvas-asset") !== assetId) continue;
      if (img.parentNode) {
        var staleErrs = img.parentNode.querySelectorAll('[data-asset-error-for="' + assetId + '"]');
        for (var e = 0; e < staleErrs.length; e += 1) {
          if (staleErrs[e].parentNode) staleErrs[e].parentNode.removeChild(staleErrs[e]);
        }
      }
      img.removeAttribute("data-asset-error");
      img.style.display = "";
      (function (targetImg) {
        function onAssetLoad() {
          targetImg.removeEventListener("load", onAssetLoad);
          targetImg.removeEventListener("error", onAssetError);
          targetImg.removeAttribute("data-asset-error");
          targetImg.setAttribute("data-asset-loaded", "true");
          renderBadges();
        }
        function onAssetError() {
          targetImg.removeEventListener("load", onAssetLoad);
          targetImg.removeEventListener("error", onAssetError);
          targetImg.removeAttribute("data-asset-loaded");
          targetImg.setAttribute("data-asset-error", "true");
          targetImg.removeAttribute("src");
          targetImg.style.display = "none";
          delete assetCompleted[assetId];
          if (targetImg.parentNode) {
            var existing = targetImg.parentNode.querySelector('[data-asset-error-for="' + assetId + '"]');
            if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
            var errWrap = document.createElement("div");
            errWrap.className = "pc-asset-error";
            errWrap.setAttribute("data-asset-error-for", assetId);
            var errText = document.createElement("span");
            errText.textContent = "图片解码失败，无法显示";
            var retryBtn = document.createElement("button");
            retryBtn.type = "button";
            retryBtn.className = "pc-asset-error-btn";
            retryBtn.textContent = "重试";
            retryBtn.addEventListener("click", function () {
              if (errWrap.parentNode) errWrap.parentNode.removeChild(errWrap);
              targetImg.removeAttribute("data-asset-error");
              targetImg.style.display = "";
              delete assetCompleted[assetId];
              postToHost({ type: "canvas:ready" });
            });
            errWrap.appendChild(errText);
            errWrap.appendChild(retryBtn);
            targetImg.parentNode.appendChild(errWrap);
          }
          postToHost({
            type: "canvas:asset-error",
            assetId: assetId,
            message: "图片解码失败或文件已损坏"
          });
          renderBadges();
        }
        targetImg.addEventListener("load", onAssetLoad);
        targetImg.addEventListener("error", onAssetError);
      })(img);
      img.setAttribute("src", src);
    }
    renderBadges();
  }

  function handleAssetChunk(msg) {
    var assetId = msg.assetId;
    var mimeType = msg.mimeType;
    var chunkIndex = msg.chunkIndex;
    var totalChunks = msg.totalChunks;
    var dataBase64 = msg.dataBase64;
    if (typeof assetId !== "string" || !ALLOWED_ASSET_ID_RE.test(assetId)) return;
    if (typeof mimeType !== "string" || !ALLOWED_ASSET_MIMES[mimeType]) return;
    if (typeof totalChunks !== "number" || !Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > MAX_ASSET_CHUNKS) return;
    if (typeof chunkIndex !== "number" || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= totalChunks) return;
    if (typeof dataBase64 !== "string" || dataBase64.length === 0 || dataBase64.length > 1024 * 1024) return;
    if (assetCompleted[assetId]) return;

    var chunkBytes;
    try {
      chunkBytes = decodeBase64ToBytes(dataBase64);
    } catch (e) {
      return;
    }

    var entry = assetAssemblies[assetId];
    if (!entry) {
      entry = {
        mimeType: mimeType,
        totalChunks: totalChunks,
        receivedCount: 0,
        totalBytes: 0,
        chunks: new Array(totalChunks),
        rawChunks: new Array(totalChunks)
      };
      assetAssemblies[assetId] = entry;
    } else if (entry.mimeType !== mimeType || entry.totalChunks !== totalChunks) {
      delete assetAssemblies[assetId];
      return;
    }

    if (entry.chunks[chunkIndex]) return;
    if (entry.totalBytes + chunkBytes.byteLength > MAX_ASSET_TOTAL_BYTES) {
      delete assetAssemblies[assetId];
      return;
    }

    entry.chunks[chunkIndex] = chunkBytes;
    entry.rawChunks[chunkIndex] = dataBase64;
    entry.receivedCount += 1;
    entry.totalBytes += chunkBytes.byteLength;

    if (entry.receivedCount === entry.totalChunks) {
      var merged = new Uint8Array(entry.totalBytes);
      var offset = 0;
      for (var k = 0; k < entry.totalChunks; k += 1) {
        var part = entry.chunks[k];
        if (!part) return;
        merged.set(part, offset);
        offset += part.byteLength;
      }
      var raw = entry.rawChunks;
      delete assetAssemblies[assetId];
      assetCompleted[assetId] = 1;
      applyHydratedAsset(assetId, mimeType, merged, raw);
    }
  }

  window.addEventListener("message", function (ev) {
    if (ev.source !== hostParent) return;
    var msg = ev.data;
    if (!msg || typeof msg !== "object" || msg.frameId !== state.frameId) return;
    if (msg.type === "canvas:sync") {
      if (msg.mode) state.mode = msg.mode;
      if (msg.theme) state.theme = msg.theme;
      if (Array.isArray(msg.annotations)) state.annotations = msg.annotations;
      if ("selectedAnnotationId" in msg) state.selectedAnnotationId = msg.selectedAnnotationId;
      if ("draftRect" in msg) state.draftRect = msg.draftRect;
      if ("viewportWidth" in msg) state.viewportWidth = msg.viewportWidth;
      syncUi();
    } else if (msg.type === "canvas:asset-chunk") {
      handleAssetChunk(msg);
    } else if (msg.type === "canvas:scroll-to" && typeof msg.annotationId === "string") {
      state.selectedAnnotationId = msg.annotationId;
      renderBadges();
      if (typeof msg.timecodeSec === "number") {
        seekMediaForAnnotation(msg.annotationId, msg.timecodeSec);
      }
      var badge = findBadgeNode(msg.annotationId);
      if (badge && typeof badge.scrollIntoView === "function") {
        badge.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    } else if (msg.type === "canvas:pin-timecode") {
      pinMediaTimecode(null);
    } else if (msg.type === "canvas:clear-draft") {
      state.draftRect = null;
      showDraft(null);
      clearDecisionSelection();
    }
  });

  window.addEventListener("resize", function () {
    renderBadges();
  });
  if (typeof ResizeObserver === "function") {
    try {
      var ro = new ResizeObserver(function () { renderBadges(); });
      ro.observe(viewport);
      ro.observe(stageContainer);
    } catch (e) {}
  }

  mountAgentHtml(state.html);
  var mountedMediaCount = syncMediaPinOverlay();
  syncUi();
  postToHost({ type: "canvas:ready" });
  if (mountedMediaCount > 0) {
    postToHost({ type: "canvas:media-state", hasMedia: true, mediaCount: mountedMediaCount });
  }
})();
</script>
</body>
</html>`;
}
