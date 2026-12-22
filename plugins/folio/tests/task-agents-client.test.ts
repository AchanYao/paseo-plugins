import { describe, expect, it } from "vitest";
import type { FolioTaskAgentItem } from "../shared/task-agents.js";
import {
  canOpenTaskAgent,
  computeEffectiveCounts,
  formatPillAccessibilityTitle,
  formatRelativeTime,
  formatTaskAgentsPillLabel,
  itemPrimaryTitle,
  itemSecondaryLine,
  itemStatusMeta,
  overlayLiveAgentSnapshot,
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

describe("formatTaskAgentsPillLabel", () => {
  it("shows concise count and highest-priority live status", () => {
    expect(
      formatTaskAgentsPillLabel({ total: 4, local: 3, running: 1, attention: 0, error: 0, archived: 1, remote: 1 }),
    ).toBe("任务会话 4 · 1 运行");
    expect(
      formatTaskAgentsPillLabel({ total: 3, local: 3, running: 1, attention: 2, error: 0, archived: 0, remote: 0 }),
    ).toBe("任务会话 3 · 2 待处理");
    expect(
      formatTaskAgentsPillLabel({ total: 3, local: 2, running: 0, attention: 0, error: 1, archived: 1, remote: 0 }),
    ).toBe("任务会话 3 · 1 异常");
    expect(
      formatTaskAgentsPillLabel({ total: 2, local: 2, running: 0, attention: 0, error: 0, archived: 1, remote: 0 }),
    ).toBe("任务会话 2");
    expect(formatTaskAgentsPillLabel(null)).toBe("任务会话");
  });

  it("formats a descriptive tooltip title with degraded hint", () => {
    const text = formatPillAccessibilityTitle({
      taskId: "tsk_1",
      counts: { total: 4, local: 3, running: 1, attention: 1, error: 0, archived: 1, remote: 1 },
      folioState: "degraded",
    });
    expect(text).toContain("4 个关联会话");
    expect(text).toContain("1 运行");
    expect(text).toContain("Folio 暂不可达");
  });
});

describe("row presentation helpers", () => {
  it("formats primary title with attempt number when retried", () => {
    expect(itemPrimaryTitle(makeItem({ stageName: "立项与定稿", attempt: 1 }))).toBe("立项与定稿");
    expect(itemPrimaryTitle(makeItem({ stageName: "实现与自测", attempt: 2 }))).toBe("实现与自测 · 第 2 轮");
    expect(itemPrimaryTitle(makeItem({ kind: "source", stageName: "", title: "原始讨论" }))).toBe("原始讨论");
    expect(itemPrimaryTitle(makeItem({ kind: "related", stageName: "", title: "", agentId: "abcdef123456" }))).toBe("abcdef12");
  });

  it("maps live statuses, attention, archived, remote, and unavailable items", () => {
    expect(itemStatusMeta(makeItem({ paseoStatus: "running" })).label).toBe("运行中");
    expect(itemStatusMeta(makeItem({ paseoStatus: "idle", requiresAttention: true, attentionReason: "permission" }))).toEqual({
      label: "待授权",
      tone: "warning",
    });
    expect(itemStatusMeta(makeItem({ paseoStatus: "error" })).tone).toBe("danger");
    expect(itemStatusMeta(makeItem({ paseoStatus: "idle", runStatus: "delivered", archivedAt: "2026-12-22T05:00:00.000Z" })).label).toBe("已交付");
    expect(itemStatusMeta(makeItem({ availability: "remote", paseoStatus: "" }))).toEqual({
      label: "其他主机",
      tone: "muted",
    });
    expect(itemStatusMeta(makeItem({ availability: "unavailable", paseoStatus: "" }))).toEqual({
      label: "不可用",
      tone: "muted",
    });
  });

  it("builds compact secondary line with workspace, archived, model, and relative time", () => {
    const nowMs = Date.parse("2026-12-22T07:00:00.000Z");
    const line = itemSecondaryLine(
      makeItem({
        workspaceId: "wks-other",
        archivedAt: "2026-12-22T06:58:00.000Z",
        paseoStatus: "idle",
        runStatus: "delivered",
      }),
      "wks-1",
      nowMs,
    );
    expect(line).toContain("已交付");
    expect(line).toContain("已归档");
    expect(line).toContain("其他工作区");
    expect(line).toContain("gemini-helium");
    expect(line).toContain("2 分钟前");
  });

  it("enforces openability rules", () => {
    expect(canOpenTaskAgent(makeItem({ availability: "local", isCurrent: false }))).toBe(true);
    expect(canOpenTaskAgent(makeItem({ availability: "local", isCurrent: true }))).toBe(false);
    expect(canOpenTaskAgent(makeItem({ availability: "remote", isCurrent: false }))).toBe(false);
    expect(canOpenTaskAgent(makeItem({ availability: "unavailable", isCurrent: false }))).toBe(false);
  });

  it("overlays live snapshots and recomputes effective pill counts", () => {
    const base = makeItem({ paseoStatus: "idle", requiresAttention: false });
    const overlaid = overlayLiveAgentSnapshot(base, {
      status: "running",
      requiresAttention: true,
      attentionReason: "permission",
      backgroundWorkCount: 1,
      title: "实时标题",
      model: "gemini-4-neon",
      provider: "antigravity",
      workspaceId: "wks-1",
      lastActivityAt: "2026-12-22T07:00:00.000Z",
    });
    expect(overlaid.paseoStatus).toBe("running");
    expect(overlaid.requiresAttention).toBe(true);
    expect(overlaid.attentionReason).toBe("permission");
    expect(overlaid.backgroundWorkCount).toBe(1);
    expect(overlaid.title).toBe("实时标题");

    const counts = computeEffectiveCounts(
      { total: 4, local: 3, running: 0, attention: 0, error: 0, archived: 1, remote: 1 },
      { running: 2, attention: 1, error: 0, liveTotal: 2 },
    );
    expect(counts?.running).toBe(2);
    expect(counts?.attention).toBe(1);
    expect(counts?.total).toBe(4);
  });

  it("formats compact Chinese relative times", () => {
    const nowMs = Date.parse("2026-12-22T07:00:00.000Z");
    expect(formatRelativeTime("2026-12-22T06:59:45.000Z", nowMs)).toBe("刚刚");
    expect(formatRelativeTime("2026-12-22T06:55:00.000Z", nowMs)).toBe("5 分钟前");
    expect(formatRelativeTime("2026-12-22T04:00:00.000Z", nowMs)).toBe("3 小时前");
    expect(formatRelativeTime("", nowMs)).toBe("");
  });
});
