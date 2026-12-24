import type { FolioAttachMode, FolioCreatedTask, FolioProject, FolioTaskCard } from "./contract.js";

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

export function attachModeLabel(mode: FolioAttachMode): string {
  return mode === "deliver" ? "已交付推进" : "接管继续";
}

const WORKFLOW_STATE_LABELS: Readonly<Record<string, string>> = {
  idle: "未开始",
  running: "进行中",
  starting: "启动中",
  waiting_human: "等待人工",
  waiting_timer: "等待计时",
  waiting_slot: "等待并发槽位",
  waiting_dependencies: "等待依赖",
  awaiting_delivery: "等待交付",
  awaiting_review: "等待审查",
  needs_check: "待核查",
  completed: "已完成",
  closed: "已关闭",
  failed: "已失败",
  blocked: "已阻塞",
};

export function workflowStateLabel(state: string): string {
  const key = state.trim().toLowerCase();
  if (!key) return "";
  return WORKFLOW_STATE_LABELS[key] ?? state.trim();
}

export type AttachFieldsInput = {
  attachedStageId?: string;
  attachedStageName?: string;
  attachMode?: FolioAttachMode;
  attachedAgentId?: string;
  skippedStageCount?: number;
  workflowState?: string;
  currentStageName?: string;
  labelSyncWarning?: string;
};

export function pickAttachFields(input: AttachFieldsInput): AttachFieldsInput {
  const out: AttachFieldsInput = {};
  if (input.attachedStageId !== undefined) out.attachedStageId = input.attachedStageId;
  if (input.attachedStageName !== undefined) out.attachedStageName = input.attachedStageName;
  if (input.attachMode !== undefined) out.attachMode = input.attachMode;
  if (input.attachedAgentId !== undefined) out.attachedAgentId = input.attachedAgentId;
  if (input.skippedStageCount !== undefined) out.skippedStageCount = input.skippedStageCount;
  if (input.workflowState !== undefined) out.workflowState = input.workflowState;
  if (input.currentStageName !== undefined) out.currentStageName = input.currentStageName;
  if (input.labelSyncWarning !== undefined) out.labelSyncWarning = input.labelSyncWarning;
  return out;
}

export function attachOutcome(input: AttachFieldsInput): {
  modeLabel: string;
  stageText: string;
  skippedText: string;
  workflowText: string;
  warningText: string;
} | null {
  const hasAttach = Boolean(
    input.attachMode || input.attachedStageName || input.attachedStageId || input.attachedAgentId,
  );
  if (!hasAttach) return null;
  const modeLabel = input.attachMode ? attachModeLabel(input.attachMode) : "";
  const stageText = input.attachedStageName || input.attachedStageId || "";
  const skipped = input.skippedStageCount ?? 0;
  const skippedText = skipped > 0 ? `已跳过前 ${skipped} 个阶段` : "";
  const wfLabel = input.workflowState ? workflowStateLabel(input.workflowState) : "";
  const workflowParts = [wfLabel, input.currentStageName?.trim() || ""].filter(Boolean);
  const workflowText = workflowParts.join(" · ");
  const warningText = (input.labelSyncWarning ?? "").trim();
  return { modeLabel, stageText, skippedText, workflowText, warningText };
}

export function taskCardData(input: {
  task: FolioCreatedTask;
  started: boolean;
  autoStart: boolean;
  startError: string;
  folioUrl: string;
  wakeEnabled?: boolean;
  wakeNote?: string;
} & AttachFieldsInput): FolioTaskCard {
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
  Object.assign(card, pickAttachFields(input));
  return card;
}
