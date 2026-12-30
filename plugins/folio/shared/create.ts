import type { FolioAttachMode, FolioCreatedTask, FolioProject, FolioTaskCard, FolioWakeStatus } from "./contract.js";

export type StartOutcome = {
  label: "已启动" | "未启动" | "待入库";
  detail: string;
  tone: "success" | "warning" | "danger";
};

export function startOutcome(input: Pick<FolioTaskCard, "started" | "startError" | "autoStart" | "startDeferredForAttachments">): StartOutcome {
  if (input.started) return { label: "已启动", detail: "流程已启动。", tone: "success" };
  const error = input.startError.trim();
  if (error) return { label: "未启动", detail: `启动失败：${error}`, tone: "danger" };
  if (input.startDeferredForAttachments) return { label: "待入库", detail: "建单时约定附件齐全后启动，当前进度见原任务。", tone: "warning" };
  if (!input.autoStart) return { label: "未启动", detail: "已选择仅记待办，未启动流程。", tone: "warning" };
  return { label: "未启动", detail: "没有可用的流程模板，流程未启动。", tone: "warning" };
}

export const MISSING_DEFAULT_PROJECT_MESSAGE =
  "Folio 站点未配置默认项目，请在提单时显式指定项目或先在 Folio 设置默认项目。";
export const MULTIPLE_DEFAULT_PROJECTS_MESSAGE =
  "Folio 站点存在多个默认项目，请显式指定目标项目。";

export type DefaultProjectResolution =
  | { ok: true; project: FolioProject }
  | { ok: false; reason: "none" | "multiple"; message: string };

/** Resolves the unique `isDefault: true` project without workspace path guessing or first-project fallback. */
export function resolveDefaultProject(projects: readonly FolioProject[]): DefaultProjectResolution {
  const defaults = projects.filter((project) => project.isDefault === true);
  if (defaults.length === 1) {
    return { ok: true, project: defaults[0]! };
  }
  if (defaults.length > 1) {
    return { ok: false, reason: "multiple", message: MULTIPLE_DEFAULT_PROJECTS_MESSAGE };
  }
  return { ok: false, reason: "none", message: MISSING_DEFAULT_PROJECT_MESSAGE };
}

export function wakeOutcome(input: {
  wakeEnabled?: boolean;
  wakeStatus?: FolioWakeStatus;
  wakeNote?: string;
}): {
  label: "已登记" | "未登记" | "结果未知" | "已开启" | "未开启";
  detail: string;
  tone: "success" | "warning" | "muted";
} {
  const note = (input.wakeNote ?? "").trim();
  if (input.wakeStatus === "registered") {
    return {
      label: "已登记",
      detail: note || "已由 Folio 登记提醒：需要人工处理或到达终态后排队通知原对话。",
      tone: "success",
    };
  }
  if (input.wakeStatus === "unknown") {
    return {
      label: "结果未知",
      detail: note || "提醒登记结果未确认，请稍后到 Folio 核对。",
      tone: "warning",
    };
  }
  if (input.wakeStatus === "not_registered") {
    return {
      label: "未登记",
      detail: note || "未登记完成后自动提醒。",
      tone: "muted",
    };
  }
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
  wakeStatus?: FolioWakeStatus;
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
  if (input.wakeStatus !== undefined) card.wakeStatus = input.wakeStatus;
  if (input.wakeNote !== undefined) card.wakeNote = input.wakeNote;
  Object.assign(card, pickAttachFields(input));
  return card;
}
