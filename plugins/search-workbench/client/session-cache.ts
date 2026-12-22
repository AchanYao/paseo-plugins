import type { SortOrder } from "../shared/contract.js";

export interface CachedWorkbenchSessionState {
  rawQuery: string;
  sort: SortOrder;
  activeViewId: string | null;
}

const sessionStateByHost = new Map<string, CachedWorkbenchSessionState>();

export function getCachedHostSessionState(
  hostId: string,
): CachedWorkbenchSessionState | undefined {
  return sessionStateByHost.get(hostId);
}

export function setCachedHostSessionState(
  hostId: string,
  state: CachedWorkbenchSessionState,
): void {
  sessionStateByHost.set(hostId, state);
}

export function clearWorkbenchSessionCache(): void {
  sessionStateByHost.clear();
}
