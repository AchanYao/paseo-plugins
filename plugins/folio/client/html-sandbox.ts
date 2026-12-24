import type { PluginTheme } from "@getpaseo/plugin";
import {
  HTML_PREVIEW_CSP,
  HTML_VIEWPORT_PRESETS,
  type HtmlViewportPreset,
  type HtmlViewportPresetId,
  type PreviewThemeMode,
  buildPaseoThemeVarsFromColors,
  buildSandboxedHtmlFromColors,
  detectThemeModeFromColors,
  stripDangerousHtml,
} from "../shared/html-sandbox.js";

export {
  HTML_PREVIEW_CSP,
  HTML_VIEWPORT_PRESETS,
  stripDangerousHtml,
  type HtmlViewportPreset,
  type HtmlViewportPresetId,
  type PreviewThemeMode,
};

export function detectThemeMode(theme: PluginTheme): PreviewThemeMode {
  return detectThemeModeFromColors(theme.colors);
}

export function buildPaseoThemeVars(theme: PluginTheme): {
  mode: PreviewThemeMode;
  vars: Record<string, string>;
} {
  return buildPaseoThemeVarsFromColors(theme.colors);
}

export function buildSandboxedHtmlDocument(rawHtml: string, theme: PluginTheme): string {
  return buildSandboxedHtmlFromColors(rawHtml, theme.colors);
}

/** Runtime capability guard for `<HtmlFrame>` so older Paseo builds degrade gracefully. */
export function isHtmlFrameAvailable(component: unknown): boolean {
  return Boolean(component);
}

// Lightweight cross-surface coordinator ensuring at most one active <HtmlFrame> is mounted
// when a review Modal (e.g. from FolioChatFooterItem) opens over a conversation timeline.
let activeModalFrameCount = 0;
const modalFrameListeners = new Set<(active: boolean) => void>();

function notifyModalFrameListeners(): void {
  const active = activeModalFrameCount > 0;
  for (const listener of modalFrameListeners) {
    listener(active);
  }
}

export function isModalHtmlFrameActive(): boolean {
  return activeModalFrameCount > 0;
}

export function enterModalHtmlFrame(): () => void {
  activeModalFrameCount += 1;
  notifyModalFrameListeners();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeModalFrameCount = Math.max(0, activeModalFrameCount - 1);
    notifyModalFrameListeners();
  };
}

export function subscribeModalHtmlFrame(listener: (active: boolean) => void): () => void {
  modalFrameListeners.add(listener);
  return () => {
    modalFrameListeners.delete(listener);
  };
}

export function resetModalHtmlFrameState(): void {
  activeModalFrameCount = 0;
  notifyModalFrameListeners();
}
