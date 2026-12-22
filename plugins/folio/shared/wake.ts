export const FOLIO_STAGE_LABELS = [
  "folio.task_id",
  "folio.run_id",
  "folio.stage_id",
  "folio.spawn_nonce",
] as const;

export const WAKE_TERMINAL_KINDS = ["completed", "closed", "failed", "blocked"] as const;
export type WakeTerminalKind = (typeof WAKE_TERMINAL_KINDS)[number];

export const WAKE_WATCH_STATUSES = [
  "watching",
  "pending_delivery",
  "woken",
  "skipped_archived",
  "skipped_missing",
  "skipped_ineligible",
  "skipped_deleted",
  "expired",
] as const;
export type WakeWatchStatus = (typeof WAKE_WATCH_STATUSES)[number];

export const WAKE_ACTIVE_STATUSES: readonly WakeWatchStatus[] = ["watching", "pending_delivery"];

export const WAKE_POLL_INTERVAL_MS = 15_000;
export const WAKE_INITIAL_POLL_DELAY_MS = 3_000;
export const WAKE_BACKOFF_STEPS_MS = [15_000, 30_000, 60_000, 120_000] as const;
export const WAKE_WATCH_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const WAKE_MAX_TERMINAL_HISTORY = 200;
export const WAKE_MAX_DELIVERY_ATTEMPTS = 10;
export const WAKE_MESSAGE_MAX_CHARS = 1500;

export function hasFolioStageLabel(labels: Readonly<Record<string, string | undefined>> | null | undefined): boolean {
  if (!labels) return false;
  for (const label of FOLIO_STAGE_LABELS) {
    const value = labels[label];
    if (typeof value === "string" && value.trim().length > 0) return true;
  }
  return false;
}

export function isWakeActiveStatus(status: WakeWatchStatus): boolean {
  return status === "watching" || status === "pending_delivery";
}

export function wakeMessageId(taskId: string, sourceAgentId: string): string {
  return `folio-wake:${taskId.trim()}:${sourceAgentId.trim()}`;
}

export function siteOriginOf(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return parsed.origin.toLowerCase();
  } catch {
    return "";
  }
}

export function wakeBackoffMs(consecutiveFailures: number): number {
  const index = Math.max(0, Math.min(consecutiveFailures - 1, WAKE_BACKOFF_STEPS_MS.length - 1));
  return WAKE_BACKOFF_STEPS_MS[index] ?? WAKE_POLL_INTERVAL_MS;
}

export type WakeTaskStateLike = {
  status?: string | null;
  workflowState?: string | null;
  completedAt?: string | null;
  closedAt?: string | null;
};

function hasText(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function normLower(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/**
 * Classifies whether a Folio task has reached a single-shot terminal state for wake-on-complete.
 * Non-terminal and human-attention states (`waiting_human`, `awaiting_review`, etc.) return null.
 */
export function classifyFolioTaskTerminal(task: WakeTaskStateLike): WakeTerminalKind | null {
  const status = normLower(task.status);
  const workflowState = normLower(task.workflowState);

  if (status === "closed" || workflowState === "closed" || hasText(task.closedAt)) {
    return "closed";
  }
  if (status === "done" || workflowState === "completed" || hasText(task.completedAt)) {
    return "completed";
  }
  if (workflowState === "failed") {
    return "failed";
  }
  if (status === "blocked" || workflowState === "blocked") {
    return "blocked";
  }
  return null;
}

export const WAKE_TERMINAL_LABELS: Record<WakeTerminalKind, string> = {
  completed: "已完成",
  closed: "已关闭",
  failed: "已失败",
  blocked: "已阻塞",
};

function truncateChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1)}…`;
}

function safeHttpUrl(url: string | undefined): string {
  const trimmed = (url ?? "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    return trimmed;
  } catch {
    return "";
  }
}

export type FormatWakeMessageInput = {
  kind: WakeTerminalKind;
  taskId: string;
  title: string;
  projectName?: string;
  status?: string;
  workflowState?: string;
  endedStageName?: string;
  summary?: string;
  siteUrl?: string;
};

/** Formats a concise, structured plain-text wake message capped at 1500 characters. */
export function formatWakeMessage(input: FormatWakeMessageInput): string {
  const label = WAKE_TERMINAL_LABELS[input.kind];
  const header = `[Folio 任务${label}] ${input.title.trim() || input.taskId} (${input.taskId})`;
  const stateParts = [input.status?.trim(), input.workflowState?.trim()].filter(Boolean);
  const metaLines: string[] = [header];
  if (input.projectName?.trim()) metaLines.push(`项目：${input.projectName.trim()}`);
  metaLines.push(`最终状态：${stateParts.length > 0 ? stateParts.join(" / ") : label}`);
  if (input.endedStageName?.trim()) metaLines.push(`结束阶段：${input.endedStageName.trim()}`);

  const footerLines: string[] = [];
  const safeUrl = safeHttpUrl(input.siteUrl);
  if (safeUrl) footerLines.push(`站点：${safeUrl}`);
  footerLines.push("提示：此消息为任务终态自动通知，请基于结果继续推进，切勿越权自动审批或替用户拍板人工节点。");

  const rawSummary = (input.summary ?? "").replace(/\r\n/g, "\n").trim();
  if (!rawSummary) {
    return truncateChars([...metaLines, ...footerLines].join("\n"), WAKE_MESSAGE_MAX_CHARS);
  }

  const summaryPrefix = "关键摘要：";
  const fixedText = [...metaLines, summaryPrefix, ...footerLines].join("\n");
  const budget = WAKE_MESSAGE_MAX_CHARS - fixedText.length;
  if (budget <= 12) {
    return truncateChars([...metaLines, ...footerLines].join("\n"), WAKE_MESSAGE_MAX_CHARS);
  }
  const clippedSummary = truncateChars(rawSummary, budget);
  return [...metaLines, `${summaryPrefix}${clippedSummary}`, ...footerLines].join("\n");
}
