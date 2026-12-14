import { describe, expect, it } from "vitest";
import type { FolioBoard, FolioBoardTask } from "../shared/contract.js";
import {
  attentionText,
  boardView,
  emptyTasksMessage,
  formatUpdatedAt,
  statusText,
  tasksForView,
  workflowText,
} from "../client/tasks.js";

const SITE: FolioBoard["site"] = {
  state: "online",
  url: "http://127.0.0.1:47321",
  healthUrl: "http://127.0.0.1:47321",
  demo: false,
  sdk: "0.17.1",
  message: "",
  checkedAt: "2026-01-02T03:04:05.000Z",
  urlSource: "default",
};

function task(partial: Partial<FolioBoardTask> & Pick<FolioBoardTask, "id" | "status" | "updatedAt">): FolioBoardTask {
  return {
    title: partial.id,
    projectName: "Folio",
    workflowState: "running",
    nextAction: "继续",
    attention: null,
    ...partial,
  };
}

describe("task labels", () => {
  it("maps known Folio words, names closed, and keeps unknown text", () => {
    expect(statusText("done")).toBe("已完成");
    expect(statusText("closed")).toBe("已关闭");
    expect(statusText("archived")).toBe("archived");
    expect(statusText("")).toBe("—");
    expect(workflowText("running")).toBe("运行中");
    expect(workflowText("closed")).toBe("已关闭");
    expect(workflowText("nope")).toBe("nope");
    expect(attentionText({ reason: "awaiting_review", stageKind: "human_only" })).toBe("待人工审核");
    expect(attentionText({ reason: "awaiting_review", stageKind: "agent" })).toBe("待验收");
    expect(attentionText({ reason: "needs_check", stageKind: "" })).toBe("要确认");
    expect(attentionText({ reason: "permission", stageKind: "" })).toBe("权限阻塞");
    expect(attentionText({ reason: "custom_reason", stageKind: "" })).toBe("custom_reason");
  });

  it("formats a timestamp in the requested zone and keeps an unreadable value", () => {
    expect(formatUpdatedAt("2026-01-02T03:04:05.000Z", "UTC")).toBe("2026-01-02 03:04");
    expect(formatUpdatedAt("not-a-date")).toBe("not-a-date");
    expect(formatUpdatedAt("  ")).toBe("—");
  });
});

describe("task views", () => {
  const items = [
    task({ id: "backlog-old", status: "backlog", updatedAt: "2026-01-01T00:00:00.000Z" }),
    task({ id: "blocked", status: "blocked", updatedAt: "2026-01-02T00:00:00.000Z" }),
    task({ id: "review", status: "awaiting_review", updatedAt: "2026-01-03T00:00:00.000Z" }),
    task({ id: "progress", status: "in_progress", updatedAt: "2026-01-04T00:00:00.000Z" }),
    task({ id: "ready", status: "ready", updatedAt: "2026-01-05T00:00:00.000Z" }),
    task({ id: "backlog-new", status: "backlog", updatedAt: "2026-01-06T00:00:00.000Z" }),
    task({ id: "done", status: "done", updatedAt: "2026-01-07T00:00:00.000Z" }),
    task({ id: "closed", status: "closed", updatedAt: "2026-01-08T00:00:00.000Z" }),
    task({
      id: "attention-old",
      status: "in_progress",
      updatedAt: "2026-01-01T00:00:00.000Z",
      attention: { reason: "permission", stageName: "实现", stageKind: "agent" },
    }),
    task({ id: "archived", status: "archived", updatedAt: "2026-01-09T00:00:00.000Z" }),
    task({
      id: "attention-new",
      status: "backlog",
      updatedAt: "2026-02-01T00:00:00.000Z",
      attention: { reason: "blocked", stageName: "", stageKind: "" },
    }),
  ];

  it("sorts attention first, then status, then newer updates", () => {
    expect(tasksForView(items, "all").map((item) => item.id)).toEqual([
      "attention-new",
      "attention-old",
      "blocked",
      "review",
      "progress",
      "ready",
      "backlog-new",
      "backlog-old",
      "archived",
      "closed",
      "done",
    ]);
  });

  it("defaults the active view to unfinished tasks and can show attention or everything", () => {
    expect(tasksForView(items, "active").map((item) => item.id)).not.toContain("done");
    expect(tasksForView(items, "active").map((item) => item.id)).not.toContain("closed");
    expect(tasksForView(items, "active").map((item) => item.id)).toContain("archived");
    expect(tasksForView(items, "attention").map((item) => item.id)).toEqual(["attention-new", "attention-old"]);
    expect(emptyTasksMessage("active")).toBe("没有未完成且未关闭的任务。");
    expect(emptyTasksMessage("attention")).toBe("没有需要关注的任务。");
    expect(emptyTasksMessage("all")).toBe("站点上还没有任务。");
  });
});

describe("stale task list", () => {
  const ready: FolioBoard = {
    site: SITE,
    tasks: { state: "ready", items: [task({ id: "live", status: "ready", updatedAt: "2026-01-02T00:00:00.000Z" })] },
  };

  it("drops a previous ready list when the latest read failed", () => {
    const view = boardView({ data: ready, failed: true, view: "all" });
    expect(view.showTasks).toBe(false);
    expect(view.tasks).toEqual([]);
    expect(view.site).toBeNull();
    expect(view.counts).toBeNull();
  });

  it("does not present items from an unavailable snapshot", () => {
    const offline: FolioBoard = {
      site: { ...SITE, state: "offline", message: "未检测到运行中的 Folio。" },
      tasks: { state: "unavailable", message: "未检测到运行中的 Folio。" },
    };
    const view = boardView({ data: offline, failed: false, view: "active" });
    expect(view.showTasks).toBe(false);
    expect(view.tasks).toEqual([]);
    expect(view.counts).toBeNull();
    expect(view.tasksMessage).toBe("未检测到运行中的 Folio。");
    expect(view.site?.state).toBe("offline");
  });
});
