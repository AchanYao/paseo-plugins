// @vitest-environment happy-dom
import type { PluginTheme } from "@getpaseo/plugin";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Document as HappyDocument, HTMLElement as HappyHtmlElement } from "happy-dom";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VisualLensInspectOutput } from "../shared/contract.js";
import { extractDiagramsFromMarkdown } from "../shared/diagram-extractor.js";
import { parseUnifiedDiff } from "../shared/diff-parser.js";
import { analyzeToolLens } from "../shared/tool-lens.js";

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = {
  htmlFrameEnabled: true,
  lastFrameHtml: "",
  lastFrameCsp: null as unknown,
  copiedTexts: [] as string[],
  openLayoutCalls: [] as Array<{ target: unknown; options: unknown }>,
  failCanvasReviewOpen: false,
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
    Icon: ({ name }: { name: string }) => React.createElement("span", null, `[${name}]`),
    ComposerPill: ({ label, onPress }: { label: string; onPress: () => void }) =>
      React.createElement("button", { type: "button", "aria-label": label, onClick: onPress }, label),
    ScrollView: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
    copyText: async (text: string) => {
      mockState.copiedTexts.push(text);
    },
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: () => ({ title: "架构重构会话", status: "idle" }),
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
  useWorkspaceLayout: () => ({
    open: (target: { panelId: string; params?: unknown }, options?: unknown) => {
      if (mockState.failCanvasReviewOpen && target.panelId === "canvas/canvas-review") {
        throw new Error('Panel "canvas/canvas-review" is not registered');
      }
      mockState.openLayoutCalls.push({ target, options });
      return { tabId: "t1", paneId: "p1" };
    },
  }),
}));

import { VisualLensToolCallRow } from "../client/tool-lens-tab.js";
import { VisualLensAgentPanel } from "../client/visual-lens-panel.js";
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
  ]);

  return {
    isGitRepo: true,
    activeDiffSource: "git",
    gitFileCount: 1,
    stagedFileCount: 0,
    turnFileCount: 1,
    patch,
    diagrams,
    toolLens,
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
    mockState.failCanvasReviewOpen = false;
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

    // 1-click Copy Source
    const copyBtn = container.querySelector('button[aria-label="复制源码"]') as unknown as HappyHtmlElement;
    await act(async () => {
      copyBtn.click();
    });
    await flushUi();
    expect(mockState.copiedTexts[0]).toContain("flowchart LR");

    // 1-click Open in Canvas (canvas/canvas-review installed)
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

    // Fallback to built-in visual-lens-canvas stage when plugins/canvas is not registered
    mockState.failCanvasReviewOpen = true;
    await act(async () => {
      openCanvasBtn.click();
    });
    await flushUi();
    expect(mockState.openLayoutCalls[1]?.target).toEqual({
      panelId: "visual-lens-canvas",
      params: { agentId: "agt_1", diagramId: "diag-m0-1" },
    });

    // Older client without HtmlFrame degrades cleanly without rendering raw HTML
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
    expect(container.textContent).toContain("运行测试 · 通过");
    expect(container.textContent).toContain("慢 6.1s");

    const expandCallBtn = container.querySelector(
      'button[aria-label^="展开工具调用详情 运行测试"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      expandCallBtn.click();
    });
    expect(container.textContent).toContain("All tests green");

    // Standalone timeline row component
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

  it("registers all client contributions and invokes every remover cleanly on plugin unload", () => {
    const cleanups: Array<ReturnType<typeof vi.fn>> = [];
    const makeCleaner = () => {
      const fn = vi.fn();
      cleanups.push(fn);
      return fn;
    };

    const fakeClient = {
      addAgentPanel: vi.fn(() => makeCleaner()),
      addWorkspacePanel: vi.fn(() => makeCleaner()),
      addTimelineRenderer: vi.fn(() => makeCleaner()),
      addTimelineTransformer: vi.fn(() => makeCleaner()),
      addAttachmentSource: vi.fn(() => makeCleaner()),
      addComposerPillItem: vi.fn(() => makeCleaner()),
      addCommandCenterItem: vi.fn(() => makeCleaner()),
      addSlashCommand: vi.fn(() => makeCleaner()),
    };

    const dispose = contributeClient(fakeClient as never);
    expect(fakeClient.addAgentPanel).toHaveBeenCalledTimes(1);
    expect(fakeClient.addWorkspacePanel).toHaveBeenCalledTimes(1);
    expect(fakeClient.addTimelineRenderer).toHaveBeenCalledTimes(1);
    expect(fakeClient.addTimelineTransformer).toHaveBeenCalledTimes(1);
    expect(fakeClient.addAttachmentSource).toHaveBeenCalledTimes(1);
    expect(fakeClient.addComposerPillItem).toHaveBeenCalledTimes(1);
    expect(fakeClient.addCommandCenterItem).toHaveBeenCalledTimes(1);
    expect(fakeClient.addSlashCommand).toHaveBeenCalledTimes(1);

    // Verify /lens diagrams slash command routes directly to the diagrams tab beside the chat
    const slashArg = (fakeClient.addSlashCommand.mock.calls[0] as unknown[])?.[0] as {
      onSubmit: (ctx: unknown) => void;
    };
    const openSpy = vi.fn();
    slashArg.onSubmit({
      agent: { id: "agt_99" },
      args: "diagrams",
      workspaceLayout: { open: openSpy },
    });
    expect(openSpy).toHaveBeenCalledWith(
      { panelId: "visual-lens", params: { agentId: "agt_99", tab: "diagrams" } },
      { placement: { type: "beside" } },
    );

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
    // Remounted with existing tab.state at revision 1: stays on "tools" instead of overwriting with stale params.tab="patch"
    expect(container.textContent).toContain("执行透视胶囊");

    // Revision bumps to 2 via workspaceLayout.open: retargets to params.tab="patch"
    await act(async () => {
      root.render(renderWithRevision(2));
    });
    await flushUi();
    expect(container.textContent).toContain("针对此改动提意见");
  });
});
