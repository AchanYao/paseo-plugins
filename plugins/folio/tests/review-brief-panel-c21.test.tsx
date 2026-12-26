import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAuthDeniedRecord,
  getQuarantinedReviewDraft,
  getStoredReviewDraft,
  isFreshReadyAfterAuthDenial,
  resetReviewDraftStores,
} from "../client/review-brief-panel-logic.js";
import {
  decideFolioReviewBrief,
  updateFolioReviewBriefAnnotationStatus,
} from "../server/review-briefs.js";
import type { FolioReviewBriefDetail } from "../shared/review-brief.js";

// Stateful React hook engine replicating TanStack Query's detached observer callbacks on unmount.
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
  dataUpdatedAt?: number;
  error: unknown;
  refetch: () => unknown;
} = () => ({ isPending: false, isError: false, data: undefined, dataUpdatedAt: 100, error: null, refetch: vi.fn() });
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
  pressables: Array<{ label: string; text: string; disabled?: boolean; onPress?: () => void }>;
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
    id: "brf_A",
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
    title: "简报 A",
    bottomLine: "A 的核心结论",
    decisionCount: 0,
    openAnnotationCount: 1,
    totalAnnotationCount: 1,
    createdAt: "",
    updatedAt: "",
    revision: {
      briefId: "brf_A",
      rev: 2,
      stageRunId: "run_1",
      approvalEffect: "continue_stage",
      title: "简报 A",
      bottomLine: "A 的核心结论",
      sections: [{ id: "sec_1", heading: "方案节", body: "A 的私密正文" }],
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
      { rev: 2, stageRunId: "run_1", approvalEffect: "continue_stage", changeSummary: "", outcome: null, outcomeBy: null, outcomeAt: null, actorType: "agent", actorName: "d", createdAt: "" },
      { rev: 1, stageRunId: "run_1", approvalEffect: "continue_stage", changeSummary: "初版", outcome: null, outcomeBy: null, outcomeAt: null, actorType: "agent", actorName: "d", createdAt: "" },
    ],
    annotations: [
      {
        id: "ann_1",
        briefId: "brf_A",
        taskId: "tsk_1",
        shortId: "a1",
        rev: 2,
        anchorType: "section",
        sectionId: "sec_1",
        sectionHeading: "方案节",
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

function makeWorkbench(overrides?: Record<string, unknown>) {
  return {
    taskId: "tsk_1",
    folioState: "ready",
    folioMessage: "",
    folioUrl: "https://folio.public.example",
    folioApiUrl: "http://127.0.0.1:47321",
    hostLabel: "Mac",
    task: {
      id: "tsk_1",
      title: "任务标题",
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

function makeTab(id = "tab_c21") {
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

describe("#C21/#C22 directed regressions", () => {
  beforeEach(() => {
    resetHookEngine();
    resetReviewDraftStores();
    rpcHandlers.clear();
    mockWorkspaceLayout.get.mockReset();
    mockWorkspaceLayout.get.mockReturnValue({
      panes: [{ id: "p_main", kind: "main", tabIds: ["tab_c21"], activeTabId: "tab_c21" }],
      tabs: [
        {
          id: "tab_c21",
          paneId: "p_main",
          panelId: "folio/review-brief",
          params: { taskId: "tsk_1" },
          locations: ["workspace"],
          title: "Rev",
          modified: false,
        },
      ],
      focusedPaneId: "p_main",
      focusedTabId: "tab_c21",
      explorer: { visible: false },
    });
  });

  it("blocks approve/reject while selected historical v1 is still loading (#C21-1)", () => {
    const decideSpy = vi.fn(async () => ({
      site: { state: "online" },
      result: { state: "ok", brief: makeBrief(), taskStatus: "in_progress", workflowState: "running", commentId: "c1", createdAnnotations: [] },
    }));
    rpcHandlers.set("folio.review_brief_decide", decideSpy);

    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "review-brief") {
        // Historical v1 detail is STILL pending!
        return { isPending: true, isError: false, data: undefined, dataUpdatedAt: 0, error: null, refetch: vi.fn() };
      }
      return { isPending: false, isError: false, data: makeWorkbench(), dataUpdatedAt: 100, error: null, refetch: vi.fn() };
    };

    const el = makePanelElement(makeTab());
    let tree = renderTree(el, "histPending");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("足够通过校验的备注");
    tree = renderTree(el, "histPending");
    const approveBtnV2 = tree.pressables.find((p) => p.label.includes("按此拍板"));
    expect(approveBtnV2).toBeDefined();

    // Switch to historical v1 (detail fetch stays pending!)
    tree.pressables.find((p) => p.text.includes("v") && p.text.includes("1"))?.onPress?.();
    tree = renderTree(el, "histPending");
    expect(tree.text).toContain("正在加载历史修订");
    expect(tree.pressables.find((p) => p.label.includes("按此拍板"))).toBeUndefined();
    expect(tree.pressables.find((p) => p.label === "带批注打回修订")).toBeUndefined();

    // Even invoking a stale captured approve callback must NOT send expectedRev: 2!
    approveBtnV2?.onPress?.();
    expect(decideSpy).not.toHaveBeenCalled();
  });

  it("propagates 403 from an in-flight approve across cross-pane move() and locks pane 2 in auth_denied (#C21-2)", async () => {
    let resolveApprove!: (v: unknown) => void;
    rpcHandlers.set(
      "folio.review_brief_decide",
      () => new Promise((resolve) => { resolveApprove = resolve; }),
    );
    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "review-brief") {
        return { isPending: false, isError: false, data: undefined, dataUpdatedAt: 0, error: null, refetch: vi.fn() };
      }
      return { isPending: false, isError: false, data: makeWorkbench(), dataUpdatedAt: 100, error: null, refetch: vi.fn() };
    };

    const tab = makeTab("tab_c21");
    const el = makePanelElement(tab);
    let tree = renderTree(el, "authMove1");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("搬栏前草稿");
    tree = renderTree(el, "authMove1");
    tree.pressables.find((p) => p.label.includes("按此拍板"))?.onPress?.();

    // Move to pane 2 while approve is still in flight
    unmountPrefix("authMove1");
    tree = renderTree(el, "authMove2");
    expect(tree.text).toContain("正在提交处理，暂不可编辑…");

    // In-flight approve returns 403 forbidden AFTER pane 1 unmounted
    resolveApprove({
      site: { state: "online" },
      result: { state: "forbidden", message: "无权限提交审阅" },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    tree = renderTree(el, "authMove2");
    expect(tree.text).toContain("需要重新验证 Folio 访问权限");
    expect(tree.text).toContain("无权限提交审阅");
    expect(tree.text).not.toContain("简报 A");
    expect(tree.text).not.toContain("A 的私密正文");
    expect(tree.pressables.find((p) => p.label.includes("按此拍板"))).toBeUndefined();
    expect(getAuthDeniedRecord("ws_1", "tsk_1")).not.toBeNull();
  });

  it("never lets late terminal response from brief A clear brief B's draft or overwrite B's view (#C21-3)", async () => {
    const briefA = makeBrief({ id: "brf_A", title: "简报 A" });
    const briefB = makeBrief({
      id: "brf_B",
      title: "简报 B",
      bottomLine: "B 的核心结论",
      revision: { ...briefA.revision, briefId: "brf_B", title: "简报 B", bottomLine: "B 的核心结论" },
    });
    let resolveA!: (v: unknown) => void;
    rpcHandlers.set(
      "folio.review_brief_decide",
      () => new Promise((resolve) => { resolveA = resolve; }),
    );
    let currentData = makeWorkbench({ activeBrief: briefA });
    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "review-brief") {
        return { isPending: false, isError: false, data: undefined, dataUpdatedAt: 0, error: null, refetch: vi.fn() };
      }
      return { isPending: false, isError: false, data: currentData, dataUpdatedAt: 100, error: null, refetch: vi.fn() };
    };

    const tab = makeTab("tab_c21");
    const el = makePanelElement(tab);
    let tree = renderTree(el, "abPane1");
    tree.pressables.find((p) => p.label.includes("按此拍板"))?.onPress?.();

    // Move to pane 2 after polling switched to brief B, and user writes B's draft!
    unmountPrefix("abPane1");
    currentData = makeWorkbench({ activeBrief: briefB });
    tree = renderTree(el, "abPane2");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("B 的新草稿");
    tree = renderTree(el, "abPane2");
    expect(getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321")?.briefId).toBe("brf_B");
    expect(getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321")?.generalNote).toBe("B 的新草稿");

    // Late approve success for brief A arrives -> MUST NOT delete B's draft or switch B to decided!
    resolveA({
      site: { state: "online" },
      result: {
        state: "ok",
        brief: { ...briefA, status: "approved" },
        taskStatus: "in_progress",
        workflowState: "running",
        commentId: "cmt_a",
        createdAnnotations: [],
        continuation: { status: "dispatched" },
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    tree = renderTree(el, "abPane2");
    expect(tree.text).toContain("简报 B");
    expect(tree.text).not.toContain("本次审阅已提交");
    expect(getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321")?.briefId).toBe("brf_B");
    expect(getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321")?.generalNote).toBe("B 的新草稿");
  });

  it("uses actual personal config resolution on server, omits expectedApiUrl when caller has only display URL, and accepts newer sameReference data (#C21-4)", async () => {
    const personalBase = "http://127.0.0.1:48888/CustomMount";
    const fetchSpy = vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === "GET" && url.endsWith("/health")) {
        return new Response(JSON.stringify({ ok: true, demo: false, sdk: "0.22.1" }), { status: 200 });
      }
      if (init.method === "POST") {
        return new Response(
          JSON.stringify({
            brief: makeBrief({ status: "approved" }),
            task: { status: "in_progress", workflowState: "running" },
            commentId: "cmt_ok",
            createdAnnotations: [],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          annotation: makeBrief().annotations[0],
          brief: makeBrief(),
        }),
        { status: 200 },
      );
    });
    const readFileSpy = vi.fn(async () =>
      JSON.stringify({ baseUrl: personalBase, token: "personal_tok" }),
    );

    const decideOut = await decideFolioReviewBrief({
      savedUrl: "",
      savedHealthUrl: "",
      savedToken: "",
      env: {},
      home: "/fake/home",
      readFile: readFileSpy,
      taskId: "tsk_1",
      briefId: "brf_A",
      action: "approve",
      expectedStageId: "stg_design",
      expectedRunId: "run_1",
      expectedRev: 2,
      expectedStatus: "pending_review",
      idempotencyKey: "idem_personal",
      expectedApiUrl: personalBase,
      fetchImpl: fetchSpy,
    });
    expect(decideOut.result.state).toBe("ok");

    const patchOut = await updateFolioReviewBriefAnnotationStatus({
      savedUrl: "",
      savedHealthUrl: "",
      savedToken: "",
      env: {},
      home: "/fake/home",
      readFile: readFileSpy,
      taskId: "tsk_1",
      briefId: "brf_A",
      annotationId: "ann_1",
      status: "addressed",
      expectedApiUrl: personalBase,
      fetchImpl: fetchSpy,
    });
    expect(patchOut.result.state).toBe("ok");

    // Existing card callers without `siteKey` (e.g. timeline/history/ordinary panel)
    // MUST NOT send public display `siteUrl` as `expectedApiUrl`!
    const decideRpcSpy = vi.fn(async () => ({
      site: { state: "online" },
      result: { state: "ok", brief: makeBrief(), taskStatus: "in_progress", workflowState: "waiting_human", commentId: "c1", createdAnnotations: [] },
    }));
    const patchRpcSpy = vi.fn(async () => ({
      site: { state: "online" },
      result: { state: "ok", annotation: makeBrief().annotations[0], brief: makeBrief() },
    }));
    rpcHandlers.set("folio.review_brief_decide", decideRpcSpy);
    rpcHandlers.set("folio.review_brief_annotation_status", patchRpcSpy);

    const standaloneNoSiteKey = React.createElement(FolioReviewBriefCard, {
      taskId: "tsk_1",
      brief: makeBrief(),
      siteUrl: "https://folio.public.example",
      theme: DARK_THEME,
      compact: false,
      surface: "timeline",
    });
    let tree = renderTree(standaloneNoSiteKey, "noSiteKey");
    tree = renderTree(standaloneNoSiteKey, "noSiteKey");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("追问");
    tree = renderTree(standaloneNoSiteKey, "noSiteKey");
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();
    tree.pressables.find((p) => p.text === "标为已解决")?.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(decideRpcSpy).toHaveBeenCalledTimes(1);
    expect((decideRpcSpy.mock.calls[0] as unknown as [Record<string, unknown>])[0]?.expectedApiUrl).toBeUndefined();
    expect(patchRpcSpy).toHaveBeenCalledTimes(1);
    expect((patchRpcSpy.mock.calls[0] as unknown as [Record<string, unknown>])[0]?.expectedApiUrl).toBeUndefined();

    // TanStack structural sharing (sameReference: true) with newer dataUpdatedAt MUST unlock re-auth!
    const sharedDetail = makeWorkbench();
    const record = {
      siteKey: "http://127.0.0.1:47321",
      message: "expired",
      deniedAtDetail: sharedDetail,
      deniedAtDataUpdatedAt: 100,
      generation: 1,
    };
    expect(isFreshReadyAfterAuthDenial(record, sharedDetail, 100)).toBe(false);
    expect(isFreshReadyAfterAuthDenial(record, sharedDetail, 200)).toBe(true);
    expect(isFreshReadyAfterAuthDenial(record, sharedDetail, 200, { isError: true })).toBe(false);
  });

  it("propagates 401/missing_token from moved ask and 403 from moved annotation_status without harming site-switch or close-reopen (#C24/#C26)", async () => {
    const siteA = "http://127.0.0.1:47321";
    const siteB = "http://127.0.0.1:49999";
    let currentData = makeWorkbench({ folioApiUrl: siteA });
    let currentUpdatedAt = 100;
    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "review-brief") {
        return { isPending: false, isError: false, data: undefined, dataUpdatedAt: 0, error: null, refetch: vi.fn() };
      }
      return { isPending: false, isError: false, data: currentData, dataUpdatedAt: currentUpdatedAt, error: null, refetch: vi.fn() };
    };

    // (1) ask in-flight -> move -> controlled 401 -> pane 2 locks in auth_denied & quarantines draft
    let resolveAsk!: (v: unknown) => void;
    rpcHandlers.set(
      "folio.review_brief_decide",
      () => new Promise((resolve) => { resolveAsk = resolve; }),
    );
    const tab = makeTab("tab_c21");
    const el = makePanelElement(tab);
    let tree = renderTree(el, "askMove1");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("追问草稿A");
    tree = renderTree(el, "askMove1");
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();

    unmountPrefix("askMove1");
    tree = renderTree(el, "askMove2");
    expect(tree.text).toContain("简报 A");

    resolveAsk({ site: { state: "online" }, result: { state: "unauthorized", message: "追问时令牌已撤销" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    tree = renderTree(el, "askMove2");
    expect(tree.text).toContain("需要重新验证 Folio 访问权限");
    expect(tree.text).toContain("追问时令牌已撤销");
    expect(tree.text).not.toContain("简报 A");
    expect(tree.text).not.toContain("A 的私密正文");
    expect(tree.text).not.toContain("已有批注");
    expect(tree.pressables.find((p) => p.label.includes("按此拍板"))).toBeUndefined();
    expect(tree.pressables.find((p) => p.label === "仅追问")).toBeUndefined();
    expect(getStoredReviewDraft("ws_1", "tsk_1", siteA)).toBeNull();
    expect(getQuarantinedReviewDraft("ws_1", "tsk_1", siteA)?.snapshot.generalNote).toBe("追问草稿A");

    // Re-auth on SAME site with fresh timestamp restores draft into TextInput
    currentData = makeWorkbench({ folioApiUrl: siteA });
    currentUpdatedAt = 200;
    tree = renderTree(el, "askMove2");
    expect(tree.text).toContain("简报 A");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("追问草稿A");

    // (2) annotation_status in-flight -> move -> controlled 403 -> pane 3 locks in auth_denied
    let resolvePatch!: (v: unknown) => void;
    rpcHandlers.set(
      "folio.review_brief_annotation_status",
      () => new Promise((resolve) => { resolvePatch = resolve; }),
    );
    tree = renderTree(el, "askMove2"); // commit section open state
    const toggleBtn = tree.pressables.find((p) => p.text === "标为已解决");
    expect(toggleBtn).toBeDefined();
    toggleBtn?.onPress?.();

    unmountPrefix("askMove2");
    tree = renderTree(el, "patchMove3");
    expect(tree.text).toContain("简报 A");

    resolvePatch({ site: { state: "online" }, result: { state: "forbidden", message: "批注状态无权限" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    tree = renderTree(el, "patchMove3");
    expect(tree.text).toContain("需要重新验证 Folio 访问权限");
    expect(tree.text).toContain("批注状态无权限");
    expect(tree.text).not.toContain("A 的私密正文");
    expect(getQuarantinedReviewDraft("ws_1", "tsk_1", siteA)?.snapshot.generalNote).toBe("追问草稿A");

    // (3) missing_token on moved ask also locks in auth_denied
    currentData = makeWorkbench({ folioApiUrl: siteA });
    currentUpdatedAt = 300;
    tree = renderTree(el, "patchMove3");
    expect(tree.text).toContain("简报 A");
    let resolveMissing!: (v: unknown) => void;
    rpcHandlers.set(
      "folio.review_brief_decide",
      () => new Promise((resolve) => { resolveMissing = resolve; }),
    );
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();
    unmountPrefix("patchMove3");
    tree = renderTree(el, "missingMove4");
    resolveMissing({ site: { state: "online" }, result: { state: "missing_token", message: "缺少访问令牌" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    tree = renderTree(el, "missingMove4");
    expect(tree.text).toContain("需要重新验证 Folio 访问权限");
    expect(tree.text).toContain("缺少访问令牌");

    // (4) site switch while ask is in flight: late 401 from site A MUST NOT lock site B
    currentData = makeWorkbench({ folioApiUrl: siteA });
    currentUpdatedAt = 400;
    tree = renderTree(el, "siteRace1");
    let resolveSiteAAsk!: (v: unknown) => void;
    rpcHandlers.set(
      "folio.review_brief_decide",
      () => new Promise((resolve) => { resolveSiteAAsk = resolve; }),
    );
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("站点A追问");
    tree = renderTree(el, "siteRace1");
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();

    currentData = makeWorkbench({
      folioApiUrl: siteB,
      activeBrief: makeBrief({ id: "brf_B", title: "站点B简报" }),
    });
    currentUpdatedAt = 500;
    tree = renderTree(el, "siteRace1");
    expect(tree.text).toContain("站点B简报");

    resolveSiteAAsk({ site: { state: "online" }, result: { state: "unauthorized", message: "旧站点401" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    tree = renderTree(el, "siteRace1");
    expect(tree.text).toContain("站点B简报");
    expect(tree.text).not.toContain("旧站点401");

    // (5) true tab close + reopen: late 401 from closed tab MUST NOT lock reopened tab
    let resolveClosedAsk!: (v: unknown) => void;
    rpcHandlers.set(
      "folio.review_brief_decide",
      () => new Promise((resolve) => { resolveClosedAsk = resolve; }),
    );
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("关闭前追问");
    tree = renderTree(el, "siteRace1");
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();

    // True close removes tab from layout.tabs
    mockWorkspaceLayout.get.mockReturnValue({
      panes: [{ id: "p_main", kind: "main", tabIds: [], activeTabId: null }],
      tabs: [],
      focusedPaneId: "p_main",
      focusedTabId: null,
      explorer: { visible: false },
    });
    unmountPrefix("siteRace1");

    // Reopen tab in layout.tabs
    mockWorkspaceLayout.get.mockReturnValue({
      panes: [{ id: "p_main", kind: "main", tabIds: ["tab_c21"], activeTabId: "tab_c21" }],
      tabs: [
        {
          id: "tab_c21",
          paneId: "p_main",
          panelId: "folio/review-brief",
          params: { taskId: "tsk_1" },
          locations: ["workspace"],
          title: "Rev",
          modified: false,
        },
      ],
      focusedPaneId: "p_main",
      focusedTabId: "tab_c21",
      explorer: { visible: false },
    });
    tree = renderTree(el, "reopened");
    expect(tree.text).toContain("站点B简报");

    resolveClosedAsk({ site: { state: "online" }, result: { state: "unauthorized", message: "已关标签401" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    tree = renderTree(el, "reopened");
    expect(tree.text).toContain("站点B简报");
    expect(tree.text).not.toContain("已关标签401");

    // (6) normal ask success (no move) keeps brief reviewable
    rpcHandlers.set("folio.review_brief_decide", async () => ({
      site: { state: "online" },
      result: {
        state: "ok",
        brief: makeBrief({ id: "brf_B", title: "站点B简报" }),
        taskStatus: "in_progress",
        workflowState: "waiting_human",
        commentId: "cmt_ask_ok",
        createdAnnotations: [],
        notification: { status: "dispatched" },
      },
    }));
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("继续审阅追问");
    tree = renderTree(el, "reopened");
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    tree = renderTree(el, "reopened");
    expect(tree.text).toContain("站点B简报");
    expect(tree.pressables.find((p) => p.label.includes("按此拍板"))).toBeDefined();
  });

  it("keeps an already-effective 401 auth_denied barrier across true tab close and immediate reopen until fresh re-auth (#C29)", async () => {
    const siteA = "http://127.0.0.1:47321";
    const staleReady = makeWorkbench({ folioApiUrl: siteA });
    let currentData = staleReady;
    let currentUpdatedAt = 100;
    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "review-brief") {
        return { isPending: false, isError: false, data: undefined, dataUpdatedAt: 0, error: null, refetch: vi.fn() };
      }
      return { isPending: false, isError: false, data: currentData, dataUpdatedAt: currentUpdatedAt, error: null, refetch: vi.fn() };
    };
    rpcHandlers.set("folio.review_brief_decide", async () => ({
      site: { state: "online" },
      result: { state: "unauthorized", message: "令牌已失效" },
    }));

    const tab = makeTab("tab_c21");
    const el = makePanelElement(tab);
    let tree = renderTree(el, "c29Open1");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("关栏前草稿");
    tree = renderTree(el, "c29Open1");
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    // Auth denial is already effective on screen.
    tree = renderTree(el, "c29Open1");
    expect(tree.text).toContain("需要重新验证 Folio 访问权限");
    expect(tree.text).not.toContain("简报 A");

    // True tab close removes tab from layout.tabs -> clears draft/receipt/lock & bumps session epoch,
    // while keeping the already-effective auth-denial barrier for siteA!
    mockWorkspaceLayout.get.mockReturnValue({
      panes: [{ id: "p_main", kind: "main", tabIds: [], activeTabId: null }],
      tabs: [],
      focusedPaneId: "p_main",
      focusedTabId: null,
      explorer: { visible: false },
    });
    unmountPrefix("c29Open1");
    expect(getStoredReviewDraft("ws_1", "tsk_1", siteA)).toBeNull();
    expect(getQuarantinedReviewDraft("ws_1", "tsk_1", siteA)).toBeNull();
    expect(getAuthDeniedRecord("ws_1", "tsk_1")).not.toBeNull();

    // Immediately reopen same tab while shared workbench cache STILL returns stale `ready` (dataUpdatedAt: 100).
    mockWorkspaceLayout.get.mockReturnValue({
      panes: [{ id: "p_main", kind: "main", tabIds: ["tab_c21"], activeTabId: "tab_c21" }],
      tabs: [
        {
          id: "tab_c21",
          paneId: "p_main",
          panelId: "folio/review-brief",
          params: { taskId: "tsk_1" },
          locations: ["workspace"],
          title: "Rev",
          modified: false,
        },
      ],
      focusedPaneId: "p_main",
      focusedTabId: "tab_c21",
      explorer: { visible: false },
    });
    tree = renderTree(el, "c29Reopen");
    expect(tree.text).toContain("需要重新验证 Folio 访问权限");
    expect(tree.text).not.toContain("简报 A");
    expect(tree.text).not.toContain("A 的核心结论");
    expect(tree.text).not.toContain("A 的私密正文");
    expect(tree.pressables.find((p) => p.label.includes("按此拍板"))).toBeUndefined();
    expect(tree.pressables.find((p) => p.label === "带批注打回修订")).toBeUndefined();
    expect(tree.pressables.find((p) => p.label === "仅追问")).toBeUndefined();

    // After a genuinely fresh successful re-auth response (dataUpdatedAt: 200), panel unlocks cleanly
    // with the closed tab's old draft cleared!
    currentData = makeWorkbench({ folioApiUrl: siteA });
    currentUpdatedAt = 200;
    tree = renderTree(el, "c29Reopen");
    expect(tree.text).toContain("简报 A");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("");
    expect(getAuthDeniedRecord("ws_1", "tsk_1")).toBeNull();
  });
});
