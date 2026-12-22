import type { PluginTheme } from "@getpaseo/plugin";
import { describe, expect, it } from "vitest";
import {
  contrastRatio,
  formatCompactNumber,
  formatRelativeTime,
  formatStatusBadge,
  resolveNavigationTarget,
  resolveSolidBadgeColors,
  withAlpha,
} from "../client/format.js";
import type { SearchResultItem } from "../shared/contract.js";

const DARK_THEME: PluginTheme = {
  colors: {
    surface0: "#111315",
    surface1: "#181b1e",
    surface2: "#22262a",
    border: "#2e343a",
    foreground: "#f4f6f8",
    foregroundMuted: "#98a2ad",
    accent: "#3b82f6",
    accentForeground: "#ffffff",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
  },
};

function makeItem(overrides: Partial<SearchResultItem>): SearchResultItem {
  return {
    id: "id-1",
    entityType: "agent",
    lifecycle: "active",
    title: "Demo",
    projectKey: "prj_1",
    projectName: "folio",
    workspaceId: "ws-1",
    workspaceName: "ws-main",
    branch: "main",
    provider: "antigravity",
    model: "gemini-4-neon",
    rawStatus: "idle",
    statusBuckets: ["idle"],
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-12-22T09:00:00.000Z",
    updatedAt: "2026-12-22T11:55:00.000Z",
    archivedAt: null,
    latestAgentId: null,
    latestAgentTitle: null,
    agentCount: 0,
    archiveSource: "live",
    ...overrides,
  };
}

describe("client/format helpers", () => {
  it("converts hex, 8-digit hex, rgb, and hsl theme colors with alpha cleanly", () => {
    expect(withAlpha(DARK_THEME.colors.statusSuccess, 0.2)).toBe("rgba(34, 197, 94, 0.2)");
    expect(withAlpha("#0f0", 0.5)).toBe("rgba(0, 255, 0, 0.5)");
    expect(withAlpha("#22c55eff", 0.3)).toBe("rgba(34, 197, 94, 0.3)");
    expect(withAlpha("rgb(10, 20, 30)", 0.3)).toBe("rgba(10, 20, 30, 0.3)");
    expect(withAlpha("hsl(120, 100%, 50%)", 0.4)).toBe("rgba(0, 255, 0, 0.4)");
  });

  it("formats compact counts and relative Chinese timestamps", () => {
    const now = Date.parse("2026-12-22T12:00:00.000Z");
    expect(formatCompactNumber(4520)).toBe("4.5k");
    expect(formatCompactNumber(640)).toBe("640");
    expect(formatRelativeTime("2026-12-22T11:59:30.000Z", now)).toBe("刚刚");
    expect(formatRelativeTime("2026-12-22T11:42:00.000Z", now)).toBe("18 分钟前");
    expect(formatRelativeTime("2026-12-22T09:00:00.000Z", now)).toBe("3 小时前");
    expect(formatRelativeTime("2026-12-19T09:00:00.000Z", now)).toBe("3 天前");
  });

  it("resolves direct navigation targets for active/archived agents and workspaces", () => {
    expect(resolveNavigationTarget(makeItem({ id: "ag-1", entityType: "agent", lifecycle: "active" }))).toEqual({
      kind: "agent",
      agentId: "ag-1",
      hint: "打开会话",
    });

    expect(resolveNavigationTarget(makeItem({ id: "ag-2", entityType: "agent", lifecycle: "archived" }))).toEqual({
      kind: "agent",
      agentId: "ag-2",
      hint: "打开会话",
    });

    expect(resolveNavigationTarget(makeItem({ id: "ws-1", entityType: "workspace", lifecycle: "active" }))).toEqual({
      kind: "workspace",
      workspaceId: "ws-1",
      hint: "点击直达工作区",
    });

    expect(
      resolveNavigationTarget(
        makeItem({
          id: "ws-arch-with-agent",
          entityType: "workspace",
          lifecycle: "archived",
          latestAgentId: "ag-latest",
          latestAgentTitle: "立项定稿",
        }),
      ),
    ).toEqual({
      kind: "agent",
      agentId: "ag-latest",
      hint: "点击直达最近会话: 立项定稿",
    });

    expect(
      resolveNavigationTarget(
        makeItem({
          id: "ws-arch-empty",
          entityType: "workspace",
          lifecycle: "archived",
          latestAgentId: null,
        }),
      ),
    ).toEqual({
      kind: "workspace",
      workspaceId: "ws-arch-empty",
      hint: "点击直达工作区",
    });
  });

  it("formats status badges with localized text and tones", () => {
    expect(formatStatusBadge(makeItem({ rawStatus: "running" }))).toEqual({
      label: "运行中",
      tone: "success",
    });
    expect(formatStatusBadge(makeItem({ requiresAttention: true, rawStatus: "idle" }))).toEqual({
      label: "需关注",
      tone: "warning",
    });
    expect(formatStatusBadge(makeItem({ entityType: "workspace", rawStatus: "needs_input" }))).toEqual({
      label: "待输入",
      tone: "warning",
    });
    expect(formatStatusBadge(makeItem({ entityType: "workspace", rawStatus: "done", agentCount: 3 }))).toEqual({
      label: "完成 · 3 会话",
      tone: "muted",
    });
  });

  it("ensures solid CTA/badge colors meet WCAG AA (>= 4.5:1) contrast on dark and light themes", () => {
    const darkSuccess = resolveSolidBadgeColors(DARK_THEME, "success");
    const darkDanger = resolveSolidBadgeColors(DARK_THEME, "danger");
    expect(contrastRatio(darkSuccess.backgroundColor, darkSuccess.color)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(darkDanger.backgroundColor, darkDanger.color)).toBeGreaterThanOrEqual(4.5);

    const lightTheme: PluginTheme = {
      colors: {
        ...DARK_THEME.colors,
        surface0: "#f7f9fb",
        foreground: "#111827",
        statusSuccess: "#15803d",
        statusDanger: "#dc2626",
      },
    };
    const lightSuccess = resolveSolidBadgeColors(lightTheme, "success");
    expect(contrastRatio(lightSuccess.backgroundColor, lightSuccess.color)).toBeGreaterThanOrEqual(4.5);
  });
});
