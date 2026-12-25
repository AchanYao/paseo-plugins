// @vitest-environment happy-dom
import type { PluginTheme } from "@getpaseo/plugin";
import type { Document as HappyDocument, HTMLElement as HappyHtmlElement } from "happy-dom";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CANVAS_TOOL_CALL_TIMELINE_KIND,
  CANVAS_TOOL_CALL_TIMELINE_VERSION,
  type CanvasToolCallTimelineData,
} from "../shared/contract.js";

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("react-native", () => ({
  View: ({ children, style }: { children?: ReactNode; style?: Record<string, unknown> }) =>
    React.createElement("div", { style }, children),
  Text: ({ children, style }: { children?: ReactNode; style?: Record<string, unknown> }) =>
    React.createElement("span", { style }, children),
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityState,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    accessibilityLabel?: string;
    accessibilityState?: { expanded?: boolean };
  }) =>
    React.createElement(
      "button",
      {
        type: "button",
        "aria-label": accessibilityLabel,
        "aria-expanded": accessibilityState?.expanded,
        onClick: onPress,
      },
      children,
    ),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: React.forwardRef(function MockIcon(
    { name }: { name?: string },
    _ref: React.ForwardedRef<unknown>,
  ) {
    return React.createElement("span", { "data-icon": name ?? "" });
  }),
  HtmlFrame: undefined,
  SettingsSection: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  SettingsCard: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  SettingsRow: ({ label }: { label?: string }) => React.createElement("div", null, label),
  SettingsSwitch: () => null,
  SettingsInput: () => null,
  SettingsAction: () => null,
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: (_id: string, selector?: (agent: { status: string; labels: Record<string, string> }) => unknown) =>
    selector ? selector({ status: "idle", labels: {} }) : "idle",
  useComposers: () => [],
  usePaseo: () => ({ agents: { ref: () => ({ send: vi.fn() }) } }),
  useRpc: () => vi.fn(),
  useSubscription: () => ({ status: "live" }),
  useSettings: () => ({ status: "ready", values: { enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" }, revision: "r1" }),
  useWorkspaceLayout: () => ({ open: vi.fn() }),
}));

import contribute from "../index.client.js";
import { CanvasToolCallRow } from "../client/tool-call-row.js";

const DARK_THEME: PluginTheme = {
  colors: {
    surface0: "#181B1A",
    surface1: "#202422",
    surface2: "#282D2B",
    border: "#343B38",
    foreground: "#F3F5F4",
    foregroundMuted: "#9BA6A0",
    accent: "#20744A",
    accentForeground: "#FFFFFF",
    statusSuccess: "#2DA468",
    statusWarning: "#D9922B",
    statusDanger: "#DC4C46",
  },
  fontSize: {
    sm: 12,
    base: 14,
    lg: 16,
    xl: 18,
    "2xl": 22,
    "3xl": 26,
    "4xl": 30,
    content: 14,
    code: 12,
  },
};

const LIGHT_THEME_NO_FONT_SIZE: PluginTheme = {
  colors: {
    surface0: "#FFFFFF",
    surface1: "#F6F7F6",
    surface2: "#ECEFED",
    border: "#D5DBD8",
    foreground: "#171B19",
    foregroundMuted: "#5B6560",
    accent: "#20744A",
    accentForeground: "#FFFFFF",
    statusSuccess: "#1F8852",
    statusWarning: "#B87518",
    statusDanger: "#C23B35",
  },
};

function renderRow(data: CanvasToolCallTimelineData, options?: { theme?: PluginTheme; compact?: boolean }) {
  return (
    <CanvasToolCallRow
      agentId="agent_1"
      item={{
        type: "plugin",
        kind: CANVAS_TOOL_CALL_TIMELINE_KIND,
        version: CANVAS_TOOL_CALL_TIMELINE_VERSION,
        data,
      }}
      timestamp={new Date("2026-12-21T10:00:00.000Z")}
      theme={options?.theme ?? DARK_THEME}
      host={{ id: "h1", label: "Mac" }}
      layout={{ compact: options?.compact ?? false, platform: "web" }}
    />
  );
}

describe("CanvasToolCallRow", () => {
  let container: HappyHtmlElement;
  let root: Root;

  beforeEach(() => {
    const doc = testDocument();
    container = doc.createElement("div") as unknown as HappyHtmlElement;
    doc.body.appendChild(container as never);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders compact collapsed row by default and expands/collapses details on click", async () => {
    const data: CanvasToolCallTimelineData = {
      callId: "call_1",
      toolName: "canvas_create",
      actionLabel: "创建画布",
      rawName: "mcp__paseo__canvas_create",
      server: "paseo",
      status: "completed",
      phase: "complete",
      targetSummary: "「定价方案」 · crd_price01 · v1",
      detailFields: [
        { label: "工具", value: "canvas_create" },
        { label: "HTML 大小", value: "[HTML 12.4 KB]" },
      ],
      inputPreview: '{"title":"定价方案","html":"[HTML 12.4 KB]"}',
      outputPreview: '{"cardId":"crd_price01","version":1}',
    };

    await act(async () => {
      root.render(renderRow(data));
    });

    const toggle = container.querySelector("button") as unknown as HappyHtmlElement;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).toContain("创建画布");
    expect(container.textContent).toContain("「定价方案」 · crd_price01 · v1");
    expect(container.textContent).toContain("已完成");
    expect(container.textContent).not.toContain('{"title":"定价方案"');

    // Expand
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("[HTML 12.4 KB]");
    expect(container.textContent).toContain('{"title":"定价方案","html":"[HTML 12.4 KB]"}');
    expect(container.textContent).toContain('{"cardId":"crd_price01","version":1}');

    // Collapse back
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain('{"title":"定价方案"');
  });

  it("preserves expanded state across streaming -> complete update and renders failure error cleanly", async () => {
    const runningData: CanvasToolCallTimelineData = {
      callId: "call_patch_9",
      toolName: "canvas_patch",
      actionLabel: "更新画布",
      rawName: "canvas_patch",
      status: "running",
      phase: "streaming",
      targetSummary: "crd_price01 · 2 处修改",
      inputPreview: '{"cardId":"crd_price01","edits":"[2 edits, 1.4 KB]"}',
    };

    await act(async () => {
      root.render(renderRow(runningData, { theme: LIGHT_THEME_NO_FONT_SIZE, compact: true }));
    });
    expect(container.textContent).toContain("运行中");

    const toggle = container.querySelector("button") as unknown as HappyHtmlElement;
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");

    // Transition to failed on same row instance
    const failedData: CanvasToolCallTimelineData = {
      ...runningData,
      status: "failed",
      phase: "complete",
      errorMessage: "未找到匹配片段",
    };
    await act(async () => {
      root.render(renderRow(failedData, { theme: LIGHT_THEME_NO_FONT_SIZE, compact: true }));
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("失败");
    expect(container.textContent).toContain("未找到匹配片段");
  });

  it("renders canceled status label, forwardRef Icon, and empty details fallback when expanded", async () => {
    await act(async () => {
      root.render(
        renderRow({
          callId: "call_cancel",
          toolName: "canvas_get_annotations",
          actionLabel: "读取批注",
          rawName: "canvas_get_annotations",
          status: "canceled",
          phase: "complete",
          targetSummary: "crd_price01 · 待处理",
        }),
      );
    });
    expect(container.textContent).toContain("读取批注");
    expect(container.textContent).toContain("已取消");
    expect(container.querySelector('[data-icon="MessageSquareText"]')).not.toBeNull();

    const toggle = container.querySelector("button") as unknown as HappyHtmlElement;
    await act(async () => {
      toggle.click();
    });
    expect(container.textContent).toContain("暂无更多详情。");
  });
});

describe("client contribute registrations", () => {
  it("registers timeline transformer and renderer for canvas-tool-call and cleans them up", () => {
    const cleanups = {
      cardRenderer: vi.fn(),
      toolRenderer: vi.fn(),
      toolTransformer: vi.fn(),
      panel: vi.fn(),
      cmdAgent: vi.fn(),
      cmdWs: vi.fn(),
      attachment: vi.fn(),
      settings: vi.fn(),
    };
    const mockClient = {
      addTimelineRenderer: vi.fn((contribution: { kind: string }) =>
        contribution.kind === CANVAS_TOOL_CALL_TIMELINE_KIND ? cleanups.toolRenderer : cleanups.cardRenderer,
      ),
      addTimelineTransformer: vi.fn(() => cleanups.toolTransformer),
      addWorkspacePanel: vi.fn(() => cleanups.panel),
      addCommandCenterItem: vi.fn()
        .mockReturnValueOnce(cleanups.cmdAgent)
        .mockReturnValueOnce(cleanups.cmdWs),
      addAttachmentSource: vi.fn(() => cleanups.attachment),
      addSettingsScreen: vi.fn(() => cleanups.settings),
    };

    const cleanup = contribute(mockClient as never);
    expect(mockClient.addTimelineTransformer).toHaveBeenCalledTimes(1);
    expect(mockClient.addTimelineTransformer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: CANVAS_TOOL_CALL_TIMELINE_KIND,
        query: { itemType: "tool_call" },
      }),
    );
    expect(mockClient.addTimelineRenderer).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: CANVAS_TOOL_CALL_TIMELINE_KIND,
        version: CANVAS_TOOL_CALL_TIMELINE_VERSION,
      }),
    );

    cleanup();
    for (const fn of Object.values(cleanups)) {
      expect(fn).toHaveBeenCalledTimes(1);
    }
  });
});
