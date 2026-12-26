import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  findConversationTabId,
  getQuarantinedReviewDraft,
  getStoredReviewDraft,
  isAuthDeniedDetail,
  planReviewPanelPlacement,
  resetReviewDraftStores,
} from "../client/review-brief-panel-logic.js";
import { fetchFolioTaskDetail } from "../server/task-agents.js";
import type { FolioReviewBriefDetail } from "../shared/review-brief.js";

// Stateful React hook engine with mutable TanStack MutationObserver options.
type HookSlot =
  | { kind: "state"; value: unknown; setter: (next: unknown) => void }
  | { kind: "ref"; current: unknown }
  | { kind: "effect"; deps: unknown[] | undefined; cleanup?: () => void };

const hookStore = new Map<string, HookSlot[]>();
const mutationOptionsStore = new Map<string, {
  mutationFn: (vars: unknown) => Promise<unknown>;
  onSuccess?: (res: unknown, vars: unknown) => void;
  onError?: (err: unknown, vars: unknown) => void;
}>();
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
  mutationOptionsStore.clear();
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

let mockAgentState: { labels?: Record<string, string>; workspaceId?: string } = {};
let mockQueryResponder: (opts: { queryKey: unknown[]; enabled?: boolean }) => {
  isPending: boolean;
  isError: boolean;
  data: unknown;
  error: unknown;
  refetch: () => void;
} = () => ({ isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() });
const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>();
const mockWorkspaceLayout = {
  get: vi.fn<() => {
    panes: Array<{ id: string; kind: "main" | "explorer"; tabIds: string[]; activeTabId: string | null }>;
    tabs: Array<{
      id: string;
      paneId: string | null;
      panelId: string;
      params: Record<string, string | number | undefined>;
      locations: Array<"workspace" | "explorer">;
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
  useQuery: (opts: { queryKey: unknown[]; enabled?: boolean }) => mockQueryResponder(opts),
  useMutation: (opts: {
    mutationFn: (vars: unknown) => Promise<unknown>;
    onSuccess?: (res: unknown, vars: unknown) => void;
    onError?: (err: unknown, vars: unknown) => void;
  }) => {
    const key = `${currentInstancePath}#mut${currentHookIndex++}`;
    mutationOptionsStore.set(key, opts);
    return {
      isPending: false,
      mutate: (vars: unknown) => {
        const startOpts = mutationOptionsStore.get(key)!;
        void startOpts.mutationFn(vars).then(
          (res) => mutationOptionsStore.get(key)?.onSuccess?.(res, vars),
          (err) => mutationOptionsStore.get(key)?.onError?.(err, vars),
        );
      },
    };
  },
}));

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: vi.fn(async () => {}),
  useAgent: (_id: string, selector: (agent: { labels?: Record<string, string>; workspaceId?: string }) => unknown) =>
    selector(mockAgentState),
  useWorkspaceLayout: () => mockWorkspaceLayout,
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
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 2, fontScale: 1 }),
}));

import { FolioChatFooterItem } from "../client/chat-footer.js";
import { FolioReviewBriefPanel } from "../client/review-brief-panel.js";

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
}

function collectText(node: unknown): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (React.isValidElement(node)) return collectText((node.props as { children?: unknown }).children);
  return "";
}

function renderTree(element: React.ReactElement, rootPath = "root"): Rendered {
  const result: Rendered = { text: "", pressables: [], inputs: [] };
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
      currentInstancePath = prevPath;
      currentHookIndex = prevIdx;
      walk(rendered, nextPath);
      return;
    }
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
    id: "brf_priv",
    taskId: "tsk_1",
    taskStageId: "stg_design",
    stageName: "界面设计与确认",
    stagePosition: 2,
    kind: "decision",
    latestRev: 1,
    rev: 1,
    status: "pending_review",
    activeRunId: "run_1",
    approvalEffect: "continue_stage",
    title: "机密设计简报",
    bottomLine: "绝密方案结论",
    decisionCount: 0,
    openAnnotationCount: 0,
    totalAnnotationCount: 0,
    createdAt: "",
    updatedAt: "",
    revision: {
      briefId: "brf_priv",
      rev: 1,
      stageRunId: "run_1",
      approvalEffect: "continue_stage",
      title: "机密设计简报",
      bottomLine: "绝密方案结论",
      sections: [{ id: "sec_1", heading: "私密分节", body: "私密正文内容" }],
      decisions: [],
      attachmentIds: [],
      attachments: [],
      changeSummary: "",
      addressedAnnotationIds: [],
      outcome: null,
      outcomeBy: null,
      outcomeAt: null,
      outcomeNote: "",
      outcomeCommentId: null,
      actorType: "agent",
      actorName: "designer",
      createdAt: "",
      choices: [],
    },
    revisions: [
      { rev: 1, stageRunId: "run_1", approvalEffect: "continue_stage", changeSummary: "", outcome: null, outcomeBy: null, outcomeAt: null, actorType: "agent", actorName: "d", createdAt: "" },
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
      title: "私密任务标题",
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
      updatedAt: "",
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
    id: "tab_rev",
    state: undefined,
    setState: vi.fn(),
    setModified: vi.fn(),
    setTitle: vi.fn(),
  };
}

describe("#C12 regression suite", () => {
  beforeEach(() => {
    resetHookEngine();
    resetReviewDraftStores();
    rpcHandlers.clear();
    mockAgentState = { labels: { "folio.task_id": "tsk_1" }, workspaceId: "ws_1" };
    mockQueryResponder = () => ({ isPending: false, isError: false, data: makeWorkbench(), error: null, refetch: vi.fn() });
    mockWorkspaceLayout.get.mockReset();
    mockWorkspaceLayout.focus.mockReset();
    mockWorkspaceLayout.close.mockReset();
  });

  it("blocks terminal approve when unstaged composer text exists and never lies about keeping it (#C12-1)", async () => {
    const decideSpy = vi.fn(async () => ({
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
    rpcHandlers.set("folio.review_brief_decide", decideSpy);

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

    let tree = renderTree(el, "termGuard");
    tree.pressables.find((p) => p.label.includes("私密分节"))?.onPress?.();
    tree = renderTree(el, "termGuard");
    tree.inputs.find((inp) => inp.placeholder.includes("输入批注草稿"))?.onChangeText?.("未暂存的关键意见");
    tree = renderTree(el, "termGuard");

    // Clicking approve must BLOCK and show confirmation instead of dropping text silently!
    tree.pressables.find((p) => p.label.includes("按此拍板"))?.onPress?.();
    tree = renderTree(el, "termGuard");
    expect(decideSpy).not.toHaveBeenCalled();
    expect(tree.text).toContain("分节内还有未暂存的批注");

    // Cancel keeps text intact.
    tree.pressables.find((p) => p.label === "取消提交")?.onPress?.();
    tree = renderTree(el, "termGuard");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("输入批注草稿"))?.value).toBe("未暂存的关键意见");

    // Re-click approve and explicitly confirm discard -> succeeds and does NOT lie about keeping text!
    tree.pressables.find((p) => p.label.includes("按此拍板"))?.onPress?.();
    tree = renderTree(el, "termGuard");
    tree.pressables.find((p) => p.label === "舍弃未暂存批注并通过")?.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    tree = renderTree(el, "termGuard");
    expect(decideSpy).toHaveBeenCalledTimes(1);
    expect(tree.text).toContain("本次审阅已提交");
    expect(tree.text).not.toContain("未暂存批注仍保留在编辑框中");
    expect(getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321")).toBeNull();
  });

  it("preserves new edits typed while a non-terminal ask request is in flight (#C12-1)", async () => {
    let resolveAsk!: (v: unknown) => void;
    rpcHandlers.set(
      "folio.review_brief_decide",
      () => new Promise((resolve) => { resolveAsk = resolve; }),
    );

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

    let tree = renderTree(el, "midFlight");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("首次追问说明");
    tree = renderTree(el, "midFlight");
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();

    // User edits generalNote AFTER clicking ask while non-terminal request is still in flight!
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("首次追问说明 + 在途新补充");
    tree = renderTree(el, "midFlight");

    resolveAsk({
      site: { state: "online" },
      result: {
        state: "ok",
        brief: makeBrief({ status: "pending_review" }),
        taskStatus: "in_progress",
        workflowState: "waiting_human",
        commentId: "cmt_1",
        createdAnnotations: [],
        notification: { status: "dispatched" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    tree = renderTree(el, "midFlight");
    expect(tree.text).toContain("请求期间新增的本地修改未随本次发送，已保留");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("首次追问说明 + 在途新补充");
    expect(getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321")?.generalNote).toBe("首次追问说明 + 在途新补充");
  });

  it("opens review from compact visible sheet (paneId: null), restores origin subagent, and rejects inactive tab (#C12-2)", () => {
    const compactSheetState = {
      focusedPaneId: "p_main",
      focusedTabId: "sheet_sub",
      explorer: { visible: false },
      panes: [{ id: "p_main", kind: "main" as const, tabIds: ["chat_A"], activeTabId: "chat_A" }],
      tabs: [
        { id: "chat_A", paneId: "p_main", panelId: "paseo/agent", params: { agentId: "agt_A" }, locations: ["workspace" as const], title: "A", modified: false },
        { id: "sheet_sub", paneId: null, panelId: "paseo/agent", params: { agentId: "agt_sub" }, locations: ["workspace" as const], title: "Sub", modified: false },
      ],
    };
    expect(
      planReviewPanelPlacement(compactSheetState, { taskId: "tsk_1", sourceAgentId: "agt_sub", compact: true }),
    ).toEqual({ kind: "open_only", placement: { type: "beside" } });

    // Inactive buried tab in desktop main pane is rejected instead of silent background mutation.
    const buriedDesktopState = {
      focusedPaneId: "p_main",
      focusedTabId: "chat_A",
      explorer: { visible: false },
      panes: [{ id: "p_main", kind: "main" as const, tabIds: ["chat_A", "chat_B"], activeTabId: "chat_A" }],
      tabs: [
        { id: "chat_A", paneId: "p_main", panelId: "paseo/agent", params: { agentId: "agt_A" }, locations: ["workspace" as const], title: "A", modified: false },
        { id: "chat_B", paneId: "p_main", panelId: "paseo/agent", params: { agentId: "agt_B" }, locations: ["workspace" as const], title: "B", modified: false },
      ],
    };
    expect(
      planReviewPanelPlacement(buriedDesktopState, { taskId: "tsk_1", sourceAgentId: "agt_B", compact: false }),
    ).toEqual({ kind: "not_in_workspace" });

    // End-to-end compact sheet entry -> panel opens -> sheet closes -> back restores agt_sub!
    const openPanel = vi.fn((wsId: string, tId: string, opts?: { sourceAgentId?: string; compact?: boolean }) => {
      const plan = planReviewPanelPlacement(compactSheetState, {
        taskId: tId,
        sourceAgentId: opts?.sourceAgentId,
        compact: opts?.compact,
      });
      if (plan.kind === "not_in_workspace") return { ok: false as const, reason: "not_in_workspace" as const, message: "not visible" };
      expect(wsId).toBe("ws_1");
      return { ok: true as const };
    });

    const footerTree = renderTree(
      React.createElement(FolioChatFooterItem, {
        agentId: "agt_sub",
        theme: DARK_THEME,
        layout: { compact: true, platform: "ios" },
        host: { id: "h1", label: "Mac" },
        openScreen: vi.fn(),
        onOpenReviewPanel: openPanel,
      }),
      "sheetFooter",
    );
    footerTree.pressables.find((p) => p.label === "立即审阅待审简报")?.onPress?.();
    expect(openPanel).toHaveBeenCalledWith("ws_1", "tsk_1", { sourceAgentId: "agt_sub", compact: true });

    // Simulate host closing sheet_sub when review tab takes over.
    const afterOpenState = {
      focusedPaneId: "p_main",
      focusedTabId: "tab_rev",
      explorer: { visible: false },
      panes: [{ id: "p_main", kind: "main" as const, tabIds: ["chat_A", "tab_rev"], activeTabId: "tab_rev" }],
      tabs: [
        { id: "chat_A", paneId: "p_main", panelId: "paseo/agent", params: { agentId: "agt_A" }, locations: ["workspace" as const], title: "A", modified: false },
        { id: "tab_rev", paneId: "p_main", panelId: "folio/review-brief", params: { taskId: "tsk_1", sourceAgentId: "agt_sub" }, locations: ["workspace" as const], title: "Rev", modified: false },
      ],
    };
    expect(findConversationTabId(afterOpenState, "tab_rev", "agt_sub")).toBeNull();
    mockWorkspaceLayout.get.mockReturnValue(afterOpenState);

    const openAgent = vi.fn();
    const panelTree = renderTree(
      React.createElement(FolioReviewBriefPanel, {
        context: "workspace" as const,
        workspaceId: "ws_1",
        params: { taskId: "tsk_1", sourceAgentId: "agt_sub" },
        revision: 1,
        tab: makeTab(),
        theme: DARK_THEME,
        layout: { compact: true, platform: "ios" },
        host: { id: "h1", label: "Mac" },
        navigation: { openAgent, openWorkspace: vi.fn() },
        openScreen: vi.fn(),
      }),
      "sheetPanel",
    );
    panelTree.pressables.find((p) => p.label === "返回会话")?.onPress?.();
    expect(mockWorkspaceLayout.focus).not.toHaveBeenCalled();
    expect(openAgent).toHaveBeenCalledWith({ agentId: "agt_sub" });
  });

  it("hides protected brief content on 401/403 and quarantines draft until same site re-authenticates (#C12-3)", async () => {
    // Verify server classification distinguishes 401, 403, and 503.
    const r401 = await fetchFolioTaskDetail({
      healthUrl: "http://127.0.0.1:47321",
      token: "tok",
      taskId: "tsk_1",
      fetchImpl: async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
    });
    expect(r401.ok).toBe(false);
    if (!r401.ok) expect(r401.code).toBe("unauthorized");

    const r403 = await fetchFolioTaskDetail({
      healthUrl: "http://127.0.0.1:47321",
      token: "tok",
      taskId: "tsk_1",
      fetchImpl: async () => new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }),
    });
    expect(r403.ok).toBe(false);
    if (!r403.ok) expect(r403.code).toBe("forbidden");

    const r503 = await fetchFolioTaskDetail({
      healthUrl: "http://127.0.0.1:47321",
      token: "tok",
      taskId: "tsk_1",
      fetchImpl: async () => new Response(JSON.stringify({ error: "down" }), { status: 503 }),
    });
    expect(r503.ok).toBe(false);
    if (!r503.ok) expect(r503.code).toBe("transient");

    expect(isAuthDeniedDetail({ folioState: "degraded", folioErrorCode: "unauthorized" })).toBe(true);
    expect(isAuthDeniedDetail({ folioState: "degraded", folioErrorCode: "transient" })).toBe(false);

    let currentData = makeWorkbench();
    mockQueryResponder = () => ({ isPending: false, isError: false, data: currentData, error: null, refetch: vi.fn() });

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

    let tree = renderTree(el, "authPanel");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("私密批注草稿");
    tree = renderTree(el, "authPanel");
    expect(tree.text).toContain("机密设计简报");

    // Revoke access (401): protected title, bottom line, body, and annotations MUST disappear immediately!
    currentData = makeWorkbench({
      folioState: "degraded",
      folioErrorCode: "unauthorized",
      folioMessage: "令牌无效或已吊销。",
      activeBrief: null,
    });
    tree = renderTree(el, "authPanel");
    expect(tree.text).toContain("需要重新验证 Folio 访问权限");
    expect(tree.text).not.toContain("机密设计简报");
    expect(tree.text).not.toContain("绝密方案结论");
    expect(tree.text).not.toContain("私密正文内容");
    expect(getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321")).toBeNull();
    expect(getQuarantinedReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321")?.snapshot.generalNote).toBe("私密批注草稿");
    expect(tab.setModified).toHaveBeenLastCalledWith(false);

    // Re-auth on SAME site with SAME briefId restores the quarantined draft automatically.
    currentData = makeWorkbench();
    tree = renderTree(el, "authPanel");
    expect(tree.text).toContain("机密设计简报");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("私密批注草稿");
    expect(getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321")?.generalNote).toBe("私密批注草稿");
    expect(tab.setModified).toHaveBeenLastCalledWith(true);
  });
});
