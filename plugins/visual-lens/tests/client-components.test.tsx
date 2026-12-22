// @vitest-environment happy-dom
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginWorkspaceLayoutState } from "@getpaseo/plugin/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Document as HappyDocument, HTMLElement as HappyHtmlElement } from "happy-dom";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  visualLensExplorerPanelParamsSchema,
  type VisualLensInspectOutput,
} from "../shared/contract.js";
import { extractDiagramsFromMarkdown } from "../shared/diagram-extractor.js";
import { parseUnifiedDiff } from "../shared/diff-parser.js";
import { analyzeToolLens } from "../shared/tool-lens.js";

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeLayoutState(overrides?: Partial<PluginWorkspaceLayoutState>): PluginWorkspaceLayoutState {
  return {
    panes: [],
    tabs: [],
    focusedPaneId: null,
    focusedTabId: null,
    explorer: { visible: false },
    ...overrides,
  };
}

const mockState = {
  htmlFrameEnabled: true,
  lastFrameHtml: "",
  lastFrameCsp: null as unknown,
  copiedTexts: [] as string[],
  openLayoutCalls: [] as Array<{ target: unknown; options: unknown }>,
  explorerShowCalls: 0,
  explorerHideCalls: 0,
  failCanvasReviewOpen: false,
  failExplorerOpen: false,
  lastPopoverComponent: null as null | React.ComponentType<Record<string, unknown>>,
  agentById: new Map<string, { title: string; status: string; workspaceId?: string }>(),
  layoutState: makeLayoutState(),
  byAgentComposers: [] as Array<{
    attachments: Array<{ sourceId: string; item: { id: string } }>;
    addAttachment: ReturnType<typeof vi.fn>;
    removeAttachment: ReturnType<typeof vi.fn>;
    insertText: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
  }>,
  focusedComposers: [] as Array<{
    attachments: Array<{ sourceId: string; item: { id: string } }>;
    addAttachment: ReturnType<typeof vi.fn>;
    removeAttachment: ReturnType<typeof vi.fn>;
    insertText: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
  }>,
  rpcHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  tabState: undefined as unknown,
};

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  ScrollView: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  Text: ({ children }: { children?: ReactNode }) => React.createElement("span", null, children),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) =>
    React.createElement(
      "button",
      {
        type: "button",
        disabled,
        "aria-label": accessibilityLabel,
        onClick: disabled ? undefined : onPress,
      },
      children,
    ),
}));

vi.mock("@getpaseo/plugin/client/ui", () => {
  const MockHtmlFrame = React.forwardRef(function MockHtmlFrame(
    props: { html: string; csp?: unknown },
    _ref: unknown,
  ) {
    mockState.lastFrameHtml = props.html;
    mockState.lastFrameCsp = props.csp ?? null;
    return React.createElement("div", { "data-testid": "mock-html-frame" }, "SANDBOX_FRAME_ACTIVE");
  });

  return {
    get HtmlFrame() {
      return mockState.htmlFrameEnabled ? MockHtmlFrame : undefined;
    },
    ComposerPill: ({
      icon,
      label,
      title,
      onPress,
    }: {
      icon: string;
      label: string;
      title?: string;
      onPress: () => void;
    }) =>
      React.createElement(
        "button",
        {
          type: "button",
          "data-testid": "mock-composer-pill",
          "data-icon": icon,
          title,
          onClick: onPress,
        },
        label,
      ),
    Icon: ({ name }: { name: string }) => React.createElement("span", null, `[${name}]`),
    ScrollView: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
    copyText: async (text: string) => {
      mockState.copiedTexts.push(text);
    },
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: (agentId: string, selector?: (agent: { title: string; status: string; workspaceId?: string }) => unknown) => {
    const info = mockState.agentById.get(agentId) ?? {
      title: "架构重构会话",
      status: "idle",
      workspaceId: "wks_1",
    };
    return selector ? selector(info) : info;
  },
  useComposers: (selector: { agentId?: string; focused?: boolean }) =>
    selector.focused ? mockState.focusedComposers : mockState.byAgentComposers,
  useRpc: (contract: { name: string }) => async (input: unknown) => {
    const fn = mockState.rpcHandlers.get(contract.name);
    if (!fn) throw new Error(`Missing mock RPC: ${contract.name}`);
    return fn(input);
  },
  useSubscription: () => ({ status: "live" as const }),
  useTabState: (_tab: unknown, _schema: unknown, defaultState: unknown) => {
    const [val, setVal] = React.useState(mockState.tabState ?? defaultState);
    return [val, setVal];
  },
  useWorkspaceLayout: (_workspaceId: string, selector?: (state: PluginWorkspaceLayoutState) => unknown) => {
    if (selector) {
      return selector(mockState.layoutState);
    }
    return {
      get: () => mockState.layoutState,
      open: (target: { panelId: string; params?: unknown }, options?: { placement?: { type: string } }) => {
        if (mockState.failCanvasReviewOpen && target.panelId === "canvas/canvas-review") {
          throw new Error('Panel "canvas/canvas-review" is not registered');
        }
        if (mockState.failExplorerOpen && options?.placement?.type === "explorer") {
          throw new Error("Explorer dock unavailable");
        }
        mockState.openLayoutCalls.push({ target, options });
        return { tabId: "t1", paneId: "p1" };
      },
      explorer: {
        show: () => {
          mockState.explorerShowCalls += 1;
        },
        hide: () => {
          mockState.explorerHideCalls += 1;
        },
        toggle: vi.fn(),
      },
    };
  },
}));

import { VisualLensChatFooter } from "../client/chat-footer.js";
import {
  formatSessionToolPillLabel,
  isQuietVisualLensData,
  isVisualLensExplorerActive,
  resolveAutoFollowAgentId,
  selectFirstOpenAgentId,
  selectFocusedAgentId,
  toggleVisualLensExplorer,
} from "../client/logic.js";
import { VisualLensToolCallRow } from "../client/tool-lens-tab.js";
import { VisualLensToolComposerPill } from "../client/tool-pill.js";
import {
  VisualLensAgentPanel,
  VisualLensLiveExplorerPanel,
} from "../client/visual-lens-panel.js";
import contributeClient from "../index.client.js";

const THEME: PluginTheme = {
  colors: {
    surface0: "#151819",
    surface1: "#1D2123",
    surface2: "#252A2D",
    border: "#333A3E",
    foreground: "#F2F5F7",
    foregroundMuted: "#96A1A8",
    accent: "#2563EB",
    accentForeground: "#FFFFFF",
    statusSuccess: "#16A34A",
    statusWarning: "#D97706",
    statusDanger: "#DC2626",
  },
};

function sampleInspectPayload(): VisualLensInspectOutput {
  const patch = parseUnifiedDiff(
    [
      "diff --git a/src/router.ts b/src/router.ts",
      "--- a/src/router.ts",
      "+++ b/src/router.ts",
      "@@ -15,3 +15,5 @@ export function route() {",
      "   const base = '/';",
      "+  const guard = true;",
      "+  if (!guard) return null;",
      "   return base;",
    ].join("\n"),
  );
  const diagrams = extractDiagramsFromMarkdown(
    "```mermaid\nflowchart LR\n  UI[客户端面板] --> RPC[守护进程]\n```",
  );
  const toolLens = analyzeToolLens([
    {
      type: "tool_call",
      callId: "tc-1",
      name: "read",
      status: "completed",
      detail: { type: "read", filePath: "src/router.ts" },
    },
    {
      type: "tool_call",
      callId: "tc-2",
      name: "bash",
      status: "completed",
      metadata: { durationMs: 6100 },
      detail: {
        type: "shell",
        command: "vitest run",
        exitCode: 0,
        output: "All tests green",
      },
    },
    {
      type: "tool_call",
      callId: "tc-3",
      name: "bash",
      status: "failed",
      error: "Unexpected unused variable foo",
      detail: {
        type: "shell",
        command: "npm run lint",
        exitCode: 1,
      },
    },
  ]);

  return {
    isGitRepo: true,
    activeDiffSource: "git",
    gitFileCount: 1,
    stagedFileCount: 0,
    turnFileCount: 1,
    patch,
    latestTurnPatch: patch,
    diagrams,
    toolLens,
    fetchedAt: "2026-12-22T01:30:00.000Z",
  };
}

function twoFileLatestTurnPayload(): VisualLensInspectOutput {
  const base = sampleInspectPayload();
  const latestTurnPatch = parseUnifiedDiff(
    [
      "diff --git a/src/router.ts b/src/router.ts",
      "--- a/src/router.ts",
      "+++ b/src/router.ts",
      "@@ -15,3 +15,5 @@ export function route() {",
      "   const base = '/';",
      "+  const guard = true;",
      "+  if (!guard) return null;",
      "   return base;",
      "diff --git a/src/new-helper.ts b/src/new-helper.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/new-helper.ts",
      "@@ -0,0 +1,2 @@",
      "+export const helper = () => 1;",
      "+export const version = 'v1';",
    ].join("\n"),
  );
  return {
    ...base,
    latestTurnPatch,
  };
}

function quietInspectPayload(): VisualLensInspectOutput {
  const emptyPatch = { files: [], totalFiles: 0, totalAdditions: 0, totalDeletions: 0, truncated: false };
  return {
    isGitRepo: true,
    activeDiffSource: "git",
    gitFileCount: 0,
    stagedFileCount: 0,
    turnFileCount: 0,
    patch: emptyPatch,
    latestTurnPatch: emptyPatch,
    diagrams: [],
    toolLens: analyzeToolLens([
      {
        type: "tool_call",
        callId: "tc-fast",
        name: "read",
        status: "completed",
        metadata: { durationMs: 42 },
        detail: { type: "read", filePath: "README.md" },
      },
    ]),
    fetchedAt: "2026-12-22T01:30:00.000Z",
  };
}

async function flushUi() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe("client React Native components & index.client registration", () => {
  let container: HappyHtmlElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    const doc = testDocument();
    container = doc.createElement("div") as unknown as HappyHtmlElement;
    doc.body.appendChild(container as never);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockState.htmlFrameEnabled = true;
    mockState.lastFrameHtml = "";
    mockState.lastFrameCsp = null;
    mockState.copiedTexts = [];
    mockState.openLayoutCalls = [];
    mockState.explorerShowCalls = 0;
    mockState.explorerHideCalls = 0;
    mockState.failCanvasReviewOpen = false;
    mockState.failExplorerOpen = false;
    mockState.lastPopoverComponent = null;
    mockState.agentById.clear();
    mockState.layoutState = makeLayoutState();
    mockState.byAgentComposers = [];
    mockState.focusedComposers = [];
    mockState.rpcHandlers.clear();
    mockState.tabState = undefined;
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("validates parameterless {} for visual-lens-live Explorer launcher and selects focused agent cleanly", () => {
    expect(visualLensExplorerPanelParamsSchema.safeParse({}).success).toBe(true);
    expect(visualLensExplorerPanelParamsSchema.safeParse({ tab: "diagrams" }).success).toBe(true);

    const state = makeLayoutState({
      focusedTabId: "tab-agent-b",
      tabs: [
        {
          id: "tab-agent-a",
          paneId: "p1",
          panelId: "paseo/agent",
          params: { agentId: "agt_a" },
          locations: ["workspace"],
          title: "Agent A",
          modified: false,
        },
        {
          id: "tab-agent-b",
          paneId: "p1",
          panelId: "paseo/agent",
          params: { agentId: "agt_b" },
          locations: ["workspace"],
          title: "Agent B",
          modified: false,
        },
        {
          id: "tab-file",
          paneId: "p1",
          panelId: "paseo/file",
          params: { path: "src/index.ts" },
          locations: ["workspace"],
          title: "index.ts",
          modified: false,
        },
      ],
    });

    expect(selectFocusedAgentId(state)).toBe("agt_b");
    expect(selectFirstOpenAgentId(state)).toBe("agt_a");

    // Temporarily focusing a file tab preserves remembered agent B
    const fileFocusedState = makeLayoutState({ ...state, focusedTabId: "tab-file" });
    expect(selectFocusedAgentId(fileFocusedState)).toBeNull();
    expect(
      resolveAutoFollowAgentId({
        focusedAgentId: selectFocusedAgentId(fileFocusedState),
        firstOpenAgentId: selectFirstOpenAgentId(fileFocusedState),
        lastAgentId: "agt_b",
        lastAgentStillOpen: true,
      }),
    ).toBe("agt_b");

    // When no prior agent is remembered, falls back to first open agent tab
    expect(
      resolveAutoFollowAgentId({
        focusedAgentId: null,
        firstOpenAgentId: "agt_a",
        lastAgentId: null,
        lastAgentStillOpen: false,
      }),
    ).toBe("agt_a");

    // When remembered agent was closed, falls back to first open agent tab
    expect(
      resolveAutoFollowAgentId({
        focusedAgentId: null,
        firstOpenAgentId: "agt_a",
        lastAgentId: "agt_b",
        lastAgentStillOpen: false,
      }),
    ).toBe("agt_a");

    expect(isQuietVisualLensData(undefined)).toBe(true);
    expect(isQuietVisualLensData(quietInspectPayload())).toBe(true);
    expect(isQuietVisualLensData(sampleInspectPayload())).toBe(false);
  });

  it("auto-follows focused agent tabs in VisualLensLiveExplorerPanel, keeps last agent on file focus, and renders empty state when no agents exist", async () => {
    mockState.agentById.set("agt_a", { title: "后端排错", status: "running", workspaceId: "wks_1" });
    mockState.agentById.set("agt_b", { title: "前端改版", status: "idle", workspaceId: "wks_1" });
    const inspectedAgents: string[] = [];
    mockState.rpcHandlers.set("visual_lens.inspect", async (input) => {
      const { agentId } = input as { agentId: string };
      inspectedAgents.push(agentId);
      return sampleInspectPayload();
    });

    const renderExplorer = () => (
      <QueryClientProvider client={queryClient}>
        <VisualLensLiveExplorerPanel
          context="workspace"
          workspaceId="wks_1"
          params={{}}
          revision={1}
          tab={{ id: "exp-1", state: undefined, setState: vi.fn(), setModified: vi.fn(), setTitle: vi.fn() }}
          theme={THEME}
          host={{ id: "h1", label: "Local" }}
          layout={{ compact: false, platform: "web" }}
          openScreen={vi.fn()}
        />
      </QueryClientProvider>
    );

    // No agent tabs open -> empty state
    mockState.layoutState = makeLayoutState();
    await act(async () => {
      root.render(renderExplorer());
    });
    await flushUi();
    expect(container.textContent).toContain("打开任意 Agent 对话后，此处将自动实时跟随展示代码改动、架构图与工具透视");

    // Focus Agent A
    const baseTabs = [
      {
        id: "t-a",
        paneId: "p1",
        panelId: "paseo/agent",
        params: { agentId: "agt_a" },
        locations: ["workspace" as const],
        title: "A",
        modified: false,
      },
      {
        id: "t-b",
        paneId: "p1",
        panelId: "paseo/agent",
        params: { agentId: "agt_b" },
        locations: ["workspace" as const],
        title: "B",
        modified: false,
      },
      {
        id: "t-file",
        paneId: "p1",
        panelId: "paseo/file",
        params: { path: "README.md" },
        locations: ["workspace" as const],
        title: "README.md",
        modified: false,
      },
    ];

    mockState.layoutState = makeLayoutState({ tabs: baseTabs, focusedTabId: "t-a" });
    await act(async () => {
      root.render(renderExplorer());
    });
    await flushUi();
    expect(container.textContent).toContain("● LIVE");
    expect(container.textContent).toContain("自动跟随：后端排错");
    expect(inspectedAgents).toContain("agt_a");

    // Switch focus to Agent B
    mockState.layoutState = makeLayoutState({ tabs: baseTabs, focusedTabId: "t-b" });
    await act(async () => {
      root.render(renderExplorer());
    });
    await flushUi();
    expect(container.textContent).toContain("自动跟随：前端改版");
    expect(inspectedAgents).toContain("agt_b");

    // Focus a file tab -> must NOT blank out or snap back to Agent A
    mockState.layoutState = makeLayoutState({ tabs: baseTabs, focusedTabId: "t-file" });
    await act(async () => {
      root.render(renderExplorer());
    });
    await flushUi();
    expect(container.textContent).toContain("自动跟随：前端改版");
  });

  it("returns null on VisualLensChatFooter when latestTurnPatch is empty and spreads out every modified file individually when non-empty", async () => {
    mockState.agentById.set("agt_qa_only", { title: "纯问答轮次", status: "idle", workspaceId: "wks_1" });
    mockState.agentById.set("agt_no_ws", { title: "无工作区", status: "idle" });
    mockState.agentById.set("agt_active", { title: "改代码会话", status: "idle", workspaceId: "wks_1" });

    mockState.rpcHandlers.set("visual_lens.inspect", async (input) => {
      const { agentId } = input as { agentId: string };
      if (agentId === "agt_qa_only") {
        // Global patch, diagrams, and toolLens are ALL non-empty, yet latestTurnPatch is empty!
        return {
          ...sampleInspectPayload(),
          latestTurnPatch: { files: [], totalFiles: 0, totalAdditions: 0, totalDeletions: 0, truncated: false },
        };
      }
      return twoFileLatestTurnPayload();
    });
    mockState.rpcHandlers.set("visual_lens.attachments.remember", async () => ({ stored: true }));

    // Global patch/tools/diagrams non-empty, but latestTurnPatch empty -> MUST return null
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <VisualLensChatFooter
            agentId="agt_qa_only"
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
            openScreen={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flushUi();
    expect(container.textContent).toBe("");

    // Missing workspaceId -> returns null
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <VisualLensChatFooter
            agentId="agt_no_ws"
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
            openScreen={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flushUi();
    expect(container.textContent).toBe("");

    // Active turn with 2 modified files -> spreads out EVERY file individually, no diagrams/tools
    const addAttachment = vi.fn();
    const focus = vi.fn(async () => undefined);
    mockState.byAgentComposers = [
      {
        attachments: [],
        addAttachment,
        removeAttachment: vi.fn(),
        insertText: vi.fn(),
        focus,
      },
    ];

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <VisualLensChatFooter
            agentId="agt_active"
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
            openScreen={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flushUi();

    expect(container.textContent).toContain("本轮改动 · 2 个文件 (+4 / -0)");
    expect(container.textContent).toContain("src/router.ts");
    expect(container.textContent).toContain("src/new-helper.ts");
    expect(container.textContent).toContain("修改");
    expect(container.textContent).toContain("新增");
    // Must NOT leak tool or diagram chips into VisualLensChatFooter
    expect(container.textContent).not.toContain("架构图");
    expect(container.textContent).not.toContain("工具 3");

    // Independently expand BOTH files
    const routerToggle = container.querySelector(
      'button[aria-label="展开改动 src/router.ts"]',
    ) as unknown as HappyHtmlElement;
    const helperToggle = container.querySelector(
      'button[aria-label="展开改动 src/new-helper.ts"]',
    ) as unknown as HappyHtmlElement;

    await act(async () => {
      routerToggle.click();
    });
    expect(container.textContent).toContain("src/router.ts · L15-L19");

    await act(async () => {
      helperToggle.click();
    });
    // Both expanded simultaneously!
    expect(container.textContent).toContain("src/router.ts · L15-L19");
    expect(container.textContent).toContain("src/new-helper.ts · L1-L2");

    // Attach hunk review directly from expanded file row
    const reviewBtn = container.querySelector(
      'button[aria-label="针对此改动提意见 src/router.ts L15-L19"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      reviewBtn.click();
    });
    await flushUi();
    expect(addAttachment).toHaveBeenCalledTimes(1);

    // Collapse only the first file; second stays expanded
    const routerCollapse = container.querySelector(
      'button[aria-label="收起改动 src/router.ts"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      routerCollapse.click();
    });
    expect(container.textContent).not.toContain("src/router.ts · L15-L19");
    expect(container.textContent).toContain("src/new-helper.ts · L1-L2");

    // Jump to Explorer on patch tab
    const explorerBtn = container.querySelector('button[aria-label="右侧精看"]') as unknown as HappyHtmlElement;
    await act(async () => {
      explorerBtn.click();
    });
    expect(mockState.openLayoutCalls[0]).toEqual({
      target: { panelId: "visual-lens-live", params: { tab: "patch" } },
      options: { placement: { type: "explorer" } },
    });
    expect(mockState.explorerShowCalls).toBe(1);
  });

  it("formats live session tool pill labels, hides pill when totalCalls === 0, and opens tool popover cleanly", async () => {
    const emptyTools = analyzeToolLens([]);
    expect(formatSessionToolPillLabel(emptyTools)).toBe("");

    const sampleTools = sampleInspectPayload().toolLens;
    expect(formatSessionToolPillLabel(sampleTools)).toBe("工具 3 · 失败 1 · 慢 1");

    expect(
      formatSessionToolPillLabel({ ...sampleTools, slowCalls: 0 }),
    ).toBe("工具 3 · 失败 1");
    expect(
      formatSessionToolPillLabel({ ...sampleTools, failedCalls: 0 }),
    ).toBe("工具 3 · 慢 1");
    expect(
      formatSessionToolPillLabel({
        ...sampleTools,
        failedCalls: 0,
        slowCalls: 0,
        uniqueFilesRead: 4,
        uniqueFilesModified: 0,
      }),
    ).toBe("工具 3 · 读 4");
    expect(
      formatSessionToolPillLabel({
        ...sampleTools,
        failedCalls: 0,
        slowCalls: 0,
        uniqueFilesRead: 2,
        uniqueFilesModified: 3,
      }),
    ).toBe("工具 3 · 读 2 改 3");
    expect(
      formatSessionToolPillLabel({
        ...sampleTools,
        failedCalls: 0,
        slowCalls: 0,
        uniqueFilesRead: 0,
        uniqueFilesModified: 0,
      }),
    ).toBe("工具 3");

    mockState.agentById.set("agt_zero_tools", { title: "零工具", status: "idle", workspaceId: "wks_1" });
    mockState.agentById.set("agt_with_tools", { title: "有工具", status: "idle", workspaceId: "wks_1" });
    mockState.rpcHandlers.set("visual_lens.inspect", async (input) => {
      const { agentId } = input as { agentId: string };
      if (agentId === "agt_zero_tools") {
        return { ...quietInspectPayload(), toolLens: emptyTools };
      }
      return sampleInspectPayload();
    });

    // 0 tool calls -> pill returns null
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <VisualLensToolComposerPill
            workspaceId="wks_1"
            agentId="agt_zero_tools"
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
            openScreen={vi.fn()}
            openPopover={(Comp) => {
              mockState.lastPopoverComponent = Comp as unknown as React.ComponentType<Record<string, unknown>>;
            }}
          />
        </QueryClientProvider>,
      );
    });
    await flushUi();
    expect(container.querySelector('[data-testid="mock-composer-pill"]')).toBeNull();

    // Non-zero tool calls -> renders live metrics on pill label
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <VisualLensToolComposerPill
            workspaceId="wks_1"
            agentId="agt_with_tools"
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
            openScreen={vi.fn()}
            openPopover={(Comp) => {
              mockState.lastPopoverComponent = Comp as unknown as React.ComponentType<Record<string, unknown>>;
            }}
          />
        </QueryClientProvider>,
      );
    });
    await flushUi();

    const pillBtn = container.querySelector('[data-testid="mock-composer-pill"]') as unknown as HappyHtmlElement;
    expect(pillBtn).toBeTruthy();
    expect(pillBtn.textContent).toBe("工具 3 · 失败 1 · 慢 1");
    expect(pillBtn.getAttribute("data-icon")).toBe("Wrench");

    await act(async () => {
      pillBtn.click();
    });
    expect(mockState.lastPopoverComponent).toBeTruthy();

    // Render popover with undefined workspaceId to verify fallback via useAgent
    const PopoverComp = mockState.lastPopoverComponent!;
    const closeSpy = vi.fn();
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <PopoverComp
            workspaceId={undefined}
            agentId="agt_with_tools"
            close={closeSpy}
            openScreen={vi.fn()}
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
          />
        </QueryClientProvider>,
      );
    });
    await flushUi();
    expect(container.textContent).toContain("本会话工具调用");
    expect(container.textContent).toContain("Unexpected unused variable foo");
    expect(container.textContent).toContain("慢 6.1s");

    const openToolsBtn = container.querySelector(
      'button[aria-label="在右侧打开工具透视"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      openToolsBtn.click();
    });
    expect(mockState.openLayoutCalls[0]).toEqual({
      target: { panelId: "visual-lens-live", params: { tab: "tools" } },
      options: { placement: { type: "explorer" } },
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("renders PatchPreviewTab and attaches exact file + hunk header + line range on 1-click「针对此改动提意见」", async () => {
    const addAttachment = vi.fn();
    const focus = vi.fn(async () => undefined);
    mockState.byAgentComposers = [
      {
        attachments: [],
        addAttachment,
        removeAttachment: vi.fn(),
        insertText: vi.fn(),
        focus,
      },
    ];
    mockState.rpcHandlers.set("visual_lens.inspect", async () => sampleInspectPayload());
    mockState.rpcHandlers.set("visual_lens.attachments.remember", async () => ({ stored: true }));

    const setTitle = vi.fn();
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <VisualLensAgentPanel
            context="agent"
            agentId="agt_1"
            workspaceId="wks_1"
            params={{ agentId: "agt_1" }}
            revision={1}
            tab={{ id: "t1", state: undefined, setState: vi.fn(), setModified: vi.fn(), setTitle }}
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
            openScreen={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flushUi();

    expect(setTitle).toHaveBeenCalledWith("透视镜 · 架构重构会话");
    expect(container.textContent).toContain("src/router.ts");
    expect(container.textContent).toContain("L15-L19");

    const reviewBtn = container.querySelector(
      'button[aria-label="针对此改动提意见 src/router.ts L15-L19"]',
    ) as unknown as HappyHtmlElement;
    expect(reviewBtn).toBeTruthy();

    await act(async () => {
      reviewBtn.click();
    });
    await flushUi();

    expect(addAttachment).toHaveBeenCalledTimes(1);
    const callArg = addAttachment.mock.calls[0]?.[0] as {
      sourceId: string;
      item: { title: string; text: string };
    };
    expect(callArg.sourceId).toBe("visual-lens-patch");
    expect(callArg.item.title).toBe("src/router.ts (L15-L19)");
    expect(callArg.item.text).toContain("@@ -15,3 +15,5 @@ export function route() {");
    expect(focus).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("已将 src/router.ts (L15-L19) 附加到输入框草稿");
  });

  it("never leaks patch review attachment into an unrelated focused composer when bound agent composer is absent", async () => {
    const unrelatedAdd = vi.fn();
    mockState.byAgentComposers = [];
    mockState.focusedComposers = [
      {
        attachments: [],
        addAttachment: unrelatedAdd,
        removeAttachment: vi.fn(),
        insertText: vi.fn(),
        focus: vi.fn(async () => undefined),
      },
    ];
    mockState.rpcHandlers.set("visual_lens.inspect", async () => sampleInspectPayload());

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <VisualLensAgentPanel
            context="agent"
            agentId="agt_bound"
            workspaceId="wks_1"
            params={{ agentId: "agt_bound" }}
            revision={1}
            tab={{ id: "t1", state: undefined, setState: vi.fn(), setModified: vi.fn(), setTitle: vi.fn() }}
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
            openScreen={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flushUi();

    const reviewBtn = container.querySelector(
      'button[aria-label^="针对此改动提意见"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      reviewBtn.click();
    });
    await flushUi();

    expect(unrelatedAdd).not.toHaveBeenCalled();
    expect(container.textContent).toContain("未找到当前会话对应的输入框");
  });

  it("renders DiagramPreviewTab with zero-CDN CSP, 1-click Copy Source, Open in Canvas (+ fallback), and non-HtmlFrame fallback", async () => {
    mockState.rpcHandlers.set("visual_lens.inspect", async () => sampleInspectPayload());
    mockState.rpcHandlers.set("visual_lens.diagram.open_canvas", async () => ({
      cardId: "crd_abc123def456",
      version: 1,
      canvasCardSaved: true,
    }));

    const renderDiagrams = () => (
      <QueryClientProvider client={queryClient}>
        <VisualLensAgentPanel
          context="agent"
          agentId="agt_1"
          workspaceId="wks_1"
          params={{ agentId: "agt_1", tab: "diagrams" }}
          revision={1}
          tab={{ id: "t1", state: undefined, setState: vi.fn(), setModified: vi.fn(), setTitle: vi.fn() }}
          theme={THEME}
          host={{ id: "h1", label: "Local" }}
          layout={{ compact: false, platform: "web" }}
          openScreen={vi.fn()}
        />
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderDiagrams());
    });
    await flushUi();

    expect(container.textContent).toContain("SANDBOX_FRAME_ACTIVE");
    expect(mockState.lastFrameCsp).toEqual({ resourceDomains: [], connectDomains: [] });
    expect(mockState.lastFrameHtml).toContain("客户端面板");

    const copyBtn = container.querySelector('button[aria-label="复制源码"]') as unknown as HappyHtmlElement;
    await act(async () => {
      copyBtn.click();
    });
    await flushUi();
    expect(mockState.copiedTexts[0]).toContain("flowchart LR");

    const openCanvasBtn = container.querySelector(
      'button[aria-label="在画布中打开"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      openCanvasBtn.click();
    });
    await flushUi();
    expect(mockState.openLayoutCalls[0]?.target).toEqual({
      panelId: "canvas/canvas-review",
      params: { cardId: "crd_abc123def456", version: 1, agentId: "agt_1" },
    });

    mockState.failCanvasReviewOpen = true;
    await act(async () => {
      openCanvasBtn.click();
    });
    await flushUi();
    expect(mockState.openLayoutCalls[1]?.target).toEqual({
      panelId: "visual-lens-canvas",
      params: { agentId: "agt_1", diagramId: "diag-m0-1" },
    });

    mockState.htmlFrameEnabled = false;
    await act(async () => {
      root.render(renderDiagrams());
    });
    await flushUi();
    expect(container.textContent).toContain("未提供沙箱 HtmlFrame");
  });

  it("renders ToolLensTab executive pills, slow latency badges, and expandable raw details + VisualLensToolCallRow", async () => {
    mockState.rpcHandlers.set("visual_lens.inspect", async () => sampleInspectPayload());

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <VisualLensAgentPanel
            context="agent"
            agentId="agt_1"
            workspaceId="wks_1"
            params={{ agentId: "agt_1", tab: "tools" }}
            revision={1}
            tab={{ id: "t1", state: undefined, setState: vi.fn(), setModified: vi.fn(), setTitle: vi.fn() }}
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: true, platform: "ios" }}
            openScreen={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flushUi();

    expect(container.textContent).toContain("读取 1 文件");
    expect(container.textContent).toContain("运行测试");
    expect(container.textContent).toContain("慢 6.1s");

    const expandCallBtn = container.querySelector(
      'button[aria-label="展开工具调用详情 运行测试 · vitest run"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      expandCallBtn.click();
    });
    expect(container.textContent).toContain("All tests green");

    await act(async () => {
      root.render(
        <VisualLensToolCallRow
          agentId="agt_1"
          timestamp={new Date()}
          theme={THEME}
          host={{ id: "h1", label: "Local" }}
          layout={{ compact: false, platform: "web" }}
          item={{
            type: "plugin",
            kind: "visual-lens-tool-call",
            version: 1,
            data: {
              callId: "raw-1",
              category: "mcp",
              rawName: "mcp__custom__ping",
              title: "调用 custom · ping",
              status: "failed",
              phase: "complete",
              isSlow: false,
              errorMessage: "Timeout waiting for upstream",
            },
          }}
        />,
      );
    });
    expect(container.textContent).toContain("调用 custom · ping");
    expect(container.textContent).toContain("失败");
  });

  it("registers visual-lens-live Explorer panel, header toggle button, guarded addChatFooterItem, and addComposerPillItem", async () => {
    const cleanups: Array<ReturnType<typeof vi.fn>> = [];
    const makeCleaner = () => {
      const fn = vi.fn();
      cleanups.push(fn);
      return fn;
    };

    const headerRemoves = new Map<string, ReturnType<typeof vi.fn>>();
    let workspaceObserver: {
      snapshot: (s: { entries: Array<{ id: string }> }) => void;
      update: (msg: unknown) => void;
    } | null = null;
    const releaseSpy = vi.fn(async () => undefined);
    const unsubSpy = vi.fn();

    let currentLayout = makeLayoutState();
    const layoutOpenSpy = vi.fn();
    const layoutShowSpy = vi.fn();
    const layoutHideSpy = vi.fn();

    const fakeClient = {
      addAgentPanel: vi.fn(() => makeCleaner()),
      addWorkspacePanel: vi.fn(() => makeCleaner()),
      addTimelineRenderer: vi.fn(() => makeCleaner()),
      addTimelineTransformer: vi.fn(() => makeCleaner()),
      addAttachmentSource: vi.fn(() => makeCleaner()),
      addHeaderButton: vi.fn(({ workspaceId }: { workspaceId: string }) => {
        const remove = vi.fn();
        headerRemoves.set(workspaceId, remove);
        return { update: vi.fn(), remove };
      }),
      addChatFooterItem: vi.fn(() => makeCleaner()),
      addComposerPillItem: vi.fn(() => makeCleaner()),
      addCommandCenterItem: vi.fn(() => makeCleaner()),
      addSlashCommand: vi.fn(() => makeCleaner()),
      workspaceLayout: vi.fn(() => ({
        get: () => currentLayout,
        open: layoutOpenSpy,
        explorer: { show: layoutShowSpy, hide: layoutHideSpy, toggle: vi.fn() },
      })),
      paseo: {
        workspaces: {
          list: vi.fn(async () => ({
            entries: [{ id: "wks_1" }],
            subscription: {
              subscribe: (obs: typeof workspaceObserver) => {
                workspaceObserver = obs;
                return unsubSpy;
              },
              release: releaseSpy,
            },
          })),
        },
      },
    };

    const dispose = contributeClient(fakeClient as never);
    await flushUi();

    expect(fakeClient.addAgentPanel).toHaveBeenCalledTimes(1);
    expect(fakeClient.addWorkspacePanel).toHaveBeenCalledTimes(2);
    const liveExplorerReg = (fakeClient.addWorkspacePanel.mock.calls as unknown[][]).find(
      (call) => (call[0] as { id: string }).id === "visual-lens-live",
    )?.[0] as { id: string; title: string; locations: string[]; minWidth: number };
    expect(liveExplorerReg).toBeTruthy();
    expect(liveExplorerReg.title).toBe("透视镜");
    expect(liveExplorerReg.locations).toEqual(["explorer"]);
    expect(liveExplorerReg.minWidth).toBe(340);

    expect(fakeClient.addChatFooterItem).toHaveBeenCalledTimes(1);
    expect(fakeClient.addComposerPillItem).toHaveBeenCalledTimes(1);
    expect((fakeClient.addComposerPillItem.mock.calls[0] as unknown[])?.[0]).toMatchObject({
      id: "visual-lens-tools-pill",
    });
    expect(fakeClient.addHeaderButton).toHaveBeenCalledTimes(1);
    expect((fakeClient.addHeaderButton.mock.calls[0] as unknown[])?.[0]).toMatchObject({
      id: "visual-lens-header-toggle",
      workspaceId: "wks_1",
    });

    // Header button toggles Explorer open when closed, then hides when visual-lens-live is active
    const headerArg = (fakeClient.addHeaderButton.mock.calls[0] as unknown[])?.[0] as {
      button: { behavior: { kind: "action"; onPress: () => void } };
    };
    headerArg.button.behavior.onPress();
    expect(layoutOpenSpy).toHaveBeenCalledWith(
      { panelId: "visual-lens-live" },
      { placement: { type: "explorer" } },
    );
    expect(layoutShowSpy).toHaveBeenCalledTimes(1);

    currentLayout = makeLayoutState({
      explorer: { visible: true },
      panes: [{ id: "exp-pane", kind: "explorer", tabIds: ["exp-tab"], activeTabId: "exp-tab" }],
      tabs: [
        {
          id: "exp-tab",
          paneId: "exp-pane",
          panelId: "visual-lens/visual-lens-live",
          params: {},
          locations: ["explorer"],
          title: "透视镜",
          modified: false,
        },
      ],
    });
    expect(isVisualLensExplorerActive(currentLayout)).toBe(true);
    expect(
      toggleVisualLensExplorer({
        get: () => currentLayout,
        open: layoutOpenSpy,
        explorer: { show: layoutShowSpy, hide: layoutHideSpy, toggle: vi.fn() },
      }),
    ).toBe(false);
    expect(layoutHideSpy).toHaveBeenCalledTimes(1);

    // Dynamically registers/removes header button on workspace_update events
    workspaceObserver!.update({
      type: "workspace_update",
      payload: { kind: "upsert", workspace: { id: "wks_2" } },
    });
    expect(fakeClient.addHeaderButton).toHaveBeenCalledTimes(2);
    workspaceObserver!.update({
      type: "workspace_update",
      payload: { kind: "remove", id: "wks_2" },
    });
    expect(headerRemoves.get("wks_2")).toHaveBeenCalledTimes(1);

    // /lens diagrams opens Explorer first, falls back to beside if Explorer open throws
    const slashArg = (fakeClient.addSlashCommand.mock.calls[0] as unknown[])?.[0] as {
      onSubmit: (ctx: unknown) => void;
    };
    const openSpy = vi.fn();
    const showSpy = vi.fn();
    slashArg.onSubmit({
      agent: { id: "agt_99" },
      args: "diagrams",
      workspaceLayout: { open: openSpy, explorer: { show: showSpy } },
    });
    expect(openSpy).toHaveBeenCalledWith(
      { panelId: "visual-lens-live", params: { tab: "diagrams" } },
      { placement: { type: "explorer" } },
    );
    expect(showSpy).toHaveBeenCalledTimes(1);

    const fallbackOpen = vi.fn((_t: unknown, opts?: { placement?: { type: string } }) => {
      if (opts?.placement?.type === "explorer") throw new Error("No explorer");
    });
    slashArg.onSubmit({
      agent: { id: "agt_99" },
      args: "tools",
      workspaceLayout: { open: fallbackOpen, explorer: { show: vi.fn() } },
    });
    expect(fallbackOpen).toHaveBeenLastCalledWith(
      { panelId: "visual-lens", params: { agentId: "agt_99", tab: "tools" } },
      { placement: { type: "beside" } },
    );

    dispose();
    for (const fn of cleanups) {
      expect(fn).toHaveBeenCalledTimes(1);
    }
    expect(unsubSpy).toHaveBeenCalledTimes(1);
    expect(releaseSpy).toHaveBeenCalledTimes(1);
    expect(headerRemoves.get("wks_1")).toHaveBeenCalledTimes(1);
  });

  it("safely guards missing addHeaderButton, addChatFooterItem, and addComposerPillItem for older Paseo 0.21.4 hosts", () => {
    const cleanups: Array<ReturnType<typeof vi.fn>> = [];
    const makeCleaner = () => {
      const fn = vi.fn();
      cleanups.push(fn);
      return fn;
    };

    const legacyClient = {
      addAgentPanel: vi.fn(() => makeCleaner()),
      addWorkspacePanel: vi.fn(() => makeCleaner()),
      addTimelineRenderer: vi.fn(() => makeCleaner()),
      addTimelineTransformer: vi.fn(() => makeCleaner()),
      addAttachmentSource: vi.fn(() => makeCleaner()),
      addCommandCenterItem: vi.fn(() => makeCleaner()),
      addSlashCommand: vi.fn(() => makeCleaner()),
      paseo: { workspaces: { list: vi.fn(async () => ({ entries: [] })) } },
    };

    const dispose = contributeClient(legacyClient as never);
    expect(legacyClient.addWorkspacePanel).toHaveBeenCalledTimes(2);
    dispose();
    for (const fn of cleanups) {
      expect(fn).toHaveBeenCalledTimes(1);
    }
  });

  it("preserves persisted tab.state across remounts when revision is unchanged and retargets only on revision bump", async () => {
    mockState.rpcHandlers.set("visual_lens.inspect", async () => sampleInspectPayload());
    const persisted = { activeTab: "tools" as const, diffSource: "auto" as const };
    mockState.tabState = persisted;

    const renderWithRevision = (rev: number) => (
      <QueryClientProvider client={queryClient}>
        <VisualLensAgentPanel
          context="agent"
          agentId="agt_1"
          workspaceId="wks_1"
          params={{ agentId: "agt_1", tab: "patch" }}
          revision={rev}
          tab={{ id: "t1", state: persisted, setState: vi.fn(), setModified: vi.fn(), setTitle: vi.fn() }}
          theme={THEME}
          host={{ id: "h1", label: "Local" }}
          layout={{ compact: false, platform: "web" }}
          openScreen={vi.fn()}
        />
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderWithRevision(1));
    });
    await flushUi();
    expect(container.textContent).toContain("执行透视胶囊");

    await act(async () => {
      root.render(renderWithRevision(2));
    });
    await flushUi();
    expect(container.textContent).toContain("针对此改动提意见");
  });
});
