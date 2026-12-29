import { describe, expect, it } from "vitest";
import { pickThemeContrastForeground } from "../shared/canvas/sandbox-document.js";
import {
  buildFeedbackSendState,
  filterReviewAnnotations,
  isHtmlFrameSupported,
  nextAnnotationDraftNumber,
  resolveFollowVersion,
  resolveReviewAgentId,
  resolveTargetComposer,
  resolvedNumbersInVersion,
  shouldRefetchOnSubscriptionStatus,
  subscriptionStatusNotice,
  toSandboxBadges,
  visibleInlineAnnotations,
} from "../client/canvas/logic.js";
import type { CanvasAnnotation } from "../shared/canvas/contract.js";

function makeAnn(partial: Partial<CanvasAnnotation> & { id: string; number: number }): CanvasAnnotation {
  return {
    version: 1,
    status: "open",
    comment: `批注 ${partial.number}`,
    target: {
      kind: "semantic",
      label: `元素 ${partial.number}`,
      rect: { x: 10, y: 10, width: 100, height: 30 },
    },
    createdAt: "2026-12-21T08:00:00.000Z",
    updatedAt: "2026-12-21T08:00:00.000Z",
    ...partial,
  };
}

describe("client presentation & state logic", () => {
  it("detects HtmlFrame availability cleanly for both >=0.21.3 and legacy fallback", () => {
    expect(isHtmlFrameSupported(undefined)).toBe(false);
    expect(isHtmlFrameSupported(null)).toBe(false);
    expect(isHtmlFrameSupported(() => null)).toBe(true);
  });

  it("enforces Option A inline list rules: hide when empty, max 2 collapsed, expand all", () => {
    expect(visibleInlineAnnotations([], false)).toEqual({
      openAnnotations: [],
      visible: [],
      hiddenCount: 0,
    });

    const anns = [
      makeAnn({ id: "a1", number: 1, status: "open" }),
      makeAnn({ id: "a2", number: 2, status: "open" }),
      makeAnn({ id: "a3", number: 3, status: "open" }),
      makeAnn({ id: "a4", number: 4, status: "resolved", resolvedInVersion: 2 }),
    ];

    const collapsed = visibleInlineAnnotations(anns, false);
    expect(collapsed.openAnnotations).toHaveLength(3);
    expect(collapsed.visible.map((a) => a.id)).toEqual(["a1", "a2"]);
    expect(collapsed.hiddenCount).toBe(1);

    const expanded = visibleInlineAnnotations(anns, true);
    expect(expanded.visible.map((a) => a.id)).toEqual(["a1", "a2", "a3"]);
    expect(expanded.hiddenCount).toBe(0);
  });

  it("computes queue vs direct send button state based on agent running status", () => {
    expect(buildFeedbackSendState("running", 2)).toEqual({
      label: "排队发送 (2)",
      hint: "Agent 运行中自动排队，不中断当前回合",
      isQueueing: true,
    });
    expect(buildFeedbackSendState("idle", 2)).toEqual({
      label: "直接发送 (2)",
      hint: "",
      isQueueing: false,
    });
  });

  it("tracks resolved numbers per version, badge visibility, and version auto-follow", () => {
    const anns = [
      makeAnn({ id: "a1", number: 1, status: "resolved", resolvedInVersion: 2 }),
      makeAnn({ id: "a2", number: 2, status: "resolved", resolvedInVersion: 2 }),
      makeAnn({ id: "a3", number: 3, status: "open", version: 2 }),
    ];
    expect(resolvedNumbersInVersion(anns, 2)).toEqual([1, 2]);
    expect(resolvedNumbersInVersion(anns, 1)).toEqual([]);
    expect(nextAnnotationDraftNumber(anns)).toBe(4);
    expect(filterReviewAnnotations(anns, "resolved")).toHaveLength(2);
    expect(filterReviewAnnotations(anns, "open")).toHaveLength(1);
    expect(toSandboxBadges(anns, 2)).toHaveLength(3);

    // Follows latest when user was on latest; preserves historical v1 when user inspected v1
    expect(
      resolveFollowVersion({ previousLatestVersion: 1, currentSelectedVersion: 1, nextLatestVersion: 2 }),
    ).toBe(2);
    expect(
      resolveFollowVersion({ previousLatestVersion: 2, currentSelectedVersion: 1, nextLatestVersion: 3 }),
    ).toBe(1);
  });

  it("picks higher WCAG contrast foreground from theme tokens without hardcoded hex", () => {
    expect(pickThemeContrastForeground("#D9922B", ["#181B1A", "#F3F5F4"])).toBe("#181B1A");
    expect(pickThemeContrastForeground("#B45309", ["#FFFFFF", "#18181B"])).toBe("#FFFFFF");
  });

  it("prevents cross-agent mixups and triggers reconnect refetches", () => {
    // Switching from Agent A's command entry to Agent B's card targets Agent B
    expect(
      resolveReviewAgentId({
        cardAgentId: "agent_B",
        paramsCardId: undefined,
        activeCardId: "crd_cardb001",
        paramsAgentId: "agent_A",
      }),
    ).toBe("agent_B");
    expect(
      resolveReviewAgentId({
        cardAgentId: "",
        paramsCardId: "crd_carda001",
        activeCardId: "crd_cardb001",
        paramsAgentId: "agent_A",
      }),
    ).toBe("");

    // Bound agentId never falls back silently to focused[0]
    expect(
      resolveTargetComposer({ agentId: "agent_A", byAgent: [], focused: [{ id: "focused_B" }] }),
    ).toBeNull();
    expect(
      resolveTargetComposer({ agentId: "", byAgent: [], focused: [{ id: "focused_B" }] }),
    ).toEqual({ id: "focused_B" });

    // Subscription reconnect & error handling
    expect(shouldRefetchOnSubscriptionStatus("connecting", "live")).toBe(true);
    expect(shouldRefetchOnSubscriptionStatus("error", "live")).toBe(true);
    expect(shouldRefetchOnSubscriptionStatus("live", "live")).toBe(false);
    expect(subscriptionStatusNotice("error", "socket closed")).toContain("socket closed");
    expect(subscriptionStatusNotice("closed")).toContain("已关闭");
    expect(subscriptionStatusNotice("live")).toBe("");
  });
});
