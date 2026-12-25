import { describe, expect, it } from "vitest";
import {
  allScopeTrailingDelayMs,
  attentionBadgeFromStateEvent,
  boardScopeForView,
  shouldRefetchBoardOnVersion,
} from "../client/board-state-logic.js";
import { boardView } from "../client/tasks.js";
import type { FolioBoard, FolioBoardStateEvent } from "../shared/contract.js";

const SITE: FolioBoard["site"] = {
  state: "online",
  url: "http://127.0.0.1:47321",
  healthUrl: "http://127.0.0.1:47321",
  demo: false,
  sdk: "0.22.1",
  message: "",
  checkedAt: "2026-12-26T00:00:00.000Z",
  urlSource: "settings",
};

function stateEvent(overrides: Partial<FolioBoardStateEvent> = {}): FolioBoardStateEvent {
  return {
    version: 2,
    state: "ready",
    attentionCount: 3,
    activeCount: 5,
    checkedAt: "2026-12-26T00:00:00.000Z",
    message: "",
    siteUrl: "http://127.0.0.1:47321",
    siteState: "online",
    ...overrides,
  };
}

describe("board-state-logic", () => {
  it("maps active and attention views to active scope and all view to all scope", () => {
    expect(boardScopeForView("active")).toBe("active");
    expect(boardScopeForView("attention")).toBe("active");
    expect(boardScopeForView("all")).toBe("all");
  });

  it("never keeps a stale sidebar badge on error, closed, or non-ready states", () => {
    expect(attentionBadgeFromStateEvent(stateEvent({ attentionCount: 4 }), "live")).toBe(4);
    expect(attentionBadgeFromStateEvent(stateEvent({ attentionCount: 2.9 }), "connecting")).toBe(2);
    expect(attentionBadgeFromStateEvent(stateEvent({ attentionCount: 4 }), "closed")).toBe(0);
    expect(attentionBadgeFromStateEvent(stateEvent({ attentionCount: 4 }), "error")).toBe(0);
    expect(attentionBadgeFromStateEvent(stateEvent({ state: "unauthorized", attentionCount: 4 }), "live")).toBe(0);
    expect(attentionBadgeFromStateEvent(stateEvent({ state: "unavailable", attentionCount: 4 }), "live")).toBe(0);
    expect(attentionBadgeFromStateEvent(null, "live")).toBe(0);
  });

  it("refetches active scope immediately, clears on errors immediately, and throttles all scope", () => {
    expect(
      shouldRefetchBoardOnVersion({
        prevVersion: null,
        event: stateEvent({ version: 1 }),
        scope: "active",
        nowMs: 1000,
        lastAllRefetchMs: 0,
      }),
    ).toBe(false);

    expect(
      shouldRefetchBoardOnVersion({
        prevVersion: 2,
        event: stateEvent({ version: 2 }),
        scope: "active",
        nowMs: 1000,
        lastAllRefetchMs: 0,
      }),
    ).toBe(false);

    expect(
      shouldRefetchBoardOnVersion({
        prevVersion: 1,
        event: stateEvent({ version: 2 }),
        scope: "active",
        nowMs: 1000,
        lastAllRefetchMs: 0,
      }),
    ).toBe(true);

    // Non-ready clears immediately even for throttled "all" scope.
    expect(
      shouldRefetchBoardOnVersion({
        prevVersion: 1,
        event: stateEvent({ version: 2, state: "unavailable" }),
        scope: "all",
        nowMs: 11_000,
        lastAllRefetchMs: 10_000,
      }),
    ).toBe(true);

    // "all" scope throttled within 15s, allowed at/after 15s.
    expect(
      shouldRefetchBoardOnVersion({
        prevVersion: 1,
        event: stateEvent({ version: 2 }),
        scope: "all",
        nowMs: 24_999,
        lastAllRefetchMs: 10_000,
      }),
    ).toBe(false);
    expect(
      shouldRefetchBoardOnVersion({
        prevVersion: 1,
        event: stateEvent({ version: 2 }),
        scope: "all",
        nowMs: 25_000,
        lastAllRefetchMs: 10_000,
      }),
    ).toBe(true);
  });

  it("hides misleading total count on the 'all' tab until scope=all is loaded", () => {
    const data: FolioBoard = {
      site: SITE,
      tasks: {
        state: "ready",
        items: [
          {
            id: "tsk_1",
            title: "活跃",
            projectName: "Folio",
            status: "in_progress",
            workflowState: "running",
            nextAction: "",
            updatedAt: "2026-12-26T00:00:00.000Z",
            attention: null,
          },
        ],
      },
    };
    const activeView = boardView({ data, failed: false, view: "active", scope: "active" });
    expect(activeView.counts).toEqual({ active: 1, attention: 0, all: null });

    const allView = boardView({ data, failed: false, view: "all", scope: "all" });
    expect(allView.counts).toEqual({ active: 1, attention: 0, all: 1 });
  });

  it("computes trailing delay for throttled 'all' scope SSE version bumps", () => {
    expect(
      allScopeTrailingDelayMs({
        prevVersion: 1,
        event: stateEvent({ version: 2 }),
        scope: "all",
        nowMs: 14_000,
        lastAllRefetchMs: 10_000,
      }),
    ).toBe(11_000);

    expect(
      allScopeTrailingDelayMs({
        prevVersion: 1,
        event: stateEvent({ version: 2 }),
        scope: "all",
        nowMs: 25_000,
        lastAllRefetchMs: 10_000,
      }),
    ).toBe(0);

    expect(
      allScopeTrailingDelayMs({
        prevVersion: 1,
        event: stateEvent({ version: 2, state: "unavailable" }),
        scope: "all",
        nowMs: 14_000,
        lastAllRefetchMs: 10_000,
      }),
    ).toBe(0);

    expect(
      allScopeTrailingDelayMs({
        prevVersion: 1,
        event: stateEvent({ version: 2 }),
        scope: "active",
        nowMs: 14_000,
        lastAllRefetchMs: 10_000,
      }),
    ).toBe(0);
  });
});
