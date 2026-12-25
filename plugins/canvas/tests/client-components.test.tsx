// @vitest-environment happy-dom
import type { PluginTheme } from "@getpaseo/plugin";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Document as HappyDocument, HTMLElement as HappyHtmlElement } from "happy-dom";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasAnnotation, CanvasCardDetail, CanvasCardSummary } from "../shared/contract.js";

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = {
  htmlFrameEnabled: true,
  postedMessages: [] as unknown[],
  lastOnMessage: null as ((msg: unknown) => void) | null,
  agentStatus: "idle" as string,
  byAgentComposers: [] as Array<{
    attachments: Array<{ sourceId: string; item: { id: string } }>;
    addAttachment: ReturnType<typeof vi.fn>;
    removeAttachment: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
  }>,
  focusedComposers: [] as Array<{
    attachments: Array<{ sourceId: string; item: { id: string } }>;
    addAttachment: ReturnType<typeof vi.fn>;
    removeAttachment: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
  }>,
  sendCalls: [] as Array<{ agentId: string; text: string; options: unknown }>,
  rpcHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  subStatus: { status: "connecting" as "connecting" | "live" | "closed" | "error", error: new Error("net down") },
  settingsState: {
    status: "ready" as "ready" | "invalid" | "loading" | "error",
    values: { enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" },
    revision: "rev-1",
    saving: false,
    saveError: null as string | null,
    error: "corrupt json",
    save: vi.fn(async () => true),
    reset: vi.fn(async () => true),
  },
};

vi.mock("react-native", () => ({
  View: ({ children, style }: { children?: ReactNode; style?: Record<string, unknown> }) =>
    React.createElement("div", { style: style?.display === "none" ? { display: "none" } : undefined }, children),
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
  TextInput: ({
    value,
    onChangeText,
    placeholder,
  }: {
    value?: string;
    onChangeText?: (text: string) => void;
    placeholder?: string;
  }) =>
    React.createElement("input", {
      value: value ?? "",
      placeholder,
      onChange: (ev: { target: { value: string } }) => onChangeText?.(ev.target.value),
    }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => {
  const MockHtmlFrame = React.forwardRef(function MockHtmlFrame(
    props: { html: string; onMessage?: (msg: unknown) => void },
    ref: React.ForwardedRef<{ postMessage: (msg: unknown) => void }>,
  ) {
    mockState.lastOnMessage = props.onMessage ?? null;
    React.useImperativeHandle(ref, () => ({
      postMessage(msg: unknown) {
        mockState.postedMessages.push(msg);
      },
    }));
    return React.createElement("div", { "data-testid": "mock-html-frame" }, "HTML_FRAME_RENDERED");
  });

  return {
    get HtmlFrame() {
      return mockState.htmlFrameEnabled ? MockHtmlFrame : undefined;
    },
    SettingsSection: ({ title, children }: { title?: string; children?: ReactNode }) =>
      React.createElement("section", null, React.createElement("h2", null, title), children),
    SettingsCard: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
    SettingsRow: ({ label, error }: { label?: string; error?: string }) =>
      React.createElement("div", null, label, error ? ` ${error}` : ""),
    SettingsSwitch: ({
      label,
      value,
      onValueChange,
    }: {
      label?: string;
      value?: boolean;
      onValueChange?: (v: boolean) => void;
    }) =>
      React.createElement(
        "button",
        { type: "button", "aria-label": label, onClick: () => onValueChange?.(!value) },
        `${label}:${String(value)}`,
      ),
    SettingsInput: ({
      label,
      initialValue,
      error,
      onChangeText,
    }: {
      label?: string;
      initialValue?: string;
      error?: string | null;
      onChangeText?: (v: string) => void;
    }) =>
      React.createElement(
        "div",
        null,
        React.createElement("input", {
          "aria-label": label,
          defaultValue: initialValue ?? "",
          onChange: (ev: { target: { value: string } }) => onChangeText?.(ev.target.value),
        }),
        error ? React.createElement("span", { "data-testid": "input-error" }, error) : null,
      ),
    SettingsAction: ({
      label,
      actionLabel,
      onPress,
    }: {
      label?: string;
      actionLabel?: string;
      onPress?: () => void;
    }) =>
      React.createElement("button", { type: "button", "aria-label": label, onClick: onPress }, actionLabel ?? label),
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: (_id: string, selector?: (agent: { status: string; labels: Record<string, string> }) => unknown) =>
    selector ? selector({ status: mockState.agentStatus, labels: {} }) : mockState.agentStatus,
  useComposers: (selector: { agentId?: string; focused?: boolean }) =>
    selector.focused ? mockState.focusedComposers : mockState.byAgentComposers,
  usePaseo: () => ({
    agents: {
      ref: (agentId: string) => ({
        send: async (text: string, options: unknown) => {
          mockState.sendCalls.push({ agentId, text, options });
        },
      }),
    },
  }),
  useRpc: (contract: { name: string }) => async (input: unknown) => {
    const fn = mockState.rpcHandlers.get(contract.name);
    if (!fn) throw new Error(`Missing mock RPC ${contract.name}`);
    return fn(input);
  },
  useSubscription: () =>
    mockState.subStatus.status === "error"
      ? { status: "error", error: mockState.subStatus.error }
      : { status: mockState.subStatus.status },
  useSettings: () => mockState.settingsState,
  useWorkspaceLayout: () => ({ open: vi.fn() }),
}));

import { AnnotationComposer } from "../client/annotation-composer.js";
import { InlineAnnotationList } from "../client/annotation-list.js";
import { CanvasStage } from "../client/canvas-stage.js";
import { FeedbackBar } from "../client/feedback-bar.js";
import { CanvasReviewPanel } from "../client/review-panel.js";
import { CanvasSettingsScreen } from "../client/settings.js";

const THEME: PluginTheme = {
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
};

const OPEN_ANN: CanvasAnnotation = {
  id: "ann_1",
  number: 1,
  version: 1,
  status: "open",
  comment: "按钮改为渐变主色",
  target: {
    kind: "semantic",
    label: "Pro 主按钮",
    semanticId: "pro-cta",
    rect: { x: 10, y: 10, width: 120, height: 36 },
  },
  createdAt: "2026-12-21T08:00:00.000Z",
  updatedAt: "2026-12-21T08:00:00.000Z",
};

async function flushMicrotasks() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe("Client React component regressions", () => {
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
    mockState.postedMessages = [];
    mockState.lastOnMessage = null;
    mockState.agentStatus = "idle";
    mockState.byAgentComposers = [];
    mockState.focusedComposers = [];
    mockState.sendCalls = [];
    mockState.rpcHandlers.clear();
    mockState.subStatus = { status: "live", error: new Error("net down") };
    mockState.settingsState = {
      status: "ready",
      values: { enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" },
      revision: "rev-1",
      saving: false,
      saveError: null,
      error: "corrupt json",
      save: vi.fn(async () => true),
      reset: vi.fn(async () => true),
    };
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("CanvasStage renders Chinese upgrade fallback when HtmlFrame is undefined and queues scrollTo until ready when supported", async () => {
    mockState.htmlFrameEnabled = false;
    await act(async () => {
      root.render(
        <CanvasStage
          cardId="crd_test01"
          activeVersion={2}
          totalVersions={2}
          html="<div>UNSAFE_RAW</div>"
          mode="interact"
          theme={THEME}
          badges={[]}
          selectedAnnotationId={null}
          draftRect={null}
          viewportWidth={null}
          openCount={1}
          resolvedCount={2}
          scrollToSignal={null}
          clearDraftNonce={0}
          onSelectTarget={vi.fn()}
          onBadgeClick={vi.fn()}
        />,
      );
    });
    expect(container.textContent).toContain("当前 Paseo 客户端低于 0.21.3");
    expect(container.textContent).toContain("版本：v2（共 2 版） · 待发批注：1 条 · 已处理：2 条");
    expect(container.textContent).not.toContain("UNSAFE_RAW");

    // Supported mode: scrollToSignal queued before canvas:ready flushes right after ready
    mockState.htmlFrameEnabled = true;
    await act(async () => {
      root.render(
        <CanvasStage
          cardId="crd_test01"
          activeVersion={1}
          totalVersions={1}
          html="<div>ok</div>"
          mode="annotate"
          theme={THEME}
          badges={[]}
          selectedAnnotationId="ann_1"
          draftRect={null}
          viewportWidth={null}
          openCount={1}
          resolvedCount={0}
          scrollToSignal={{ annotationId: "ann_1", nonce: 1 }}
          clearDraftNonce={0}
          onSelectTarget={vi.fn()}
          onBadgeClick={vi.fn()}
        />,
      );
    });
    expect(mockState.postedMessages).toHaveLength(0);
    await act(async () => {
      mockState.lastOnMessage?.({ type: "canvas:ready" });
    });
    expect(mockState.postedMessages.map((m) => (m as { type: string }).type)).toEqual([
      "canvas:sync",
      "canvas:scroll-to",
    ]);
  });

  it("FeedbackBar never falls back to an unrelated focused composer when agentId is bound", async () => {
    const focusedAdd = vi.fn();
    mockState.byAgentComposers = [];
    mockState.focusedComposers = [
      {
        attachments: [],
        addAttachment: focusedAdd,
        removeAttachment: vi.fn(),
        focus: vi.fn(async () => undefined),
      },
    ];

    await act(async () => {
      root.render(
        <FeedbackBar
          cardId="crd_test01"
          title="定价卡片"
          version={1}
          agentId="agent_A"
          annotations={[OPEN_ANN]}
          theme={THEME}
          compact={false}
        />,
      );
    });

    const attachBtn = container.querySelector('button[aria-label="加入输入框"]') as unknown as HappyHtmlElement;
    await act(async () => {
      attachBtn.click();
    });
    expect(focusedAdd).not.toHaveBeenCalled();
    expect(container.textContent).toContain("未找到该画布所属会话的输入框");
  });

  it("CanvasReviewPanel targets the switched card's agent, surfaces delete errors, and refetches on subscription reconnect", async () => {
    const cardA: CanvasCardDetail = {
      cardId: "crd_carda001",
      workspaceId: "wks_1",
      agentId: "agent_A",
      title: "卡片 A",
      sourceType: "html",
      latestVersion: 1,
      activeVersion: 1,
      html: "<div>A</div>",
      versions: [{ version: 1, summary: "v1", createdAt: "2026-12-21T08:00:00.000Z", byteLength: 12 }],
      annotations: [OPEN_ANN],
      createdAt: "2026-12-21T08:00:00.000Z",
      updatedAt: "2026-12-21T08:00:00.000Z",
    };
    const cardB: CanvasCardDetail = {
      ...cardA,
      cardId: "crd_cardb001",
      agentId: "agent_B",
      title: "卡片 B",
      html: "<div>B</div>",
    };
    const summaries: CanvasCardSummary[] = [
      {
        cardId: cardA.cardId,
        workspaceId: "wks_1",
        agentId: "agent_A",
        title: cardA.title,
        sourceType: "html",
        latestVersion: 1,
        openAnnotationCount: 1,
        resolvedAnnotationCount: 0,
        createdAt: cardA.createdAt,
        updatedAt: cardA.updatedAt,
      },
      {
        cardId: cardB.cardId,
        workspaceId: "wks_1",
        agentId: "agent_B",
        title: cardB.title,
        sourceType: "html",
        latestVersion: 1,
        openAnnotationCount: 1,
        resolvedAnnotationCount: 0,
        createdAt: cardB.createdAt,
        updatedAt: cardB.updatedAt,
      },
    ];

    let listCalls = 0;
    mockState.rpcHandlers.set("canvas.card.list", async () => {
      listCalls += 1;
      return { cards: summaries };
    });
    mockState.rpcHandlers.set("canvas.card.get", async (input) => {
      const { cardId } = input as { cardId: string };
      return { found: true, card: cardId === cardB.cardId ? cardB : cardA };
    });
    mockState.rpcHandlers.set("canvas.storage.info", async () => ({
      baseDir: "/tmp/canvas-data",
      resolvedWorkspaceDir: "/tmp/canvas-data/wks_1",
      isCustom: false,
    }));
    mockState.rpcHandlers.set("canvas.annotation.delete", async () => {
      throw new Error("删除权限不足");
    });

    mockState.subStatus = { status: "error", error: new Error("daemon disconnected") };

    const renderPanel = () => (
      <QueryClientProvider client={queryClient}>
        <CanvasReviewPanel
          context="workspace"
          workspaceId="wks_1"
          params={{ agentId: "agent_A" }}
          revision={1}
          tab={{ id: "tab-1", state: undefined, setState: vi.fn(), setModified: vi.fn(), setTitle: vi.fn() }}
          theme={THEME}
          host={{ id: "h1", label: "Mac" }}
          layout={{ compact: false, platform: "web" }}
          openScreen={vi.fn()}
        />
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderPanel());
    });
    await flushMicrotasks();

    // Disconnect notice visible when subscription is in error state
    expect(container.textContent).toContain("daemon disconnected");

    // Switch to Card B -> direct send must target agent_B, NOT params.agentId (agent_A)
    const buttons = Array.from(container.querySelectorAll("button")) as unknown as HappyHtmlElement[];
    const cardBBtn = buttons.find((b) => b.textContent?.includes("卡片 B"))!;
    await act(async () => {
      cardBBtn.click();
    });
    await flushMicrotasks();

    const sendBtn = container.querySelector('button[aria-label^="直接发送"]') as unknown as HappyHtmlElement;
    await act(async () => {
      sendBtn.click();
    });
    await flushMicrotasks();
    expect(mockState.sendCalls).toHaveLength(1);
    expect(mockState.sendCalls[0]?.agentId).toBe("agent_B");

    // Clicking delete when RPC fails must visibly render the error in review panel
    const deleteBtn = (Array.from(container.querySelectorAll("button")) as unknown as HappyHtmlElement[]).find(
      (b) => b.textContent === "删除",
    )!;
    await act(async () => {
      deleteBtn.click();
    });
    await flushMicrotasks();
    expect(container.textContent).toContain("删除权限不足");

    // Transitioning subscription from error -> live triggers refetch
    const beforeReconnect = listCalls;
    mockState.subStatus = { status: "live", error: new Error("unused") };
    await act(async () => {
      root.render(renderPanel());
    });
    await flushMicrotasks();
    expect(listCalls).toBeGreaterThan(beforeReconnect);
  });

  it("CanvasReviewPanel retries failed card B asset on subscription error -> live without remounting or refetching healthy assets", async () => {
    const okAssetId = "ast_aaaaaaaa1111";
    const badAssetId = "ast_bbbbbbbb2222";
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const cardB: CanvasCardDetail = {
      cardId: "crd_cardb_ast",
      workspaceId: "wks_1",
      agentId: "agent_B",
      title: "卡片 B 高清图",
      sourceType: "html",
      latestVersion: 1,
      activeVersion: 1,
      html: `<div><img data-canvas-asset="${okAssetId}" /><img data-canvas-asset="${badAssetId}" /></div>`,
      assets: [
        { assetId: okAssetId, mimeType: "image/png", byteLength: pngBytes.byteLength },
        { assetId: badAssetId, mimeType: "image/png", byteLength: pngBytes.byteLength },
      ],
      versions: [{ version: 1, summary: "v1", createdAt: "2026-12-21T08:00:00.000Z", byteLength: 80 }],
      annotations: [],
      createdAt: "2026-12-21T08:00:00.000Z",
      updatedAt: "2026-12-21T08:00:00.000Z",
    };

    let listCalls = 0;
    let okCalls = 0;
    let badCalls = 0;
    let rpcOffline = true;

    mockState.rpcHandlers.set("canvas.card.list", async () => {
      listCalls += 1;
      return {
        cards: [
          {
            cardId: cardB.cardId,
            workspaceId: "wks_1",
            agentId: "agent_B",
            title: cardB.title,
            sourceType: "html",
            latestVersion: 1,
            openAnnotationCount: 0,
            resolvedAnnotationCount: 0,
            createdAt: cardB.createdAt,
            updatedAt: cardB.updatedAt,
          },
        ],
      };
    });
    mockState.rpcHandlers.set("canvas.card.get", async () => ({ found: true, card: cardB }));
    mockState.rpcHandlers.set("canvas.storage.info", async () => ({
      baseDir: "/tmp/canvas-data",
      resolvedWorkspaceDir: "/tmp/canvas-data/wks_1",
      isCustom: false,
    }));
    mockState.rpcHandlers.set("canvas.asset.get", async (input) => {
      const { assetId } = input as { assetId: string };
      if (assetId === okAssetId) {
        okCalls += 1;
        return pngBytes;
      }
      badCalls += 1;
      if (rpcOffline) throw new Error("asset offline");
      return pngBytes;
    });

    mockState.subStatus = { status: "error", error: new Error("daemon disconnected") };

    const renderPanel = () => (
      <QueryClientProvider client={queryClient}>
        <CanvasReviewPanel
          context="workspace"
          workspaceId="wks_1"
          params={{ cardId: cardB.cardId, agentId: "agent_B" }}
          revision={1}
          tab={{ id: "tab-ast", state: undefined, setState: vi.fn(), setModified: vi.fn(), setTitle: vi.fn() }}
          theme={THEME}
          host={{ id: "h1", label: "Mac" }}
          layout={{ compact: false, platform: "web" }}
          openScreen={vi.fn()}
        />
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderPanel());
    });
    await flushMicrotasks();

    expect(listCalls).toBe(1);
    expect(okCalls).toBe(1);
    expect(badCalls).toBe(1);
    expect(container.textContent).toContain("图片加载失败");
    expect(container.textContent).toContain("重试");

    // Subscription reconnects (error -> live) without remounting panel
    rpcOffline = false;
    mockState.subStatus = { status: "live", error: new Error("unused") };
    await act(async () => {
      root.render(renderPanel());
    });
    await flushMicrotasks();

    expect(listCalls).toBeGreaterThan(1);
    expect(okCalls).toBe(1); // healthy asset NOT refetched
    expect(badCalls).toBe(2); // failed asset retried automatically
    expect(container.textContent).not.toContain("图片加载失败");
  });

  it("CanvasSettingsScreen preserves saved notice after revision bumps on save", async () => {
    mockState.rpcHandlers.set("canvas.storage.info", async () => ({
      baseDir: "/Users/demo/.paseo/canvas-data",
      resolvedWorkspaceDir: "/Users/demo/.paseo/canvas-data",
      isCustom: false,
    }));

    const renderSettings = () => (
      <QueryClientProvider client={queryClient}>
        <CanvasSettingsScreen
          theme={THEME}
          host={{ id: "h1", label: "Mac" }}
          layout={{ compact: false, platform: "web" }}
        />
      </QueryClientProvider>
    );

    mockState.settingsState.save = vi.fn(async () => {
      mockState.settingsState = {
        ...mockState.settingsState,
        revision: "rev-2",
      };
      return true;
    });

    await act(async () => {
      root.render(renderSettings());
    });
    await flushMicrotasks();

    const saveBtn = container.querySelector('button[aria-label="保存设置"]') as unknown as HappyHtmlElement;
    await act(async () => {
      saveBtn.click();
    });
    await act(async () => {
      root.render(renderSettings());
    });
    await flushMicrotasks();

    expect(container.textContent).toContain("已保存。当前有效存储路径：/Users/demo/.paseo/canvas-data");
  });

  it("AnnotationComposer supports 1-click quick tags, timecode pills, and decision confirmations with zero typing", async () => {
    const onSubmit = vi.fn();
    await act(async () => {
      root.render(
        <AnnotationComposer
          target={OPEN_ANN.target}
          nextNumber={2}
          theme={THEME}
          compact={false}
          submitting={false}
          timecodeSec={14.2}
          timecodeLabel="00:14.2"
          onCancel={vi.fn()}
          onSubmit={onSubmit}
        />,
      );
    });

    expect(container.textContent).toContain("⏱ 00:14.2");
    expect(container.textContent).toContain("节奏偏慢");

    const addBtn = container.querySelector('button[aria-label="添加批注"]') as unknown as HappyHtmlElement & {
      disabled: boolean;
    };
    expect(addBtn.disabled).toBe(true);

    // Tapping a quick-tag chip enables submit with zero typing
    const tagBtn = container.querySelector('button[aria-label="快捷标签：节奏偏慢"]') as unknown as HappyHtmlElement;
    await act(async () => {
      tagBtn.click();
    });
    expect(addBtn.disabled).toBe(false);

    await act(async () => {
      addBtn.click();
    });
    expect(onSubmit).toHaveBeenCalledWith({
      comment: "[00:14.2] 节奏偏慢",
      tag: "节奏偏慢",
      timecodeSec: 14.2,
      timecodeLabel: "00:14.2",
    });

    // Decision choice mode renders confirmation CTA enabled immediately
    const onDecisionSubmit = vi.fn();
    await act(async () => {
      root.render(
        <AnnotationComposer
          target={OPEN_ANN.target}
          nextNumber={3}
          theme={THEME}
          compact={false}
          submitting={false}
          decisionChoice={{ optionId: "opt_a", optionLabel: "方案 A：轻量化重构" }}
          onCancel={vi.fn()}
          onSubmit={onDecisionSubmit}
        />,
      );
    });
    expect(container.textContent).toContain("✓ 决策：方案 A：轻量化重构");
    const confirmBtn = container.querySelector('button[aria-label="确认选择"]') as unknown as HappyHtmlElement;
    await act(async () => {
      confirmBtn.click();
    });
    expect(onDecisionSubmit).toHaveBeenCalledWith({
      comment: "选择方案：方案 A：轻量化重构",
      decisionChoice: { optionId: "opt_a", optionLabel: "方案 A：轻量化重构" },
    });
  });

  it("InlineAnnotationList renders timecode, tag, and decisionChoice badges cleanly", async () => {
    const richAnn: CanvasAnnotation = {
      ...OPEN_ANN,
      id: "ann_rich",
      timecodeSec: 22.5,
      timecodeLabel: "00:22.5",
      tag: "构图/裁剪",
      decisionChoice: { optionId: "opt_b", optionLabel: "方案 B" },
    };

    await act(async () => {
      root.render(
        <InlineAnnotationList
          annotations={[richAnn]}
          selectedAnnotationId={null}
          theme={THEME}
          compact={false}
          busy={false}
          onSelect={vi.fn()}
          onSaveEdit={vi.fn()}
          onDelete={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("⏱ 00:22.5");
    expect(container.textContent).toContain("构图/裁剪");
    expect(container.textContent).toContain("✓ 选择：方案 B");
  });

  it("CanvasReviewPanel shows timecode pin button for video cards and submits pinned timecode + quick tag via RPC", async () => {
    const addRpcSpy = vi.fn(async (input: Record<string, unknown>) => ({
      card: videoCard,
      annotation: {
        id: "ann_new",
        number: 1,
        version: 1,
        status: "open",
        comment: String(input.comment),
        target: input.target,
        timecodeSec: input.timecodeSec,
        timecodeLabel: input.timecodeLabel,
        tag: input.tag,
        createdAt: "2026-12-22T00:00:00.000Z",
        updatedAt: "2026-12-22T00:00:00.000Z",
      },
    }));
    const videoCard: CanvasCardDetail = {
      cardId: "crd_vid001",
      workspaceId: "wks_1",
      agentId: "agent_v",
      title: "样片审阅",
      sourceType: "html",
      latestVersion: 1,
      activeVersion: 1,
      html: `<div data-canvas-id="media-1" data-canvas-label="样片 A"><video src="https://example.com/a.mp4" controls></video></div>`,
      versions: [{ version: 1, summary: "v1", createdAt: "2026-12-22T00:00:00.000Z", byteLength: 100 }],
      annotations: [],
      createdAt: "2026-12-22T00:00:00.000Z",
      updatedAt: "2026-12-22T00:00:00.000Z",
    };

    mockState.rpcHandlers.set("canvas.card.list", async () => ({
      cards: [
        {
          cardId: videoCard.cardId,
          workspaceId: "wks_1",
          agentId: "agent_v",
          title: videoCard.title,
          sourceType: "html",
          latestVersion: 1,
          openAnnotationCount: 0,
          resolvedAnnotationCount: 0,
          createdAt: videoCard.createdAt,
          updatedAt: videoCard.updatedAt,
        },
      ],
    }));
    mockState.rpcHandlers.set("canvas.card.get", async () => ({ found: true, card: videoCard }));
    mockState.rpcHandlers.set("canvas.storage.info", async () => ({
      baseDir: "/tmp/canvas-data",
      resolvedWorkspaceDir: "/tmp/canvas-data/wks_1",
      isCustom: false,
    }));
    mockState.rpcHandlers.set("canvas.annotation.add", addRpcSpy as never);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CanvasReviewPanel
            context="workspace"
            workspaceId="wks_1"
            params={{ cardId: videoCard.cardId }}
            revision={1}
            tab={{ id: "tab-v", state: undefined, setState: vi.fn(), setModified: vi.fn(), setTitle: vi.fn() }}
            theme={THEME}
            host={{ id: "h1", label: "Mac" }}
            layout={{ compact: false, platform: "web" }}
            openScreen={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    await act(async () => {
      mockState.lastOnMessage?.({ type: "canvas:ready" });
      mockState.lastOnMessage?.({ type: "canvas:media-state", hasMedia: true, mediaCount: 1 });
    });

    const pinBtn = container.querySelector('button[aria-label="打点当前时间码"]') as unknown as HappyHtmlElement;
    expect(pinBtn).not.toBeNull();
    await act(async () => {
      pinBtn.click();
    });
    expect(mockState.postedMessages.some((m) => (m as { type: string }).type === "canvas:pin-timecode")).toBe(true);

    // Simulate iframe replying with pinned timecode selection
    await act(async () => {
      mockState.lastOnMessage?.({
        type: "canvas:select",
        target: {
          kind: "semantic",
          label: "样片 A",
          semanticId: "media-1",
          rect: { x: 0, y: 0, width: 300, height: 180 },
        },
        timecodeSec: 18.6,
        timecodeLabel: "00:18.6",
      });
    });

    expect(container.textContent).toContain("⏱ 00:18.6");
    const tagBtn = container.querySelector('button[aria-label="快捷标签：文案调整"]') as unknown as HappyHtmlElement;
    await act(async () => {
      tagBtn.click();
    });
    const submitBtn = container.querySelector('button[aria-label="添加批注"]') as unknown as HappyHtmlElement;
    await act(async () => {
      submitBtn.click();
    });
    await flushMicrotasks();

    expect(addRpcSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        cardId: videoCard.cardId,
        timecodeSec: 18.6,
        timecodeLabel: "00:18.6",
        tag: "文案调整",
        comment: "[00:18.6] 文案调整",
      }),
    );
  });

  it("CanvasStage does not replay stale pinTimecodeNonce on mount/remount and only fires on subsequent increments", async () => {
    const emptyBadges: never[] = [];
    // 1. Direct CanvasStage mount with an already-incremented pinTimecodeNonce must NOT replay canvas:pin-timecode
    await act(async () => {
      root.render(
        <CanvasStage
          cardId="crd_nomedia"
          activeVersion={1}
          totalVersions={1}
          html="<div>plain v1 card</div>"
          mode="interact"
          theme={THEME}
          badges={emptyBadges}
          selectedAnnotationId={null}
          draftRect={null}
          viewportWidth={null}
          openCount={0}
          resolvedCount={0}
          scrollToSignal={null}
          clearDraftNonce={0}
          pinTimecodeNonce={3}
          onSelectTarget={vi.fn()}
          onBadgeClick={vi.fn()}
        />,
      );
    });
    await act(async () => {
      mockState.lastOnMessage?.({ type: "canvas:ready" });
    });
    expect(mockState.postedMessages.map((m) => (m as { type: string }).type)).toEqual(["canvas:sync"]);

    // 2. Subsequent increment after mount DOES send canvas:pin-timecode
    await act(async () => {
      root.render(
        <CanvasStage
          cardId="crd_nomedia"
          activeVersion={1}
          totalVersions={1}
          html="<div>plain v1 card</div>"
          mode="interact"
          theme={THEME}
          badges={emptyBadges}
          selectedAnnotationId={null}
          draftRect={null}
          viewportWidth={null}
          openCount={0}
          resolvedCount={0}
          scrollToSignal={null}
          clearDraftNonce={0}
          pinTimecodeNonce={4}
          onSelectTarget={vi.fn()}
          onBadgeClick={vi.fn()}
        />,
      );
    });
    expect(mockState.postedMessages.map((m) => (m as { type: string }).type)).toEqual([
      "canvas:sync",
      "canvas:pin-timecode",
    ]);
  });
});
