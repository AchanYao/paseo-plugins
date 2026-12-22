import type { FolioCreatedTask, FolioProject, FolioTaskCard } from "./contract.js";

export type StartOutcome = {
  label: "已启动" | "未启动";
  detail: string;
  tone: "success" | "warning" | "danger";
};

export function startOutcome(input: { started: boolean; startError: string; autoStart: boolean }): StartOutcome {
  if (input.started) return { label: "已启动", detail: "流程已启动。", tone: "success" };
  const error = input.startError.trim();
  if (error) return { label: "未启动", detail: `启动失败：${error}`, tone: "danger" };
  if (!input.autoStart) return { label: "未启动", detail: "已选择仅记待办，未启动流程。", tone: "warning" };
  return { label: "未启动", detail: "没有可用的流程模板，流程未启动。", tone: "warning" };
}

function normalizePath(path: string): string {
  let value = path.trim().replace(/\\/g, "/");
  if (!value) return "";
  const drive = /^([a-zA-Z]):\//.exec(value);
  if (drive?.[1]) value = `${drive[1].toLowerCase()}:${value.slice(2).toLowerCase()}`;
  value = value.replace(/\/+$/, "");
  return value || "/";
}

function sameOrInside(candidate: string, root: string): boolean {
  if (!root) return false;
  if (candidate === root) return true;
  if (root === "/") return candidate.startsWith("/");
  return candidate.startsWith(`${root}/`);
}

/** Exact match wins; otherwise the longest defaultCwd that contains the workspace path. */
export function matchProjectByWorkspace(projects: readonly FolioProject[], workspacePath: string): FolioProject | null {
  const workspace = normalizePath(workspacePath);
  if (!workspace) return null;
  let best: { project: FolioProject; length: number } | null = null;
  for (const project of projects) {
    const root = normalizePath(project.defaultCwd);
    if (!sameOrInside(workspace, root)) continue;
    if (!best || root.length > best.length) best = { project, length: root.length };
  }
  return best?.project ?? null;
}

export function defaultProjectForWorkspace(projects: readonly FolioProject[], workspacePath: string): FolioProject | null {
  if (projects.length === 0) return null;
  const matched = matchProjectByWorkspace(projects, workspacePath);
  if (matched) return matched;
  return projects.find((project) => project.isDefault) ?? projects[0] ?? null;
}

export function wakeOutcome(input: { wakeEnabled?: boolean; wakeNote?: string }): {
  label: "已开启" | "未开启";
  detail: string;
  tone: "success" | "muted";
} {
  const note = (input.wakeNote ?? "").trim();
  if (input.wakeEnabled) {
    return { label: "已开启", detail: note || "到达终态后排队唤醒原对话。", tone: "success" };
  }
  return { label: "未开启", detail: note || "未开启完成后自动唤醒。", tone: "muted" };
}

export function taskCardData(input: {
  task: FolioCreatedTask;
  started: boolean;
  autoStart: boolean;
  startError: string;
  folioUrl: string;
  wakeEnabled?: boolean;
  wakeNote?: string;
}): FolioTaskCard {
  const card: FolioTaskCard = {
    taskId: input.task.id,
    title: input.task.title,
    projectName: input.task.projectName || input.task.projectId,
    started: input.started,
    autoStart: input.autoStart,
    startError: input.startError,
    folioUrl: input.folioUrl,
  };
  if (input.wakeEnabled !== undefined) card.wakeEnabled = input.wakeEnabled;
  if (input.wakeNote !== undefined) card.wakeNote = input.wakeNote;
  return card;
}
