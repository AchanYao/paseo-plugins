import { describe, expect, it, vi } from "vitest";
import {
  findConversationTabId,
  formatReviewPanelTitle,
  openReviewBriefPanel,
  planReviewPanelPlacement,
  resolveReviewPanelBodyState,
  resolveReviewPanelLayout,
  shouldShowPanelReceipt,
} from "../client/review-brief-panel-logic.js";
import {
  hasCrossRevisionDraftMismatch,
  pruneChoicesForDecisions,
  summarizeUnsavedDraft,
} from "../client/review-brief-logic.js";
import { folioReviewBriefPanelParamsSchema } from "../shared/contract.js";

describe("folioReviewBriefPanelParamsSchema", () => {
  it("requires a non-empty trimmed taskId and rejects empty objects", () => {
    expect(folioReviewBriefPanelParamsSchema.safeParse({}).success).toBe(false);
    expect(folioReviewBriefPanelParamsSchema.safeParse({ taskId: "   " }).success).toBe(false);
    const parsed = folioReviewBriefPanelParamsSchema.safeParse({ taskId: " tsk_abc " });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual({ taskId: "tsk_abc" });
    }
  });
});

describe("openReviewBriefPanel", () => {
  it("opens panel with trimmed workspaceId and taskId", () => {
    const openPanel = vi.fn();
    const res = openReviewBriefPanel({
      workspaceId: " ws_1 ",
      taskId: " tsk_42 ",
      openPanel,
    });
    expect(res).toEqual({ ok: true });
    expect(openPanel).toHaveBeenCalledTimes(1);
    expect(openPanel).toHaveBeenCalledWith("ws_1", "tsk_42", {});
  });

  it("returns missing_workspace without throwing when workspaceId is empty", () => {
    const openPanel = vi.fn();
    const res = openReviewBriefPanel({
      workspaceId: "  ",
      taskId: "tsk_42",
      openPanel,
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe("missing_workspace");
      expect(res.message).toContain("工作区");
    }
    expect(openPanel).not.toHaveBeenCalled();
  });

  it("returns open_failed when openPanel is absent or throws", () => {
    const absent = openReviewBriefPanel({ workspaceId: "ws_1", taskId: "tsk_42", openPanel: null });
    expect(absent.ok).toBe(false);
    if (!absent.ok) expect(absent.reason).toBe("open_failed");

    const thrown = openReviewBriefPanel({
      workspaceId: "ws_1",
      taskId: "tsk_42",
      openPanel: () => {
        throw new Error("workspace not found");
      },
    });
    expect(thrown.ok).toBe(false);
    if (!thrown.ok) {
      expect(thrown.reason).toBe("open_failed");
      expect(thrown.message).toContain("workspace not found");
    }
  });
});

describe("formatReviewPanelTitle", () => {
  it("prefers taskTitle, falls back to briefTitle, and truncates overly long names", () => {
    expect(formatReviewPanelTitle({ taskTitle: "用量趋势", briefTitle: "简报标题", taskId: "tsk_1" })).toBe(
      "Folio 审阅 · 用量趋势",
    );
    expect(formatReviewPanelTitle({ taskTitle: "", briefTitle: "方案确认", taskId: "tsk_1" })).toBe(
      "Folio 审阅 · 方案确认",
    );
    expect(formatReviewPanelTitle({ taskTitle: "", briefTitle: "", taskId: "tsk_1" })).toBe("Folio 审阅");
    const longTitle = formatReviewPanelTitle({
      taskTitle: "这是一个非常非常非常非常非常非常非常长的任务标题用于测试截断逻辑",
      taskId: "tsk_1",
    });
    expect(longTitle.startsWith("Folio 审阅 · ")).toBe(true);
    expect(longTitle.endsWith("…")).toBe(true);
    expect(longTitle.length).toBeLessThan(40);
  });
});

describe("resolveReviewPanelLayout", () => {
  it("reflows by actual panel width even on desktop", () => {
    expect(resolveReviewPanelLayout(760, false)).toEqual({
      isNarrow: false,
      padding: 16,
      headerWrap: false,
    });
    expect(resolveReviewPanelLayout(480, false)).toEqual({
      isNarrow: true,
      padding: 16,
      headerWrap: false,
    });
    expect(resolveReviewPanelLayout(380, false)).toEqual({
      isNarrow: true,
      padding: 12,
      headerWrap: true,
    });
    expect(resolveReviewPanelLayout(null, true)).toEqual({
      isNarrow: true,
      padding: 12,
      headerWrap: true,
    });
    expect(resolveReviewPanelLayout(null, false)).toEqual({
      isNarrow: false,
      padding: 16,
      headerWrap: false,
    });
  });
});

describe("findConversationTabId", () => {
  it("prefers the focused main pane agent tab and ignores non-agent tabs", () => {
    const id = findConversationTabId(
      {
        focusedPaneId: "pane_1",
        panes: [
          { id: "pane_1", kind: "main", tabIds: ["tab_a"], activeTabId: "tab_a" },
          { id: "pane_2", kind: "main", tabIds: ["tab_review"], activeTabId: "tab_review" },
        ],
        tabs: [
          {
            id: "tab_a",
            paneId: "pane_1",
            panelId: "paseo/agent",
            params: { agentId: "agt_1" },
            locations: ["workspace"],
            title: "Chat",
            modified: false,
          },
          {
            id: "tab_review",
            paneId: "pane_2",
            panelId: "folio/review-brief",
            params: { taskId: "tsk_1" },
            locations: ["workspace"],
            title: "Folio 审阅",
            modified: false,
          },
        ],
      },
      "tab_review",
    );
    expect(id).toBe("tab_a");
  });

  it("returns null when no conversation tab exists", () => {
    expect(
      findConversationTabId({
        focusedPaneId: "pane_1",
        panes: [{ id: "pane_1", kind: "main", tabIds: ["tab_r"], activeTabId: "tab_r" }],
        tabs: [
          {
            id: "tab_r",
            paneId: "pane_1",
            panelId: "folio/review-brief",
            params: { taskId: "tsk_1" },
            locations: ["workspace"],
            title: "Folio 审阅",
            modified: false,
          },
        ],
      }),
    ).toBeNull();
  });
});

describe("resolveReviewPanelBodyState", () => {
  const sampleBrief = { id: "brf_1", title: "用量趋势", rev: 2, stageName: "界面设计与确认" };
  const sampleReceipt = { tone: "success" as const, message: "已通过", secondary: "已同步" };

  it("prioritizes active brief, then decided receipt, then error, stale, and empty", () => {
    expect(
      resolveReviewPanelBodyState({
        isLoading: false,
        isError: false,
        isDegraded: false,
        hasActiveBrief: true,
        receipt: null,
        lastSeenBrief: sampleBrief,
      }),
    ).toBe("active_brief");

    expect(
      resolveReviewPanelBodyState({
        isLoading: false,
        isError: false,
        isDegraded: false,
        hasActiveBrief: false,
        receipt: sampleReceipt,
        localResolution: {
          briefId: "brf_1",
          rev: 2,
          action: "approve",
          stageName: "界面设计与确认",
          briefTitle: "用量趋势",
        },
        lastSeenBrief: sampleBrief,
      }),
    ).toBe("decided");

    expect(
      resolveReviewPanelBodyState({
        isLoading: false,
        isError: false,
        isDegraded: false,
        hasActiveBrief: false,
        receipt: null,
        lastSeenBrief: sampleBrief,
      }),
    ).toBe("stale");

    expect(
      resolveReviewPanelBodyState({
        isLoading: false,
        isError: false,
        isDegraded: false,
        hasActiveBrief: false,
        receipt: null,
        lastSeenBrief: null,
      }),
    ).toBe("empty");

    expect(
      resolveReviewPanelBodyState({
        isLoading: false,
        isError: false,
        isDegraded: true,
        hasActiveBrief: false,
        receipt: null,
        lastSeenBrief: null,
      }),
    ).toBe("error");

    expect(
      resolveReviewPanelBodyState({
        isLoading: true,
        isError: false,
        isDegraded: false,
        hasActiveBrief: false,
        receipt: null,
        lastSeenBrief: null,
      }),
    ).toBe("loading");
  });

  it("locks locally resolved brief even when cached activeBrief is still pending and after receipt dismiss", () => {
    const sampleBrief = { id: "brf_1", title: "用量趋势", rev: 2, stageName: "界面设计与确认" };
    const resolution = { briefId: "brf_1", rev: 2, action: "approve" as const, stageName: "界面设计与确认", briefTitle: "用量趋势" };

    expect(
      resolveReviewPanelBodyState({
        isLoading: false,
        isError: true,
        isDegraded: false,
        hasActiveBrief: true,
        activeBriefMatchesLocalResolution: true,
        receipt: null,
        localResolution: resolution,
        lastSeenBrief: sampleBrief,
      }),
    ).toBe("decided");

    // Dismissing receipt keeps localResolution so it NEVER falsely claims external handling.
    expect(
      resolveReviewPanelBodyState({
        isLoading: false,
        isError: false,
        isDegraded: false,
        hasActiveBrief: false,
        receipt: null,
        localResolution: resolution,
        lastSeenBrief: sampleBrief,
      }),
    ).toBe("decided");
  });
});

describe("planReviewPanelPlacement & origin return (#C5)", () => {
  it("moves existing tab out of same pane when reopening after widening", () => {
    const plan = planReviewPanelPlacement(
      {
        panes: [{ id: "p_main", kind: "main", tabIds: ["tab_chat", "tab_rev"], activeTabId: "tab_chat" }],
        tabs: [
          { id: "tab_chat", paneId: "p_main", panelId: "paseo/agent", params: { agentId: "agt_B" }, locations: ["workspace"], title: "B", modified: false },
          { id: "tab_rev", paneId: "p_main", panelId: "folio/review-brief", params: { taskId: "tsk_1" }, locations: ["workspace"], title: "Rev", modified: true },
        ],
      },
      { taskId: "tsk_1", sourceAgentId: "agt_B", compact: false },
    );
    expect(plan).toEqual({
      kind: "reveal_and_move",
      existingTabId: "tab_rev",
      placement: { type: "split", paneId: "p_main", side: "right" },
    });
  });

  it("splits beside right-side conversation instead of reusing its pane", () => {
    const plan = planReviewPanelPlacement(
      {
        panes: [
          { id: "p_left", kind: "main", tabIds: ["tab_other"], activeTabId: "tab_other" },
          { id: "p_right", kind: "main", tabIds: ["tab_chat_r"], activeTabId: "tab_chat_r" },
        ],
        tabs: [
          { id: "tab_other", paneId: "p_left", panelId: "paseo/agent", params: { agentId: "agt_A" }, locations: ["workspace"], title: "A", modified: false },
          { id: "tab_chat_r", paneId: "p_right", panelId: "paseo/agent", params: { agentId: "agt_R" }, locations: ["workspace"], title: "R", modified: false },
        ],
      },
      { taskId: "tsk_1", sourceAgentId: "agt_R", compact: false },
    );
    expect(plan).toEqual({
      kind: "open_and_ensure_split",
      sourcePaneId: "p_right",
      placement: { type: "split", paneId: "p_right", side: "right" },
    });
  });

  it("returns not_in_workspace for embedded AgentChat outside workspace tabs", () => {
    const plan = planReviewPanelPlacement(
      {
        panes: [{ id: "p_main", kind: "main", tabIds: ["tab_a"], activeTabId: "tab_a" }],
        tabs: [
          { id: "tab_a", paneId: "p_main", panelId: "paseo/agent", params: { agentId: "agt_A" }, locations: ["workspace"], title: "A", modified: false },
        ],
      },
      { taskId: "tsk_1", sourceAgentId: "agt_embedded", compact: false },
    );
    expect(plan).toEqual({ kind: "not_in_workspace" });
  });

  it("returns to exact origin chat_B in single-pane dual-conversation layout", () => {
    const id = findConversationTabId(
      {
        focusedPaneId: "p_main",
        panes: [{ id: "p_main", kind: "main", tabIds: ["chat_A", "chat_B", "tab_rev"], activeTabId: "tab_rev" }],
        tabs: [
          { id: "chat_A", paneId: "p_main", panelId: "paseo/agent", params: { agentId: "agt_A" }, locations: ["workspace"], title: "A", modified: false },
          { id: "chat_B", paneId: "p_main", panelId: "paseo/agent", params: { agentId: "agt_B" }, locations: ["workspace"], title: "B", modified: false },
          { id: "tab_rev", paneId: "p_main", panelId: "folio/review-brief", params: { taskId: "tsk_1", sourceAgentId: "agt_B" }, locations: ["workspace"], title: "Rev", modified: false },
        ],
      },
      "tab_rev",
      "agt_B",
    );
    expect(id).toBe("chat_B");
  });
});

describe("composer draft, cross-rev guard, and receipt visibility (#C5)", () => {
  it("counts unstaged composer body and quote as unsaved drafts", () => {
    expect(
      summarizeUnsavedDraft({ draftAnnotations: [], draftChoices: {}, note: "", composerBody: "未暂存批注" }).hasDraft,
    ).toBe(true);
    expect(
      summarizeUnsavedDraft({ draftAnnotations: [], draftChoices: {}, note: "", composerQuote: "引用片段" }).hasDraft,
    ).toBe(true);
    expect(
      summarizeUnsavedDraft({ draftAnnotations: [], draftChoices: {}, note: "", composerBody: "   " }).hasDraft,
    ).toBe(false);
  });

  it("detects cross-revision draft mismatch and prunes removed decision options", () => {
    expect(hasCrossRevisionDraftMismatch({ hasDraft: true, draftBaseRev: 1, latestRev: 2 })).toBe(true);
    expect(hasCrossRevisionDraftMismatch({ hasDraft: false, draftBaseRev: 1, latestRev: 2 })).toBe(false);
    expect(hasCrossRevisionDraftMismatch({ hasDraft: true, draftBaseRev: 2, latestRev: 2 })).toBe(false);

    const pruned = pruneChoicesForDecisions(
      { d1: { optionId: "o1", note: "ok" }, d2: { optionId: "removed", note: "" } },
      [{ id: "d1", prompt: "Q1", options: [{ id: "o1", label: "Opt 1", pros: [], cons: [] }] }],
    );
    expect(pruned).toEqual({ d1: { optionId: "o1", note: "ok" } });
  });

  it("hides ask receipt once brief is no longer active or a newer revision arrives", () => {
    const askRec = {
      briefId: "brf_1",
      rev: 1,
      action: "ask" as const,
      stageName: "设计",
      briefTitle: "T",
      receipt: { tone: "success" as const, message: "已发送追问", secondary: "" },
    };
    expect(shouldShowPanelReceipt({ receiptRecord: askRec, bodyKind: "active_brief", activeBrief: { id: "brf_1", latestRev: 1 } })).toBe(true);
    expect(shouldShowPanelReceipt({ receiptRecord: askRec, bodyKind: "active_brief", activeBrief: { id: "brf_1", latestRev: 2 } })).toBe(false);
    expect(shouldShowPanelReceipt({ receiptRecord: askRec, bodyKind: "stale", activeBrief: null })).toBe(false);
  });
});
