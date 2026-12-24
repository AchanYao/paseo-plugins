import type { PluginHostNavigationActions } from "@getpaseo/plugin/client";
import type { FolioBoardTask } from "../shared/contract.js";
import type { FolioTaskAgentItem } from "../shared/task-agents.js";
import type {
  FolioTaskDetailCounts,
  FolioTaskDetailRun,
  FolioTaskDetailStage,
} from "../shared/task-detail.js";
import { buildPaseoAgentInternalUrl } from "./task-agents-logic.js";
import {
  type TaskView,
  attentionReasonTone,
  attentionText,
  compareTasks,
  statusText,
  tasksForView,
  workflowText,
} from "./tasks.js";

export type TaskGroupBy = "priority" | "project";

export type RailDotTone = "success" | "warning" | "danger" | "accent" | "muted";

export type ProjectOption = {
  key: string;
  label: string;
  count: number;
};

export type TaskListGroup = {
  key: string;
  label: string;
  tone: RailDotTone;
  items: FolioBoardTask[];
};

export type StageVisualTone = "delivered" | "running" | "attention" | "failed" | "pending" | "archived";

export type PendingStageCollapse =
  | { kind: "stage"; stage: FolioTaskDetailStage; index: number }
  | { kind: "collapsed"; stages: FolioTaskDetailStage[]; startIndex: number; endIndex: number };

export type ScreenNavigationLike = Partial<
  PluginHostNavigationActions & {
    readonly supportsFocusHost?: boolean;
  }
>;

export type ScreenOpenAction =
  | { kind: "notice"; message: string }
  | { kind: "nav-agent"; agentId: string; serverId: string; focusHost?: boolean }
  | { kind: "nav-workspace"; workspaceId: string; serverId: string; focusHost?: boolean }
  | { kind: "internal-url"; url: string };

const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const UNSAFE_PASEO_SEGMENT_RE = /[\s/\\?#]/;
const UNNAMED_PROJECT_KEY = "__unnamed__";

export function taskProjectKey(task: Pick<FolioBoardTask, "projectId" | "projectName">): string {
  const id = task.projectId?.trim() ?? "";
  if (id) return id;
  const name = task.projectName.trim();
  if (name) return `name:${name}`;
  return UNNAMED_PROJECT_KEY;
}

export function taskProjectLabel(task: Pick<FolioBoardTask, "projectName">): string {
  return task.projectName.trim() || "未命名项目";
}

export function projectOptions(items: readonly FolioBoardTask[]): ProjectOption[] {
  const map = new Map<string, ProjectOption>();
  for (const task of items) {
    const key = taskProjectKey(task);
    const label = taskProjectLabel(task);
    const existing = map.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      map.set(key, { key, label, count: 1 });
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    return a.label.localeCompare(b.label, "zh-CN");
  });
}

export function hasActiveFilters(input: {
  view: TaskView;
  projectKey: string;
  query: string;
}): boolean {
  return input.view !== "active" || input.projectKey.trim() !== "" || input.query.trim() !== "";
}

function taskSearchHaystack(task: FolioBoardTask): string {
  const parts: string[] = [
    task.title,
    task.id,
    task.projectName,
    task.currentStageName ?? "",
    task.attention?.stageName ?? "",
    task.attention?.reason ?? "",
    task.attention ? attentionText(task.attention) : "",
    task.status,
    statusText(task.status),
    task.workflowState,
    workflowText(task.workflowState),
    task.nextAction,
  ];
  return parts.join("\n").toLowerCase();
}

export function filterBoardTasks(
  items: readonly FolioBoardTask[],
  input: {
    view: TaskView;
    projectKey: string;
    query: string;
  },
): FolioBoardTask[] {
  const byView = tasksForView(items, input.view);
  const projectKey = input.projectKey.trim();
  const normalizedQuery = input.query.trim().toLowerCase();

  return byView.filter((task) => {
    if (projectKey && taskProjectKey(task) !== projectKey) return false;
    if (normalizedQuery) {
      const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
      const haystack = taskSearchHaystack(task);
      for (const token of tokens) {
        if (!haystack.includes(token)) return false;
      }
    }
    return true;
  });
}

export function emptyFilteredMessage(input: {
  view: TaskView;
  projectLabel: string;
  query: string;
}): string {
  const clauses: string[] = [];
  if (input.view === "attention") clauses.push("需关注");
  else if (input.view === "active") clauses.push("活跃");
  else clauses.push("全部");
  if (input.projectLabel.trim()) clauses.push(`项目 ${input.projectLabel.trim()}`);
  if (input.query.trim()) clauses.push(`关键词「${input.query.trim()}」`);
  return `当前条件（${clauses.join(" · ")}）下无匹配任务。`;
}

export function taskDotTone(task: FolioBoardTask): RailDotTone {
  if (task.attention) {
    return attentionReasonTone(task.attention.reason);
  }
  if (task.status === "blocked" || task.workflowState === "failed") return "danger";
  if (task.status === "awaiting_review" || task.workflowState === "waiting_human") return "warning";
  if (task.status === "in_progress" || task.workflowState === "running") return "accent";
  if (task.status === "done" || task.workflowState === "completed") return "success";
  return "muted";
}

export function taskMetaSummary(task: FolioBoardTask): {
  project: string;
  highlight: string;
  highlightTone: RailDotTone;
  trailing: string;
} {
  const project = taskProjectLabel(task);
  if (task.attention) {
    const brief = task.attention.briefSummary;
    const reasonLabel =
      task.attention.reason === "awaiting_review" && brief && brief.status === "pending_review"
        ? `待审简报 v${brief.latestRev}`
        : attentionText(task.attention);
    const stageName = task.attention.stageName || task.currentStageName || "";
    const highlightTone: RailDotTone = attentionReasonTone(task.attention.reason);
    return {
      project,
      highlight: reasonLabel,
      highlightTone,
      trailing: stageName || statusText(task.status),
    };
  }
  const currentStage = task.currentStageName?.trim() ?? "";
  if (currentStage) {
    return {
      project,
      highlight: currentStage,
      highlightTone: task.status === "in_progress" || task.workflowState === "running" ? "accent" : "muted",
      trailing: workflowText(task.workflowState),
    };
  }
  return {
    project,
    highlight: statusText(task.status),
    highlightTone: taskDotTone(task),
    trailing: workflowText(task.workflowState),
  };
}

function priorityGroupSpec(task: FolioBoardTask): { key: string; label: string; order: number; tone: RailDotTone } {
  if (task.attention) return { key: "attention", label: "需关注", order: 0, tone: "warning" };
  if (task.status === "blocked") return { key: "blocked", label: "受阻", order: 1, tone: "danger" };
  if (task.status === "awaiting_review") return { key: "review", label: "待验收", order: 2, tone: "warning" };
  if (task.status === "in_progress") return { key: "in_progress", label: "进行中", order: 3, tone: "accent" };
  if (task.status === "ready") return { key: "ready", label: "可开始", order: 4, tone: "muted" };
  if (task.status === "backlog") return { key: "backlog", label: "待办", order: 5, tone: "muted" };
  return { key: "other", label: "其他 / 已结束", order: 6, tone: "muted" };
}

export function groupBoardTasks(
  tasks: readonly FolioBoardTask[],
  groupBy: TaskGroupBy,
): TaskListGroup[] {
  if (tasks.length === 0) return [];
  if (groupBy === "project") {
    const map = new Map<string, TaskListGroup>();
    for (const task of tasks) {
      const key = taskProjectKey(task);
      const label = taskProjectLabel(task);
      let group = map.get(key);
      if (!group) {
        group = { key, label, tone: "muted", items: [] };
        map.set(key, group);
      }
      group.items.push(task);
      if (task.attention) group.tone = "warning";
    }
    const groups = Array.from(map.values()).map((group) => ({
      ...group,
      items: group.items.slice().sort(compareTasks),
    }));
    groups.sort((a, b) => {
      const attA = a.items.some((task) => task.attention !== null) ? 0 : 1;
      const attB = b.items.some((task) => task.attention !== null) ? 0 : 1;
      if (attA !== attB) return attA - attB;
      if (b.items.length !== a.items.length) return b.items.length - a.items.length;
      return a.label.localeCompare(b.label, "zh-CN");
    });
    return groups;
  }

  const map = new Map<string, TaskListGroup & { order: number }>();
  for (const task of tasks) {
    const spec = priorityGroupSpec(task);
    let group = map.get(spec.key);
    if (!group) {
      group = { key: spec.key, label: spec.label, tone: spec.tone, order: spec.order, items: [] };
      map.set(spec.key, group);
    }
    group.items.push(task);
  }
  return Array.from(map.values())
    .sort((a, b) => a.order - b.order)
    .map(({ key, label, tone, items }) => ({
      key,
      label,
      tone,
      items: items.slice().sort(compareTasks),
    }));
}

export function formatCompactRelativeTime(iso: string, nowMs: number = Date.now()): string {
  const trimmed = iso.trim();
  if (!trimmed) return "";
  const ts = Date.parse(trimmed);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}h`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay === 1) return "昨天";
  if (diffDay < 7) return `${diffDay}d`;
  const date = new Date(ts);
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${mm}-${dd}`;
}

export function formatStageNumber(position: number | null, fallbackIndex: number): string {
  const num = position !== null && Number.isFinite(position) ? position + 1 : fallbackIndex + 1;
  return String(Math.max(1, num)).padStart(2, "0");
}

export function stageTone(
  stage: FolioTaskDetailStage,
  taskAttention: FolioBoardTask["attention"],
): StageVisualTone {
  if (stage.archived) return "archived";
  if (stage.isCurrent && taskAttention) {
    if (attentionReasonTone(taskAttention.reason) === "danger") {
      return "failed";
    }
    return "attention";
  }
  const st = stage.status.trim().toLowerCase();
  if (st === "delivered" || st === "completed" || st === "done") return "delivered";
  if (st === "failed") return "failed";
  if (st === "waiting_human" || st === "awaiting_delivery" || st === "blocked") return "attention";
  if (st === "active" || st === "running" || stage.isCurrent) {
    if (stage.runs.some((run) => run.runStatus === "failed")) return "failed";
    if (stage.runs.some((run) => run.runStatus === "waiting_human" || run.runStatus === "awaiting_delivery")) {
      return "attention";
    }
    return "running";
  }
  return "pending";
}

export function stageDisplayStatusLabel(
  stage: FolioTaskDetailStage,
  tone: StageVisualTone,
  taskAttention: FolioBoardTask["attention"],
): string {
  const runCount = stage.runs.length;
  const latestRun = runCount > 0 ? stage.runs[runCount - 1] : null;
  const attempt = latestRun?.attempt ?? null;
  if (stage.archived) {
    return runCount > 0 ? `已移除阶段 · ${runCount} 次运行` : "已移除阶段";
  }
  if (tone === "delivered") {
    return runCount > 0 ? `已交付 · ${runCount} 次运行` : "已交付";
  }
  if (tone === "failed") {
    if (stage.isCurrent && taskAttention) {
      const reason = attentionText(taskAttention);
      return attempt && attempt > 1 ? `${reason} · 第 ${attempt} 轮` : reason;
    }
    return attempt ? `失败 · 第 ${attempt} 轮` : "失败";
  }
  if (tone === "attention") {
    if (stage.isCurrent && taskAttention) {
      const reason = attentionText(taskAttention);
      return attempt ? `${reason} · 第 ${attempt} 轮` : reason;
    }
    if (stage.status === "waiting_human") return attempt ? `待人工审核 · 第 ${attempt} 轮` : "待人工审核";
    if (stage.status === "awaiting_delivery") return attempt ? `待补交付 · 第 ${attempt} 轮` : "待补交付";
    return attempt ? `需关注 · 第 ${attempt} 轮` : "需关注";
  }
  if (tone === "running") {
    return attempt ? `进行中 · 第 ${attempt} 轮` : "进行中";
  }
  return "待开始";
}

export function runDisplayTitle(stage: FolioTaskDetailStage, run: FolioTaskDetailRun): string {
  const role = run.roleName.trim() || stage.roleName.trim();
  const base = stage.name.trim() || "阶段运行";
  const round = run.attempt ? `第 ${run.attempt} 轮` : "";
  if (role && round) return `${base} · ${role} · ${round}`;
  if (role) return `${base} · ${role}`;
  if (round) return `${base} · ${round}`;
  if (run.agent?.title?.trim()) return run.agent.title.trim();
  return base;
}

export function formatDetailCountsLine(counts: FolioTaskDetailCounts): string {
  const parts: string[] = [];
  if (counts.stagesTotal > 0) parts.push(`${counts.stagesTotal} 阶段`);
  if (counts.sessionsTotal > 0) {
    const breakdown: string[] = [];
    if (counts.local > 0) breakdown.push(`${counts.local} 本机`);
    if (counts.remote > 0) breakdown.push(`${counts.remote} 其他主机`);
    const unavailable = counts.sessionsTotal - counts.local - counts.remote;
    if (unavailable > 0) breakdown.push(`${unavailable} 不可用`);
    parts.push(
      breakdown.length > 0
        ? `${counts.sessionsTotal} 个关联会话（${breakdown.join(" · ")}）`
        : `${counts.sessionsTotal} 个关联会话`,
    );
  } else {
    parts.push("暂无关联会话");
  }
  return parts.join(" · ");
}

/** Keeps active/completed/archived stages expanded and folds consecutive trailing pending stages (>= 2). */
export function partitionPendingStages(
  stages: readonly FolioTaskDetailStage[],
  taskAttention: FolioBoardTask["attention"],
): PendingStageCollapse[] {
  const result: PendingStageCollapse[] = [];
  let i = 0;
  while (i < stages.length) {
    const stage = stages[i]!;
    const tone = stageTone(stage, taskAttention);
    if (tone === "pending" && stage.runs.length === 0) {
      let j = i;
      while (j < stages.length) {
        const next = stages[j]!;
        if (stageTone(next, taskAttention) === "pending" && next.runs.length === 0) {
          j += 1;
        } else {
          break;
        }
      }
      const runLen = j - i;
      const onlyArchivedFollow = stages.slice(j).every((later) => later.archived);
      // Collapse consecutive pending stages without runs when 2+ sit at the tail of active stages.
      if (runLen >= 2 && onlyArchivedFollow) {
        result.push({
          kind: "collapsed",
          stages: stages.slice(i, j),
          startIndex: i,
          endIndex: j - 1,
        });
        i = j;
        continue;
      }
    }
    result.push({ kind: "stage", stage, index: i });
    i += 1;
  }
  return result;
}

function validateSegment(
  raw: string,
  label: string,
): { ok: true; value: string } | { ok: false; message: string } {
  if (ASCII_CONTROL_RE.test(raw)) {
    return { ok: false, message: `${label}格式非法，无法跳转。` };
  }
  const value = raw.trim();
  if (!value) return { ok: false, message: `缺少有效的${label}，无法跳转。` };
  if (value === "." || value === ".." || UNSAFE_PASEO_SEGMENT_RE.test(value)) {
    return { ok: false, message: `${label}格式非法，无法跳转。` };
  }
  return { ok: true, value };
}

export function buildPaseoWorkspaceInternalUrl(
  hostId: string,
  workspaceId: string,
): { ok: true; url: string } | { ok: false; message: string } {
  const validHost = validateSegment(hostId, "主机标识");
  if (!validHost.ok) return validHost;
  const validWorkspace = validateSegment(workspaceId, "工作区编号");
  if (!validWorkspace.ok) return validWorkspace;
  return {
    ok: true,
    url: `paseo://h/${encodeURIComponent(validHost.value)}/workspace/${encodeURIComponent(validWorkspace.value)}`,
  };
}

export function resolveScreenAgentOpenAction(input: {
  item: FolioTaskAgentItem;
  hostId: string;
  navigation?: ScreenNavigationLike;
}): ScreenOpenAction {
  const { item, hostId, navigation } = input;
  if (item.availability !== "local") {
    return {
      kind: "notice",
      message:
        item.unavailableReason ||
        (item.availability === "remote"
          ? "该会话位于其他主机，无法在当前主机直接打开。"
          : "当前主机未找到该会话，无法打开。"),
    };
  }
  const validAgent = validateSegment(item.agentId, "会话编号");
  if (!validAgent.ok) return { kind: "notice", message: validAgent.message };
  if (typeof navigation?.openAgent === "function") {
    const validHost = validateSegment(hostId, "主机标识");
    return {
      kind: "nav-agent",
      agentId: validAgent.value,
      serverId: validHost.ok ? validHost.value : "",
      ...(navigation.supportsFocusHost ? { focusHost: true } : {}),
    };
  }
  const internal = buildPaseoAgentInternalUrl(hostId, validAgent.value);
  if (internal.ok) return { kind: "internal-url", url: internal.url };
  return { kind: "notice", message: internal.message };
}

export function resolveScreenWorkspaceOpenAction(input: {
  workspaceId: string;
  hostId: string;
  navigation?: ScreenNavigationLike;
}): ScreenOpenAction {
  const validWorkspace = validateSegment(input.workspaceId, "工作区编号");
  if (!validWorkspace.ok) return { kind: "notice", message: validWorkspace.message };
  if (typeof input.navigation?.openWorkspace === "function") {
    const validHost = validateSegment(input.hostId, "主机标识");
    return {
      kind: "nav-workspace",
      workspaceId: validWorkspace.value,
      serverId: validHost.ok ? validHost.value : "",
      ...(input.navigation.supportsFocusHost ? { focusHost: true } : {}),
    };
  }
  const internal = buildPaseoWorkspaceInternalUrl(input.hostId, validWorkspace.value);
  if (internal.ok) return { kind: "internal-url", url: internal.url };
  return { kind: "notice", message: internal.message };
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return fallback;
}

export async function executeScreenOpenAction(input: {
  action: ScreenOpenAction;
  navigation?: ScreenNavigationLike;
  openUrl: (url: string) => Promise<void>;
  setNotice: (message: string) => void;
  isMounted: () => boolean;
}): Promise<void> {
  const { action, navigation, openUrl, setNotice, isMounted } = input;
  if (action.kind === "notice") {
    setNotice(action.message);
    return;
  }
  setNotice("");
  try {
    if (action.kind === "nav-agent" && typeof navigation?.openAgent === "function") {
      navigation.openAgent({
        agentId: action.agentId,
        ...(action.serverId ? { serverId: action.serverId } : {}),
        ...(action.focusHost ? { focusHost: true } : {}),
      });
      return;
    }
    if (action.kind === "nav-workspace" && typeof navigation?.openWorkspace === "function") {
      navigation.openWorkspace({
        workspaceId: action.workspaceId,
        ...(action.serverId ? { serverId: action.serverId } : {}),
        ...(action.focusHost ? { focusHost: true } : {}),
      });
      return;
    }
    if (action.kind === "internal-url") {
      await openUrl(action.url);
    }
  } catch (error) {
    if (isMounted()) {
      setNotice(errorMessage(error, "无法跳转到目标会话或工作区。"));
    }
  }
}

export function resolveSelectedTaskId(input: {
  tasks: readonly FolioBoardTask[];
  selectedTaskId: string;
  compact: boolean;
  lockSelectedTaskId?: boolean;
}): string {
  if (input.lockSelectedTaskId && input.selectedTaskId) {
    return input.selectedTaskId;
  }
  if (input.tasks.length === 0) return "";
  if (input.selectedTaskId && input.tasks.some((task) => task.id === input.selectedTaskId)) {
    return input.selectedTaskId;
  }
  if (input.compact) return "";
  return input.tasks[0]!.id;
}

export function wouldFilterHideSelectedTask(input: {
  allItems: readonly FolioBoardTask[];
  currentTaskId: string;
  nextView: TaskView;
  nextProjectKey: string;
  nextQuery: string;
}): boolean {
  if (!input.currentTaskId) return false;
  const nextList = filterBoardTasks(input.allItems, {
    view: input.nextView,
    projectKey: input.nextProjectKey,
    query: input.nextQuery,
  });
  return !nextList.some((task) => task.id === input.currentTaskId);
}

export function resolveInlineSiteFormOpen(input: {
  compact: boolean;
  siteFormOpen: boolean;
  autoShowSiteForm: boolean;
  siteFormDismissed: boolean;
}): boolean {
  if (input.compact) return false;
  return input.siteFormOpen || (input.autoShowSiteForm && !input.siteFormDismissed);
}

export function shouldShowDetailDrill(input: {
  compact: boolean;
  compactInDetail: boolean;
  selectedTaskId: string;
  showTasks: boolean;
  isBoardProblem: boolean;
}): boolean {
  return (
    input.compact &&
    input.compactInDetail &&
    Boolean(input.selectedTaskId) &&
    input.showTasks &&
    !input.isBoardProblem
  );
}

export function nonAgentRunStatusLabel(runStatus: string): string {
  const trimmed = runStatus.trim();
  if (!trimmed) return "无会话";
  if (trimmed === "delivered") return "已交付";
  return workflowText(trimmed);
}

export function hostAddressSummary(url: string, urlSourceLabelText: string): string {
  const cleaned = url.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  if (!cleaned) return urlSourceLabelText;
  return `${cleaned} · ${urlSourceLabelText}`;
}
