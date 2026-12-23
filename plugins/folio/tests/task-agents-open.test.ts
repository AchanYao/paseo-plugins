import { describe, expect, it, vi } from "vitest";
import type { FolioTaskAgentItem } from "../shared/task-agents.js";
import {
  buildPaseoAgentInternalUrl,
  executeTaskAgentOpenAction,
  resolveTaskAgentOpenAction,
} from "../client/task-agents-logic.js";

function makeItem(overrides: Partial<FolioTaskAgentItem> = {}): FolioTaskAgentItem {
  return {
    agentId: "agt-12345678",
    kind: "stage",
    availability: "local",
    isCurrent: false,
    title: "实现与自测",
    stageName: "实现与自测",
    stagePosition: 1,
    stageArchived: false,
    attempt: 1,
    runId: "run_1",
    runStatus: "running",
    paseoStatus: "running",
    requiresAttention: false,
    attentionReason: "",
    backgroundWorkCount: 0,
    provider: "antigravity",
    model: "gemini-helium",
    workspaceId: "wks-1",
    archivedAt: "",
    lastActivityAt: "2026-12-22T06:58:00.000Z",
    connectionId: "con_1",
    unavailableReason: "",
    ...overrides,
  };
}

describe("buildPaseoAgentInternalUrl", () => {
  it("builds a paseo://h/<serverId>/agent/<agentId> URL for valid IDs", () => {
    expect(buildPaseoAgentInternalUrl("srv_local", "agt-123")).toEqual({
      ok: true,
      url: "paseo://h/srv_local/agent/agt-123",
    });
    expect(buildPaseoAgentInternalUrl("  srv_local  ", "  agt-123  ")).toEqual({
      ok: true,
      url: "paseo://h/srv_local/agent/agt-123",
    });
  });

  it("percent-encodes safe non-delimiter special characters", () => {
    expect(buildPaseoAgentInternalUrl("srv:local=1", "agt:1+2")).toEqual({
      ok: true,
      url: "paseo://h/srv%3Alocal%3D1/agent/agt%3A1%2B2",
    });
  });

  it("rejects empty, whitespace, control characters, path delimiters, query/hash, and dot segments", () => {
    const invalidValues = [
      "",
      "   ",
      "a b",
      "a\tb",
      "a\nb",
      "a\rb",
      "a\u0000b",
      "a\u001fb",
      "a\u007fb",
      "a/b",
      "a\\b",
      "a?x=1",
      "a#y",
      ".",
      "..",
    ];
    for (const bad of invalidValues) {
      expect(buildPaseoAgentInternalUrl(bad, "agt-1").ok).toBe(false);
      expect(buildPaseoAgentInternalUrl("srv-1", bad).ok).toBe(false);
    }
  });
});

describe("resolveTaskAgentOpenAction", () => {
  it("closes immediately when pressing the current session", () => {
    expect(
      resolveTaskAgentOpenAction({
        item: makeItem({ isCurrent: true }),
        currentWorkspaceId: "wks-1",
        hostId: "srv-1",
      }),
    ).toEqual({ kind: "close" });
  });

  it("returns an inline notice for remote and unavailable sessions", () => {
    expect(
      resolveTaskAgentOpenAction({
        item: makeItem({ availability: "remote", unavailableReason: "" }),
        currentWorkspaceId: "wks-1",
        hostId: "srv-1",
      }),
    ).toEqual({ kind: "notice", message: "该会话位于其他主机，无法在当前主机打开。" });

    expect(
      resolveTaskAgentOpenAction({
        item: makeItem({ availability: "remote", unavailableReason: "位于主机 Mac-Studio" }),
        currentWorkspaceId: "wks-1",
        hostId: "srv-1",
      }),
    ).toEqual({ kind: "notice", message: "位于主机 Mac-Studio" });

    expect(
      resolveTaskAgentOpenAction({
        item: makeItem({ availability: "unavailable", unavailableReason: "" }),
        currentWorkspaceId: "wks-1",
        hostId: "srv-1",
      }),
    ).toEqual({ kind: "notice", message: "当前主机未找到该会话，无法打开。" });

    expect(
      resolveTaskAgentOpenAction({
        item: makeItem({ availability: "unavailable", unavailableReason: "会话已被清理" }),
        currentWorkspaceId: "wks-1",
        hostId: "srv-1",
      }),
    ).toEqual({ kind: "notice", message: "会话已被清理" });
  });

  it("opens in the current workspace layout only for active same-workspace local sessions", () => {
    expect(
      resolveTaskAgentOpenAction({
        item: makeItem({ agentId: " agt-same ", workspaceId: " wks-1 ", archivedAt: "" }),
        currentWorkspaceId: "wks-1",
        hostId: "srv-1",
      }),
    ).toEqual({ kind: "workspace-layout", agentId: "agt-same" });
  });

  it("routes via paseo:// internal URL for cross-workspace, archived, or unknown-workspace sessions", () => {
    expect(
      resolveTaskAgentOpenAction({
        item: makeItem({ agentId: "agt-other", workspaceId: "wks-2" }),
        currentWorkspaceId: "wks-1",
        hostId: "srv-local",
      }),
    ).toEqual({ kind: "internal-url", url: "paseo://h/srv-local/agent/agt-other" });

    expect(
      resolveTaskAgentOpenAction({
        item: makeItem({ agentId: "agt-same-archived", workspaceId: "wks-1", archivedAt: "2026-12-22T05:00:00.000Z" }),
        currentWorkspaceId: "wks-1",
        hostId: "srv-local",
      }),
    ).toEqual({ kind: "internal-url", url: "paseo://h/srv-local/agent/agt-same-archived" });

    expect(
      resolveTaskAgentOpenAction({
        item: makeItem({ agentId: "agt-archived", workspaceId: "" }),
        currentWorkspaceId: "wks-1",
        hostId: "srv-local",
      }),
    ).toEqual({ kind: "internal-url", url: "paseo://h/srv-local/agent/agt-archived" });

    expect(
      resolveTaskAgentOpenAction({
        item: makeItem({ agentId: "agt-both-empty", workspaceId: "" }),
        currentWorkspaceId: "",
        hostId: "srv-local",
      }),
    ).toEqual({ kind: "internal-url", url: "paseo://h/srv-local/agent/agt-both-empty" });
  });

  it("returns an inline notice when hostId or agentId is missing or invalid in either route", () => {
    const missingHost = resolveTaskAgentOpenAction({
      item: makeItem({ agentId: "agt-other", workspaceId: "wks-2" }),
      currentWorkspaceId: "wks-1",
      hostId: "   ",
    });
    expect(missingHost.kind).toBe("notice");

    const invalidHost = resolveTaskAgentOpenAction({
      item: makeItem({ agentId: "agt-other", workspaceId: "wks-2" }),
      currentWorkspaceId: "wks-1",
      hostId: "srv/bad",
    });
    expect(invalidHost.kind).toBe("notice");

    const invalidSameWorkspaceAgent = resolveTaskAgentOpenAction({
      item: makeItem({ agentId: "agt\nbad", workspaceId: "wks-1", archivedAt: "" }),
      currentWorkspaceId: "wks-1",
      hostId: "srv-1",
    });
    expect(invalidSameWorkspaceAgent.kind).toBe("notice");

    const dotAgent = resolveTaskAgentOpenAction({
      item: makeItem({ agentId: "..", workspaceId: "wks-1", archivedAt: "" }),
      currentWorkspaceId: "wks-1",
      hostId: "srv-1",
    });
    expect(dotAgent.kind).toBe("notice");
  });
});

describe("executeTaskAgentOpenAction", () => {
  it("closes immediately for current sessions", async () => {
    const close = vi.fn();
    const setNotice = vi.fn();
    const openWorkspaceAgent = vi.fn();
    const openUrl = vi.fn(async () => {});

    await executeTaskAgentOpenAction({
      item: makeItem({ isCurrent: true }),
      currentWorkspaceId: "wks-1",
      hostId: "srv-1",
      openWorkspaceAgent,
      openUrl,
      close,
      setNotice,
      isMounted: () => true,
    });

    expect(close).toHaveBeenCalledTimes(1);
    expect(openWorkspaceAgent).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
    expect(setNotice).not.toHaveBeenCalled();
  });

  it("sets inline notice without closing for remote/unavailable/invalid sessions", async () => {
    const close = vi.fn();
    const setNotice = vi.fn();
    const openWorkspaceAgent = vi.fn();
    const openUrl = vi.fn(async () => {});

    await executeTaskAgentOpenAction({
      item: makeItem({ availability: "remote" }),
      currentWorkspaceId: "wks-1",
      hostId: "srv-1",
      openWorkspaceAgent,
      openUrl,
      close,
      setNotice,
      isMounted: () => true,
    });

    expect(setNotice).toHaveBeenCalledWith("该会话位于其他主机，无法在当前主机打开。");
    expect(close).not.toHaveBeenCalled();
    expect(openWorkspaceAgent).not.toHaveBeenCalled();
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("opens same-workspace active sessions and falls back on sync throw or empty error message", async () => {
    const close = vi.fn();
    const setNotice = vi.fn();
    const openWorkspaceAgent = vi.fn();
    const openUrl = vi.fn(async () => {});

    await executeTaskAgentOpenAction({
      item: makeItem({ agentId: "agt-same", workspaceId: "wks-1" }),
      currentWorkspaceId: "wks-1",
      hostId: "srv-1",
      openWorkspaceAgent,
      openUrl,
      close,
      setNotice,
      isMounted: () => true,
    });

    expect(setNotice).toHaveBeenCalledWith("");
    expect(openWorkspaceAgent).toHaveBeenCalledWith("agt-same");
    expect(close).toHaveBeenCalledTimes(1);
    expect(openUrl).not.toHaveBeenCalled();

    close.mockClear();
    setNotice.mockClear();
    openWorkspaceAgent.mockImplementationOnce(() => {
      throw new Error("   ");
    });

    await executeTaskAgentOpenAction({
      item: makeItem({ agentId: "agt-same", workspaceId: "wks-1" }),
      currentWorkspaceId: "wks-1",
      hostId: "srv-1",
      openWorkspaceAgent,
      openUrl,
      close,
      setNotice,
      isMounted: () => true,
    });

    expect(close).not.toHaveBeenCalled();
    expect(setNotice).toHaveBeenLastCalledWith("无法在当前工作区打开该会话。");
  });

  it("awaits openExternalUrl before closing and keeps popover open on rejection or sync throw", async () => {
    const order: string[] = [];
    let resolveOpen!: () => void;
    const openUrl = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          order.push("open-start");
          resolveOpen = () => {
            order.push("open-done");
            resolve();
          };
        }),
    );
    const close = vi.fn(() => {
      order.push("close");
    });
    const setNotice = vi.fn();

    const pending = executeTaskAgentOpenAction({
      item: makeItem({ agentId: "agt-other", workspaceId: "wks-2" }),
      currentWorkspaceId: "wks-1",
      hostId: "srv-local",
      openWorkspaceAgent: vi.fn(),
      openUrl,
      close,
      setNotice,
      isMounted: () => true,
    });

    expect(openUrl).toHaveBeenCalledWith("paseo://h/srv-local/agent/agt-other");
    expect(close).not.toHaveBeenCalled();
    resolveOpen();
    await pending;
    expect(order).toEqual(["open-start", "open-done", "close"]);

    close.mockClear();
    setNotice.mockClear();
    openUrl.mockRejectedValueOnce(new Error("navigation failed"));

    await executeTaskAgentOpenAction({
      item: makeItem({ agentId: "agt-other", workspaceId: "wks-2" }),
      currentWorkspaceId: "wks-1",
      hostId: "srv-local",
      openWorkspaceAgent: vi.fn(),
      openUrl,
      close,
      setNotice,
      isMounted: () => true,
    });

    expect(close).not.toHaveBeenCalled();
    expect(setNotice).toHaveBeenLastCalledWith("navigation failed");

    close.mockClear();
    setNotice.mockClear();
    openUrl.mockImplementationOnce(() => {
      throw new Error("");
    });

    await executeTaskAgentOpenAction({
      item: makeItem({ agentId: "agt-other", workspaceId: "wks-2" }),
      currentWorkspaceId: "wks-1",
      hostId: "srv-local",
      openWorkspaceAgent: vi.fn(),
      openUrl,
      close,
      setNotice,
      isMounted: () => true,
    });

    expect(close).not.toHaveBeenCalled();
    expect(setNotice).toHaveBeenLastCalledWith("无法跳转到目标工作区的会话。");
  });

  it("skips close and setNotice if unmounted while openExternalUrl is in flight", async () => {
    let mounted = true;
    let rejectOpen!: (error: unknown) => void;
    const openUrl = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectOpen = reject;
        }),
    );
    const close = vi.fn();
    const setNotice = vi.fn();

    const pending = executeTaskAgentOpenAction({
      item: makeItem({ agentId: "agt-other", workspaceId: "wks-2" }),
      currentWorkspaceId: "wks-1",
      hostId: "srv-local",
      openWorkspaceAgent: vi.fn(),
      openUrl,
      close,
      setNotice,
      isMounted: () => mounted,
    });

    setNotice.mockClear();
    mounted = false;
    rejectOpen(new Error("late failure"));
    await pending;

    expect(close).not.toHaveBeenCalled();
    expect(setNotice).not.toHaveBeenCalled();
  });
});
