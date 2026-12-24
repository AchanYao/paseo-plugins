import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { FolioBoardTask } from "../shared/contract.js";
import type { FolioTaskAgentItem } from "../shared/task-agents.js";
import type { FolioTaskDetailStage } from "../shared/task-detail.js";
import {
  emptyFilteredMessage,
  executeScreenOpenAction,
  filterBoardTasks,
  formatCompactRelativeTime,
  formatDetailCountsLine,
  groupBoardTasks,
  nonAgentRunStatusLabel,
  partitionPendingStages,
  projectOptions,
  resolveInlineSiteFormOpen,
  resolveScreenAgentOpenAction,
  resolveScreenWorkspaceOpenAction,
  resolveSelectedTaskId,
  shouldShowDetailDrill,
  stageDisplayStatusLabel,
  stageTone,
  taskDotTone,
  taskMetaSummary,
} from "../client/screen-logic.js";

function makeTask(
  partial: Partial<FolioBoardTask> & Pick<FolioBoardTask, "id" | "title" | "status" | "updatedAt">,
): FolioBoardTask {
  return {
    projectName: "paseo-plugin",
    workflowState: "running",
    nextAction: "继续推进",
    attention: null,
    ...partial,
  };
}

function makeAgent(overrides: Partial<FolioTaskAgentItem> = {}): FolioTaskAgentItem {
  return {
    agentId: "agt-1",
    kind: "stage",
    availability: "local",
    isCurrent: false,
    title: "实现会话",
    stageName: "实现与自测",
    stagePosition: 2,
    stageArchived: false,
    attempt: 1,
    runId: "run_1",
    runStatus: "running",
    paseoStatus: "running",
    requiresAttention: false,
    attentionReason: "",
    backgroundWorkCount: 0,
    provider: "antigravity/gemini-helium",
    model: "gemini-helium",
    workspaceId: "wks-1",
    archivedAt: "",
    lastActivityAt: "2026-12-24T09:50:00.000Z",
    connectionId: "con_mac",
    unavailableReason: "",
    ...overrides,
  };
}

function makeStage(
  partial: Partial<FolioTaskDetailStage> & Pick<FolioTaskDetailStage, "id" | "name" | "position" | "status">,
): FolioTaskDetailStage {
  return {
    kind: "agent",
    roleName: "",
    archived: false,
    isCurrent: false,
    runs: [],
    ...partial,
  };
}

describe("projectOptions and filterBoardTasks", () => {
  const tasks = [
    makeTask({
      id: "tsk_1",
      projectId: "prj_a",
      projectName: "paseo-plugin",
      title: "重构 Folio 双栏工作台",
      status: "in_progress",
      currentStageName: "实现与自测",
      updatedAt: "2026-12-24T09:50:00.000Z",
    }),
    makeTask({
      id: "tsk_2",
      projectId: "prj_a",
      projectName: "paseo-plugin",
      title: "奏折式审阅闭环",
      status: "awaiting_review",
      attention: { reason: "awaiting_review", stageName: "方案确认", stageKind: "human_only" },
      updatedAt: "2026-12-24T09:00:00.000Z",
    }),
    makeTask({
      id: "tsk_3",
      projectId: "prj_b",
      projectName: "folio-server",
      title: "review_brief 上传 413 边界",
      status: "blocked",
      attention: { reason: "workflow_failed", stageName: "实现与自测", stageKind: "agent" },
      updatedAt: "2026-12-24T08:00:00.000Z",
    }),
    makeTask({
      id: "tsk_done",
      projectId: "prj_b",
      projectName: "folio-server",
      title: "已完成任务",
      status: "done",
      workflowState: "completed",
      updatedAt: "2026-12-23T08:00:00.000Z",
    }),
  ];

  it("extracts project options sorted by task count desc then label asc", () => {
    expect(projectOptions(tasks)).toEqual([
      { key: "prj_b", label: "folio-server", count: 2 },
      { key: "prj_a", label: "paseo-plugin", count: 2 },
    ]);
    const skewed = [...tasks, makeTask({ id: "tsk_5", projectId: "prj_a", projectName: "paseo-plugin", title: "extra", status: "ready", updatedAt: "2026-12-24T07:00:00.000Z" })];
    expect(projectOptions(skewed)).toEqual([
      { key: "prj_a", label: "paseo-plugin", count: 3 },
      { key: "prj_b", label: "folio-server", count: 2 },
    ]);
  });

  it("filters by view, project, and multi-token keyword including Chinese status labels", () => {
    expect(filterBoardTasks(tasks, { view: "active", projectKey: "", query: "" }).map((t) => t.id)).toEqual([
      "tsk_2",
      "tsk_3",
      "tsk_1",
    ]);
    expect(filterBoardTasks(tasks, { view: "attention", projectKey: "prj_b", query: "流程失败" }).map((t) => t.id)).toEqual([
      "tsk_3",
    ]);
    expect(filterBoardTasks(tasks, { view: "all", projectKey: "", query: "已完成" }).map((t) => t.id)).toEqual([
      "tsk_done",
    ]);
    expect(emptyFilteredMessage({ view: "attention", projectLabel: "paseo-plugin", query: "canvas" })).toBe(
      "当前条件（需关注 · 项目 paseo-plugin · 关键词「canvas」）下无匹配任务。",
    );
  });
});

describe("groupBoardTasks and rail presentation", () => {
  const tasks = [
    makeTask({ id: "t1", projectName: "alpha", title: "进行中任务", status: "in_progress", currentStageName: "实现", updatedAt: "2026-12-24T09:50:00.000Z" }),
    makeTask({ id: "t2", projectName: "beta", title: "故障任务", status: "blocked", attention: { reason: "workflow_failed", stageName: "自测", stageKind: "agent" }, updatedAt: "2026-12-24T09:40:00.000Z" }),
    makeTask({ id: "t3", projectName: "alpha", title: "待办任务", status: "backlog", workflowState: "idle", updatedAt: "2026-12-24T08:00:00.000Z" }),
  ];

  it("groups by priority or project with attention groups first", () => {
    const byPriority = groupBoardTasks(tasks, "priority");
    expect(byPriority.map((g) => g.label)).toEqual(["需关注", "进行中", "待办"]);

    const byProject = groupBoardTasks(tasks, "project");
    expect(byProject.map((g) => g.label)).toEqual(["beta", "alpha"]);
    expect(byProject[1]?.items.map((t) => t.id)).toEqual(["t1", "t3"]);
  });

  it("computes compact relative times, dot tones, and meta summaries", () => {
    const now = Date.parse("2026-12-24T10:00:00.000Z");
    expect(formatCompactRelativeTime("2026-12-24T09:59:40.000Z", now)).toBe("刚刚");
    expect(formatCompactRelativeTime("2026-12-24T09:18:00.000Z", now)).toBe("42m");
    expect(formatCompactRelativeTime("2026-12-24T08:00:00.000Z", now)).toBe("2h");
    expect(formatCompactRelativeTime("2026-12-23T08:00:00.000Z", now)).toBe("昨天");
    expect(formatCompactRelativeTime("2026-12-20T08:00:00.000Z", now)).toBe("4d");
    expect(taskDotTone(tasks[1]!)).toBe("danger");
    expect(taskDotTone(tasks[0]!)).toBe("accent");
    expect(taskMetaSummary(tasks[1]!)).toEqual({
      project: "beta",
      highlight: "流程失败",
      highlightTone: "danger",
      trailing: "自测",
    });
  });

  it("handles wide auto-selection and compact explicit drill-down selection", () => {
    expect(resolveSelectedTaskId({ tasks, selectedTaskId: "", compact: false })).toBe("t1");
    expect(resolveSelectedTaskId({ tasks, selectedTaskId: "missing", compact: false })).toBe("t1");
    expect(resolveSelectedTaskId({ tasks, selectedTaskId: "", compact: true })).toBe("");
    expect(resolveSelectedTaskId({ tasks, selectedTaskId: "t2", compact: true })).toBe("t2");
  });
});

describe("stage timeline helpers", () => {
  it("collapses trailing pending stages (>= 2) and formats stage labels/counts", () => {
    const stages = [
      makeStage({
        id: "s0",
        name: "任务分发",
        position: 0,
        status: "delivered",
        runs: [{ runId: "r0", attempt: 1, runStatus: "delivered", kind: "agent", roleName: "", startedAt: "", finishedAt: "", connectionId: "con_1", agent: null }],
      }),
      makeStage({ id: "s1", name: "实现", position: 1, status: "active", isCurrent: true }),
      makeStage({ id: "s2", name: "审查", position: 2, status: "pending" }),
      makeStage({ id: "s3", name: "推送", position: 3, status: "pending" }),
      makeStage({ id: "s4", name: "发布", position: 4, status: "pending" }),
    ];
    const buckets = partitionPendingStages(stages, null);
    expect(buckets).toHaveLength(3);
    expect(buckets[2]?.kind).toBe("collapsed");
    if (buckets[2]?.kind === "collapsed") {
      expect(buckets[2].stages.map((s) => s.id)).toEqual(["s2", "s3", "s4"]);
    }
    expect(stageTone(stages[0]!, null)).toBe("delivered");
    expect(stageDisplayStatusLabel(stages[0]!, "delivered", null)).toBe("已交付 · 1 次运行");
    expect(stageTone(stages[1]!, { reason: "awaiting_review", stageName: "实现", stageKind: "human_only" })).toBe("attention");
    expect(formatDetailCountsLine({ stagesTotal: 8, sessionsTotal: 5, local: 4, running: 1, attention: 0, error: 0, archived: 1, remote: 1 })).toBe(
      "8 阶段 · 5 个关联会话（4 本机 · 1 其他主机）",
    );
  });
});

describe("screen navigation actions", () => {
  it("prefers navigation.openAgent with focusHost when supported and falls back to paseo:// URL", async () => {
    const navAction = resolveScreenAgentOpenAction({
      item: makeAgent({ agentId: "agt-local" }),
      hostId: "srv_mac",
      navigation: { openAgent: vi.fn(), supportsFocusHost: true },
    });
    expect(navAction).toEqual({
      kind: "nav-agent",
      agentId: "agt-local",
      serverId: "srv_mac",
      focusHost: true,
    });

    const openAgent = vi.fn();
    const openUrl = vi.fn(async () => {});
    const setNotice = vi.fn();
    await executeScreenOpenAction({
      action: navAction,
      navigation: { openAgent, supportsFocusHost: true },
      openUrl,
      setNotice,
      isMounted: () => true,
    });
    expect(openAgent).toHaveBeenCalledWith({ agentId: "agt-local", serverId: "srv_mac", focusHost: true });
    expect(openUrl).not.toHaveBeenCalled();

    const fallbackAction = resolveScreenAgentOpenAction({
      item: makeAgent({ agentId: "agt-local" }),
      hostId: "srv_mac",
      navigation: undefined,
    });
    expect(fallbackAction).toEqual({
      kind: "internal-url",
      url: "paseo://h/srv_mac/agent/agt-local",
    });

    const wsFallback = resolveScreenWorkspaceOpenAction({
      workspaceId: "wks-9",
      hostId: "srv_mac",
    });
    expect(wsFallback).toEqual({
      kind: "internal-url",
      url: "paseo://h/srv_mac/workspace/wks-9",
    });
  });

  it("returns an inline Chinese notice for remote or unavailable sessions without throwing", async () => {
    const remoteAction = resolveScreenAgentOpenAction({
      item: makeAgent({ availability: "remote", unavailableReason: "该会话位于 Beisen Windows，无法在当前主机直接打开。" }),
      hostId: "srv_mac",
    });
    expect(remoteAction.kind).toBe("notice");
    const setNotice = vi.fn();
    const openUrl = vi.fn(async () => {});
    await executeScreenOpenAction({
      action: remoteAction,
      openUrl,
      setNotice,
      isMounted: () => true,
    });
    expect(setNotice).toHaveBeenCalledWith("该会话位于 Beisen Windows，无法在当前主机直接打开。");
    expect(openUrl).not.toHaveBeenCalled();
  });

  it("keeps screen components free of raw DOM elements and reserves reviewSlot", () => {
    for (const file of ["screen.tsx", "screen-toolbar.tsx", "screen-detail.tsx"]) {
      const content = readFileSync(resolve("client", file), "utf8");
      expect(content).not.toMatch(/document\.|window\.|localStorage|navigator\.|className=|onClick=/);
      expect(content).not.toMatch(/<(div|span|button|input|textarea|select|a|p|h[1-6])[ />]/);
    }
    const detail = readFileSync(resolve("client", "screen-detail.tsx"), "utf8");
    expect(detail).toContain("reviewSlot ? <View>{reviewSlot}</View> : null");
    expect(detail).toContain("<TaskActionsPanel");
    expect(detail).toContain('queryKey: ["folio", "task-workbench", taskId]');
  });

  it("handles B1 inline site form auto-open, dismissal, reopen, and compact exclusion", () => {
    // Auto-opens on wide when default site is offline/missing token and not yet dismissed.
    expect(
      resolveInlineSiteFormOpen({ compact: false, siteFormOpen: false, autoShowSiteForm: true, siteFormDismissed: false }),
    ).toBe(true);
    // Clicking 收起 or 指定站点 ▴ sets dismissed so form actually closes.
    expect(
      resolveInlineSiteFormOpen({ compact: false, siteFormOpen: false, autoShowSiteForm: true, siteFormDismissed: true }),
    ).toBe(false);
    // Clicking 指定站点 or State B 指定站点与令牌 re-opens explicitly.
    expect(
      resolveInlineSiteFormOpen({ compact: false, siteFormOpen: true, autoShowSiteForm: true, siteFormDismissed: false }),
    ).toBe(true);
    // Compact layout uses Modal, never the inline form.
    expect(
      resolveInlineSiteFormOpen({ compact: true, siteFormOpen: true, autoShowSiteForm: true, siteFormDismissed: false }),
    ).toBe(false);
  });

  it("handles B2 compact detail drill-down exiting chrome on board error/unavailable", () => {
    expect(
      shouldShowDetailDrill({ compact: true, compactInDetail: true, selectedTaskId: "tsk_1", showTasks: true, isBoardProblem: false }),
    ).toBe(true);
    expect(
      shouldShowDetailDrill({ compact: true, compactInDetail: true, selectedTaskId: "tsk_1", showTasks: false, isBoardProblem: true }),
    ).toBe(false);
    expect(
      shouldShowDetailDrill({ compact: true, compactInDetail: true, selectedTaskId: "tsk_1", showTasks: true, isBoardProblem: true }),
    ).toBe(false);
    expect(
      shouldShowDetailDrill({ compact: false, compactInDetail: true, selectedTaskId: "tsk_1", showTasks: true, isBoardProblem: false }),
    ).toBe(false);
  });

  it("folds trailing pending active stages even when archived stages follow, and localizes non-agent run statuses", () => {
    const stages = [
      makeStage({ id: "s0", name: "立项", position: 0, status: "delivered" }),
      makeStage({ id: "s1", name: "审查", position: 1, status: "pending" }),
      makeStage({ id: "s2", name: "推送", position: 2, status: "pending" }),
      makeStage({ id: "s_old", name: "旧阶段", position: 0, status: "delivered", archived: true }),
    ];
    const buckets = partitionPendingStages(stages, null);
    expect(buckets.map((b) => b.kind)).toEqual(["stage", "collapsed", "stage"]);
    expect(nonAgentRunStatusLabel("waiting_timer")).toBe("定时等待");
    expect(nonAgentRunStatusLabel("delivered")).toBe("已交付");
    expect(nonAgentRunStatusLabel("")).toBe("无会话");
  });

  it("guards openAgent/openWorkspace against invalid segments, omits focusHost when unsupported, and catches errors while mounted", async () => {
    const openAgent = vi.fn();
    const actionNoFocus = resolveScreenAgentOpenAction({
      item: makeAgent({ agentId: "agt-2" }),
      hostId: "srv_mac",
      navigation: { openAgent, supportsFocusHost: false },
    });
    expect(actionNoFocus).toEqual({ kind: "nav-agent", agentId: "agt-2", serverId: "srv_mac" });

    expect(
      resolveScreenAgentOpenAction({
        item: makeAgent({ agentId: "../bad" }),
        hostId: "srv_mac",
      }).kind,
    ).toBe("notice");
    expect(
      resolveScreenWorkspaceOpenAction({ workspaceId: "wks/bad", hostId: "srv_mac" }).kind,
    ).toBe("notice");

    const setNotice = vi.fn();
    await executeScreenOpenAction({
      action: actionNoFocus,
      navigation: {
        openAgent: () => {
          throw new Error("boom");
        },
      },
      openUrl: async () => {},
      setNotice,
      isMounted: () => true,
    });
    expect(setNotice).toHaveBeenCalledWith("boom");

    const setNoticeUnmounted = vi.fn();
    await executeScreenOpenAction({
      action: actionNoFocus,
      navigation: {
        openAgent: () => {
          throw new Error("ignored");
        },
      },
      openUrl: async () => {},
      setNotice: setNoticeUnmounted,
      isMounted: () => false,
    });
    // First call clears notice before executing; catch branch must not update after unmount.
    expect(setNoticeUnmounted).toHaveBeenCalledTimes(1);
    expect(setNoticeUnmounted).toHaveBeenCalledWith("");
  });
});
