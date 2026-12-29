import type { PluginTheme } from "@getpaseo/plugin";
import {
  DEFAULT_HTML_VIEWPORT_PRESET_ID,
  HTML_FRAME_READY_TIMEOUT_MS,
  HTML_VIEWPORT_PRESETS,
  LOCAL_PREVIEW_DISCLOSURES,
  STATIC_PREVIEW_CSP,
  STATIC_PREVIEW_CSP_META,
  type HtmlViewportPreset,
  type HtmlViewportPresetId,
  type PreviewThemeMode,
  buildPaseoThemeVarsFromColors,
  buildRemotePreviewHtmlFromColors,
  detectThemeModeFromColors,
  findHtmlViewportPreset,
  htmlViewportPresetWidth,
} from "../shared/html-sandbox.js";

export {
  DEFAULT_HTML_VIEWPORT_PRESET_ID,
  HTML_FRAME_READY_TIMEOUT_MS,
  HTML_VIEWPORT_PRESETS,
  LOCAL_PREVIEW_DISCLOSURES,
  STATIC_PREVIEW_CSP,
  STATIC_PREVIEW_CSP_META,
  type HtmlViewportPreset,
  type HtmlViewportPresetId,
  type PreviewThemeMode,
  findHtmlViewportPreset,
  htmlViewportPresetWidth,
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

/**
 * Builds the actual `<HtmlFrame html>` input for a remote Folio attachment static preview copy.
 * Byte 0 is the controlled CSP meta; raw author HTML is never accepted here.
 */
export function buildRemotePreviewDocument(controlledPreviewHtml: string, theme: PluginTheme): string {
  return buildRemotePreviewHtmlFromColors(controlledPreviewHtml, theme.colors);
}

/** Runtime component-presence guard; readiness is verified per instance in `PreviewFrame`. */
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
