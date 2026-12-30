import { useSyncExternalStore } from "react";
import type { CanvasState } from "../../shared/canvas-settings.js";

let current: CanvasState | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

const snapshot = () => current;

function sameCanvasState(left: CanvasState | null, right: CanvasState | null): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.state === right.state &&
    left.enabled === right.enabled &&
    left.enableAgentTools === right.enableAgentTools &&
    left.allowFolioStageAgents === right.allowFolioStageAgents &&
    left.storageDir === right.storageDir &&
    left.storageRoot === right.storageRoot &&
    left.defaultBaseDir === right.defaultBaseDir &&
    left.isCustom === right.isCustom &&
    left.storageError === right.storageError &&
    left.invalidSettings === right.invalidSettings &&
    left.hostPlatform === right.hostPlatform &&
    left.storageGeneration === right.storageGeneration
  );
}

/** Parses the host's opaque storage generation, returning null unless the client gate is ready. */
export function readyCanvasStorageGeneration(state: CanvasState | null): string | null {
  return state?.state === "ready" && state.storageGeneration ? state.storageGeneration : null;
}

/** True only for a ready host Canvas state; unavailable/disconnect/disabled/invalid never count as ready. */
export function isCanvasStateReady(state: CanvasState | null): state is CanvasState & { state: "ready" } {
  return readyCanvasStorageGeneration(state) !== null;
}

/** Installs the latest host Canvas state pushed by `folio.canvas_state`. */
export function setCanvasState(state: CanvasState | null) {
  if (sameCanvasState(current, state)) return;
  current = state;
  for (const listener of listeners) listener();
}

export function getCanvasState(): CanvasState | null {
  return current;
}

export function useCanvasState(): CanvasState | null {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

export function useCanvasReady(): boolean {
  return isCanvasStateReady(useCanvasState());
}

/** Opaque per-install storage generation, or "unavailable" while the host gate is not ready. */
export function useCanvasStorageGeneration(): string {
  const state = useCanvasState();
  return readyCanvasStorageGeneration(state) ?? "unavailable";
}

/** Snapshot the current gate and opaque generation together for client operations. */
export function getCanvasStorageGate(): { ready: boolean; storageGeneration: string } {
  const state = current;
  const generation = readyCanvasStorageGeneration(state);
  return { ready: generation !== null, storageGeneration: generation ?? "" };
}
