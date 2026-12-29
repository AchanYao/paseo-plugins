import { useSyncExternalStore } from "react";
import type { CanvasRuntimeState } from "../../shared/canvas-takeover.js";

let current = "not-loaded";
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const snapshot = () => current;

export function useCanvasStorageGeneration() {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** This module lives within one host installation's client bundle. */
export function setCanvasStorageGeneration(state: CanvasRuntimeState | null) {
  const next = state?.state === "active" ? state.effectiveSettings.storageRoot : "unavailable";
  if (next === current) return;
  current = next;
  for (const listener of listeners) listener();
}
