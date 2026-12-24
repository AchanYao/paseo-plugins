import { describe, expect, it, vi } from "vitest";
import {
  canShowChatSelectionAction,
  createSelectionDraftStore,
  extractSelectionTitleDraft,
  FOLIO_CHAT_SELECTION_ACTION_ICON,
  FOLIO_CHAT_SELECTION_ACTION_ID,
  FOLIO_CHAT_SELECTION_ACTION_TITLE,
  formatSelectionSourceBanner,
  registerFolioChatSelectionAction,
  SELECTION_TITLE_MAX_LENGTH,
  selectionSourceFields,
  type FolioChatSelectionActionContribution,
  type FolioChatSelectionContext,
} from "../client/chat-selection.js";
import {
  resolveEffectiveConversation,
  resolveSelectionDraftTransition,
} from "../client/create-panel-state.js";

function makeContext(overrides: Partial<FolioChatSelectionContext> = {}): FolioChatSelectionContext {
  return {
    host: { id: "host-mac", label: "Mac 本机" },
    workspaceId: "wks-pane-b",
    workspace: {
      id: "wks-pane-b",
      hostId: "host-mac",
      name: "paseo-plugins",
      title: null,
      directory: "/work/paseo-plugins",
      branch: "feat/selection",
    },
    agentId: "agt-unfocused-pane-b-1234",
    agent: {
      id: "agt-unfocused-pane-b-1234",
      title: "副窗格排查会话",
      background: false,
      labels: {},
    },
    selection: {
      text: "  ## 修复分屏划词错绑\n\n详细说明第二行\n- 子项一  ",
      role: "assistant",
      messageId: "msg_real_1",
      streamMessageId: "stream_fallback_1",
      rowId: "row_1",
    },
    ...overrides,
  };
}

describe("extractSelectionTitleDraft", () => {
  it("extracts the first meaningful line and strips common Markdown prefixes", () => {
    expect(extractSelectionTitleDraft("## 修复分屏划词错绑\n\n第二行正文")).toBe("修复分屏划词错绑");
    expect(extractSelectionTitleDraft("> **重点结论**：需要补充单测")).toBe("重点结论：需要补充单测");
    expect(extractSelectionTitleDraft("- [ ] `client.addChatSelectionAction` 对接")).toBe(
      "client.addChatSelectionAction 对接",
    );
    expect(extractSelectionTitleDraft("1.   多空白\t  标题\n后续")).toBe("多空白 标题");
    expect(extractSelectionTitleDraft("* 斜体与__粗体__标题")).toBe("斜体与粗体标题");
  });

  it("skips empty lines, horizontal rules, and code fence markers", () => {
    expect(extractSelectionTitleDraft("\n---\n```ts\nconst fix = true;\n```")).toBe("const fix = true;");
    expect(extractSelectionTitleDraft("   \n\t\n")).toBe("");
  });

  it("truncates titles longer than 60 characters with ellipsis", () => {
    const long = "啊".repeat(80);
    const title = extractSelectionTitleDraft(long);
    expect(title.length).toBe(SELECTION_TITLE_MAX_LENGTH);
    expect(title.endsWith("…")).toBe(true);
  });
});

describe("selection draft store", () => {
  it("saves trimmed multiline description, prefers messageId over streamMessageId, and enforces capacity", () => {
    let seq = 0;
    const store = createSelectionDraftStore({ maxEntries: 2, makeId: () => `draft_${++seq}` });

    const first = store.save(makeContext());
    expect(first.draftId).toBe("draft_1");
    expect(first.title).toBe("修复分屏划词错绑");
    expect(first.description).toBe("## 修复分屏划词错绑\n\n详细说明第二行\n- 子项一");
    expect(first.source).toEqual({
      hostId: "host-mac",
      hostLabel: "Mac 本机",
      workspaceId: "wks-pane-b",
      workspaceName: "paseo-plugins",
      workspaceBranch: "feat/selection",
      workspaceDirectory: "/work/paseo-plugins",
      agentId: "agt-unfocused-pane-b-1234",
      agentTitle: "副窗格排查会话",
      selectionRole: "assistant",
      selectionMessageId: "msg_real_1",
    });

    const second = store.save(
      makeContext({
        selection: {
          text: "用户补充要求",
          role: "user",
          messageId: null,
          streamMessageId: "stream_only_2",
          rowId: null,
        },
      }),
    );
    expect(second.source.selectionRole).toBe("user");
    expect(second.source.selectionMessageId).toBe("stream_only_2");

    const third = store.save(makeContext({ selection: { text: "第三条", role: "user", messageId: null, streamMessageId: null, rowId: null } }));
    expect(store.size()).toBe(2);
    expect(store.get(first.draftId)).toBeNull();
    expect(store.get(second.draftId)?.title).toBe("用户补充要求");
    expect(store.consume(third.draftId)?.title).toBe("第三条");
    expect(store.get(third.draftId)).toBeNull();

    store.clear();
    expect(store.size()).toBe(0);
  });
});

describe("chat selection action registration and graceful degradation", () => {
  it("shows only for non-empty selection with an available workspace", () => {
    expect(canShowChatSelectionAction(makeContext())).toBe(true);
    expect(canShowChatSelectionAction(makeContext({ workspace: null }))).toBe(false);
    expect(
      canShowChatSelectionAction(
        makeContext({
          selection: { text: "   \n  ", role: "assistant", messageId: null, streamMessageId: null, rowId: null },
        }),
      ),
    ).toBe(false);
  });

  it("no-ops cleanly when host lacks addChatSelectionAction", () => {
    const store = createSelectionDraftStore();
    const stopMissing = registerFolioChatSelectionAction({}, store);
    expect(() => stopMissing()).not.toThrow();

    const stopNonFn = registerFolioChatSelectionAction(
      { addChatSelectionAction: undefined },
      store,
    );
    expect(() => stopNonFn()).not.toThrow();
  });

  it("registers Add Folio, opens create-task beside the selected workspace, and cleans up", async () => {
    let registered: FolioChatSelectionActionContribution | null = null;
    const remove = vi.fn();
    const open = vi.fn();
    const store = createSelectionDraftStore({ makeId: () => "draft_fixed" });

    const stop = registerFolioChatSelectionAction(
      {
        addChatSelectionAction(contribution) {
          registered = contribution;
          return remove;
        },
      },
      store,
    );

    expect(registered).not.toBeNull();
    expect(registered!.id).toBe(FOLIO_CHAT_SELECTION_ACTION_ID);
    expect(registered!.title).toBe(FOLIO_CHAT_SELECTION_ACTION_TITLE);
    expect(registered!.icon).toBe(FOLIO_CHAT_SELECTION_ACTION_ICON);

    const ctx = makeContext();
    expect(registered!.when?.(ctx)).toBe(true);
    expect(registered!.when?.(makeContext({ workspace: null }))).toBe(false);

    await registered!.onSelect({
      ...ctx,
      workspaceLayout: { open },
    });

    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(
      { panelId: "create-task", params: { draftId: "draft_fixed" } },
      { placement: { type: "beside" } },
    );
    expect(store.get("draft_fixed")?.source.agentId).toBe("agt-unfocused-pane-b-1234");

    stop();
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("throws a clear Chinese error when workspaceLayout is unavailable or selection is empty", () => {
    let registered: FolioChatSelectionActionContribution | null = null;
    const store = createSelectionDraftStore();
    registerFolioChatSelectionAction(
      {
        addChatSelectionAction(contribution) {
          registered = contribution;
          return () => {};
        },
      },
      store,
    );

    expect(() =>
      registered!.onSelect({
        ...makeContext(),
        workspaceLayout: null,
      }),
    ).toThrow(/工作区不可用/);

    expect(() =>
      registered!.onSelect({
        ...makeContext({
          selection: { text: "  ", role: "user", messageId: null, streamMessageId: null, rowId: null },
        }),
        workspaceLayout: { open: vi.fn() },
      }),
    ).toThrow(/选区内容为空/);
    expect(store.size()).toBe(0);
  });
});

describe("selection provenance formatting and split-pane locking", () => {
  it("formats compact source banner and falls back to short agentId when title is absent", () => {
    const store = createSelectionDraftStore();
    const draft = store.save(makeContext());
    expect(formatSelectionSourceBanner(draft.source)).toBe(
      "副窗格排查会话 · 助手消息 · paseo-plugins/feat/selection · Mac 本机",
    );
    expect(
      formatSelectionSourceBanner({
        agentId: "agt-1234567890abcdef",
        selectionRole: "user",
        workspaceName: "repo",
      }),
    ).toBe("agt-1234… · 用户消息 · repo");
  });

  it("builds task source fields strictly from the locked selection snapshot", () => {
    const store = createSelectionDraftStore();
    const draft = store.save(makeContext());
    expect(
      selectionSourceFields(draft.source, {
        id: "wks-other-focused",
        name: "wrong-workspace",
        branch: "wrong-branch",
        directory: "/wrong/dir",
      }),
    ).toEqual({
      hostId: "host-mac",
      hostLabel: "Mac 本机",
      workspaceId: "wks-pane-b",
      workspaceName: "paseo-plugins",
      workspaceBranch: "feat/selection",
      workspacePath: "/work/paseo-plugins",
      agentId: "agt-unfocused-pane-b-1234",
      agentTitle: "副窗格排查会话",
      selectionRole: "assistant",
      selectionMessageId: "msg_real_1",
    });
  });

  it("handles repeated selection refreshes, /folio resets, and missing drafts", () => {
    const store = createSelectionDraftStore({ makeId: () => "draft_next" });
    const draft = store.save(makeContext());

    expect(
      resolveSelectionDraftTransition({
        params: { draftId: draft.draftId, projectId: "prj_1", templateId: "tpl_1" },
        store,
      }),
    ).toEqual({
      mode: "apply-draft",
      draft,
      projectId: "prj_1",
      templateChoice: "tpl_1",
    });

    // Opened via /folio or Command Center (no draftId): clears any previous lock.
    expect(resolveSelectionDraftTransition({ params: {}, store })).toEqual({
      mode: "clear-lock",
      projectId: "",
      templateChoice: null,
    });

    // Reloaded after draft expired from memory: falls back cleanly.
    expect(
      resolveSelectionDraftTransition({
        params: { draftId: "draft_expired" },
        store,
      }),
    ).toEqual({
      mode: "clear-lock",
      projectId: "",
      templateChoice: null,
    });
  });

  it("locks effective conversation to the selected pane instead of falling back to focused pane", () => {
    const store = createSelectionDraftStore();
    const draft = store.save(makeContext());

    // Archived/missing locked agent must NOT fall back to workspace focused conversation.
    expect(
      resolveEffectiveConversation({
        lockedSelection: draft.source,
        lockedAgent: null,
        workspaceConversationAgentId: "agt-focused-pane-a",
        workspaceConversationAgent: { id: "agt-focused-pane-a", title: "主窗格", background: false, labels: {} },
      }),
    ).toEqual({
      agentId: "agt-unfocused-pane-b-1234",
      agentTitle: "副窗格排查会话",
      agentForEligibility: null,
      isLocked: true,
    });

    // Unlocked mode uses the workspace conversation as before.
    const focused = { id: "agt-focused-pane-a", title: "主窗格", background: false, labels: {} };
    expect(
      resolveEffectiveConversation({
        lockedSelection: null,
        lockedAgent: null,
        workspaceConversationAgentId: "agt-focused-pane-a",
        workspaceConversationAgent: focused,
      }),
    ).toEqual({
      agentId: "agt-focused-pane-a",
      agentTitle: "主窗格",
      agentForEligibility: focused,
      isLocked: false,
    });
  });
});
