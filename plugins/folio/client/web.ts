import { Platform } from "react-native";

interface WebKeyEventLike {
  key?: string;
  preventDefault?: () => void;
}

interface WebGlobalLike {
  addEventListener?: (type: string, listener: (event: WebKeyEventLike) => void) => void;
  removeEventListener?: (type: string, listener: (event: WebKeyEventLike) => void) => void;
}

/**
 * Subscribes to Left/Right/Escape keyboard navigation when the image lightbox Modal is open on Web.
 * Returns a no-op cleanup on iOS/Android native platforms.
 */
export function subscribeLightboxKeys(handlers: {
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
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
