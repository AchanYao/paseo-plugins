import type { FolioBoard, FolioBoardScope, FolioBoardTask } from "../shared/contract.js";
import type { StatusColor } from "./presentation.js";

export type TaskView = "active" | "attention" | "all";

const STATUS_LABEL: Record<string, string> = {
  backlog: "待办",
  ready: "可开始",
  in_progress: "进行中",
  blocked: "受阻",
  awaiting_review: "待验收",
  done: "已完成",
  closed: "已关闭",
};

const WORKFLOW_LABEL: Record<string, string> = {
  idle: "未启动",
  waiting_dependencies: "等前置",
  waiting_slot: "等槽位",
  waiting_timer: "定时等待",
  running: "运行中",
  waiting_human: "待人工",
  awaiting_delivery: "待补交付",
  blocked: "受阻",
  completed: "已完成",
  failed: "失败",
  closed: "已关闭",
};

const STATUS_RANK: Record<string, number> = {
  blocked: 1,
  awaiting_review: 2,
  in_progress: 3,
  ready: 4,
  backlog: 5,
};

export function statusText(status: string): string {
  if (!status) return "—";
  return STATUS_LABEL[status] ?? status;
}

export function workflowText(state: string): string {
  if (!state) return "—";
  return WORKFLOW_LABEL[state] ?? state;
}

const DANGER_ATTENTION_REASONS = new Set([
  "workflow_failed",
  "permission",
  "blocked",
  "paseo_unreachable",
  "stage_timeout",
  "execution_error",
  "runtime_interrupted",
]);

export function attentionReasonTone(reason: string): "danger" | "warning" {
  return DANGER_ATTENTION_REASONS.has(reason) ? "danger" : "warning";
}

export function formatAttentionBadge(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  if (count > 99) return "99+";
  return String(Math.floor(count));
}

export function attentionText(attention: { reason: string; stageKind: string }): string {
  if (attention.reason === "awaiting_delivery") return "待补交付";
  if (attention.reason === "permission") return "权限阻塞";
  if (attention.reason === "workflow_failed") return "流程失败";
  if (attention.reason === "paseo_unreachable") return "主机离线";
  if (attention.reason === "upstream_closed") return "前置已关闭";
  if (attention.reason === "stage_wait_blocked") return "等待条件阻塞";
  if (attention.reason === "stage_timeout") return "阶段超时";
  if (attention.reason === "execution_error") return "执行异常";
  if (attention.reason === "runtime_interrupted") return "运行中断";
  if (attention.reason === "awaiting_review" && attention.stageKind === "human_only") return "待人工审核";
  if (attention.reason === "awaiting_review") return "待验收";
  if (attention.reason === "blocked") return "受阻";
  if (attention.reason === "needs_check") return "要确认";
  return attention.reason || "—";
}

export function isActiveStatus(status: string): boolean {
  return status !== "done" && status !== "closed";
}

function rank(task: FolioBoardTask): number {
  if (task.attention) return 0;
  return STATUS_RANK[task.status] ?? 6;
}

export function compareTasks(a: FolioBoardTask, b: FolioBoardTask): number {
  const byRank = rank(a) - rank(b);
  if (byRank !== 0) return byRank;
  const byTime = b.updatedAt.localeCompare(a.updatedAt);
  if (byTime !== 0) return byTime;
  return a.id.localeCompare(b.id);
}

export function taskCounts(items: readonly FolioBoardTask[]): { active: number; attention: number; all: number } {
  return {
    all: items.length,
    active: items.filter((task) => isActiveStatus(task.status)).length,
    attention: items.filter((task) => task.attention !== null).length,
  };
}

export function tasksForView(items: readonly FolioBoardTask[], view: TaskView): FolioBoardTask[] {
  const filtered = items.filter((task) => {
    if (view === "all") return true;
    if (view === "attention") return task.attention !== null;
    return isActiveStatus(task.status);
  });
  return filtered.slice().sort(compareTasks);
}

export function emptyTasksMessage(view: TaskView): string {
  if (view === "attention") return "没有需要关注的任务。";
  if (view === "all") return "站点上还没有任务。";
  return "没有未完成且未关闭的任务。";
}

export function formatUpdatedAt(iso: string, timeZone?: string): string {
  const trimmed = iso.trim();
  if (!trimmed) return "—";
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return trimmed;
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  };
  if (timeZone) options.timeZone = timeZone;
  return new Intl.DateTimeFormat("sv-SE", options).format(date);
}

export function boardView(input: {
  data: FolioBoard | undefined;
  failed: boolean;
  view: TaskView;
  scope?: FolioBoardScope;
}): {
  site: FolioBoard["site"] | null;
  showTasks: boolean;
  tasks: FolioBoardTask[];
  counts: { active: number; attention: number; all: number | null } | null;
  tasksMessage: string | null;
  tasksTone: StatusColor | null;
} {
  if (input.failed || !input.data) {
    return { site: null, showTasks: false, tasks: [], counts: null, tasksMessage: null, tasksTone: null };
  }
  if (input.data.tasks.state !== "ready") {
    const tone: StatusColor = input.data.tasks.state === "missing_token" || input.data.tasks.state === "unavailable"
      ? "statusWarning"
      : "statusDanger";
    return {
      site: input.data.site,
      showTasks: false,
      tasks: [],
      counts: null,
      tasksMessage: input.data.tasks.message,
      tasksTone: tone,
    };
  }
  const rawCounts = taskCounts(input.data.tasks.items);
  const scope = input.scope ?? "all";
  return {
    site: input.data.site,
    showTasks: true,
    tasks: tasksForView(input.data.tasks.items, input.view),
    counts: {
      active: rawCounts.active,
      attention: rawCounts.attention,
      all: scope === "all" ? rawCounts.all : null,
    },
    tasksMessage: null,
    tasksTone: null,
  };
}
