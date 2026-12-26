import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getEffectiveSiteKey,
  getQuarantinedReviewDraft,
  getStoredReviewDraft,
  resetReviewDraftStores,
} from "../client/review-brief-panel-logic.js";
import type { FolioReviewBriefDetail } from "../shared/review-brief.js";

// Stateful React hook engine replicating TanStack Query's mutable MutationObserver options
// and real mount/unmount effect lifecycles (including cross-pane remounts).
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

function unmountPrefix(prefix: string) {
  for (const [path, slots] of hookStore.entries()) {
    if (path === prefix || path.startsWith(`${prefix}/`)) {
      for (const slot of slots) {
        if (slot.kind === "effect" && slot.cleanup) slot.cleanup();
      }
      hookStore.delete(path);
      for (const key of mutationOptionsStore.keys()) {
        if (key === path || key.startsWith(`${path}/`)) mutationOptionsStore.delete(key);
      }
    }
  }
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

let mockQueryResponder: (opts: { queryKey: unknown[]; enabled?: boolean }) => {
  isPending: boolean;
  isError: boolean;
  data: unknown;
  error: unknown;
  refetch: () => unknown;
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
  useWindowDimensions: () => ({ width: 1440, height: 900, scale: 2, fontScale: 1 }),
}));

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
  pressables: Array<{ label: string; text: string; role?: string; disabled?: boolean; onPress?: () => void }>;
  inputs: Array<{ placeholder: string; value: string; editable?: boolean; onChangeText?: (v: string) => void }>;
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
        role: props.accessibilityRole ? String(props.accessibilityRole) : undefined,
        disabled: Boolean(props.disabled),
        onPress: typeof props.onPress === "function" ? (props.onPress as () => void) : undefined,
      });
    }
    if (node.type === "TextInput") {
      result.inputs.push({
        placeholder: String(props.placeholder ?? ""),
        value: String(props.value ?? ""),
        editable: props.editable === undefined ? true : Boolean(props.editable),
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
    id: "brf_c15",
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
    title: "站点A机密简报",
    bottomLine: "站点A独有底线结论",
    decisionCount: 1,
    openAnnotationCount: 1,
    totalAnnotationCount: 1,
    createdAt: "",
    updatedAt: "",
    revision: {
      briefId: "brf_c15",
      rev: 2,
      stageRunId: "run_1",
      approvalEffect: "continue_stage",
      title: "站点A机密简报",
      bottomLine: "站点A独有底线结论",
      sections: [{ id: "sec_1", heading: "核心方案", body: "站点A核心正文" }],
      decisions: [
        {
          id: "dec_1",
          prompt: "选择布局",
          context: "",
          options: [
            { id: "opt_a", label: "侧栏", description: "", pros: [], cons: [], recommended: true },
            { id: "opt_b", label: "弹窗", description: "", pros: [], cons: [], recommended: false },
          ],
        },
      ],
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
      { rev: 2, stageRunId: "run_1", approvalEffect: "continue_stage", changeSummary: "", outcome: null, outcomeBy: null, outcomeAt: null, actorType: "agent", actorName: "d", createdAt: "" },
      { rev: 1, stageRunId: "run_1", approvalEffect: "continue_stage", changeSummary: "初版", outcome: null, outcomeBy: null, outcomeAt: null, actorType: "agent", actorName: "d", createdAt: "" },
    ],
    annotations: [
      {
        id: "ann_1",
        briefId: "brf_c15",
        taskId: "tsk_1",
        shortId: "a1",
        rev: 2,
        anchorType: "section",
        sectionId: "sec_1",
        sectionHeading: "核心方案",
        quote: "",
        body: "站点A已有批注",
        status: "open",
        submittedMode: "reject",
        submittedCommentId: null,
        addressedInRev: null,
        addressedAt: null,
        addressedBy: null,
        actorType: "human",
        actorName: "Achan",
        createdAt: "",
        updatedAt: "",
      },
    ],
    ...overrides,
  };
}

function makeWorkbench(overrides?: Record<string, unknown>) {
  return {
    taskId: "tsk_1",
    folioState: "ready",
    folioMessage: "",
    folioUrl: "https://folio.internal.example",
    folioApiUrl: "http://127.0.0.1:47321",
    hostLabel: "Mac",
    task: {
      id: "tsk_1",
      title: "站点A任务",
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

function makeTab(id = "tab_rev") {
  return {
    id,
    state: undefined,
    setState: vi.fn(),
    setModified: vi.fn(),
    setTitle: vi.fn(),
  };
}

function makePanelElement(tab: ReturnType<typeof makeTab>) {
  return React.createElement(FolioReviewBriefPanel, {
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
}

describe("#C15 regression suite", () => {
  beforeEach(() => {
    resetHookEngine();
    resetReviewDraftStores();
    rpcHandlers.clear();
    mockWorkspaceLayout.get.mockReset();
    mockWorkspaceLayout.get.mockReturnValue({
      panes: [],
      tabs: [],
      focusedPaneId: null,
      focusedTabId: null,
      explorer: { visible: false },
    });
    mockWorkspaceLayout.focus.mockReset();
    mockWorkspaceLayout.close.mockReset();
    mockQueryResponder = () => ({ isPending: false, isError: false, data: makeWorkbench(), error: null, refetch: vi.fn() });
  });

  it("freezes all editing during in-flight confirmed terminal approve and unfreezes on error (#C15-1)", async () => {
    let resolveApprove!: (v: unknown) => void;
    let callCount = 0;
    rpcHandlers.set("folio.review_brief_decide", () => {
      callCount += 1;
      return new Promise((resolve) => {
        resolveApprove = resolve;
      });
    });

    const tab = makeTab();
    const el = makePanelElement(tab);

    let tree = renderTree(el, "freeze");
    // Select required decision option so approve proceeds after unstaged confirm.
    tree.pressables.find((p) => p.role === "radio" && p.text.includes("侧栏"))?.onPress?.();
    tree.pressables.find((p) => p.label.includes("核心方案"))?.onPress?.();
    tree = renderTree(el, "freeze");
    tree.inputs.find((inp) => inp.placeholder.includes("输入批注草稿"))?.onChangeText?.("草稿A");
    tree = renderTree(el, "freeze");

    // First click approve -> shows confirm guard
    tree.pressables.find((p) => p.label.includes("按此拍板"))?.onPress?.();
    tree = renderTree(el, "freeze");
    expect(tree.text).toContain("分节内还有未暂存的批注");

    // Confirm discard & approve -> MUST freeze all inputs, radios, and draft buttons while pending!
    tree.pressables.find((p) => p.label === "舍弃未暂存批注并通过")?.onPress?.();
    tree = renderTree(el, "freeze");
    expect(tree.text).toContain("正在提交处理，暂不可编辑…");
    for (const inp of tree.inputs) {
      expect(inp.editable).toBe(false);
    }
    expect(tree.pressables.find((p) => p.role === "radio" && p.text.includes("弹窗"))?.disabled).toBe(true);
    expect(tree.pressables.find((p) => p.label.includes("核心方案"))?.disabled).toBe(true);

    // Attempted mid-flight edits MUST be ignored so nothing phantom appears or gets wiped!
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("在途非法修改B");
    tree = renderTree(el, "freeze");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("");

    // First test transient failure -> unfreezes editing cleanly with prior selection intact!
    resolveApprove({ site: { state: "online" }, result: { state: "error", message: "网络抖动" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    tree = renderTree(el, "freeze");
    expect(tree.text).toContain("网络抖动");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.editable).toBe(true);

    // Now re-submit cleanly and resolve ok -> clears with NO leftover phantom draft!
    tree.pressables.find((p) => p.label.includes("按此拍板"))?.onPress?.();
    tree = renderTree(el, "freeze");
    expect(callCount).toBe(2);
    resolveApprove({
      site: { state: "online" },
      result: {
        state: "ok",
        brief: makeBrief({ status: "approved" }),
        taskStatus: "in_progress",
        workflowState: "running",
        commentId: "cmt_ok",
        createdAnnotations: [],
        continuation: { status: "dispatched" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    tree = renderTree(el, "freeze");
    expect(tree.text).toContain("本次审阅已提交");
    expect(tree.text).not.toContain("在途非法修改B");
    expect(getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321")).toBeNull();
  });

  it("immediately hides site A brief and draft when switching to offline site B (including same folioUrl with new folioApiUrl) (#C15-2)", () => {
    expect(getEffectiveSiteKey({ folioUrl: "https://folio.internal.example", folioApiUrl: "http://127.0.0.1:47321/" })).toBe(
      "http://127.0.0.1:47321",
    );
    expect(getEffectiveSiteKey({ folioUrl: "https://folio.internal.example/" })).toBe(
      "https://folio.internal.example",
    );

    let currentData = makeWorkbench();
    mockQueryResponder = () => ({ isPending: false, isError: false, data: currentData, error: null, refetch: vi.fn() });

    const tab = makeTab();
    const el = makePanelElement(tab);

    let tree = renderTree(el, "siteSwitch");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("站点A私密草稿");
    tree = renderTree(el, "siteSwitch");
    expect(tree.text).toContain("站点A机密简报");
    expect(tree.text).toContain("站点A独有底线结论");

    // Same-site transient disconnect MUST still retain site A brief + draft.
    currentData = makeWorkbench({
      folioState: "degraded",
      folioErrorCode: "transient",
      folioMessage: "短暂离线",
      activeBrief: null,
    });
    tree = renderTree(el, "siteSwitch");
    expect(tree.text).toContain("暂时无法连接 Folio（草稿已保留）");
    expect(tree.text).toContain("站点A机密简报");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("站点A私密草稿");

    // Switch ONLY folioApiUrl/healthUrl (folioUrl unchanged!) to offline site B -> MUST hide ALL site A content immediately!
    currentData = makeWorkbench({
      folioState: "degraded",
      folioErrorCode: "transient",
      folioMessage: "无法连接站点B",
      folioUrl: "https://folio.internal.example",
      folioApiUrl: "http://127.0.0.1:49999",
      task: null,
      activeBrief: null,
    });
    tree = renderTree(el, "siteSwitch");
    expect(tree.text).not.toContain("站点A机密简报");
    expect(tree.text).not.toContain("站点A独有底线结论");
    expect(tree.text).not.toContain("站点A核心正文");
    expect(tree.text).not.toContain("站点A私密草稿");
    expect(tree.text).not.toContain("站点A任务");
    expect(tree.text).toContain("无法读取最新简报");
    expect(getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:49999")).toBeNull();
  });

  it("quarantines and hides content on 401/403 from historicalQuery, decideMutation, and annotationStatus, restoring directly into TextInput on same-site re-auth (#C15-3/#C15-4)", async () => {
    const siteA = "http://127.0.0.1:47321";
    const siteB = "http://127.0.0.1:49999";

    // (a) decideMutation returning 401 while cached workbench query is still ready!
    let currentData = makeWorkbench();
    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "review-brief") {
        return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
      }
      return { isPending: false, isError: false, data: currentData, error: null, refetch: vi.fn() };
    };
    rpcHandlers.set("folio.review_brief_decide", async () => ({
      site: { state: "online" },
      result: { state: "unauthorized", message: "提交时令牌失效" },
    }));

    const tab = makeTab();
    const el = makePanelElement(tab);
    let tree = renderTree(el, "rpcAuth1");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("需要隔离恢复的草稿");
    tree = renderTree(el, "rpcAuth1");
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    tree = renderTree(el, "rpcAuth1");
    expect(tree.text).toContain("需要重新验证 Folio 访问权限");
    expect(tree.text).toContain("提交时令牌失效");
    expect(tree.text).not.toContain("站点A机密简报");
    expect(getStoredReviewDraft("ws_1", "tsk_1", siteA)).toBeNull();
    expect(getQuarantinedReviewDraft("ws_1", "tsk_1", siteA)?.snapshot.generalNote).toBe("需要隔离恢复的草稿");

    // Re-auth on SAME site with fresh ready object -> MUST render restored draft INSIDE TextInput.value immediately!
    currentData = makeWorkbench();
    tree = renderTree(el, "rpcAuth1");
    expect(tree.text).toContain("站点A机密简报");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("需要隔离恢复的草稿");
    expect(getStoredReviewDraft("ws_1", "tsk_1", siteA)?.generalNote).toBe("需要隔离恢复的草稿");
    expect(getStoredReviewDraft("ws_1", "tsk_1", siteB)).toBeNull();

    // Commit section expansion effect so annotation toggle button renders.
    tree = renderTree(el, "rpcAuth1");

    // (b) annotationStatus returning 403 triggers auth-denied hiding + quarantine!
    const annSpy = vi.fn(async () => ({
      site: { state: "online" },
      result: { state: "forbidden", message: "批注接口无权限" },
    }));
    rpcHandlers.set("folio.review_brief_annotation_status", annSpy);
    const toggleBtn = tree.pressables.find((p) => p.text === "标为已解决");
    expect(toggleBtn).toBeDefined();
    expect(toggleBtn?.disabled).toBe(false);
    toggleBtn?.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(annSpy).toHaveBeenCalledTimes(1);

    tree = renderTree(el, "rpcAuth1");
    expect(tree.text).toContain("需要重新验证 Folio 访问权限");
    expect(tree.text).toContain("批注接口无权限");
    expect(tree.text).not.toContain("站点A核心正文");

    // Re-auth on DIFFERENT site B -> MUST NOT leak site A's quarantined draft!
    currentData = makeWorkbench({ folioApiUrl: siteB, activeBrief: makeBrief({ title: "站点B简报" }) });
    tree = renderTree(el, "rpcAuth1");
    expect(tree.text).toContain("站点B简报");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("");

    // (c) historicalQuery returning 401 triggers auth-denied hiding!
    resetHookEngine();
    resetReviewDraftStores();
    currentData = makeWorkbench();
    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "review-brief") {
        return {
          isPending: false,
          isError: false,
          data: { site: { state: "online" }, result: { state: "unauthorized", message: "历史接口令牌已吊销" } },
          error: null,
          refetch: vi.fn(),
        };
      }
      return { isPending: false, isError: false, data: currentData, error: null, refetch: vi.fn() };
    };
    const histEl = makePanelElement(makeTab());
    renderTree(histEl, "rpcAuthHist");
    tree = renderTree(histEl, "rpcAuthHist");
    expect(tree.text).toContain("需要重新验证 Folio 访问权限");
    expect(tree.text).toContain("历史接口令牌已吊销");
    expect(tree.text).not.toContain("站点A机密简报");
  });

  it("preserves draft across cross-pane move() while ignoring stale mount callbacks, and clears drafts on true tab close (#C15-5)", async () => {
    const siteA = "http://127.0.0.1:47321";
    const tab = makeTab("tab_move");
    const layoutWithTab = {
      panes: [{ id: "p_main", kind: "main" as const, tabIds: ["tab_move"], activeTabId: "tab_move" }],
      tabs: [
        {
          id: "tab_move",
          paneId: "p_main",
          panelId: "folio/review-brief",
          params: { taskId: "tsk_1" },
          locations: ["workspace" as const],
          title: "Rev",
          modified: false,
        },
      ],
      focusedPaneId: "p_main",
      focusedTabId: "tab_move",
      explorer: { visible: false },
    };
    mockWorkspaceLayout.get.mockReturnValue(layoutWithTab);

    let resolveOldAsk!: (v: unknown) => void;
    rpcHandlers.set(
      "folio.review_brief_decide",
      () => new Promise((resolve) => { resolveOldAsk = resolve; }),
    );

    const el = makePanelElement(tab);
    let tree = renderTree(el, "pane1");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("跨栏保留草稿");
    tree = renderTree(el, "pane1");
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();

    // Cross-pane move(): unmount pane1 while tab_move is STILL in layout.tabs -> draft preserved!
    unmountPrefix("pane1");
    expect(getStoredReviewDraft("ws_1", "tsk_1", siteA)?.generalNote).toBe("跨栏保留草稿");

    // Mount pane2 (new mountId owner!)
    tree = renderTree(el, "pane2");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("跨栏保留草稿");

    // Stale ask response from unmounted pane1 resolves with unauthorized -> MUST be ignored by pane2!
    resolveOldAsk({ site: { state: "online" }, result: { state: "unauthorized", message: "旧实例过期401" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    tree = renderTree(el, "pane2");
    expect(tree.text).toContain("站点A机密简报");
    expect(tree.text).not.toContain("旧实例过期401");

    // True tab close: remove tab_move from layout.tabs BEFORE unmounting -> clears active & quarantined drafts!
    mockWorkspaceLayout.get.mockReturnValue({
      panes: [{ id: "p_main", kind: "main" as const, tabIds: [], activeTabId: null }],
      tabs: [],
      focusedPaneId: "p_main",
      focusedTabId: null,
      explorer: { visible: false },
    });
    unmountPrefix("pane2");
    expect(getStoredReviewDraft("ws_1", "tsk_1", siteA)).toBeNull();
    expect(getQuarantinedReviewDraft("ws_1", "tsk_1", siteA)).toBeNull();
    expect(tab.setModified).toHaveBeenLastCalledWith(false);

    // Reopening starts completely clean.
    const reopened = renderTree(el, "pane3");
    expect(reopened.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("");
  });
});
