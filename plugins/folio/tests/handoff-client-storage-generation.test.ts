import { describe, expect, it } from "vitest";
import {
  captureHandoffPreflightStorage,
  formatHandoffProblem,
  handoffPreflightStorageGeneration,
  handoffPreflightQueryKey,
  handoffCandidatesQueryKey,
  matchHandoffPreflight,
  resolveHandoffSubmitState,
  shouldClearHandoffSelectionsOnCanvasChange,
  type HandoffPreflightReady,
} from "../client/handoff-logic.js";
import type { CanvasHandoffLaunchSource } from "../shared/handoff.js";

const source: CanvasHandoffLaunchSource = {
  hostId: "host-1",
  hostLabel: "Mac",
  workspaceId: "wks-1",
  workspaceName: "paseo-plugins",
  agentId: "agt-a",
  agentTitle: "海岛专题",
};

const selection = {
  cardId: "crd_A17",
  version: 2,
  includeNotes: false,
  originalAssetIds: [],
};

const rawPreflight = {
  state: "ready" as const,
  preflightGeneration: 3,
  source: { workspaceId: "wks-1", agentId: "agt-a" },
  cards: [
    {
      cardId: "crd_A17",
      title: "岛屿行记",
      version: 2,
      state: "ready" as const,
      htmlByteLength: 1_500_000,
      imageCount: 2,
      openNoteCount: 1,
      originalImages: [],
    },
  ],
  files: [
    {
      kind: "html" as const,
      cardId: "crd_A17",
      version: 2,
      filename: "crd_A17-v2.html",
      mimeType: "text/html",
      byteLength: 1_500_000,
    },
  ],
  snapshotDigest: "dig_3",
  confirmationId: "a5522ebd-b576-4d2d-8f87-adfed029f1db",
};

describe("handoff storage generation confirmation", () => {
  it("captures the queried storage generation on the preflight and rejects stale data", () => {
    const captured = captureHandoffPreflightStorage(rawPreflight, "gen_A");
    expect(handoffPreflightStorageGeneration(captured as HandoffPreflightReady)).toBe("gen_A");
    expect(
      matchHandoffPreflight({
        data: captured,
        source,
        generation: 3,
        storageGeneration: "gen_A",
      }),
    ).toMatchObject({ state: "ready" });

    // Old response for a previous generation is ignored even if its preflight generation matches.
    expect(
      matchHandoffPreflight({
        data: captured,
        source,
        generation: 3,
        storageGeneration: "gen_B",
      }),
    ).toEqual({ state: "loading" });
    expect(
      matchHandoffPreflight({ data: rawPreflight, source, generation: 3, storageGeneration: "gen_A" }),
    ).toEqual({ state: "loading" });
  });

  it("requires the submit confirmation to match the current ready storage generation", () => {
    const preflight = captureHandoffPreflightStorage(rawPreflight, "gen_A") as HandoffPreflightReady;
    const base = {
      source,
      selections: [selection],
      preflight,
      preflightProblem: "",
      expectedPreflightGeneration: 3,
      expectedStorageGeneration: "gen_A",
      preflightStorageGeneration: handoffPreflightStorageGeneration(preflight),
      title: "岛屿行记",
      attachEnabled: false,
      pendingLaunch: false,
      busy: false,
      staleMessage: "",
      siteUrl: "https://folio.example",
      apiUrl: "https://folio.example",
    };
    expect(resolveHandoffSubmitState(base)).toEqual({ ok: true, message: "" });
    expect(
      resolveHandoffSubmitState({ ...base, expectedStorageGeneration: "gen_B" }),
    ).toMatchObject({ ok: false, message: expect.stringContaining("本地画布存储") });
    expect(
      resolveHandoffSubmitState({ ...base, expectedStorageGeneration: "" }),
    ).toMatchObject({ ok: false });
    expect(
      resolveHandoffSubmitState({ ...base, preflightStorageGeneration: "" }),
    ).toMatchObject({ ok: false });
  });

  it("clears picks only when a ready canvas becomes unavailable or switches generation", () => {
    expect(
      shouldClearHandoffSelectionsOnCanvasChange(
        { ready: false, storageGeneration: "" },
        { ready: true, storageGeneration: "gen_A" },
      ),
    ).toBe(false);
    expect(
      shouldClearHandoffSelectionsOnCanvasChange(
        { ready: true, storageGeneration: "gen_A" },
        { ready: true, storageGeneration: "gen_A" },
      ),
    ).toBe(false);
    expect(
      shouldClearHandoffSelectionsOnCanvasChange(
        { ready: true, storageGeneration: "gen_A" },
        { ready: true, storageGeneration: "gen_B" },
      ),
    ).toBe(true);
    expect(
      shouldClearHandoffSelectionsOnCanvasChange(
        { ready: true, storageGeneration: "gen_A" },
        { ready: false, storageGeneration: "" },
      ),
    ).toBe(true);
    expect(
      shouldClearHandoffSelectionsOnCanvasChange(
        { ready: false, storageGeneration: "", known: false },
        { ready: false, storageGeneration: "", known: true },
      ),
    ).toBe(true);
    expect(
      shouldClearHandoffSelectionsOnCanvasChange(
        { ready: false, storageGeneration: "", known: false },
        { ready: true, storageGeneration: "gen_A", known: true },
      ),
    ).toBe(false);
  });

  it("binds query keys to the opaque storage generation and formats storage_changed", () => {
    const keyBase = {
      hostId: "host-1",
      sourceHostId: "host-1",
      workspaceId: "wks-1",
      agentId: "agt-a",
      generation: 3,
      signature: "[]",
      scope: "panel" as const,
      configRevision: "rev_1",
      siteUrl: "https://folio.example",
      apiUrl: "https://folio.example",
      storageGeneration: "gen_A",
    };
    const key = handoffPreflightQueryKey(keyBase);
    expect(key).toContain("gen_A");
    expect(handoffPreflightQueryKey({ ...keyBase, storageGeneration: "gen_B" })).not.toEqual(key);
    expect(handoffCandidatesQueryKey({ ...keyBase })).toContain("gen_A");
    expect(
      handoffCandidatesQueryKey({ ...keyBase, storageGeneration: "gen_B" }),
    ).not.toEqual(handoffCandidatesQueryKey(keyBase));
    expect(formatHandoffProblem({ state: "storage_changed" })).toContain("本地画布存储目录或状态已变更");
  });
});
