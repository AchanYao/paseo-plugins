import { Platform } from "react-native";

interface WebEventTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
}

interface WebKeyEventLike {
  key?: string;
  code?: string;
  keyCode?: number;
  isComposing?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  target?: WebEventTargetLike | null;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}

interface WebSelectionLike {
  toString?: () => string;
}

interface WebGlobalLike {
  addEventListener?: (type: string, listener: (event: WebKeyEventLike) => void) => void;
  removeEventListener?: (type: string, listener: (event: WebKeyEventLike) => void) => void;
  getSelection?: () => WebSelectionLike | null;
}

function isEditableKeyTarget(target: WebEventTargetLike | null | undefined): boolean {
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = typeof target.tagName === "string" ? target.tagName.toUpperCase() : "";
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/**
 * Subscribes to Left/Right/Space/Escape and zoom (+/-/0) keyboard navigation when the image lightbox
 * Modal is open on Web. Returns a no-op cleanup on iOS/Android native platforms.
 */
export function subscribeLightboxKeys(handlers: {
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onToggleAb?: () => void;
  onZoomIn?: () => void;
  onZoomOut?: () => void;
  onZoomReset?: () => void;
}): () => void {
  if (Platform.OS !== "web") {
    return () => {};
  }
  const win = globalThis as unknown as WebGlobalLike;
  if (typeof win.addEventListener !== "function" || typeof win.removeEventListener !== "function") {
    return () => {};
  }
  const listener = (event: WebKeyEventLike) => {
    if (event.isComposing || event.keyCode === 229) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault?.();
      event.stopPropagation?.();
      handlers.onClose();
      return;
    }
    if (isEditableKeyTarget(event.target)) {
      return;
    }
    const hasModifier = Boolean(event.metaKey || event.ctrlKey || event.altKey);
    if (event.key === "ArrowLeft" && !hasModifier) {
      event.preventDefault?.();
      event.stopPropagation?.();
      handlers.onPrev();
    } else if (event.key === "ArrowRight" && !hasModifier) {
      event.preventDefault?.();
      event.stopPropagation?.();
      handlers.onNext();
    } else if ((event.key === " " || event.code === "Space") && !hasModifier && handlers.onToggleAb) {
      event.preventDefault?.();
      event.stopPropagation?.();
      handlers.onToggleAb();
    } else if ((event.key === "+" || event.key === "=") && !hasModifier && handlers.onZoomIn) {
      event.preventDefault?.();
      event.stopPropagation?.();
      handlers.onZoomIn();
    } else if ((event.key === "-" || event.key === "_") && !hasModifier && handlers.onZoomOut) {
      event.preventDefault?.();
      event.stopPropagation?.();
      handlers.onZoomOut();
    } else if (event.key === "0" && !hasModifier && handlers.onZoomReset) {
      event.preventDefault?.();
      event.stopPropagation?.();
      handlers.onZoomReset();
    }
  };
  win.addEventListener("keydown", listener);
  return () => {
    win.removeEventListener?.("keydown", listener);
  };
}

/**
 * Reads the current browser text selection on Web (capped to 600 chars) to prefill excerpt quotes.
 * Always returns an empty string on iOS/Android native platforms.
 */
export function readWebSelectionText(maxChars = 600): string {
  if (Platform.OS !== "web") return "";
  const win = globalThis as unknown as WebGlobalLike;
  if (typeof win.getSelection !== "function") return "";
  try {
    const raw = win.getSelection()?.toString?.() ?? "";
    const normalized = raw.replace(/\s+/g, " ").trim();
    if (!normalized) return "";
    return normalized.length > maxChars ? normalized.slice(0, maxChars).trimEnd() : normalized;
  } catch {
    return "";
  }
}
