import type { FolioBoardScope, FolioBoardStateEvent } from "../shared/contract.js";
import type { TaskView } from "./tasks.js";

export const DEFAULT_ALL_SCOPE_MIN_REFETCH_MS = 15_000;

/**
 * Maps the current UI board tab to the backend fetch scope.
 * Default `"active"` / `"attention"` views only request `summary=true&activeOnly=true`.
 */
export function boardScopeForView(view: TaskView): FolioBoardScope {
  return view === "all" ? "all" : "active";
}

/**
 * Extracts the sidebar amber badge count from a pushed board state event.
 * Never retains a stale count on non-ready, error, or closed subscription states.
 */
export function attentionBadgeFromStateEvent(
  event: FolioBoardStateEvent | null | undefined,
  subscriptionStatus?: "connecting" | "live" | "closed" | "error",
): number {
  if (!event || event.state !== "ready") return 0;
  if (subscriptionStatus === "closed" || subscriptionStatus === "error") return 0;
  if (!Number.isFinite(event.attentionCount) || event.attentionCount <= 0) return 0;
  return Math.floor(event.attentionCount);
}

/**
 * Decides whether a pushed `folio.board_state` version bump should trigger a board query refetch.
 * - Initial snapshot (`prevVersion === null`) does not refetch because mount already queries once.
 * - Non-ready state transitions always refetch immediately so stale lists are cleared without delay.
 * - Active scope refetches immediately because it hits the daemon's already-refreshed shared cache.
 * - Full `"all"` scope throttles background SSE refetches to avoid hammering summary-all loads.
 */
export function shouldRefetchBoardOnVersion(input: {
  prevVersion: number | null;
  event: FolioBoardStateEvent;
  scope: FolioBoardScope;
  nowMs: number;
  lastAllRefetchMs: number;
  allMinIntervalMs?: number;
}): boolean {
  const { prevVersion, event, scope, nowMs, lastAllRefetchMs } = input;
  const minInterval = input.allMinIntervalMs ?? DEFAULT_ALL_SCOPE_MIN_REFETCH_MS;
  if (prevVersion === null) return false;
  if (event.version <= prevVersion) return false;
  if (event.state !== "ready") return true;
  if (scope === "active") return true;
  return nowMs - lastAllRefetchMs >= minInterval;
}

/**
 * Returns the remaining milliseconds before a throttled `"all"` scope refresh should run
 * as a trailing refetch, or `0` when no trailing timer is needed.
 */
export function allScopeTrailingDelayMs(input: {
  prevVersion: number | null;
  event: FolioBoardStateEvent;
  scope: FolioBoardScope;
  nowMs: number;
  lastAllRefetchMs: number;
  allMinIntervalMs?: number;
}): number {
  if (input.scope !== "all") return 0;
  if (input.prevVersion === null || input.event.version <= input.prevVersion) return 0;
  if (input.event.state !== "ready") return 0;
  const minInterval = input.allMinIntervalMs ?? DEFAULT_ALL_SCOPE_MIN_REFETCH_MS;
  const remaining = minInterval - (input.nowMs - input.lastAllRefetchMs);
  return remaining > 0 ? remaining : 0;
}
