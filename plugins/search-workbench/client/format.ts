import type { PluginTheme } from "@getpaseo/plugin";
import type {
  LifecycleState,
  SearchResultItem,
  SortOrder,
} from "../shared/contract.js";

export type SemanticTone = "success" | "warning" | "danger" | "accent" | "muted";

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function parseRgb(color: string): Rgb | null {
  const trimmed = color.trim();
  if (/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(trimmed)) {
    return {
      r: Number.parseInt(trimmed.slice(1, 3), 16),
      g: Number.parseInt(trimmed.slice(3, 5), 16),
      b: Number.parseInt(trimmed.slice(5, 7), 16),
    };
  }
  if (/^#[0-9a-fA-F]{3}([0-9a-fA-F])?$/.test(trimmed)) {
    return {
      r: Number.parseInt(trimmed[1]! + trimmed[1]!, 16),
      g: Number.parseInt(trimmed[2]! + trimmed[2]!, 16),
      b: Number.parseInt(trimmed[3]! + trimmed[3]!, 16),
    };
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(trimmed);
  if (rgbMatch) {
    return {
      r: Number.parseInt(rgbMatch[1]!, 10),
      g: Number.parseInt(rgbMatch[2]!, 10),
      b: Number.parseInt(rgbMatch[3]!, 10),
    };
  }
  const hslMatch = /^hsla?\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%/.exec(trimmed);
  if (hslMatch) {
    const h = ((Number.parseFloat(hslMatch[1]!) % 360) + 360) % 360;
    const s = Math.max(0, Math.min(100, Number.parseFloat(hslMatch[2]!))) / 100;
    const l = Math.max(0, Math.min(100, Number.parseFloat(hslMatch[3]!))) / 100;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let r1 = 0;
    let g1 = 0;
    let b1 = 0;
    if (h < 60) [r1, g1, b1] = [c, x, 0];
    else if (h < 120) [r1, g1, b1] = [x, c, 0];
    else if (h < 180) [r1, g1, b1] = [0, c, x];
    else if (h < 240) [r1, g1, b1] = [0, x, c];
    else if (h < 300) [r1, g1, b1] = [x, 0, c];
    else [r1, g1, b1] = [c, 0, x];
    return {
      r: Math.round((r1 + m) * 255),
      g: Math.round((g1 + m) * 255),
      b: Math.round((b1 + m) * 255),
    };
  }
  return null;
}

function channelToLinear(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function relativeLuminance(rgb: Rgb): number {
  return (
    0.2126 * channelToLinear(rgb.r) +
    0.7152 * channelToLinear(rgb.g) +
    0.0722 * channelToLinear(rgb.b)
  );
}

export function contrastRatio(colorA: string, colorB: string): number | null {
  const a = parseRgb(colorA);
  const b = parseRgb(colorB);
  if (!a || !b) return null;
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

function mixRgb(a: Rgb, b: Rgb, weightB: number): string {
  const w = Math.max(0, Math.min(1, weightB));
  const r = Math.round(a.r * (1 - w) + b.r * w);
  const g = Math.round(a.g * (1 - w) + b.g * w);
  const bl = Math.round(a.b * (1 - w) + b.b * w);
  return `rgb(${r}, ${g}, ${bl})`;
}

/**
 * Adds an alpha channel to a theme color (`#RGB`, `#RRGGBB`, `rgb()`, `rgba()`)
 * without hardcoding light/dark palette hex values.
 */
export function withAlpha(color: string, alpha: number): string {
  const clamped = Math.max(0, Math.min(1, alpha));
  const rgb = parseRgb(color);
  if (rgb) {
    return `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${clamped})`;
  }
  return color.trim();
}

/**
 * Produces a contrast-safe solid fill + foreground pair derived strictly from `theme.colors`.
 * Deepens high-luminance semantic fills against `surface0` in dark themes so white/light text
 * achieves WCAG AA (>= 4.5:1) contrast without hardcoding theme palettes.
 */
export function resolveSolidBadgeColors(
  theme: PluginTheme,
  tone: "success" | "danger" | "accent",
): { backgroundColor: string; color: string } {
  const rawFill = toneColor(theme, tone);
  const fillRgb = parseRgb(rawFill);
  const surfaceRgb = parseRgb(theme.colors.surface0);
  const textCandidates = [
    theme.colors.accentForeground,
    theme.colors.foreground,
    theme.colors.surface0,
  ];

  if (!fillRgb || !surfaceRgb) {
    return { backgroundColor: rawFill, color: theme.colors.accentForeground };
  }

  let backgroundColor = rawFill;
  const surfaceLum = relativeLuminance(surfaceRgb);
  const isDarkTheme = surfaceLum < 0.25;

  if (isDarkTheme && (tone === "success" || tone === "danger")) {
    const fgLum = parseRgb(theme.colors.accentForeground);
    const prefersLightText = !fgLum || relativeLuminance(fgLum) > 0.5;
    if (prefersLightText) {
      for (const weight of [0.35, 0.45, 0.55, 0.65]) {
        const candidate = mixRgb(fillRgb, surfaceRgb, weight);
        const ratio = contrastRatio(candidate, theme.colors.accentForeground) ?? 0;
        backgroundColor = candidate;
        if (ratio >= 4.6) break;
      }
    }
  }

  let bestColor = theme.colors.accentForeground;
  let bestRatio = contrastRatio(backgroundColor, bestColor) ?? 0;
  if (bestRatio < 4.5) {
    for (const candidate of textCandidates) {
      const ratio = contrastRatio(backgroundColor, candidate) ?? 0;
      if (ratio > bestRatio) {
        bestRatio = ratio;
        bestColor = candidate;
      }
    }
  }

  return { backgroundColor, color: bestColor };
}

export function toneColor(theme: PluginTheme, tone: SemanticTone): string {
  switch (tone) {
    case "success":
      return theme.colors.statusSuccess;
    case "warning":
      return theme.colors.statusWarning;
    case "danger":
      return theme.colors.statusDanger;
    case "accent":
      return theme.colors.accent;
    case "muted":
      return theme.colors.foregroundMuted;
  }
}

export function formatCompactNumber(n: number): string {
  if (n >= 10_000) return `${(n / 1000).toFixed(0)}k`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function formatCountWithCommas(n: number): string {
  return n.toLocaleString("en-US");
}

export function formatRelativeTime(iso: string | null, nowMs: number = Date.now()): string {
  if (!iso) return "未知时间";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "未知时间";

  const diffMs = nowMs - ts;
  if (diffMs < 60_000) return "刚刚";
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins} 分钟前`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} 小时前`;

  const date = new Date(ts);
  const nowDate = new Date(nowMs);
  const yesterday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 1);
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    return `昨天 ${hh}:${mm}`;
  }

  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} 个月前`;
  return `${Math.floor(months / 12)} 年前`;
}

export function lifecycleLabel(state: LifecycleState): string {
  switch (state) {
    case "active":
      return "活跃";
    case "background":
      return "后台";
    case "archived":
      return "已归档";
  }
}

export function sortOrderLabel(sort: SortOrder): string {
  switch (sort) {
    case "updated_desc":
      return "最近更新";
    case "created_desc":
      return "创建时间";
    case "title_asc":
      return "标题 A-Z";
  }
}

export function formatStatusBadge(item: SearchResultItem): {
  label: string;
  tone: SemanticTone;
} {
  if (item.entityType === "workspace") {
    const lower = item.rawStatus.toLowerCase();
    if (lower === "running") return { label: "运行中", tone: "success" };
    if (lower === "waiting") return { label: "等待中", tone: "success" };
    if (lower === "needs_input") return { label: "待输入", tone: "warning" };
    if (lower === "attention") return { label: "需关注", tone: "warning" };
    if (lower === "failed" || lower === "error") return { label: "异常", tone: "danger" };
    return {
      label: item.agentCount > 0 ? `完成 · ${item.agentCount} 会话` : "完成",
      tone: "muted",
    };
  }

  const lower = item.rawStatus.toLowerCase();
  if (lower === "error") return { label: "异常", tone: "danger" };
  if (item.requiresAttention) return { label: "需关注", tone: "warning" };
  if (lower === "running" || lower === "initializing") return { label: "运行中", tone: "success" };
  if (lower === "closed") return { label: "已关闭", tone: "muted" };
  return { label: "空闲", tone: "muted" };
}

export type NavigationTarget =
  | { kind: "agent"; agentId: string; hint: string }
  | { kind: "workspace"; workspaceId: string; hint: string };

/**
 * Resolves the direct-jump navigation target for any search result:
 * - Agent (active/background/archived) -> openAgent
 * - Active/background Workspace -> openWorkspace
 * - Archived Workspace -> openAgent(latestAgentId) when sessions exist, else fallback openWorkspace
 */
export function resolveNavigationTarget(item: SearchResultItem): NavigationTarget {
  if (item.entityType === "agent") {
    return {
      kind: "agent",
      agentId: item.id,
      hint: "打开会话",
    };
  }
  if (item.lifecycle === "archived" && item.latestAgentId) {
    return {
      kind: "agent",
      agentId: item.latestAgentId,
      hint: item.latestAgentTitle
        ? `点击直达最近会话: ${item.latestAgentTitle}`
        : "直达最近会话",
    };
  }
  return {
    kind: "workspace",
    workspaceId: item.id,
    hint: "点击直达工作区",
  };
}

export function formatProviderModel(item: SearchResultItem): string | null {
  if (item.provider && item.model) {
    return `${item.provider} · ${item.model}`;
  }
  return item.provider ?? item.model ?? null;
}

export function formatErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (typeof err === "string" && err.trim()) return err.trim();
  return "无法连接到当前宿主机，请稍后重试。";
}
