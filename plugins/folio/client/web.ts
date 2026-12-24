import { Platform } from "react-native";

interface WebKeyEventLike {
  key?: string;
  code?: string;
  preventDefault?: () => void;
}

interface WebSelectionLike {
  toString?: () => string;
}

interface WebGlobalLike {
  addEventListener?: (type: string, listener: (event: WebKeyEventLike) => void) => void;
  removeEventListener?: (type: string, listener: (event: WebKeyEventLike) => void) => void;
  getSelection?: () => WebSelectionLike | null;
}

/**
 * Subscribes to Left/Right/Space/Escape keyboard navigation when the image lightbox Modal is open on Web.
 * Returns a no-op cleanup on iOS/Android native platforms.
 */
export function subscribeLightboxKeys(handlers: {
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onToggleAb?: () => void;
}): () => void {
  if (Platform.OS !== "web") {
    return () => {};
  }
  const win = globalThis as unknown as WebGlobalLike;
  if (typeof win.addEventListener !== "function" || typeof win.removeEventListener !== "function") {
    return () => {};
  }
  const listener = (event: WebKeyEventLike) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault?.();
      handlers.onPrev();
    } else if (event.key === "ArrowRight") {
      event.preventDefault?.();
      handlers.onNext();
    } else if ((event.key === " " || event.code === "Space") && handlers.onToggleAb) {
      event.preventDefault?.();
      handlers.onToggleAb();
    } else if (event.key === "Escape") {
      event.preventDefault?.();
      handlers.onClose();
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
