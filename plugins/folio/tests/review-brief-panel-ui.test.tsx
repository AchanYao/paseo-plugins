import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FolioReviewBriefDetail } from "../shared/review-brief.js";

// Stateful React hook engine with real useEffect execution & cleanup.
type HookSlot =
  | { kind: "state"; value: unknown; setter: (next: unknown) => void }
  | { kind: "ref"; current: unknown }
  | { kind: "memo"; value: unknown }
  | { kind: "effect"; deps: unknown[] | undefined; cleanup?: () => void };

const hookStore = new Map<string, HookSlot[]>();
const renderHookCounts = new Map<string, number>();
let currentInstancePath = "root";
let currentHookIndex = 0;
let pendingEffects: Array<{ path: string; idx: number; fn: () => void | (() => void); deps: unknown[] | undefined }> = [];

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function resetHookEngine() {
  for (const slots of hookStore.values()) {
    for (const slot of slots) {
      if (slot.kind === "effect" && slot.cleanup) slot.cleanup();
    }
  }
  hookStore.clear();
  renderHookCounts.clear();
  pendingEffects = [];
}

function flushEffects() {
  const batch = pendingEffects.slice();
  pendingEffects = [];
  for (const item of batch) {
    const slots = hookStore.get(item.path);
    const slot = slots?.[item.idx];
    if (slot && slot.kind === "effect") {
      if (slot.cleanup) slot.cleanup();
      const cleanup = item.fn();
      slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      slot.deps = item.deps;
    }
  }
}

function unmountInstance(prefix: string) {
  for (const [path, slots] of hookStore.entries()) {
    if (path === prefix || path.startsWith(`${prefix}/`)) {
      for (const slot of slots) {
        if (slot.kind === "effect" && slot.cleanup) slot.cleanup();
      }
      hookStore.delete(path);
      renderHookCounts.delete(path);
    }
  }
}

let mockAgentState: { labels?: Record<string, string>; workspaceId?: string } = {};
let mockQueryResponder: (opts: { queryKey: unknown[]; enabled?: boolean }) => {
  isPending: boolean;
  isError: boolean;
  data: unknown;
  error: unknown;
  refetch: () => void;
} = () => ({ isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() });
const capturedQueries: Array<{ queryKey: unknown[]; enabled?: boolean }> = [];
const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>();
const mockWorkspaceLayout = {
  get: vi.fn<() => {
    panes: Array<{ id: string; kind: string; tabIds: string[]; activeTabId: string | null }>;
    tabs: Array<{
      id: string;
      paneId: string | null;
      panelId: string;
      params: Record<string, string | number | undefined>;
      locations: string[];
      title: string;
      modified: boolean;
    }>;
    focusedPaneId: string | null;
    focusedTabId: string | null;
    explorer: { visible: boolean };
  }>(() => ({ panes: [], tabs: [], focusedPaneId: null, focusedTabId: null, explorer: { visible: false } })),
  focus: vi.fn(),
  close: vi.fn(),
  open: vi.fn(),
  move: vi.fn(),
  closePane: vi.fn(),
  subscribe: vi.fn(() => () => {}),
  explorer: { show: vi.fn(), hide: vi.fn(), toggle: vi.fn() },
};

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: (init: unknown) => {
      const slots = hookStore.get(currentInstancePath) ?? [];
      hookStore.set(currentInstancePath, slots);
      const idx = currentHookIndex++;
      if (idx >= slots.length) {
        const initial = typeof init === "function" ? (init as () => unknown)() : init;
        const slot: { kind: "state"; value: unknown; setter: (next: unknown) => void } = {
          kind: "state",
          value: initial,
          setter: (next: unknown) => {
            slot.value = typeof next === "function" ? (next as (prev: unknown) => unknown)(slot.value) : next;
          },
        };
        slots[idx] = slot;
      }
      const slot = slots[idx] as { kind: "state"; value: unknown; setter: (next: unknown) => void };
      return [slot.value, slot.setter];
    },
    useRef: (init: unknown) => {
      const slots = hookStore.get(currentInstancePath) ?? [];
      hookStore.set(currentInstancePath, slots);
      const idx = currentHookIndex++;
      if (idx >= slots.length) slots[idx] = { kind: "ref", current: init };
      return slots[idx] as { current: unknown };
    },
    useMemo: (fn: () => unknown) => fn(),
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const slots = hookStore.get(currentInstancePath) ?? [];
      hookStore.set(currentInstancePath, slots);
      const idx = currentHookIndex++;
      if (idx >= slots.length) {
        slots[idx] = { kind: "effect", deps: undefined };
        pendingEffects.push({ path: currentInstancePath, idx, fn, deps });
      } else {
        const slot = slots[idx] as { kind: "effect"; deps: unknown[] | undefined; cleanup?: () => void };
        if (depsChanged(slot.deps, deps)) {
          pendingEffects.push({ path: currentInstancePath, idx, fn, deps });
        }
      }
    },
  };
});

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn(async () => {}) }),
  useQuery: (opts: { queryKey: unknown[]; enabled?: boolean }) => {
    capturedQueries.push(opts);
    return mockQueryResponder(opts);
  },
  useMutation: (opts: {
    mutationFn: (vars: unknown) => Promise<unknown>;
    onSuccess?: (res: unknown, vars: unknown) => void;
    onError?: (err: unknown) => void;
  }) => ({
    isPending: false,
    mutate: (vars: unknown) => {
      void opts.mutationFn(vars).then(
        (res) => opts.onSuccess?.(res, vars),
        (err) => opts.onError?.(err),
      );
    },
  }),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (def: unknown) => def,
  openExternalUrl: vi.fn(async () => {}),
  useAgent: (_id: string, selector: (agent: { labels?: Record<string, string>; workspaceId?: string }) => unknown) =>
    selector(mockAgentState),
  useAgents: () => [],
  useWorkspace: () => ({ id: "ws_1", directory: "/tmp" }),
  useWorkspaceLayout: () => mockWorkspaceLayout,
  useSettings: () => ({ status: "ready", values: {}, revision: "1", saving: false, saveError: null }),
  useRpc: (contract: { name: string }) => async (input: unknown) => {
    const handler = rpcHandlers.get(contract.name);
    if (handler) return handler(input);
    return { site: { state: "online" }, result: { state: "unavailable", message: "no mock" } };
  },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  HtmlFrame: (props: Record<string, unknown>) => React.createElement("MockHtmlFrame", props),
  Icon: (props: Record<string, unknown>) => React.createElement("MockIcon", props),
  Markdown: ({ children }: { children?: React.ReactNode }) => React.createElement("MockMarkdown", null, children),
  Modal: Object.assign(
    (props: Record<string, unknown>) =>
      props.open ? React.createElement("UIModal", props, props.children as React.ReactNode) : null,
    { Content: (props: Record<string, unknown>) => React.createElement("UIModalContent", props, props.children as React.ReactNode) },
  ),
  ScrollView: (props: Record<string, unknown>) => React.createElement("ScrollView", props, props.children as React.ReactNode),
  TextInput: (props: Record<string, unknown>) => React.createElement("TextInput", props),
}));

vi.mock("react-native", () => ({
  ActivityIndicator: (props: Record<string, unknown>) => React.createElement("ActivityIndicator", props),
  Image: (props: Record<string, unknown>) => React.createElement("Image", props),
  Modal: (props: Record<string, unknown>) =>
    props.visible ? React.createElement("NativeModal", props, props.children as React.ReactNode) : null,
  Platform: { OS: "web" },
  Pressable: (props: Record<string, unknown>) =>
    React.createElement(
      "Pressable",
      props,
      typeof props.children === "function"
        ? (props.children as (state: { pressed: boolean }) => React.ReactNode)({ pressed: false })
        : (props.children as React.ReactNode),
    ),
  ScrollView: (props: Record<string, unknown>) => React.createElement("ScrollView", props, props.children as React.ReactNode),
  Text: (props: Record<string, unknown>) => React.createElement("Text", props, props.children as React.ReactNode),
  View: (props: Record<string, unknown>) => React.createElement("View", props, props.children as React.ReactNode),
  useWindowDimensions: () => ({ width: 1440, height: 900, scale: 2, fontScale: 1 }),
}));

import { FolioChatFooterItem } from "../client/chat-footer.js";
import { isModalHtmlFrameActive, resetModalHtmlFrameState } from "../client/html-sandbox.js";
import { FolioReviewBriefPanel } from "../client/review-brief-panel.js";
import { resetReviewDraftStores } from "../client/review-brief-panel-logic.js";
import contribute from "../index.client.js";

const DARK_THEME = {
  colors: {
    surface0: "#121518",
    surface1: "#181C20",
    surface2: "#22272D",
    border: "#2E353D",
    foreground: "#ECEFF3",
    foregroundMuted: "#9BA3AE",
    accent: "#3B82F6",
    accentForeground: "#FFFFFF",
    statusSuccess: "#22C55E",
    statusWarning: "#F59E0B",
    statusDanger: "#EF4444",
  },
  fontSize: { sm: 12, base: 14, lg: 18 },
} as never;

interface Rendered {
  text: string;
  pressables: Array<{ label: string; text: string; onPress?: () => void }>;
  inputs: Array<{ placeholder: string; value: string; onChangeText?: (v: string) => void }>;
  uiModals: Array<{ props: Record<string, unknown> }>;
  onLayouts: Array<(e: { nativeEvent: { layout: { width: number; height: number } } }) => void>;
}

function collectText(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (React.isValidElement(node)) return collectText((node.props as { children?: unknown }).children);
  return "";
}

function renderTree(element: React.ReactElement, rootPath = "root"): Rendered {
  const result: Rendered = { text: "", pressables: [], inputs: [], uiModals: [], onLayouts: [] };
  const textParts: string[] = [];

  function walk(node: unknown, path: string): void {
    if (node === null || node === undefined || typeof node === "boolean") return;
    if (typeof node === "string" || typeof node === "number") {
      textParts.push(String(node));
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((child, i) => walk(child, `${path}[${i}]`));
      return;
    }
    if (!React.isValidElement(node)) return;
    const props = node.props as Record<string, unknown>;
    if (typeof node.type === "function") {
      const fnName = (node.type as { name?: string }).name || "Fn";
      const explicitKey = node.key !== null ? `:${String(node.key)}` : "";
      const nextPath = `${path}/${fnName}${explicitKey}`;
      const prevPath = currentInstancePath;
      const prevIdx = currentHookIndex;
      currentInstancePath = nextPath;
      currentHookIndex = 0;
      const rendered = (node.type as (p: unknown) => unknown)(props);
      renderHookCounts.set(nextPath, currentHookIndex);
      currentInstancePath = prevPath;
      currentHookIndex = prevIdx;
      walk(rendered, nextPath);
      return;
    }
    if (typeof props.onLayout === "function") {
      result.onLayouts.push(props.onLayout as Rendered["onLayouts"][number]);
    }
    if (node.type === "UIModal") result.uiModals.push({ props });
    if (node.type === "Pressable") {
      result.pressables.push({
        label: String(props.accessibilityLabel ?? ""),
        text: collectText(props.children).trim(),
        onPress: typeof props.onPress === "function" ? (props.onPress as () => void) : undefined,
      });
    }
    if (node.type === "TextInput") {
      result.inputs.push({
        placeholder: String(props.placeholder ?? ""),
        value: String(props.value ?? ""),
        onChangeText: typeof props.onChangeText === "function" ? (props.onChangeText as (v: string) => void) : undefined,
      });
    }
    walk(props.children, path);
  }

  walk(element, rootPath);
  flushEffects();
  result.text = textParts.join(" ");
  return result;
}

function makeBrief(overrides?: Partial<FolioReviewBriefDetail>): FolioReviewBriefDetail {
  return {
    id: "brf_1",
    taskId: "tsk_1",
    taskStageId: "stg_design",
    stageName: "界面设计与确认",
    stagePosition: 2,
    kind: "decision",
    latestRev: 2,
    rev: 2,
    status: "pending_review",
    activeRunId: "run_1",
    approvalEffect: "continue_stage",
    title: "用量趋势：默认展示近七天",
    bottomLine: "近七天包含今天。",
    decisionCount: 0,
    openAnnotationCount: 0,
    totalAnnotationCount: 0,
    createdAt: "2026-12-26T00:00:00Z",
    updatedAt: "2026-12-26T00:00:00Z",
    revision: {
      briefId: "brf_1",
      rev: 2,
      stageRunId: "run_1",
      approvalEffect: "continue_stage",
      title: "用量趋势：默认展示近七天",
      bottomLine: "近七天包含今天。",
      sections: [
        { id: "sec_1", heading: "时间范围与日期边界", body: "近七天包含今天和之前六天。" },
      ],
      decisions: [],
      attachmentIds: [],
      attachments: [],
      changeSummary: "补跨月示例",
      addressedAnnotationIds: [],
      outcome: null,
      outcomeBy: null,
      outcomeAt: null,
      outcomeNote: "",
      outcomeCommentId: null,
      actorType: "agent",
      actorName: "designer",
      createdAt: "2026-12-26T00:00:00Z",
      choices: [],
    },
    revisions: [
      {
        rev: 2,
        stageRunId: "run_1",
        approvalEffect: "continue_stage",
        changeSummary: "补跨月示例",
        outcome: null,
        outcomeBy: null,
        outcomeAt: null,
        actorType: "agent",
        actorName: "designer",
        createdAt: "2026-12-26T00:00:00Z",
      },
    ],
    annotations: [],
    ...overrides,
  };
}

function makeWorkbench(overrides?: Record<string, unknown>) {
  return {
    taskId: "tsk_1",
    folioState: "ready",
    folioMessage: "",
    folioUrl: "http://127.0.0.1:47321",
    hostLabel: "Mac",
    task: {
      id: "tsk_1",
      title: "用量趋势",
      projectId: "prj_1",
      projectName: "Demo",
      status: "in_progress",
      workflowState: "waiting_human",
      priority: "none",
      currentStageId: "stg_design",
      currentStageName: "界面设计与确认",
      currentStageKind: "agent",
      currentRunId: "run_1",
      nextAction: "",
      descriptionSummary: "",
      updatedAt: "2026-12-26T00:00:00Z",
      externalUrl: "",
    },
    stages: [],
    activeBrief: makeBrief(),
    acceptanceAction: null,
    capabilities: { reviewBriefs: 1, adminAccept: true },
    ...overrides,
  };
}

function makeTab() {
  return {
    id: "tab_review_1",
    state: undefined,
    setState: vi.fn(),
    setModified: vi.fn(),
    setTitle: vi.fn(),
  };
}

describe("Folio review-brief side panel registration and flows", () => {
  beforeEach(() => {
    resetHookEngine();
    resetReviewDraftStores();
    resetModalHtmlFrameState();
    capturedQueries.length = 0;
    rpcHandlers.clear();
    mockAgentState = { labels: { "folio.task_id": "tsk_1" }, workspaceId: "ws_1" };
    mockQueryResponder = () => ({ isPending: false, isError: false, data: makeWorkbench(), error: null, refetch: vi.fn() });
    mockWorkspaceLayout.get.mockReset();
    mockWorkspaceLayout.focus.mockReset();
    mockWorkspaceLayout.close.mockReset();
    mockWorkspaceLayout.open.mockReset();
    mockWorkspaceLayout.get.mockReturnValue({
      panes: [
        { id: "p_main", kind: "main", tabIds: ["tab_chat"], activeTabId: "tab_chat" },
        { id: "p_side", kind: "main", tabIds: ["tab_review_1"], activeTabId: "tab_review_1" },
      ],
      tabs: [
        {
          id: "tab_chat",
          paneId: "p_main",
          panelId: "paseo/agent",
          params: { agentId: "agt_1" },
          locations: ["workspace"],
          title: "Chat",
          modified: false,
        },
        {
          id: "tab_review_1",
          paneId: "p_side",
          panelId: "folio/review-brief",
          params: { taskId: "tsk_1" },
          locations: ["workspace"],
          title: "Folio 审阅",
          modified: false,
        },
      ],
      focusedPaneId: "p_main",
      focusedTabId: "tab_chat",
      explorer: { visible: false },
    });
  });

  it("registers folio/review-brief workspace panel with taskId identity and beside reveal from footer", () => {
    const panels: Array<Record<string, unknown>> = [];
    let footerContribution: { Component: React.ComponentType<Record<string, unknown>> } | null = null;
    const layoutOpen = vi.fn();
    const fakeClient = {
      rpc: vi.fn(async () => ({ ok: true })),
      openSettings: vi.fn(),
      openScreen: vi.fn(),
      addScreen: vi.fn(() => () => {}),
      addSidebarHeaderItem: vi.fn(() => () => {}),
      addSettingsScreen: vi.fn(() => () => {}),
      addWorkspacePanel: vi.fn((p: Record<string, unknown>) => {
        panels.push(p);
        return () => {};
      }),
      addCommandCenterItem: vi.fn(() => () => {}),
      addSlashCommand: vi.fn(() => () => {}),
      addTimelineRenderer: vi.fn(() => () => {}),
      addTimelineTransformer: vi.fn(() => () => {}),
      addChatFooterItem: vi.fn((c: { Component: React.ComponentType<Record<string, unknown>> }) => {
        footerContribution = c;
        return () => {};
      }),
      workspaceLayout: vi.fn(() => ({
        get: () => ({
          panes: [{ id: "p_main", kind: "main", tabIds: ["tab_chat"], activeTabId: "tab_chat" }],
          tabs: [{ id: "tab_chat", paneId: "p_main", panelId: "paseo/agent", params: { agentId: "agt_1" }, locations: ["workspace"], title: "Chat", modified: false }],
          focusedPaneId: "p_main",
          focusedTabId: "tab_chat",
          explorer: { visible: false },
        }),
        open: layoutOpen,
        move: vi.fn(),
      })),
      subscribe: vi.fn(() => () => {}),
      i18n: { t: (_m: unknown, k: string) => k },
    };

    const cleanup = contribute(fakeClient as never);
    const reviewPanel = panels.find((p) => p.id === "review-brief");
    expect(reviewPanel).toBeDefined();
    expect(reviewPanel?.locations).toEqual(["workspace"]);
    const identityFn = reviewPanel?.identity as (params: { taskId: string }) => string;
    expect(identityFn({ taskId: "tsk_abc" })).toBe("tsk_abc");
    expect(identityFn({ taskId: "tsk_xyz" })).not.toBe(identityFn({ taskId: "tsk_abc" }));

    // Clicking the wired footer component opens beside + reveal without touching modal state.
    expect(footerContribution).not.toBeNull();
    const WiredFooter = footerContribution!.Component;
    const footerTree = renderTree(
      React.createElement(WiredFooter, {
        agentId: "agt_1",
        theme: DARK_THEME,
        layout: { compact: false, platform: "web" },
        host: { id: "h1", label: "Mac" },
        openScreen: vi.fn(),
      }),
    );
    footerTree.pressables.find((p) => p.label === "立即审阅待审简报")?.onPress?.();
    expect(fakeClient.workspaceLayout).toHaveBeenCalledWith("ws_1");
    expect(layoutOpen).toHaveBeenCalledWith(
      { panelId: "review-brief", params: { taskId: "tsk_1", sourceAgentId: "agt_1" } },
      { placement: { type: "beside" }, intent: "reveal" },
    );
    expect(isModalHtmlFrameActive()).toBe(false);
    cleanup();
  });

  it("shows honest fallback without Modal when workspaceId is missing or panel open fails", () => {
    const openScreen = vi.fn();
    mockAgentState = { labels: { "folio.task_id": "tsk_1" }, workspaceId: "" };

    const footerEl = React.createElement(FolioChatFooterItem, {
      agentId: "agt_1",
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac" },
      openScreen,
      onOpenReviewPanel: vi.fn(),
    });

    let tree = renderTree(footerEl, "missingWs");
    tree.pressables.find((p) => p.label === "立即审阅待审简报")?.onPress?.();
    tree = renderTree(footerEl, "missingWs");
    expect(tree.uiModals).toHaveLength(0);
    expect(tree.text).toContain("当前工作区不可用");
    expect(tree.text).toContain("打开本任务的 Folio 页 ↗");

    tree.pressables.find((p) => p.label === "打开本任务的 Folio 页")?.onPress?.();
    expect(openScreen).toHaveBeenCalledWith({ screenId: "folio", params: { taskId: "tsk_1" } });

    // Retry after workspace becomes available clears the warning banner.
    mockAgentState = { labels: { "folio.task_id": "tsk_1" }, workspaceId: "ws_recovered" };
    const openPanel = vi.fn();
    const recoveredEl = React.createElement(FolioChatFooterItem, {
      agentId: "agt_1",
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac" },
      openScreen,
      onOpenReviewPanel: openPanel,
    });
    tree = renderTree(recoveredEl, "missingWs");
    tree.pressables.find((p) => p.label === "重试打开审阅面板")?.onPress?.();
    tree = renderTree(recoveredEl, "missingWs");
    expect(openPanel).toHaveBeenCalledWith("ws_recovered", "tsk_1", {
      sourceAgentId: "agt_1",
      compact: false,
    });
    expect(tree.text).not.toContain("当前工作区不可用");
  });

  it("keeps acceptanceAction on the existing direct-action Modal path", () => {
    mockQueryResponder = () => ({
      isPending: false,
      isError: false,
      data: makeWorkbench({
        activeBrief: null,
        acceptanceAction: { kind: "accept_task", stageId: "stg_final", expectedRunId: "run_1" },
      }),
      error: null,
      refetch: vi.fn(),
    });

    const openReviewPanel = vi.fn();
    const footerEl = React.createElement(FolioChatFooterItem, {
      agentId: "agt_1",
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac" },
      openScreen: vi.fn(),
      onOpenReviewPanel: openReviewPanel,
    });

    let tree = renderTree(footerEl, "acceptFooter");
    expect(tree.text).toContain("立即处理");
    tree.pressables.find((p) => p.label === "立即处理待验收任务")?.onPress?.();
    tree = renderTree(footerEl, "acceptFooter");
    expect(openReviewPanel).not.toHaveBeenCalled();
    expect(tree.uiModals).toHaveLength(1);
  });

  it("tracks drafts via tab.setModified, survives revision bumps, lifts receipts, and handles stale completion", async () => {
    const tab = makeTab();
    const openScreen = vi.fn();
    let currentData = makeWorkbench();
    mockQueryResponder = () => ({
      isPending: false,
      isError: false,
      data: currentData,
      error: null,
      refetch: vi.fn(),
    });

    const makePanelEl = (rev: number) =>
      React.createElement(FolioReviewBriefPanel, {
        context: "workspace" as const,
        workspaceId: "ws_1",
        params: { taskId: "tsk_1" },
        revision: rev,
        tab,
        theme: DARK_THEME,
        layout: { compact: false, platform: "web" },
        host: { id: "h1", label: "Mac" },
        openScreen,
      });

    let tree = renderTree(makePanelEl(1), "panel1");
    expect(capturedQueries.some((q) => q.queryKey[0] === "folio" && q.queryKey[1] === "task-workbench" && q.queryKey[2] === "tsk_1")).toBe(true);
    expect(tab.setTitle).toHaveBeenCalledWith("Folio 审阅 · 用量趋势");
    expect(isModalHtmlFrameActive()).toBe(false);

    // Typing a note marks the tab modified (native close guard).
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("请补充跨月边界");
    tree = renderTree(makePanelEl(1), "panel1");
    expect(tab.setModified).toHaveBeenLastCalledWith(true);

    // Repeated open bumps `revision` without wiping the draft.
    tree = renderTree(makePanelEl(2), "panel1");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("请补充跨月边界");
    expect(tab.setModified).toHaveBeenLastCalledWith(true);

    // Simulate external completion (brief vanishes without a local receipt).
    currentData = makeWorkbench({ activeBrief: null });
    tree = renderTree(makePanelEl(2), "panel1");
    expect(tree.text).toContain("这份简报已在别处处理");
    expect(tree.text).toContain("v2 已结束审阅，不能再次提交。");
    expect(tree.pressables.some((p) => p.label.includes("按此拍板"))).toBe(false);

    // External completion doesn't erase the note; backing out requires a choice.
    tree.pressables.find((p) => p.label === "返回会话")?.onPress?.();
    tree = renderTree(makePanelEl(2), "panel1");
    expect(tree.uiModals).toHaveLength(1);
    expect(mockWorkspaceLayout.focus).not.toHaveBeenCalled();
    tree.pressables.find((p) => p.text === "放弃并返回")?.onPress?.();
    expect(mockWorkspaceLayout.focus).toHaveBeenCalledWith("tab_chat");

    // Unmount clears dirty/title state.
    unmountInstance("panel1");
    expect(tab.setModified).toHaveBeenLastCalledWith(false);
    expect(tab.setTitle).toHaveBeenLastCalledWith(null);
  });

  it.each(["none", "edited note", "unstaged annotation"] as const)("settles a confirmed ask after external handling, preserving %s", async (remainingKind) => {
    const tab = makeTab();
    const brief = makeBrief();
    let currentData = makeWorkbench({ activeBrief: brief });
    mockQueryResponder = () => ({ isPending: false, isError: false, data: currentData, error: null, refetch: vi.fn() });
    const askResponse = Promise.withResolvers<unknown>();
    const ask = vi.fn(() => askResponse.promise);
    rpcHandlers.set("folio.review_brief_decide", ask);
    const panel = React.createElement(FolioReviewBriefPanel, {
      context: "workspace",
      workspaceId: "ws_1",
      params: { taskId: "tsk_1", sourceAgentId: "agt_1" },
      revision: 1,
      tab,
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac" },
      openScreen: vi.fn(),
    });
    const render = () => renderTree(panel, "late-ask");
    render().inputs.find((input) => input.placeholder.includes("补充说明"))?.onChangeText?.("已发出的追问");
    render().pressables.find((button) => button.text === "仅追问")?.onPress?.();
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ action: "ask", note: "已发出的追问", expectedRev: 2 }));
    const unsent = remainingKind === "none" ? "" : "后续未发文字";
    if (remainingKind === "edited note") {
      render().inputs.find((input) => input.placeholder.includes("补充说明"))?.onChangeText?.(unsent);
    } else if (remainingKind === "unstaged annotation") {
      render().pressables.find((button) => button.label.startsWith("给分节 "))?.onPress?.();
      render().inputs.find((input) => input.placeholder.includes("输入批注草稿"))?.onChangeText?.(unsent);
    }
    if (unsent) {
      render();
    }

    currentData = makeWorkbench({ activeBrief: null });
    expect(render().text).toContain("这份简报已在别处处理");
    askResponse.resolve({ result: { state: "ok", brief, taskStatus: "in_progress", notification: { status: "dispatched" } } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const settled = render();
    expect(settled.text).toContain("这份简报已在别处处理");
    expect(settled.text).toContain("已发送追问并通知当前阶段会话");
    expect(settled.text).not.toContain("已发出的追问");
    expect(settled.pressables.some((button) => button.text === "仅追问")).toBe(false);
    expect(tab.setModified).toHaveBeenLastCalledWith(Boolean(unsent));
    settled.pressables.find((button) => button.label === "返回会话")?.onPress?.();
    if (unsent) {
      const guarded = render();
      expect(guarded.text).toContain(unsent);
      expect(guarded.uiModals).toHaveLength(1);
      expect(mockWorkspaceLayout.focus).not.toHaveBeenCalled();
      guarded.pressables.find((button) => button.text === "取消")?.onPress?.();
      expect(render().text).toContain(unsent);
    } else {
      expect(render().uiModals).toHaveLength(0);
      expect(mockWorkspaceLayout.focus).toHaveBeenCalledWith("tab_chat");
    }
  });

  it("keeps receipt visible after approve removes activeBrief, and isolates separate tasks", async () => {
    const tabA = makeTab();
    const tabB = { ...makeTab(), id: "tab_review_2" };
    let dataA = makeWorkbench({ taskId: "tsk_A", task: { ...makeWorkbench().task, id: "tsk_A", title: "任务 A" }, activeBrief: makeBrief({ id: "brf_A", taskId: "tsk_A", title: "简报 A" }) });
    const dataB = makeWorkbench({ taskId: "tsk_B", task: { ...makeWorkbench().task, id: "tsk_B", title: "任务 B" }, activeBrief: makeBrief({ id: "brf_B", taskId: "tsk_B", title: "简报 B" }) });

    mockQueryResponder = (opts) => ({
      isPending: false,
      isError: false,
      data: opts.queryKey[2] === "tsk_A" ? dataA : dataB,
      error: null,
      refetch: vi.fn(),
    });

    rpcHandlers.set("folio.review_brief_decide", async () => ({
      site: { state: "online" },
      result: {
        state: "ok",
        brief: makeBrief({ id: "brf_A", taskId: "tsk_A", status: "approved" }),
        taskStatus: "in_progress",
        workflowState: "running",
        commentId: "cmt_1",
        createdAnnotations: [],
        continuation: { status: "dispatched" },
      },
    }));

    const panelA = React.createElement(FolioReviewBriefPanel, {
      context: "workspace" as const,
      workspaceId: "ws_1",
      params: { taskId: "tsk_A" },
      revision: 1,
      tab: tabA,
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac" },
      openScreen: vi.fn(),
    });
    const panelB = React.createElement(FolioReviewBriefPanel, {
      context: "workspace" as const,
      workspaceId: "ws_1",
      params: { taskId: "tsk_B" },
      revision: 1,
      tab: tabB,
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac" },
      openScreen: vi.fn(),
    });

    let treeA = renderTree(panelA, "panelA");
    const treeB = renderTree(panelB, "panelB");
    expect(treeA.text).toContain("简报 A");
    expect(treeB.text).toContain("简报 B");

    // Approve task A; after refetch activeBrief becomes null, receipt MUST stay visible in A and NOT leak into B.
    treeA.pressables.find((p) => p.label.includes("按此拍板"))?.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    dataA = makeWorkbench({ taskId: "tsk_A", task: { ...makeWorkbench().task, id: "tsk_A", title: "任务 A" }, activeBrief: null });
    treeA = renderTree(panelA, "panelA");
    const treeBAfter = renderTree(panelB, "panelB");

    expect(treeA.text).toContain("已按选项拍板并通知当前阶段继续执行");
    expect(treeA.text).toContain("本次审阅已提交");
    expect(treeBAfter.text).not.toContain("已按选项拍板并通知当前阶段继续执行");
    expect(treeBAfter.text).toContain("简报 B");
  });

  it("shows compact back button on narrow screens and reflows cleanly on panel resize", () => {
    const tab = makeTab();
    const compactTree = renderTree(
      React.createElement(FolioReviewBriefPanel, {
        context: "workspace" as const,
        workspaceId: "ws_1",
        params: { taskId: "tsk_1" },
        revision: 1,
        tab,
        theme: DARK_THEME,
        layout: { compact: true, platform: "ios" },
        host: { id: "h1", label: "Mac" },
        openScreen: vi.fn(),
      }),
      "compactPanel",
    );
    expect(compactTree.text).toContain("返回会话");
    compactTree.pressables.find((p) => p.label === "返回会话")?.onPress?.();
    expect(mockWorkspaceLayout.focus).toHaveBeenCalledWith("tab_chat");

    // Desktop drag narrow triggers onLayout width update without crashing or hiding content.
    const desktopEl = React.createElement(FolioReviewBriefPanel, {
      context: "workspace" as const,
      workspaceId: "ws_1",
      params: { taskId: "tsk_1" },
      revision: 1,
      tab: makeTab(),
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac" },
      openScreen: vi.fn(),
    });
    let desktopTree = renderTree(desktopEl, "desktopPanel");
    desktopTree.onLayouts[0]?.({ nativeEvent: { layout: { width: 420, height: 800 } } });
    desktopTree = renderTree(desktopEl, "desktopPanel");
    expect(desktopTree.text).toContain("用量趋势：默认展示近七天");
    expect(desktopTree.text).toContain("按此拍板并继续本阶段");
  });

  it("preserves drafts and disables submit across transient degraded disconnect (#C5-2)", () => {
    const tab = makeTab();
    let currentData: unknown = makeWorkbench();
    mockQueryResponder = () => ({
      isPending: false,
      isError: false,
      data: currentData,
      error: null,
      refetch: vi.fn(),
    });
    const el = React.createElement(FolioReviewBriefPanel, {
      context: "workspace" as const,
      workspaceId: "ws_1",
      params: { taskId: "tsk_1" },
      revision: 1,
      tab,
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac" },
      openScreen: vi.fn(),
    });

    let tree = renderTree(el, "disconnectPanel");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("断线前草稿");
    tree = renderTree(el, "disconnectPanel");
    expect(tab.setModified).toHaveBeenLastCalledWith(true);

    // Go degraded (upstream unreachable)
    currentData = makeWorkbench({ folioState: "degraded", folioMessage: "timeout", activeBrief: null });
    tree = renderTree(el, "disconnectPanel");
    expect(tree.text).toContain("暂时无法连接 Folio（草稿已保留）");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("断线前草稿");
    expect(tab.setModified).toHaveBeenLastCalledWith(true);

    // Recover same pending brief -> draft & modified guard remain intact
    currentData = makeWorkbench();
    tree = renderTree(el, "disconnectPanel");
    expect(tree.text).not.toContain("暂时无法连接 Folio（草稿已保留）");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("断线前草稿");
    expect(tab.setModified).toHaveBeenLastCalledWith(true);
  });

  it("marks tab modified immediately when typing unstaged section annotation (#C5-3)", () => {
    const tab = makeTab();
    const el = React.createElement(FolioReviewBriefPanel, {
      context: "workspace" as const,
      workspaceId: "ws_1",
      params: { taskId: "tsk_1" },
      revision: 1,
      tab,
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac" },
      openScreen: vi.fn(),
    });

    let tree = renderTree(el, "composerGuard");
    tree.pressables.find((p) => p.label.includes("添加批注"))?.onPress?.();
    tree = renderTree(el, "composerGuard");
    tree.inputs.find((inp) => inp.placeholder.includes("输入批注草稿"))?.onChangeText?.("尚未暂存");
    // Must fire synchronously even before re-render/effect flush!
    expect(tab.setModified).toHaveBeenLastCalledWith(true);
    tree = renderTree(el, "composerGuard");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("输入批注草稿"))?.value).toBe("尚未暂存");
  });

  it("blocks silently submitting v1 choice under v2 when revision bumps (#C5-4)", () => {
    const tab = makeTab();
    const v1Brief = makeBrief({
      rev: 1,
      latestRev: 1,
      revision: {
        ...makeBrief().revision,
        rev: 1,
        decisions: [
          {
            id: "d1",
            prompt: "方案选择",
            options: [{ id: "opt_a", label: "旧语义 A", pros: [], cons: [] }],
          },
        ],
      },
      revisions: [
        { rev: 1, stageRunId: "run_1", approvalEffect: "continue_stage", changeSummary: "", outcome: null, outcomeBy: null, outcomeAt: null, actorType: "agent", actorName: "d", createdAt: "" },
      ],
    });
    const v2Brief = makeBrief({
      rev: 2,
      latestRev: 2,
      revision: {
        ...makeBrief().revision,
        rev: 2,
        decisions: [
          {
            id: "d1",
            prompt: "方案选择",
            options: [{ id: "opt_a", label: "新语义 A（含义已改）", pros: [], cons: [] }],
          },
        ],
      },
      revisions: [
        { rev: 2, stageRunId: "run_1", approvalEffect: "continue_stage", changeSummary: "修改语义", outcome: null, outcomeBy: null, outcomeAt: null, actorType: "agent", actorName: "d", createdAt: "" },
        { rev: 1, stageRunId: "run_1", approvalEffect: "continue_stage", changeSummary: "", outcome: null, outcomeBy: null, outcomeAt: null, actorType: "agent", actorName: "d", createdAt: "" },
      ],
    });
    let currentData = makeWorkbench({ activeBrief: v1Brief });
    mockQueryResponder = (opts) => ({
      isPending: false,
      isError: false,
      data: opts.queryKey[1] === "task-workbench" ? currentData : undefined,
      error: null,
      refetch: vi.fn(),
    });
    const decideSpy = vi.fn(async () => ({ site: { state: "online" }, result: { state: "ok" } }));
    rpcHandlers.set("folio.review_brief_decide", decideSpy);

    const el = React.createElement(FolioReviewBriefPanel, {
      context: "workspace" as const,
      workspaceId: "ws_1",
      params: { taskId: "tsk_1" },
      revision: 1,
      tab,
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac" },
      openScreen: vi.fn(),
    });

    let tree = renderTree(el, "crossRev");
    tree.pressables.find((p) => p.text.includes("旧语义 A"))?.onPress?.();
    tree = renderTree(el, "crossRev");

    // Upgrade to v2 externally -> mismatch banner blocks submit!
    currentData = makeWorkbench({ activeBrief: v2Brief });
    tree = renderTree(el, "crossRev");
    expect(tree.text.replace(/\s+/g, "")).toContain("简报已从v1更新至v2");
    tree.pressables.find((p) => p.label.includes("按此拍板"))?.onPress?.();
    expect(decideSpy).not.toHaveBeenCalled();

    // User explicitly confirms applying to v2 -> warning clears!
    tree.pressables.find((p) => p.label === "我已核对并应用到 v2")?.onPress?.();
    tree = renderTree(el, "crossRev");
    expect(tree.text.replace(/\s+/g, "")).not.toContain("简报已从v1更新至v2");
  });

  it("shows the historical revision title in the panel header when switching versions (#C5)", () => {
    const v1Historical = makeBrief({
      rev: 1,
      latestRev: 2,
      title: "历史版 v1 标题",
      revision: { ...makeBrief().revision, rev: 1, title: "历史版 v1 标题" },
    });
    const v2Latest = makeBrief({
      rev: 2,
      latestRev: 2,
      title: "最新版 v2 标题",
      revision: { ...makeBrief().revision, rev: 2, title: "最新版 v2 标题" },
      revisions: [
        { rev: 2, stageRunId: "run_1", approvalEffect: "continue_stage", changeSummary: "v2", outcome: null, outcomeBy: null, outcomeAt: null, actorType: "agent", actorName: "d", createdAt: "" },
        { rev: 1, stageRunId: "run_1", approvalEffect: "continue_stage", changeSummary: "v1", outcome: null, outcomeBy: null, outcomeAt: null, actorType: "agent", actorName: "d", createdAt: "" },
      ],
    });
    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "review-brief" && opts.queryKey[4] === 1) {
        return {
          isPending: false,
          isError: false,
          data: { site: { state: "online" }, result: { state: "ready", brief: v1Historical } },
          error: null,
          refetch: vi.fn(),
        };
      }
      return {
        isPending: false,
        isError: false,
        data: makeWorkbench({ activeBrief: v2Latest }),
        error: null,
        refetch: vi.fn(),
      };
    };

    const el = React.createElement(FolioReviewBriefPanel, {
      context: "workspace" as const,
      workspaceId: "ws_1",
      params: { taskId: "tsk_1" },
      revision: 1,
      tab: makeTab(),
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac" },
      openScreen: vi.fn(),
    });

    let tree = renderTree(el, "histTitle");
    expect(tree.text).toContain("最新版 v2 标题");
    tree.pressables.find((p) => p.text.replace(/\s+/g, "").includes("v1历史"))?.onPress?.();
    tree = renderTree(el, "histTitle");
    // Re-render once after useEffect propagates active revision title up to the panel header.
    tree = renderTree(el, "histTitle");
    expect(tree.text).toContain("历史版 v1 标题");
    expect(tree.text.replace(/\s+/g, "")).toContain("历史快照v1");
  });

  it("locks decided brief during delayed refetch, preserves decided state on dismiss, and clears receipt for new brief (#C5-5)", async () => {
    const tab = makeTab();
    let currentData = makeWorkbench();
    mockQueryResponder = (opts) => ({
      isPending: false,
      isError: false,
      data: opts.queryKey[1] === "task-workbench" ? currentData : undefined,
      error: null,
      refetch: vi.fn(),
    });
    rpcHandlers.set("folio.review_brief_decide", async () => ({
      site: { state: "online" },
      result: {
        state: "ok",
        brief: makeBrief({ status: "approved" }),
        taskStatus: "in_progress",
        workflowState: "running",
        commentId: "cmt_1",
        createdAnnotations: [],
        continuation: { status: "dispatched" },
      },
    }));

    const el = React.createElement(FolioReviewBriefPanel, {
      context: "workspace" as const,
      workspaceId: "ws_1",
      params: { taskId: "tsk_1" },
      revision: 1,
      tab,
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac" },
      openScreen: vi.fn(),
    });

    let tree = renderTree(el, "receiptFlow");
    tree.pressables.find((p) => p.label.includes("按此拍板"))?.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Refetch has NOT updated yet (cached activeBrief still pending_review!) -> MUST already be decided & locked!
    tree = renderTree(el, "receiptFlow");
    expect(tree.text).toContain("已按选项拍板并通知当前阶段继续执行");
    expect(tree.text).toContain("本次审阅已提交");
    expect(tree.pressables.some((p) => p.label.includes("按此拍板"))).toBe(false);

    // Next stage becomes active with no pending brief; dismiss receipt -> MUST stay decided with ORIGINAL stage name!
    currentData = makeWorkbench({
      activeBrief: null,
      task: { ...makeWorkbench().task, currentStageName: "独立审查" },
    });
    tree = renderTree(el, "receiptFlow");
    tree.pressables.find((p) => p.label === "关闭回执提示")?.onPress?.();
    tree = renderTree(el, "receiptFlow");
    expect(tree.text).toContain("本次审阅已提交");
    expect(tree.text).toContain("界面设计与确认");
    expect(tree.text).not.toContain("这份简报已在别处处理");

    // Brand new brief brf_2 arrives -> clears old state and opens cleanly!
    currentData = makeWorkbench({
      activeBrief: makeBrief({ id: "brf_2", rev: 1, latestRev: 1, title: "新简报二" }),
    });
    tree = renderTree(el, "receiptFlow");
    expect(tree.text).toContain("新简报二");
    expect(tree.text).not.toContain("本次审阅已提交");
  });

  it("returns to exact origin session chat_B in single pane with dual sessions (#C5-1)", () => {
    mockWorkspaceLayout.get.mockReturnValue({
      panes: [{ id: "p_main", kind: "main", tabIds: ["chat_A", "chat_B", "tab_review_1"], activeTabId: "tab_review_1" }],
      tabs: [
        { id: "chat_A", paneId: "p_main", panelId: "paseo/agent", params: { agentId: "agt_A" }, locations: ["workspace"], title: "A", modified: false },
        { id: "chat_B", paneId: "p_main", panelId: "paseo/agent", params: { agentId: "agt_B" }, locations: ["workspace"], title: "B", modified: false },
        { id: "tab_review_1", paneId: "p_main", panelId: "folio/review-brief", params: { taskId: "tsk_1", sourceAgentId: "agt_B" }, locations: ["workspace"], title: "Rev", modified: false },
      ],
      focusedPaneId: "p_main",
      focusedTabId: "tab_review_1",
      explorer: { visible: false },
    });

    const tree = renderTree(
      React.createElement(FolioReviewBriefPanel, {
        context: "workspace" as const,
        workspaceId: "ws_1",
        params: { taskId: "tsk_1", sourceAgentId: "agt_B" },
        revision: 1,
        tab: makeTab(),
        theme: DARK_THEME,
        layout: { compact: true, platform: "ios" },
        host: { id: "h1", label: "Mac" },
        openScreen: vi.fn(),
      }),
      "originBack",
    );
    tree.pressables.find((p) => p.label === "返回会话")?.onPress?.();
    expect(mockWorkspaceLayout.focus).toHaveBeenCalledWith("chat_B");
  });
});
