import { describe, expect, it } from "vitest";
import {
  canvasHandoffPreflightInputSchema,
  canvasHandoffSubmitInputSchema,
  type CanvasHandoffOperation,
  type CanvasHandoffSelection,
} from "../shared/handoff.js";
import { createHandoffLaunchStore } from "../client/handoff-draft.js";
import {
  changeHandoffSelectionVersion,
  effectiveHandoffNotes,
  formatHandoffSourceLabel,
  handoffCandidatesQueryKey,
  handoffEvaluationMap,
  handoffFooterCountLabel,
  handoffOperationCanAbandon,
  handoffOperationCanReconcile,
  handoffOperationCanStart,
  handoffOperationCanStartNew,
  handoffOperationCanRetryStart,
  handoffOperationCanRetryUploads,
  handoffOperationHeadline,
  handoffOperationNotices,
  handoffOperationStartStatus,
  handoffOperationWakeStatus,
  handoffPreflightQueryKey,
  handoffSelectionSignature,
  handoffStartIntentLabel,
  handoffSourceKey,
  matchHandoffPreflight,
  mergePersistedHandoffSubmission,
  readPersistedHandoffSubmission,
  removeHandoffSelection,
  resolveHandoffCardBlock,
  resolveHandoffSource,
  resolveHandoffStartIntent,
  resolveHandoffSubmitState,
  selectionFromLaunch,
  shouldClearPersistedHandoffSubmission,
  sortHandoffSelections,
  toggleHandoffNotes,
  toggleHandoffOriginalAsset,
  upsertHandoffSelection,
  type HandoffPreflightReady,
} from "../client/handoff-logic.js";

const source = {
  hostId: "host-1",
  hostLabel: "Mac",
  workspaceId: "wks-1",
  workspaceName: "paseo-plugins",
  workspaceBranch: "main",
  workspaceDirectory: "/repo",
  agentId: "agt-a",
  agentTitle: "海岛专题",
};

function selection(overrides: Partial<CanvasHandoffSelection> = {}): CanvasHandoffSelection {
  return {
    cardId: "crd_A17",
    version: 2,
    includeNotes: false,
    originalAssetIds: [],
    ...overrides,
  };
}

function readyPreflight(overrides: Partial<HandoffPreflightReady> = {}): HandoffPreflightReady {
  return {
    state: "ready",
    preflightGeneration: 1,
    source: { workspaceId: "wks-1", agentId: "agt-a" },
    cards: [
      {
        cardId: "crd_A17",
        title: "岛屿行记",
        version: 2,
        state: "ready",
        htmlByteLength: 1_500_000,
        imageCount: 2,
        openNoteCount: 2,
        originalImages: [],
      },
    ],
    files: [
      {
        kind: "html",
        cardId: "crd_A17",
        version: 2,
        filename: "crd_A17-v2.html",
        mimeType: "text/html",
        byteLength: 1_500_000,
      },
    ],
    snapshotDigest: "dig_1",
    confirmationId: "a5522ebd-b576-4d2d-8f87-adfed029f1db",
    ...overrides,
  };
}

type HandoffOperationFixture = Omit<CanvasHandoffOperation, "startState"> & {
  startState: CanvasHandoffOperation["startState"] | "observed" | "forbidden";
  closed?: boolean;
};

function operation(overrides: Partial<HandoffOperationFixture> = {}): CanvasHandoffOperation {
  const fixture: HandoffOperationFixture = {
    handoffId: "hnd_1",
    clientSubmissionId: "sub_1",
    source: { workspaceId: "wks-1", agentId: "agt-a", agentTitle: "海岛专题", workspaceName: "paseo-plugins" },
    site: { displayUrl: "https://folio.example", projectName: "海岸编辑部" },
    title: "岛屿行记",
    taskId: "tsk_1",
    taskUrl: "https://folio.example/tasks/tsk_1",
    createState: "created",
    files: [
      {
        kind: "html",
        cardId: "crd_A17",
        version: 2,
        filename: "crd_A17-v2.html",
        mimeType: "text/html",
        byteLength: 1_500_000,
        status: "uploaded",
        attachmentId: "att_1",
      },
    ],
    willStart: true,
    wakeRequested: true,
    startState: "started",
    wakeState: "registered",
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:00.000Z",
    ...overrides,
  };
  // Typed terminal flags/start states land with the shared contract update.
  return fixture as CanvasHandoffOperation;
}

describe("handoff launch store", () => {
  it("stores source/card/version/title as a one-shot draft with bounded capacity", () => {
    let now = 1000;
    let counter = 0;
    const store = createHandoffLaunchStore({
      maxEntries: 2,
      ttlMs: 100,
      now: () => now,
      nextDraftId: () => `d${++counter}`,
    });
    const first = store.save({ storageGeneration: "gen_A", source: { ...source, hostLabel: "  " }, card: { cardId: "crd_1", title: " 首页 ", version: 2 } });
    expect(first.draftId).toBe("d1");
    expect(first.source.hostLabel).toBeUndefined();
    expect(first.card).toEqual({ cardId: "crd_1", title: "首页", version: 2 });
    expect(store.size()).toBe(1);

    const second = store.save({ storageGeneration: "gen_A", source, card: { cardId: "crd_2", title: "详情", version: 1 } });
    now += 10;
    const third = store.save({ storageGeneration: "gen_A", source, card: { cardId: "crd_3", title: "列表", version: 3 } });
    expect(store.size()).toBe(2);
    expect(store.get(first.draftId)).toBeNull();
    expect(store.get(second.draftId)?.card.cardId).toBe("crd_2");
    expect(store.get(third.draftId)?.card.cardId).toBe("crd_3");

    // One-shot: first consume returns the draft, second returns null.
    expect(store.consume(third.draftId)?.card.cardId).toBe("crd_3");
    expect(store.consume(third.draftId)).toBeNull();
    expect(store.get(third.draftId)).toBeNull();

    // TTL expiry prunes stale drafts.
    now += 500;
    expect(store.get(second.draftId)).toBeNull();

    expect(() =>
      store.save({ storageGeneration: "gen_A", source, card: { cardId: "crd_4", title: "x", version: 0 } }),
    ).toThrow();
  });

  it("turns a launch draft into an explicit-version selection with notes off and no originals", () => {
    const draft = {
      draftId: "d1",
      storageGeneration: "gen_A",
      source,
      card: { cardId: "crd_1", title: "首页", version: 2 },
      createdAt: 1,
    };
    expect(selectionFromLaunch(draft)).toEqual({
      cardId: "crd_1",
      version: 2,
      includeNotes: false,
      originalAssetIds: [],
    });
  });
});

describe("handoff source resolution (native focus, no agentRefs fallback)", () => {
  const base = {
    host: { id: "host-1", label: "Mac" },
    workspaceId: "wks-1",
    workspace: { id: "wks-1", hostId: "host-1", name: "paseo-plugins", title: null, branch: "main", directory: "/repo" },
  };

  it("locks to the focused layout agent when eligible", () => {
    const result = resolveHandoffSource({
      ...base,
      layoutAgentId: "agt-a",
      agent: { id: "agt-a", workspaceId: "wks-1", hostId: "host-1", title: "海岛专题", background: false, labels: {} },
    });
    expect(result.state).toBe("ready");
    if (result.state === "ready") {
      expect(result.source).toMatchObject({
        hostId: "host-1",
        workspaceId: "wks-1",
        agentId: "agt-a",
        agentTitle: "海岛专题",
        workspaceName: "paseo-plugins",
      });
      expect(formatHandoffSourceLabel(result.source)).toBe("海岛专题 · paseo-plugins");
      expect(handoffSourceKey(result.source)).not.toBe(handoffSourceKey({ ...result.source, agentId: "agt-b" }));
    }
  });

  it("rejects missing focus, cwd_*, background, archived, stage labels, and cross-workspace/host agents", () => {
    const cases: Array<[string | null, Record<string, unknown> | null]> = [
      [null, { id: "agt-a" }],
      ["cwd_123", { id: "cwd_123", workspaceId: "wks-1" }],
      ["agt-a", { id: "agt-a", workspaceId: "wks-1", background: true }],
      ["agt-a", { id: "agt-a", workspaceId: "wks-1", archivedAt: "2026-12-01T00:00:00.000Z" }],
      ["agt-a", { id: "agt-a", workspaceId: "wks-1", labels: { "folio.task_id": "tsk_1" } }],
      ["agt-a", { id: "agt-a", workspaceId: "wks-other" }],
      ["agt-a", { id: "agt-a", workspaceId: "wks-1", hostId: "host-other" }],
    ];
    for (const [layoutAgentId, agent] of cases) {
      const result = resolveHandoffSource({ ...base, layoutAgentId, agent: agent as never });
      expect(result.state).toBe("unavailable");
    }
    const wrongHost = resolveHandoffSource({
      ...base,
      workspace: { ...base.workspace, hostId: "host-other" },
      layoutAgentId: "agt-a",
      agent: { id: "agt-a", workspaceId: "wks-1" },
    });
    expect(wrongHost.state).toBe("unavailable");
  });
});

describe("selection operations", () => {
  it("keeps one explicit version per card, resets opt-ins on version change, and toggles per-card notes/originals", () => {
    let selections: CanvasHandoffSelection[] = [];
    selections = upsertHandoffSelection(selections, selection({ includeNotes: true }));
    selections = upsertHandoffSelection(selections, selection({ cardId: "crd_B", version: 1 }));
    expect(sortHandoffSelections(selections).map((item) => item.cardId)).toEqual(["crd_A17", "crd_B"]);

    // Version change resets notes and original-image fallback for that card only.
    selections = sortHandoffSelections([
      changeHandoffSelectionVersion(selections[0]!, 3),
      toggleHandoffNotes(selections, "crd_B")[1]!,
    ]);
    const changed = selections.find((item) => item.cardId === "crd_A17")!;
    expect(changed).toEqual({ cardId: "crd_A17", version: 3, includeNotes: false, originalAssetIds: [] });
    expect(selections.find((item) => item.cardId === "crd_B")?.includeNotes).toBe(true);

    selections = toggleHandoffOriginalAsset(selections, "crd_A17", "ast_2");
    selections = toggleHandoffOriginalAsset(selections, "crd_A17", "ast_1");
    expect(selections.find((item) => item.cardId === "crd_A17")?.originalAssetIds).toEqual(["ast_1", "ast_2"]);
    // Stable signature regardless of insertion order.
    expect(handoffSelectionSignature([...selections].reverse())).toBe(handoffSelectionSignature(selections));

    selections = removeHandoffSelection(selections, "crd_A17");
    expect(selections.map((item) => item.cardId)).toEqual(["crd_B"]);
  });
});

describe("preflight card blocking and submit gating", () => {
  const evaluationOverLimit = {
    cardId: "crd_A17",
    title: "岛屿行记",
    version: 2,
    state: "over_limit" as const,
    htmlByteLength: 24_000_000,
    imageCount: 3,
    openNoteCount: 1,
    originalImages: [
      { assetId: "ast_1", filename: "海岬.png", eligible: true, byteLength: 1_000_000 },
      { assetId: "ast_2", filename: "灯塔.webp", eligible: true, byteLength: 2_000_000 },
      { assetId: "ast_3", filename: "海图.png", eligible: false, reason: "超过 8 MiB" },
    ],
  };
  const evaluationBroken = {
    cardId: "crd_A17",
    title: "岛屿行记",
    version: 2,
    state: "broken" as const,
    message: "缺少「海岬.png」",
    openNoteCount: 0,
    originalImages: [],
  };

  it("blocks over-limit HTML until explicit eligible originals are chosen and rejects ineligible ids", () => {
    const none = selection();
    expect(resolveHandoffCardBlock(none, evaluationOverLimit).blocked).toBe(true);
    expect(resolveHandoffCardBlock(none, evaluationOverLimit).message).toContain("2 MiB");
    expect(resolveHandoffCardBlock(selection({ originalAssetIds: ["ast_1"] }), evaluationOverLimit).blocked).toBe(false);
    expect(resolveHandoffCardBlock(selection({ originalAssetIds: ["ast_3"] }), evaluationOverLimit).blocked).toBe(true);
    expect(resolveHandoffCardBlock(selection({ originalAssetIds: ["ast_1", "ast_3"] }), evaluationOverLimit).blocked).toBe(true);
  });

  it("blocks broken versions and accepts only explicitly eligible originals returned under ready", () => {
    expect(resolveHandoffCardBlock(selection(), evaluationBroken)).toMatchObject({ blocked: true, message: "缺少「海岬.png」" });
    expect(resolveHandoffCardBlock(selection(), null).blocked).toBe(true);
    const ready = readyPreflight();
    expect(resolveHandoffCardBlock(selection(), ready.cards[0]).blocked).toBe(false);
    const readyWithOriginals = {
      ...ready.cards[0]!,
      originalImages: [
        { assetId: "ast_1", filename: "海岬.png", eligible: true },
        { assetId: "ast_2", filename: "灯塔.webp", eligible: false, reason: "超过 8 MiB" },
      ],
    };
    expect(resolveHandoffCardBlock(selection({ originalAssetIds: ["ast_1"] }), readyWithOriginals).blocked).toBe(false);
    expect(resolveHandoffCardBlock(selection({ originalAssetIds: ["ast_1", "ast_2"] }), readyWithOriginals).blocked).toBe(true);
    expect(resolveHandoffCardBlock(selection({ originalAssetIds: ["ast_9"] }), readyWithOriginals).blocked).toBe(true);
    expect(resolveHandoffCardBlock(selection({ originalAssetIds: ["ast_1"] }), ready.cards[0]).blocked).toBe(true);
    expect(resolveHandoffCardBlock(selection({ version: 1 }), ready.cards[0]).blocked).toBe(true);
  });

  it("notes opt-in only counts when the chosen version has open notes", () => {
    const ready = readyPreflight();
    expect(effectiveHandoffNotes(selection({ includeNotes: true }), ready.cards[0])).toBe(true);
    expect(effectiveHandoffNotes(selection({ includeNotes: true }), { ...ready.cards[0]!, openNoteCount: 0 })).toBe(false);
    expect(effectiveHandoffNotes(selection({ includeNotes: false }), ready.cards[0])).toBe(false);
  });

  it("allows submit only with a fresh, matching, non-empty-digest preflight and no pending/stale/attach state", () => {
    const preflight = readyPreflight();
    const ok = resolveHandoffSubmitState({
      source,
      selections: [selection()],
      preflight,
      preflightProblem: "",
      expectedPreflightGeneration: 1,
      expectedStorageGeneration: "gen_1",
      preflightStorageGeneration: "gen_1",
      title: "岛屿行记",
      attachEnabled: false,
      pendingLaunch: false,
      busy: false,
      staleMessage: "",
    });
    expect(ok.ok).toBe(true);

    const baseSubmit = {
      source,
      selections: [selection()],
      preflight,
      preflightProblem: "",
      expectedPreflightGeneration: 1,
      expectedStorageGeneration: "gen_1",
      preflightStorageGeneration: "gen_1",
      title: "t",
      attachEnabled: false,
      pendingLaunch: false,
      busy: false,
    };
    const cases: Array<[string, Parameters<typeof resolveHandoffSubmitState>[0]]> = [
      ["no source", { ...baseSubmit, source: null }],
      ["no selections", { ...baseSubmit, selections: [] }],
      ["attach", { ...baseSubmit, attachEnabled: true }],
      ["pending launch", { ...baseSubmit, pendingLaunch: true }],
      ["empty title", { ...baseSubmit, title: " " }],
      ["busy", { ...baseSubmit, busy: true }],
      ["stale", { ...baseSubmit, staleMessage: "已变更" }],
      ["old generation", { ...baseSubmit, expectedPreflightGeneration: 2 }],
      ["other source", { ...baseSubmit, source: { ...source, agentId: "agt-b" } }],
      ["empty digest", { ...baseSubmit, preflight: readyPreflight({ snapshotDigest: "" }) }],
      ["problem", { ...baseSubmit, preflightProblem: "缺少令牌" }],
      ["site missing", { ...baseSubmit, siteUrl: "", apiUrl: "https://folio.example" }],
      ["api missing", { ...baseSubmit, siteUrl: "https://folio.example", apiUrl: "" }],
      ["missing current storage", { ...baseSubmit, expectedStorageGeneration: "" }],
      ["missing preflight storage", { ...baseSubmit, preflightStorageGeneration: "" }],
      ["storage changed", { ...baseSubmit, preflightStorageGeneration: "gen_0" }],
    ];
    for (const [name, input] of cases) {
      expect(resolveHandoffSubmitState(input).ok, name).toBe(false);
    }
  });

  it("discards stale preflight results for another source or generation", () => {
    const data = readyPreflight();
    expect(matchHandoffPreflight({ data, source, generation: 1 })).toMatchObject({ state: "ready" });
    expect(matchHandoffPreflight({ data, source, generation: 2 })).toEqual({ state: "loading" });
    expect(matchHandoffPreflight({ data, source: { ...source, agentId: "agt-b" }, generation: 1 })).toEqual({ state: "loading" });
    expect(matchHandoffPreflight({ data: undefined, source, generation: 1 })).toEqual({ state: "loading" });
    expect(matchHandoffPreflight({ data: { state: "missing_token", message: "缺令牌" }, source, generation: 1 })).toEqual({
      state: "problem",
      problem: { state: "missing_token", message: "缺令牌" },
    });
    // Ready preflight with blocking rows may carry an empty digest; submit gating blocks it.
    const blockedReady = readyPreflight({
      cards: [{ ...readyPreflight().cards[0]!, state: "over_limit" }],
      snapshotDigest: "",
    });
    const map = handoffEvaluationMap(blockedReady);
    expect(resolveHandoffCardBlock(selection(), map.crd_A17).blocked).toBe(true);
    expect(blockedReady.snapshotDigest).toBe("");
  });
});

describe("operation retry/reconcile/start/abandon rules", () => {
  it("offers retry uploads only for explicit failures with no unknown/pending and no block", () => {
    const failedOnly = operation({
      files: [
        { ...operation().files[0]!, status: "uploaded" },
        { ...operation().files[0]!, filename: "b.txt", kind: "notes", status: "failed" },
      ],
      startState: "waiting",
    });
    expect(handoffOperationCanRetryUploads(failedOnly)).toBe(true);
    expect(handoffOperationCanRetryStart(failedOnly)).toBe(false);

    const unknownMix = operation({
      files: [
        { ...operation().files[0]!, status: "uploaded" },
        { ...operation().files[0]!, filename: "b.txt", kind: "notes", status: "unknown" },
      ],
    });
    expect(handoffOperationCanRetryUploads(unknownMix)).toBe(false);
    expect(handoffOperationCanReconcile(unknownMix)).toBe(true);
    expect(handoffOperationCanRetryStart(unknownMix)).toBe(false);

    const blocked = operation({ blocked: { reason: "site_changed", message: "站点已变更" }, files: [{ ...operation().files[0]!, status: "failed" }] });
    expect(handoffOperationCanRetryUploads(blocked)).toBe(false);
    // Read-only reconcile stays available for the original task after site/auth changes.
    expect(handoffOperationCanReconcile(blocked)).toBe(true);
  });

  it("offers retry start only when every attachment is uploaded and start explicitly failed", () => {
    const startFailed = operation({ startState: "failed", startMessage: "boom" });
    expect(handoffOperationCanRetryStart(startFailed)).toBe(true);
    expect(handoffOperationCanRetryUploads(startFailed)).toBe(false);

    expect(handoffOperationCanRetryStart(operation({ startState: "started" }))).toBe(false);
    expect(handoffOperationCanRetryStart(operation({ startState: "failed", willStart: false }))).toBe(false);
    expect(
      handoffOperationCanRetryStart(
        operation({ startState: "failed", files: [{ ...operation().files[0]!, status: "failed" }] }),
      ),
    ).toBe(false);
    expect(handoffOperationCanReconcile(operation({ startState: "unknown" }))).toBe(true);
  });

  it("offers explicit original-task start after reconciled waiting uploads without resending files", () => {
    const waiting = operation({ startState: "waiting" });
    expect(handoffOperationCanStart(waiting)).toBe(true);
    expect(handoffOperationCanRetryStart(waiting)).toBe(false);
    expect(handoffOperationCanRetryUploads(waiting)).toBe(false);
    expect(handoffOperationCanStart(operation({ startState: "started" }))).toBe(false);
    expect(
      handoffOperationCanStart(
        operation({
          startState: "waiting",
          files: [{ ...operation().files[0]!, status: "pending" }],
        }),
      ),
    ).toBe(false);
    expect(handoffOperationCanStart(operation({ startState: "waiting", willStart: false }))).toBe(false);
    expect(
      handoffOperationCanStart(
        operation({ startState: "waiting", blocked: { reason: "site_changed", message: "站点已变更" } }),
      ),
    ).toBe(false);
  });

  it("distinguishes observed start, forbidden start, and pending upload counts", () => {
    const observed = operation({ startState: "observed", startMessage: "从原单观察到流程已绑定或运行；未收到启动回执。" });
    expect(handoffOperationStartStatus(observed)).toEqual({ label: "已观测到运行", tone: "ok" });
    expect(handoffOperationCanRetryStart(observed)).toBe(false);
    expect(handoffOperationCanStart(observed)).toBe(false);
    expect(handoffOperationCanReconcile(observed)).toBe(false);
    expect(handoffOperationNotices(observed)).toEqual([]);

    const forbidden = operation({ startState: "forbidden", startMessage: "当前令牌缺少 workflow:write 权限。" });
    expect(handoffOperationStartStatus(forbidden)).toEqual({ label: "无权限启动", tone: "bad" });
    expect(handoffOperationCanRetryStart(forbidden)).toBe(false);
    expect(handoffOperationCanStart(forbidden)).toBe(false);
    expect(handoffOperationNotices(forbidden).some((notice) => notice.text.includes("workflow:write"))).toBe(true);

    const mixedPending = operation({
      startState: "waiting",
      files: [
        { ...operation().files[0]!, status: "uploaded" },
        { ...operation().files[0]!, filename: "b.txt", kind: "notes", status: "failed" },
        { ...operation().files[0]!, filename: "c.txt", kind: "notes", status: "pending" },
      ],
    });
    expect(handoffOperationCanRetryUploads(mixedPending)).toBe(true);
    expect(
      handoffOperationNotices(mixedPending).some(
        (notice) => notice.text.includes("1 件上传失败、1 件尚未上传"),
      ),
    ).toBe(true);
    const pendingOnly = operation({
      startState: "waiting",
      files: [
        { ...operation().files[0]!, status: "uploaded" },
        { ...operation().files[0]!, filename: "c.txt", kind: "notes", status: "pending" },
      ],
    });
    expect(handoffOperationCanRetryUploads(pendingOnly)).toBe(true);
    expect(handoffOperationNotices(pendingOnly).some((notice) => notice.text.includes("1 件尚未上传"))).toBe(true);
  });

  it("allows a new task only for closed operations that discard nothing known or unknown", () => {
    expect(handoffOperationCanStartNew(operation({ closed: true, startState: "started" }))).toBe(true);
    expect(
      handoffOperationCanStartNew(
        operation({ closed: true, willStart: false, startState: "not_requested", wakeState: "not_requested", wakeRequested: false }),
      ),
    ).toBe(true);
    expect(handoffOperationCanStartNew(operation({ startState: "started" }))).toBe(false);
    expect(handoffOperationCanStartNew(operation({ closed: false, startState: "started" }))).toBe(false);
    expect(handoffOperationCanStartNew(operation({ closed: true, startState: "unknown" }))).toBe(false);
    expect(handoffOperationCanStartNew(operation({ closed: true, startState: "waiting" }))).toBe(false);
    expect(handoffOperationCanStartNew(operation({ closed: true, startState: "failed" }))).toBe(false);
    expect(
      handoffOperationCanStartNew(
        operation({
          closed: true,
          startState: "started",
          files: [{ ...operation().files[0]!, status: "unknown" }],
        }),
      ),
    ).toBe(false);
    expect(
      handoffOperationCanStartNew(
        operation({
          closed: true,
          startState: "started",
          wakeRequested: true,
          wakeState: "unknown",
        }),
      ),
    ).toBe(true);
    expect(
      handoffOperationCanStartNew(
        operation({
          closed: true,
          createState: "create_unknown",
          taskId: undefined,
          taskUrl: undefined,
        }),
      ),
    ).toBe(false);
  });

  it("allows explicit abandon only for create_unknown and reports separate create/attachment/start/wake states", () => {
    const lost = operation({ taskId: undefined, taskUrl: undefined, createState: "create_unknown" });
    expect(handoffOperationCanAbandon(lost)).toBe(true);
    expect(handoffOperationHeadline(lost)).toEqual({ tone: "warn", label: "建单待核对" });
    expect(handoffOperationStartStatus(lost)).toMatchObject({ label: "待核对", tone: "warn" });
    expect(handoffOperationCanAbandon(operation())).toBe(false);

    const ok = operation();
    expect(handoffOperationHeadline(ok)).toEqual({ tone: "ok", label: "Folio 任务已创建" });
    expect(handoffOperationStartStatus(ok)).toEqual({ label: "已启动", tone: "ok" });
    expect(handoffOperationWakeStatus(ok)).toEqual({ label: "已登记", tone: "ok" });
    expect(handoffOperationNotices(ok)).toEqual([]);

    expect(handoffOperationStartStatus(operation({ willStart: false, startState: "not_requested" }))).toEqual({
      label: "按选择暂不启动",
      tone: "neutral",
    });
    expect(handoffOperationWakeStatus(operation({ wakeRequested: false, wakeState: "not_requested" }))).toEqual({
      label: "未启用",
      tone: "neutral",
    });
    expect(
      handoffOperationNotices(
        operation({ startState: "failed", startMessage: "boom" }),
      ).some((notice) => notice.text.includes("只重试启动")),
    ).toBe(true);
    expect(
      handoffOperationNotices(
        operation({ files: [{ ...operation().files[0]!, status: "failed" }], startState: "waiting" }),
      ).some((notice) => notice.text.includes("只补传失败文件")),
    ).toBe(true);
  });
});

describe("panel persistence, footer intent, and scoped keys", () => {
  it("persists and reads only a short submission reference, preserving unrelated tab state", () => {
    expect(readPersistedHandoffSubmission({})).toBeNull();
    expect(readPersistedHandoffSubmission({ folioHandoff: { clientSubmissionId: " " } })).toBeNull();
    const merged = mergePersistedHandoffSubmission({ other: 1 }, { clientSubmissionId: "sub_1" });
    expect(merged).toEqual({ other: 1, folioHandoff: { clientSubmissionId: "sub_1" } });
    expect(readPersistedHandoffSubmission(merged)).toEqual({ clientSubmissionId: "sub_1" });
    const withId = mergePersistedHandoffSubmission(merged, { clientSubmissionId: "sub_1", handoffId: "hnd_1" });
    expect(readPersistedHandoffSubmission(withId)).toEqual({ clientSubmissionId: "sub_1", handoffId: "hnd_1" });
    expect(mergePersistedHandoffSubmission(withId, null)).toEqual({ other: 1 });
  });

  it("clears a persisted tab reference only when it matches the completed operation", () => {
    const persisted = mergePersistedHandoffSubmission({ other: 1 }, {
      clientSubmissionId: "sub_1",
      handoffId: "hnd_1",
    });
    expect(
      shouldClearPersistedHandoffSubmission(persisted, { handoffId: "hnd_1", clientSubmissionId: "sub_1" }),
    ).toBe(true);
    expect(
      shouldClearPersistedHandoffSubmission(persisted, { handoffId: "hnd_other", clientSubmissionId: "sub_1" }),
    ).toBe(false);
    expect(
      shouldClearPersistedHandoffSubmission(persisted, { handoffId: "hnd_1", clientSubmissionId: "sub_other" }),
    ).toBe(false);
    expect(
      shouldClearPersistedHandoffSubmission({}, { handoffId: "hnd_1", clientSubmissionId: "sub_1" }),
    ).toBe(false);
    const onlySubmission = mergePersistedHandoffSubmission({}, { clientSubmissionId: "sub_1" });
    expect(
      shouldClearPersistedHandoffSubmission(onlySubmission, { handoffId: "hnd_1", clientSubmissionId: "sub_1" }),
    ).toBe(true);
  });

  it("computes start intent and footer summary from the same form choices", () => {
    expect(resolveHandoffStartIntent({ hasSelections: true, attachEnabled: false, autoStart: true, templateId: "tpl_1" })).toBe(true);
    expect(resolveHandoffStartIntent({ hasSelections: true, attachEnabled: false, autoStart: true, templateId: "" })).toBe(false);
    expect(resolveHandoffStartIntent({ hasSelections: true, attachEnabled: false, autoStart: true, templateId: null })).toBe(true);
    expect(resolveHandoffStartIntent({ hasSelections: true, attachEnabled: false, autoStart: false, templateId: "tpl_1" })).toBe(false);
    expect(resolveHandoffStartIntent({ hasSelections: false, attachEnabled: false, autoStart: true, templateId: "" })).toBe(true);
    expect(handoffStartIntentLabel({ hasSelections: true, willStart: true })).toBe("入库后启动");
    expect(handoffStartIntentLabel({ hasSelections: true, willStart: false })).toBe("暂不启动");
    expect(handoffStartIntentLabel({ hasSelections: false, willStart: true })).toBe("立即启动");

    const preflight = readyPreflight();
    expect(handoffFooterCountLabel({ selections: [], preflight: null, blocked: false })).toBe("不带画布");
    expect(handoffFooterCountLabel({ selections: [selection()], preflight, blocked: false })).toBe("v2 · 1 件附件");
    expect(handoffFooterCountLabel({ selections: [selection()], preflight: null, blocked: false })).toBe("v2 · 1 件附件");
    expect(
      handoffFooterCountLabel({ selections: [selection({ includeNotes: true })], preflight: null, blocked: false }),
    ).toBe("v2 · 2 件附件");
    expect(handoffFooterCountLabel({ selections: [selection()], preflight: null, blocked: true })).toBe("v2 · 选稿待处理");
  });

  it("scopes query keys by host, source host, workspace, agent, generation, signature and scope", () => {
    const base = { hostId: "host-1", sourceHostId: "host-1", workspaceId: "wks-1", agentId: "agt-a", storageGeneration: "gen_1" };
    const key = handoffPreflightQueryKey({
      ...base,
      generation: 1,
      signature: "[]",
      scope: "panel",
      configRevision: "rev_1",
      siteUrl: "https://folio.example",
      apiUrl: "https://folio.example",
    });
    expect(key).toContain("host-1");
    expect(key).toContain("wks-1");
    expect(key).toContain("agt-a");
    expect(key).toContain("rev_1");
    expect(handoffPreflightQueryKey({ ...base, agentId: "agt-b", generation: 1, signature: "[]", scope: "panel" })).not.toEqual(key);
    expect(handoffPreflightQueryKey({ ...base, generation: 2, signature: "[]", scope: "panel" })).not.toEqual(key);
    expect(handoffPreflightQueryKey({ ...base, generation: 1, signature: "[]", scope: "picker" })).not.toEqual(key);
    expect(
      handoffPreflightQueryKey({
        ...base,
        generation: 1,
        signature: "[]",
        scope: "panel",
        configRevision: "rev_1",
        siteUrl: "https://folio.example",
        apiUrl: "https://folio.other.example",
      }),
    ).not.toEqual(key);
    expect(handoffPreflightQueryKey({ ...base, generation: 1, signature: "[]", scope: "panel", storageGeneration: "gen_2" })).not.toEqual(key);
    expect(handoffCandidatesQueryKey({ ...base, storageGeneration: "gen_2" })).not.toEqual(handoffCandidatesQueryKey(base));
    expect(handoffCandidatesQueryKey(base)).not.toEqual(handoffCandidateKeyForOtherHost(base));
  });

  it("validates submit input requires preflightGeneration and official selection shape", () => {
    const parsed = canvasHandoffSubmitInputSchema.safeParse({
      clientSubmissionId: "sub_1",
      source: { workspaceId: "wks-1", agentId: "agt-a" },
      createInput: { title: "t" },
      selections: [selection()],
      expectedSnapshotDigest: "dig_1",
    });
    expect(parsed.success).toBe(false);
    expect(
      canvasHandoffSubmitInputSchema.safeParse({
        clientSubmissionId: "sub_1",
        source: { workspaceId: "wks-1", agentId: "agt-a" },
        preflightGeneration: 1,
        createInput: { title: "t" },
        selections: [selection()],
        expectedSnapshotDigest: "dig_1",
      }).success,
    ).toBe(false);
    expect(
      canvasHandoffSubmitInputSchema.safeParse({
        clientSubmissionId: "sub_1",
        source: { workspaceId: "wks-1", agentId: "agt-a" },
        preflightGeneration: 1,
        expectedSiteUrl: "https://folio.example",
        expectedApiUrl: "https://folio.example",
        confirmationId: "a5522ebd-b576-4d2d-8f87-adfed029f1db",
        storageGeneration: "gen_1",
        createInput: { title: "t" },
        selections: [selection()],
        expectedSnapshotDigest: "dig_1",
      }).success,
    ).toBe(true);
    expect(
      canvasHandoffSubmitInputSchema.safeParse({
        clientSubmissionId: "sub_1",
        source: { workspaceId: "wks-1", agentId: "agt-a" },
        preflightGeneration: 1,
        expectedSiteUrl: "https://folio.example",
        expectedApiUrl: "https://folio.example",
        confirmationId: "a5522ebd-b576-4d2d-8f87-adfed029f1db",
        createInput: { title: "t" },
        selections: [selection()],
        expectedSnapshotDigest: "dig_1",
      }).success,
    ).toBe(false);
    expect(canvasHandoffPreflightInputSchema.safeParse({ workspaceId: "wks-1", agentId: "agt-a", preflightGeneration: 0, selections: [], storageGeneration: "gen_1" }).success).toBe(false);
    expect(canvasHandoffPreflightInputSchema.safeParse({ workspaceId: "wks-1", agentId: "agt-a", preflightGeneration: 0, selections: [selection()] }).success).toBe(false);
  });
});

function handoffCandidateKeyForOtherHost(base: { hostId: string; sourceHostId: string; workspaceId: string; agentId: string; storageGeneration: string }) {
  return handoffCandidatesQueryKey({ ...base, hostId: "host-other" });
}
