import { buildFolioTaskUrl } from "./url.js";

export const FOLIO_STAGE_LABELS = [
  "folio.task_id",
  "folio.run_id",
  "folio.stage_id",
  "folio.spawn_nonce",
] as const;

export const WAKE_TERMINAL_KINDS = ["completed", "closed", "failed", "blocked"] as const;
export type WakeTerminalKind = (typeof WAKE_TERMINAL_KINDS)[number];

export const WAKE_HUMAN_ATTENTION_KINDS = [
  "waiting_human",
  "awaiting_review",
  "needs_check",
  "awaiting_delivery",
  "permission",
] as const;
export type WakeHumanAttentionKind = (typeof WAKE_HUMAN_ATTENTION_KINDS)[number];

const TERMINAL_INBOX_REASONS = new Set(["workflow_failed", "blocked"]);
const HUMAN_INBOX_REASONS = new Set<string>([
  "awaiting_review",
  "awaiting_delivery",
  "needs_check",
  "permission",
]);
const HUMAN_WORKFLOW_STATES = new Set<string>([
  "waiting_human",
  "awaiting_review",
  "needs_check",
  "awaiting_delivery",
]);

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

function shortKeyHash(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function buildHumanAttentionKey(input: {
  stageId?: string | null;
  stageName?: string | null;
  runId?: string | null;
  kind: WakeHumanAttentionKind;
  reason?: string | null;
}): string {
  const stagePart = (input.stageId ?? "").trim() || (input.stageName ?? "").trim() || "-";
  const runPart = (input.runId ?? "").trim() || "-";
  const reasonPart = normLower(input.reason) || input.kind;
  return `${stagePart}|${runPart}|${input.kind}|${reasonPart}`;
}

export function parseHumanAttentionKey(key: string): {
  stagePart: string;
  runPart: string;
  kind: string;
  reason: string;
} | null {
  const parts = key.split("|");
  if (parts.length !== 4) return null;
  return {
    stagePart: parts[0] ?? "-",
    runPart: parts[1] ?? "-",
    kind: parts[2] ?? "",
    reason: parts[3] ?? "",
  };
}

/**
 * Determines whether `nextKey` represents the same active human-attention episode as `activeKey`,
 * reconciling transient `inbox` outages (fallback `waiting_human` <-> `awaiting_review`) on the same `(stage, run)`.
 */
export function isEquivalentAttentionKey(
  activeKey: string | null | undefined,
  nextKey: string,
  options?: { inboxAvailable?: boolean },
): boolean {
  if (!activeKey) return false;
  if (activeKey === nextKey) return true;
  const prev = parseHumanAttentionKey(activeKey);
  const next = parseHumanAttentionKey(nextKey);
  if (!prev || !next) return false;
  const hasIdentity = prev.stagePart !== "-" || prev.runPart !== "-";
  if (!hasIdentity) return false;
  if (prev.stagePart !== next.stagePart || prev.runPart !== next.runPart) return false;
  if (options?.inboxAvailable === false) return true;
  const pair = new Set([prev.kind, next.kind]);
  if (pair.has("waiting_human") && pair.has("awaiting_review")) {
    return true;
  }
  return false;
}

export function humanWakeMessageId(
  taskId: string,
  sourceAgentId: string,
  episode: number,
  key: string,
): string {
  return `folio-wake-human:${taskId.trim()}:${sourceAgentId.trim()}:e${episode}-${shortKeyHash(key)}`;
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

export type WakeInboxStateLike = {
  reason?: string | null;
  workflowState?: string | null;
  status?: string | null;
  stageKind?: string | null;
};

export const WAKE_HUMAN_ATTENTION_LABELS: Record<WakeHumanAttentionKind, string> = {
  waiting_human: "等待人工处理",
  awaiting_review: "等待审查/拍板",
  needs_check: "待核查",
  awaiting_delivery: "待补交付",
  permission: "权限阻塞",
};

/**
 * Classifies whether a Folio task currently requires human attention.
 * Terminal states always take priority and return null here.
 */
export function classifyFolioTaskHumanAttention(
  task: WakeTaskStateLike,
  inboxItem?: WakeInboxStateLike | null,
): WakeHumanAttentionKind | null {
  if (classifyFolioTaskTerminal(task)) return null;

  const inboxReason = normLower(inboxItem?.reason);
  if (TERMINAL_INBOX_REASONS.has(inboxReason)) return null;

  if (HUMAN_INBOX_REASONS.has(inboxReason)) {
    return inboxReason as WakeHumanAttentionKind;
  }

  const taskWorkflow = normLower(task.workflowState);
  if (HUMAN_WORKFLOW_STATES.has(taskWorkflow)) {
    return taskWorkflow as WakeHumanAttentionKind;
  }

  const inboxWorkflow = normLower(inboxItem?.workflowState);
  if (HUMAN_WORKFLOW_STATES.has(inboxWorkflow)) {
    return inboxWorkflow as WakeHumanAttentionKind;
  }

  const taskStatus = normLower(task.status);
  const inboxStatus = normLower(inboxItem?.status);
  if (taskStatus === "awaiting_review" || inboxStatus === "awaiting_review") {
    return "awaiting_review";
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

export type FormatHumanWakeMessageInput = {
  kind: WakeHumanAttentionKind;
  reason?: string;
  taskId: string;
  title: string;
  projectName?: string;
  stageName?: string;
  status?: string;
  workflowState?: string;
  summary?: string;
  siteUrl?: string;
};

/** Formats a concise, readable plain-text human-attention wake message capped at 1500 characters. */
export function formatHumanWakeMessage(input: FormatHumanWakeMessageInput): string {
  const kindLabel = WAKE_HUMAN_ATTENTION_LABELS[input.kind];
  const header = `[Folio 任务等待人工] ${input.title.trim() || input.taskId} (${input.taskId})`;
  const metaLines: string[] = [header];
  if (input.projectName?.trim()) metaLines.push(`项目：${input.projectName.trim()}`);
  if (input.stageName?.trim()) metaLines.push(`当前阶段：${input.stageName.trim()}`);
  const reasonCode = input.reason?.trim();
  metaLines.push(`关注原因：${reasonCode && reasonCode !== input.kind ? `${kindLabel}（${reasonCode}）` : kindLabel}`);
  const stateParts = [input.status?.trim(), input.workflowState?.trim()].filter(Boolean);
  if (stateParts.length > 0) metaLines.push(`当前状态：${stateParts.join(" / ")}`);

  const footerLines: string[] = [];
  const taskUrlResult = input.siteUrl ? buildFolioTaskUrl(input.siteUrl, input.taskId) : null;
  if (taskUrlResult?.ok) {
    footerLines.push(`任务链接：${taskUrlResult.url}`);
  } else {
    const safeUrl = safeHttpUrl(input.siteUrl);
    if (safeUrl) footerLines.push(`站点：${safeUrl}`);
  }
  footerLines.push("提示：此消息为人工节点提醒，请及时告知用户处理，切勿替用户审批、拍板或越权推进。");

  const rawSummary = (input.summary ?? "").replace(/\r\n/g, "\n").trim();
  if (!rawSummary) {
    return truncateChars([...metaLines, ...footerLines].join("\n"), WAKE_MESSAGE_MAX_CHARS);
  }

  const summaryPrefix = "摘要：";
  const fixedText = [...metaLines, summaryPrefix, ...footerLines].join("\n");
  const budget = WAKE_MESSAGE_MAX_CHARS - fixedText.length;
  if (budget <= 12) {
    return truncateChars([...metaLines, ...footerLines].join("\n"), WAKE_MESSAGE_MAX_CHARS);
  }
  const clippedSummary = truncateChars(rawSummary, budget);
  return [...metaLines, `${summaryPrefix}${clippedSummary}`, ...footerLines].join("\n");
}
