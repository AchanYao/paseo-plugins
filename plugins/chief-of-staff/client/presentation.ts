import type { PluginTheme } from "@getpaseo/plugin";
import {
  TRIAGE_BUCKET_LABELS,
  type BucketCounts,
  type PeekActivityKind,
  type TriageBucket,
  type TriagedAgent,
} from "../shared/contract.js";
import { isAttentionBucket } from "../shared/triage.js";

export type FleetFilter = "attention" | "all" | TriageBucket;
export type FleetViewMode = "tree" | "buckets";

export interface ScaledTypography {
  sm: number;
  base: number;
  lg: number;
  xl: number;
  code: number;
}

export function resolveTypography(theme: PluginTheme, compact: boolean): ScaledTypography {
  return {
    sm: theme.fontSize?.sm ?? 12,
    base: theme.fontSize?.base ?? 14,
    lg: theme.fontSize?.lg ?? (compact ? 16 : 17),
    xl: theme.fontSize?.xl ?? (compact ? 20 : 22),
    code: theme.fontSize?.code ?? 12,
  };
}

export function bucketAccentColor(theme: PluginTheme, bucket: TriageBucket): string {
  switch (bucket) {
    case "needs_permission":
      return theme.colors.statusDanger;
    case "needs_review":
      return theme.colors.statusWarning;
    case "errored":
      return theme.colors.statusDanger;
    case "running":
      return theme.colors.statusSuccess;
    case "idle":
      return theme.colors.foregroundMuted;
  }
}

export function bucketBadgeText(bucket: TriageBucket): string {
  return TRIAGE_BUCKET_LABELS[bucket].zh;
}

export function bucketShortLabel(bucket: TriageBucket): string {
  return TRIAGE_BUCKET_LABELS[bucket].short;
}

export function activityKindLabel(kind: PeekActivityKind): string {
  switch (kind) {
    case "assistant_message":
      return "最新回复";
    case "tool_call":
      return "工具调用";
    case "reasoning":
      return "思考推理";
    case "error":
      return "异常报错";
    case "user_message":
      return "最新指令";
    case "none":
      return "暂无动态";
  }
}

export function matchesFleetFilter(agent: TriagedAgent, filter: FleetFilter): boolean {
  if (filter === "all") return true;
  if (filter === "attention") return isAttentionBucket(agent.bucket);
  return agent.bucket === filter;
}

export function formatSubagentPillLabel(counts: BucketCounts, total: number): string {
  if (total <= 0) return "";
  const parts: string[] = [`子代理 ${total}`];
  if (counts.needs_permission > 0) parts.push(`${counts.needs_permission} 待批`);
  if (counts.errored > 0) parts.push(`${counts.errored} 阻塞`);
  if (counts.needs_review > 0) parts.push(`${counts.needs_review} 待审`);
  if (counts.running > 0) parts.push(`${counts.running} 运行`);
  if (parts.length === 1 && counts.idle > 0) parts.push(`${counts.idle} 空闲`);
  return parts.join(" · ");
}

export function formatClockTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}
