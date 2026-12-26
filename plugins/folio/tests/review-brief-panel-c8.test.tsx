import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  detachOrphanedAnnotations,
  partitionDraftAnnotationsBySections,
} from "../client/review-brief-logic.js";
import {
  findConversationTabId,
  getStoredReviewDraft,
  planReviewPanelPlacement,
  resetReviewDraftStores,
  shouldShowPanelReceipt,
} from "../client/review-brief-panel-logic.js";
import type { FolioReviewBriefDetail } from "../shared/review-brief.js";

// Stateful React hook engine simulating real mount/unmount AND mutable TanStack MutationObserver options
// so delayed-response races fire callbacks from the LATEST render's options (just like TanStack Query!).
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
    // Always overwrite stored options so delayed promises invoke the LATEST render's onSuccess/onError,
    // faithfully replicating TanStack Query's MutationObserver behavior!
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

import { FolioReviewBriefCard } from "../client/review-brief-card.js";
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
  compactText: string;
  pressables: Array<{ label: string; text: string; disabled?: boolean; onPress?: () => void }>;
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
  const result: Rendered = { text: "", compactText: "", pressables: [], inputs: [] };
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
        disabled: Boolean(props.disabled),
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
  result.compactText = result.text.replace(/\s+/g, "");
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
    latestRev: 1,
    rev: 1,
    status: "pending_review",
    activeRunId: "run_1",
    approvalEffect: "continue_stage",
    title: "简报 v1",
    bottomLine: "结论",
    decisionCount: 0,
    openAnnotationCount: 0,
    totalAnnotationCount: 0,
    createdAt: "",
    updatedAt: "",
    revision: {
      briefId: "brf_1",
      rev: 1,
      stageRunId: "run_1",
      approvalEffect: "continue_stage",
      title: "简报 v1",
      bottomLine: "结论",
      sections: [
        { id: "sec_1", heading: "第一节", body: "内容一" },
        { id: "sec_del", heading: "将被删除的节", body: "待删内容" },
      ],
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
    annotations: [
      {
        id: "ann_1",
        briefId: "brf_1",
        taskId: "tsk_1",
        shortId: "a1",
        rev: 1,
        anchorType: "section",
        sectionId: "sec_1",
        sectionHeading: "第一节",
        quote: "",
        body: "已有批注",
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

function makeWorkbench(activeBrief: FolioReviewBriefDetail | null) {
  return {
    taskId: "tsk_1",
    folioState: "ready",
    folioMessage: "",
    folioUrl: "http://127.0.0.1:47321",
    hostLabel: "Mac",
    task: {
      id: "tsk_1",
      title: "测试任务",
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
    activeBrief,
    acceptanceAction: null,
    capabilities: { reviewBriefs: 1, adminAccept: true },
  };
}

function makeStatefulTab() {
  const tab = {
    id: "tab_rev",
    state: undefined as unknown,
    setState: vi.fn((next: unknown) => {
      tab.state = next;
    }),
    setModified: vi.fn(),
    setTitle: vi.fn(),
  };
  return tab;
}

describe("#C8 and #C9 regression suite", () => {
  beforeEach(() => {
    resetHookEngine();
    resetReviewDraftStores();
    rpcHandlers.clear();
    mockWorkspaceLayout.get.mockReset();
    mockWorkspaceLayout.focus.mockReset();
    mockWorkspaceLayout.close.mockReset();
    mockQueryResponder = () => ({ isPending: false, isError: false, data: makeWorkbench(makeBrief()), error: null, refetch: vi.fn() });
  });

  it("ignores delayed response from v1 once v2 is active so v2 drafts and buttons stay untouched (#C8-1)", async () => {
    const v1 = makeBrief({ rev: 1, latestRev: 1, title: "简报 v1" });
    const v2 = makeBrief({
      rev: 2,
      latestRev: 2,
      title: "简报 v2",
      revision: { ...makeBrief().revision, rev: 2, title: "简报 v2" },
    });
    let currentData = makeWorkbench(v1);
    mockQueryResponder = (opts) => ({
      isPending: false,
      isError: false,
      data: opts.queryKey[1] === "task-workbench" ? currentData : undefined,
      error: null,
      refetch: vi.fn(),
    });

    let resolveV1!: (value: unknown) => void;
    rpcHandlers.set(
      "folio.review_brief_decide",
      () => new Promise((resolve) => { resolveV1 = resolve; }),
    );

    const tab = makeStatefulTab();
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

    let tree = renderTree(el, "race");
    // Submit approve on v1 (response stays pending!)
    tree.pressables.find((p) => p.label.includes("按此拍板"))?.onPress?.();

    // Before v1 resolves, polling refreshes workbench to v2 and user writes a v2 note!
    currentData = makeWorkbench(v2);
    tree = renderTree(el, "race");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("v2 新草稿");
    tree = renderTree(el, "race");

    // NOW resolve the stale v1 response -> MUST NOT clear v2 note or lock v2 as decided!
    resolveV1({
      site: { state: "online" },
      result: {
        state: "ok",
        brief: { ...v1, status: "approved" },
        taskStatus: "in_progress",
        workflowState: "running",
        commentId: "cmt_old",
        createdAnnotations: [],
        continuation: { status: "dispatched" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    tree = renderTree(el, "race");
    expect(tree.text).toContain("简报 v2");
    expect(tree.text).not.toContain("本次审阅已提交");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("v2 新草稿");
    expect(tree.pressables.some((p) => p.label.includes("按此拍板"))).toBe(true);
  });

  it("restores all drafts and modified flag across cross-pane remount via tab.state (#C8-2)", () => {
    const tab = makeStatefulTab();
    const makePanel = () =>
      React.createElement(FolioReviewBriefPanel, {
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

    // Mount in pane 1 (narrow mode): write general note + staged annotation + unstaged composer text
    let tree = renderTree(makePanel(), "pane1");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("总备注草稿");
    tree.pressables.find((p) => p.label.includes("第一节"))?.onPress?.();
    tree = renderTree(makePanel(), "pane1");
    tree.inputs.find((inp) => inp.placeholder.includes("输入批注草稿"))?.onChangeText?.("未暂存草稿");
    tree = renderTree(makePanel(), "pane1");
    expect(tab.setModified).toHaveBeenLastCalledWith(true);
    // Draft stays in pure in-memory store (NOT persisted into host tab.state / workspace-layout-state!).
    expect(tab.setState).not.toHaveBeenCalled();
    expect(getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321")?.generalNote).toBe("总备注草稿");
    expect(getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321")?.composerBody).toBe("未暂存草稿");

    // Simulate Paseo cross-pane move(): unmount pane 1 host, mount fresh pane 2 host!
    unmountPrefix("pane1");
    expect(tab.setModified).toHaveBeenLastCalledWith(true);

    const movedTree = renderTree(makePanel(), "pane2");
    expect(movedTree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("总备注草稿");
    expect(movedTree.inputs.find((inp) => inp.placeholder.includes("输入批注草稿"))?.value).toBe("未暂存草稿");
    expect(tab.setModified).toHaveBeenLastCalledWith(true);
  });

  it("keeps unstaged section composer text intact when submitting ask with general note (#C8-3)", async () => {
    const tab = makeStatefulTab();
    rpcHandlers.set("folio.review_brief_decide", async () => ({
      site: { state: "online" },
      result: {
        state: "ok",
        brief: makeBrief(),
        taskStatus: "in_progress",
        workflowState: "waiting_human",
        commentId: "cmt_ask",
        createdAnnotations: [],
        notification: { status: "dispatched" },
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

    let tree = renderTree(el, "askKeep");
    tree.pressables.find((p) => p.label.includes("第一节"))?.onPress?.();
    tree = renderTree(el, "askKeep");
    tree.inputs.find((inp) => inp.placeholder.includes("输入批注草稿"))?.onChangeText?.("未暂存保留测试");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("追问正文");
    tree = renderTree(el, "askKeep");
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    tree = renderTree(el, "askKeep");
    expect(tree.text).toContain("未暂存批注仍保留在编辑框中");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("输入批注草稿"))?.value).toBe("未暂存保留测试");
    expect(tab.setModified).toHaveBeenLastCalledWith(true);
  });

  it("handles orphaned deleted-section draft annotations on cross-revision upgrade (#C8-3)", () => {
    const v1 = makeBrief({ rev: 1, latestRev: 1 });
    const v2 = makeBrief({
      rev: 2,
      latestRev: 2,
      revision: {
        ...makeBrief().revision,
        rev: 2,
        sections: [{ id: "sec_1", heading: "第一节", body: "内容一" }],
      },
      revisions: [
        { rev: 2, stageRunId: "run_1", approvalEffect: "continue_stage", changeSummary: "删节", outcome: null, outcomeBy: null, outcomeAt: null, actorType: "agent", actorName: "d", createdAt: "" },
        { rev: 1, stageRunId: "run_1", approvalEffect: "continue_stage", changeSummary: "", outcome: null, outcomeBy: null, outcomeAt: null, actorType: "agent", actorName: "d", createdAt: "" },
      ],
    });
    const part = partitionDraftAnnotationsBySections(
      [
        { id: "d1", anchorType: "section", sectionId: "sec_1", sectionHeading: "第一节", quote: "", body: "保留" },
        { id: "d2", anchorType: "section", sectionId: "sec_del", sectionHeading: "将被删除的节", quote: "", body: "孤儿草稿" },
      ],
      v2.revision.sections,
    );
    expect(part.valid).toHaveLength(1);
    expect(part.orphaned).toHaveLength(1);
    const detached = detachOrphanedAnnotations(part.orphaned, v2.revision.sections);
    expect(detached[0]?.sectionId).toBeNull();
    expect(detached[0]?.sectionHeading).toContain("原分节已删除");

    // End-to-end card rendering: stage on sec_del, upgrade to v2, convert orphaned draft to visible general draft!
    let currentData = makeWorkbench(v1);
    mockQueryResponder = (opts) => ({
      isPending: false,
      isError: false,
      data: opts.queryKey[1] === "task-workbench" ? currentData : undefined,
      error: null,
      refetch: vi.fn(),
    });
    const el = React.createElement(FolioReviewBriefPanel, {
      context: "workspace" as const,
      workspaceId: "ws_1",
      params: { taskId: "tsk_1" },
      revision: 1,
      tab: makeStatefulTab(),
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac" },
      openScreen: vi.fn(),
    });

    let tree = renderTree(el, "orphanUi");
    tree.pressables.find((p) => p.label.includes("将被删除的节"))?.onPress?.();
    tree = renderTree(el, "orphanUi");
    tree.inputs.find((inp) => inp.placeholder.includes("输入批注草稿"))?.onChangeText?.("这条节马上会被删");
    tree = renderTree(el, "orphanUi");
    tree.pressables.find((p) => p.text === "暂存草稿")?.onPress?.();

    currentData = makeWorkbench(v2);
    tree = renderTree(el, "orphanUi");
    expect(tree.compactText).toContain("关联的分节在v2中已删除");
    tree.pressables.find((p) => p.label === "转为通用批注并应用到 v2")?.onPress?.();
    tree = renderTree(el, "orphanUi");
    expect(tree.text).toContain("其他草稿");
    expect(tree.text).toContain("这条节马上会被删");
  });

  it("hides annotation PATCH toggles while offline/blocked or viewing historical revisions (#C8)", () => {
    const offlineCard = renderTree(
      React.createElement(FolioReviewBriefCard, {
        taskId: "tsk_1",
        brief: makeBrief(),
        siteUrl: "http://127.0.0.1:47321",
        theme: DARK_THEME,
        compact: false,
        surface: "panel",
        submitBlockedReason: "离线中",
      }),
      "offlinePatch",
    );
    expect(offlineCard.text).not.toContain("标为已解决");

    const histCard = renderTree(
      React.createElement(FolioReviewBriefCard, {
        taskId: "tsk_1",
        brief: makeBrief({ rev: 1, latestRev: 2 }),
        siteUrl: "http://127.0.0.1:47321",
        theme: DARK_THEME,
        compact: false,
        surface: "panel",
      }),
      "histPatch",
    );
    expect(histCard.text).not.toContain("标为已解决");
  });

  it("hides latest ask receipt when viewing an older historical revision (#C8)", () => {
    const askRec = {
      briefId: "brf_1",
      rev: 2,
      action: "ask" as const,
      stageName: "界面设计与确认",
      briefTitle: "简报 v2",
      receipt: { tone: "success" as const, message: "已发送追问", secondary: "" },
    };
    expect(
      shouldShowPanelReceipt({
        receiptRecord: askRec,
        bodyKind: "active_brief",
        activeBrief: { id: "brf_1", latestRev: 2 },
        viewedRev: 1,
      }),
    ).toBe(false);
    expect(
      shouldShowPanelReceipt({
        receiptRecord: askRec,
        bodyKind: "active_brief",
        activeBrief: { id: "brf_1", latestRev: 2 },
        viewedRev: 2,
      }),
    ).toBe(true);
  });

  it("rejects hidden Explorer, avoids Explorer split, and restores closed subagent via openAgent (#C8/#C9)", () => {
    const hiddenExp = planReviewPanelPlacement(
      {
        explorer: { visible: false },
        panes: [
          { id: "p_main", kind: "main", tabIds: ["tab_a"], activeTabId: "tab_a" },
          { id: "p_exp", kind: "explorer", tabIds: ["tab_e"], activeTabId: "tab_e" },
        ],
        tabs: [
          { id: "tab_a", paneId: "p_main", panelId: "paseo/agent", params: { agentId: "agt_a" }, locations: ["workspace"], title: "A", modified: false },
          { id: "tab_e", paneId: "p_exp", panelId: "paseo/agent", params: { agentId: "agt_e" }, locations: ["workspace"], title: "E", modified: false },
        ],
      },
      { taskId: "tsk_1", sourceAgentId: "agt_e", compact: false },
    );
    expect(hiddenExp).toEqual({ kind: "not_in_workspace" });

    const visibleExp = planReviewPanelPlacement(
      {
        explorer: { visible: true },
        panes: [
          { id: "p_main", kind: "main", tabIds: ["tab_a"], activeTabId: "tab_a" },
          { id: "p_exp", kind: "explorer", tabIds: ["tab_e"], activeTabId: "tab_e" },
        ],
        tabs: [
          { id: "tab_a", paneId: "p_main", panelId: "paseo/agent", params: { agentId: "agt_a" }, locations: ["workspace"], title: "A", modified: false },
          { id: "tab_e", paneId: "p_exp", panelId: "paseo/agent", params: { agentId: "agt_e" }, locations: ["workspace"], title: "E", modified: false },
        ],
      },
      { taskId: "tsk_1", sourceAgentId: "agt_e", compact: false },
    );
    expect(visibleExp).toEqual({ kind: "open_only", placement: { type: "pane", paneId: "p_main" } });

    // Closed subagent sheet: findConversationTabId MUST return null (never chat_A), and panel restores agt_sub via navigation.openAgent!
    const layoutState = {
      focusedPaneId: "p_main",
      focusedTabId: "tab_rev",
      explorer: { visible: false },
      panes: [{ id: "p_main", kind: "main" as const, tabIds: ["chat_A", "tab_rev"], activeTabId: "tab_rev" }],
      tabs: [
        { id: "chat_A", paneId: "p_main", panelId: "paseo/agent", params: { agentId: "agt_A" }, locations: ["workspace" as const], title: "A", modified: false },
        { id: "tab_rev", paneId: "p_main", panelId: "folio/review-brief", params: { taskId: "tsk_1", sourceAgentId: "agt_sub" }, locations: ["workspace" as const], title: "Rev", modified: false },
      ],
    };
    expect(findConversationTabId(layoutState, "tab_rev", "agt_sub")).toBeNull();

    mockWorkspaceLayout.get.mockReturnValue(layoutState);
    const openAgent = vi.fn();
    const tree = renderTree(
      React.createElement(FolioReviewBriefPanel, {
        context: "workspace" as const,
        workspaceId: "ws_1",
        params: { taskId: "tsk_1", sourceAgentId: "agt_sub" },
        revision: 1,
        tab: makeStatefulTab(),
        theme: DARK_THEME,
        layout: { compact: true, platform: "ios" },
        host: { id: "h1", label: "Mac" },
        navigation: { openAgent, openWorkspace: vi.fn() },
        openScreen: vi.fn(),
      }),
      "subReturn",
    );
    tree.pressables.find((p) => p.label === "返回会话")?.onPress?.();
    expect(mockWorkspaceLayout.focus).not.toHaveBeenCalled();
    expect(openAgent).toHaveBeenCalledWith({ agentId: "agt_sub" });
  });
});
