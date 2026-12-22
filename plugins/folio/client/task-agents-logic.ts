import type { FolioTaskAgentCounts, FolioTaskAgentItem } from "../shared/task-agents.js";

export type StatusTone = "success" | "warning" | "danger" | "accent" | "muted";

export type LiveAgentOverlay = {
  status: string;
  requiresAttention: boolean;
  attentionReason: string | null;
  backgroundWorkCount: number;
  title: string | null;
  model: string | null;
  provider: string;
  workspaceId: string | null;
  lastActivityAt: string;
};

export type LiveGroupCounts = {
  running: number;
  attention: number;
  error: number;
  liveTotal: number;
};

const RUN_STATUS_LABELS: Record<string, string> = {
  starting: "启动中",
  running: "运行中",
  waiting_human: "待人工",
  waiting_timer: "定时等待",
  awaiting_delivery: "待补交付",
  delivered: "已交付",
  completed: "已完成",
  failed: "失败",
  rejected: "已打回",
  cancelled: "已取消",
  closed: "已关闭",
  idle: "空闲",
};

const ATTENTION_LABELS: Record<string, string> = {
  permission: "待授权",
  error: "出错",
  finished: "待查看",
};

export function formatTaskAgentsPillLabel(counts: FolioTaskAgentCounts | null): string {
  if (!counts || counts.total <= 0) return "任务会话";
  if (counts.attention > 0) return `任务会话 ${counts.total} · ${counts.attention} 待处理`;
  if (counts.error > 0) return `任务会话 ${counts.total} · ${counts.error} 异常`;
  if (counts.running > 0) return `任务会话 ${counts.total} · ${counts.running} 运行`;
  return `任务会话 ${counts.total}`;
}

export function formatPillAccessibilityTitle(input: {
  taskId: string;
  counts: FolioTaskAgentCounts | null;
  folioState: "ready" | "degraded" | null;
}): string {
  const parts: string[] = [];
  if (input.counts && input.counts.total > 0) {
    parts.push(`Folio 任务 ${input.taskId}：共 ${input.counts.total} 个关联会话`);
    const details: string[] = [];
    if (input.counts.running > 0) details.push(`${input.counts.running} 运行`);
    if (input.counts.attention > 0) details.push(`${input.counts.attention} 待处理`);
    if (input.counts.error > 0) details.push(`${input.counts.error} 异常`);
    if (input.counts.archived > 0) details.push(`${input.counts.archived} 已归档`);
    if (input.counts.remote > 0) details.push(`${input.counts.remote} 其他主机`);
    if (details.length > 0) parts.push(`（${details.join("，")}）`);
  } else {
    parts.push(`查看 Folio 任务 ${input.taskId} 的关联会话`);
  }
  if (input.folioState === "degraded") {
    parts.push(" · Folio 暂不可达，已降级为本主机视图");
  }
  return parts.join("");
}

export function formatPopoverSummaryLine(counts: FolioTaskAgentCounts): string {
  const parts = [`共 ${counts.total}`];
  if (counts.running > 0) parts.push(`${counts.running} 运行`);
  if (counts.attention > 0) parts.push(`${counts.attention} 待处理`);
  if (counts.error > 0) parts.push(`${counts.error} 异常`);
  if (counts.archived > 0) parts.push(`${counts.archived} 已归档`);
  if (counts.remote > 0) parts.push(`${counts.remote} 其他主机`);
  return parts.join(" · ");
}

export function itemPrimaryTitle(item: FolioTaskAgentItem): string {
  if (item.kind === "stage" && item.stageName) {
    return item.attempt && item.attempt > 1 ? `${item.stageName} · 第 ${item.attempt} 轮` : item.stageName;
  }
  const title = item.title.trim();
  if (title) return title;
  return item.agentId.slice(0, 8);
}

export function itemStatusMeta(item: FolioTaskAgentItem): { label: string; tone: StatusTone } {
  if (item.availability === "remote") return { label: "其他主机", tone: "muted" };
  if (item.availability === "unavailable") return { label: "不可用", tone: "muted" };

  if (item.requiresAttention) {
    const reason = item.attentionReason;
    if (reason === "error") return { label: ATTENTION_LABELS.error!, tone: "danger" };
    return { label: ATTENTION_LABELS[reason] ?? "待处理", tone: "warning" };
  }
  if (item.paseoStatus === "running") return { label: "运行中", tone: "accent" };
  if (item.paseoStatus === "initializing") return { label: "启动中", tone: "accent" };
  if (item.paseoStatus === "error") return { label: "出错", tone: "danger" };

  if (item.runStatus) {
    const label = RUN_STATUS_LABELS[item.runStatus] ?? item.runStatus;
    if (item.runStatus === "delivered" || item.runStatus === "completed") {
      return { label, tone: "success" };
    }
    if (item.runStatus === "failed") return { label, tone: "danger" };
    if (item.runStatus === "rejected" || item.runStatus === "awaiting_delivery" || item.runStatus === "waiting_human") {
      return { label, tone: "warning" };
    }
    return { label, tone: "muted" };
  }

  if (item.paseoStatus === "closed") return { label: "已关闭", tone: "muted" };
  if (item.paseoStatus === "idle") return { label: "空闲", tone: "muted" };
  return { label: "未知", tone: "muted" };
}

export function formatRelativeTime(iso: string, nowMs: number = Date.now()): string {
  const trimmed = iso.trim();
  if (!trimmed) return "";
  const ts = Date.parse(trimmed);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} 天前`;
  const date = new Date(ts);
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${mm}-${dd}`;
}

export function providerIconId(provider: string): string {
  const trimmed = provider.trim();
  if (!trimmed) return "unknown";
  const slash = trimmed.indexOf("/");
  return slash > 0 ? trimmed.slice(0, slash) : trimmed;
}

function compactModelLabel(item: FolioTaskAgentItem): string {
  if (item.model.trim()) return item.model.trim();
  const provider = item.provider.trim();
  if (!provider) return "";
  const slash = provider.indexOf("/");
  return slash > 0 ? provider.slice(slash + 1) : provider;
}

export function itemSecondaryLine(
  item: FolioTaskAgentItem,
  currentWorkspaceId: string,
  nowMs: number = Date.now(),
): string {
  const parts: string[] = [];
  const status = itemStatusMeta(item);
  parts.push(status.label);
  if (item.archivedAt) parts.push("已归档");
  if (item.stageArchived && item.kind === "stage") parts.push("已移除阶段");
  if (item.backgroundWorkCount > 0) parts.push(`后台 ${item.backgroundWorkCount}`);
  if (item.availability === "local" && item.workspaceId && currentWorkspaceId && item.workspaceId !== currentWorkspaceId) {
    parts.push("其他工作区");
  }
  const model = compactModelLabel(item);
  if (model) parts.push(model);
  const rel = formatRelativeTime(item.lastActivityAt, nowMs);
  if (rel) parts.push(rel);
  return parts.join(" · ");
}

export function canOpenTaskAgent(item: FolioTaskAgentItem): boolean {
  return item.availability === "local" && !item.isCurrent;
}

export function overlayLiveAgentSnapshot(
  item: FolioTaskAgentItem,
  live: LiveAgentOverlay | null | undefined,
): FolioTaskAgentItem {
  if (!live || item.availability !== "local") return item;
  return {
    ...item,
    paseoStatus: live.status || item.paseoStatus,
    requiresAttention: live.requiresAttention,
    attentionReason: live.attentionReason ?? "",
    backgroundWorkCount: live.backgroundWorkCount,
    title: live.title?.trim() || item.title,
    model: live.model?.trim() || item.model,
    provider: live.provider || item.provider,
    workspaceId: live.workspaceId?.trim() || item.workspaceId,
    lastActivityAt: live.lastActivityAt || item.lastActivityAt,
  };
}

export function computeEffectiveCounts(
  base: FolioTaskAgentCounts | null,
  live: LiveGroupCounts,
): FolioTaskAgentCounts | null {
  if (!base) {
    if (live.liveTotal === 0) return null;
    return {
      total: live.liveTotal,
      local: live.liveTotal,
      running: live.running,
      attention: live.attention,
      error: live.error,
      archived: 0,
      remote: 0,
    };
  }
  return {
    ...base,
    total: Math.max(base.total, live.liveTotal),
    running: Math.max(base.running, live.running),
    attention: Math.max(base.attention, live.attention),
    error: Math.max(base.error, live.error),
  };
}
