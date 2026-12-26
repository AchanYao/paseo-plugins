import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAuthDeniedRecord,
  getEffectiveSiteKey,
  getStoredReviewDraft,
  normalizeSiteKey,
  resetReviewDraftStores,
} from "../client/review-brief-panel-logic.js";
import {
  decideFolioReviewBrief,
  updateFolioReviewBriefAnnotationStatus,
} from "../server/review-briefs.js";
import type { FolioReviewBriefDetail } from "../shared/review-brief.js";

// Stateful React hook engine replicating TanStack Query's mutable MutationObserver options,
// dataUpdatedAt, and cross-pane mount/unmount lifecycles.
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
const capturedQueryKeys: unknown[][] = [];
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
  capturedQueryKeys.length = 0;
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
  useQuery: (opts: { queryKey: unknown[]; enabled?: boolean }) => {
    capturedQueryKeys.push(opts.queryKey);
    return mockQueryResponder(opts);
  },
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
  compactText: string;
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
  result.compactText = result.text.replace(/\s+/g, "");
  return result;
}

function makeBrief(overrides?: Partial<FolioReviewBriefDetail>): FolioReviewBriefDetail {
  return {
    id: "brf_c18",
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
    title: "TeamA机密简报",
    bottomLine: "TeamA独有结论",
    decisionCount: 0,
    openAnnotationCount: 1,
    totalAnnotationCount: 1,
    createdAt: "",
    updatedAt: "",
    revision: {
      briefId: "brf_c18",
      rev: 2,
      stageRunId: "run_1",
      approvalEffect: "continue_stage",
      title: "TeamA机密简报",
      bottomLine: "TeamA独有结论",
      sections: [{ id: "sec_1", heading: "方案正文", body: "TeamA正文内容" }],
      decisions: [],
      attachmentIds: ["att_html_1"],
      attachments: [
        {
          id: "att_html_1",
          filename: "proto.html",
          mimeType: "text/html",
          sizeBytes: 1200,
          createdAt: "",
        },
      ],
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
      { rev: 2, stageRunId: "run_1", approvalEffect: "continue_stage", changeSummary: "修订", outcome: null, outcomeBy: null, outcomeAt: null, actorType: "agent", actorName: "d", createdAt: "" },
      { rev: 1, stageRunId: "run_1", approvalEffect: "continue_stage", changeSummary: "初版", outcome: null, outcomeBy: null, outcomeAt: null, actorType: "agent", actorName: "d", createdAt: "" },
    ],
    annotations: [
      {
        id: "ann_1",
        briefId: "brf_c18",
        taskId: "tsk_1",
        shortId: "a1",
        rev: 2,
        anchorType: "section",
        sectionId: "sec_1",
        sectionHeading: "方案正文",
        quote: "",
        body: "TeamA批注内容",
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
    folioUrl: "https://folio.internal.example/TeamA",
    folioApiUrl: "http://127.0.0.1:47321/TeamA",
    hostLabel: "Mac",
    task: {
      id: "tsk_1",
      title: "TeamA任务",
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

function makeTab(id = "tab_c18") {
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

describe("#C18 regression suite", () => {
  beforeEach(() => {
    resetHookEngine();
    resetReviewDraftStores();
    rpcHandlers.clear();
    mockWorkspaceLayout.get.mockReset();
    mockWorkspaceLayout.get.mockReturnValue({
      panes: [{ id: "p_main", kind: "main", tabIds: ["tab_c18"], activeTabId: "tab_c18" }],
      tabs: [
        {
          id: "tab_c18",
          paneId: "p_main",
          panelId: "folio/review-brief",
          params: { taskId: "tsk_1" },
          locations: ["workspace"],
          title: "Rev",
          modified: false,
        },
      ],
      focusedPaneId: "p_main",
      focusedTabId: "tab_c18",
      explorer: { visible: false },
    });
  });

  it("preserves pathname case in siteKey so /TeamA -> offline /teama hides ALL /TeamA content (#C18-1)", () => {
    expect(normalizeSiteKey("HTTP://EXAMPLE.COM/TeamA/")).toBe("http://example.com/TeamA");
    expect(normalizeSiteKey("http://example.com/teama/")).toBe("http://example.com/teama");
    expect(
      getEffectiveSiteKey({ folioApiUrl: "http://127.0.0.1:47321/TeamA" }),
    ).not.toBe(
      getEffectiveSiteKey({ folioApiUrl: "http://127.0.0.1:47321/teama" }),
    );

    let currentData = makeWorkbench();
    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "attachment-html" || opts.queryKey[1] === "review-brief") {
        return { isPending: false, isError: false, data: undefined, dataUpdatedAt: 0, error: null, refetch: vi.fn() };
      }
      return {
        isPending: false,
        isError: false,
        data: currentData,
        dataUpdatedAt: 100,
        error: null,
        refetch: vi.fn(),
      };
    };

    const el = makePanelElement(makeTab());
    let tree = renderTree(el, "caseSite");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("TeamA私密草稿");
    tree = renderTree(el, "caseSite");
    expect(tree.text).toContain("TeamA机密简报");
    expect(tree.text).toContain("TeamA独有结论");

    // Switch mount path ONLY by case: /TeamA -> /teama (offline) -> MUST immediately hide ALL TeamA content!
    currentData = makeWorkbench({
      folioState: "degraded",
      folioErrorCode: "transient",
      folioMessage: "无法连接 /teama",
      folioUrl: "https://folio.internal.example/teama",
      folioApiUrl: "http://127.0.0.1:47321/teama",
      task: null,
      activeBrief: null,
    });
    tree = renderTree(el, "caseSite");
    expect(tree.text).not.toContain("TeamA机密简报");
    expect(tree.text).not.toContain("TeamA独有结论");
    expect(tree.text).not.toContain("TeamA正文内容");
    expect(tree.text).not.toContain("TeamA批注内容");
    expect(tree.text).not.toContain("TeamA私密草稿");
    expect(tree.text).toContain("无法读取最新简报");
  });

  it("keeps auth_denied locked across cross-pane move() and failed retry returning stale data (#C18-2)", async () => {
    const staleReady = makeWorkbench();
    let currentData = staleReady;
    let currentUpdatedAt = 100;
    const refetchMock = vi.fn(async () => ({
      isError: true,
      data: staleReady,
      dataUpdatedAt: 100,
    }));
    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "review-brief" || opts.queryKey[1] === "attachment-html") {
        return { isPending: false, isError: false, data: undefined, dataUpdatedAt: 0, error: null, refetch: vi.fn() };
      }
      return {
        isPending: false,
        isError: false,
        data: currentData,
        dataUpdatedAt: currentUpdatedAt,
        error: null,
        refetch: refetchMock,
      };
    };
    rpcHandlers.set("folio.review_brief_decide", async () => ({
      site: { state: "online" },
      result: { state: "unauthorized", message: "令牌已吊销" },
    }));

    const tab = makeTab("tab_c18");
    const el = makePanelElement(tab);
    let tree = renderTree(el, "pane1");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("隔离前草稿");
    tree = renderTree(el, "pane1");
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    tree = renderTree(el, "pane1");
    expect(tree.text).toContain("需要重新验证 Folio 访问权限");
    expect(getAuthDeniedRecord("ws_1", "tsk_1")).not.toBeNull();

    // Move tab to pane2 while shared workbench query STILL carries the SAME stale `ready` object!
    unmountPrefix("pane1");
    tree = renderTree(el, "pane2");
    expect(tree.text).toContain("需要重新验证 Folio 访问权限");
    expect(tree.text).not.toContain("TeamA机密简报");

    // Manual retry fails while TanStack carries stale cached `data` -> MUST NOT unlock!
    tree.pressables.find((p) => p.label === "重试鉴权")?.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refetchMock).toHaveBeenCalledTimes(1);
    tree = renderTree(el, "pane2");
    expect(tree.text).toContain("需要重新验证 Folio 访问权限");
    expect(tree.text).not.toContain("TeamA机密简报");

    // Genuinely fresh `ready` response AFTER denial -> unlocks & restores draft directly into TextInput!
    currentData = makeWorkbench();
    currentUpdatedAt = 200;
    tree = renderTree(el, "pane2");
    expect(tree.text).toContain("TeamA机密简报");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("隔离前草稿");
    expect(getAuthDeniedRecord("ws_1", "tsk_1")).toBeNull();
  });

  it("clears unstaged terminal confirm when switching to historical v1 and blocks historical write at handler entry (#C18-3)", () => {
    const v2 = makeBrief({ rev: 2, latestRev: 2 });
    const v1 = makeBrief({
      rev: 1,
      latestRev: 2,
      title: "历史初版 v1",
      revision: { ...v2.revision, rev: 1, title: "历史初版 v1" },
    });
    const decideSpy = vi.fn(async () => ({
      site: { state: "online" },
      result: { state: "ok", brief: v2, taskStatus: "in_progress", workflowState: "running", commentId: "c1", createdAnnotations: [] },
    }));
    rpcHandlers.set("folio.review_brief_decide", decideSpy);

    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "attachment-html") {
        return { isPending: false, isError: false, data: undefined, dataUpdatedAt: 0, error: null, refetch: vi.fn() };
      }
      if (opts.queryKey[1] === "review-brief") {
        return {
          isPending: false,
          isError: false,
          data: { site: { state: "online" }, result: { state: "ready", brief: v1 } },
          dataUpdatedAt: 100,
          error: null,
          refetch: vi.fn(),
        };
      }
      return {
        isPending: false,
        isError: false,
        data: makeWorkbench({ activeBrief: v2 }),
        dataUpdatedAt: 100,
        error: null,
        refetch: vi.fn(),
      };
    };

    const el = makePanelElement(makeTab());
    let tree = renderTree(el, "histGuard");
    tree.pressables.find((p) => p.label.includes("方案正文"))?.onPress?.();
    tree = renderTree(el, "histGuard");
    tree.inputs.find((inp) => inp.placeholder.includes("输入批注草稿"))?.onChangeText?.("未暂存退回意见");
    tree = renderTree(el, "histGuard");

    // Click reject on v2 -> opens confirmation card bound to (brf_c18, rev: 2).
    tree.pressables.find((p) => p.label === "带批注打回修订")?.onPress?.();
    tree = renderTree(el, "histGuard");
    const confirmOnV2 = tree.pressables.find((p) => p.label === "舍弃未暂存批注并退回");
    expect(confirmOnV2).toBeDefined();

    // Switch to historical v1 read-only snapshot -> confirm card MUST disappear immediately!
    tree.pressables.find((p) => p.text.includes("v") && p.text.includes("1"))?.onPress?.();
    tree = renderTree(el, "histGuard");
    expect(tree.text).toContain("只读");
    expect(tree.pressables.find((p) => p.label === "舍弃未暂存批注并退回")).toBeUndefined();

    // Even invoking the previously captured confirm handler MUST NOT emit a reject RPC against v2!
    confirmOnV2?.onPress?.();
    expect(decideSpy).not.toHaveBeenCalled();
  });

  it("keeps terminal lock across in-flight move(), resists premature stale clear, and delivers receipt to pane 2 (#C18-4)", async () => {
    let resolveApprove!: (v: unknown) => void;
    rpcHandlers.set(
      "folio.review_brief_decide",
      () => new Promise((resolve) => { resolveApprove = resolve; }),
    );
    let currentData = makeWorkbench();
    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "review-brief" || opts.queryKey[1] === "attachment-html") {
        return { isPending: false, isError: false, data: undefined, dataUpdatedAt: 0, error: null, refetch: vi.fn() };
      }
      return { isPending: false, isError: false, data: currentData, dataUpdatedAt: 100, error: null, refetch: vi.fn() };
    };

    const tab = makeTab("tab_c18");
    const el = makePanelElement(tab);
    let tree = renderTree(el, "lockPane1");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("批准说明");
    tree = renderTree(el, "lockPane1");
    tree.pressables.find((p) => p.label.includes("按此拍板"))?.onPress?.();

    // Cross-pane move() while approve is STILL in flight!
    unmountPrefix("lockPane1");
    tree = renderTree(el, "lockPane2");
    expect(tree.text).toContain("正在提交处理，暂不可编辑…");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.editable).toBe(false);

    // Polling drops activeBrief to null while request is still in flight -> MUST NOT clear draft prematurely!
    currentData = makeWorkbench({ activeBrief: null });
    tree = renderTree(el, "lockPane2");
    expect(getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321/TeamA")?.generalNote).toBe("批准说明");

    // Resolve pane 1's in-flight approve -> pane 2 receives honest receipt & transitions to decided!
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

    tree = renderTree(el, "lockPane2");
    expect(tree.text).toContain("本次审阅已提交");
    expect(getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321/TeamA")).toBeNull();
  });

  it("keeps edited text when ask removes the original staged draft so saving appends a new draft (#C18-5)", async () => {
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
    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "review-brief" || opts.queryKey[1] === "attachment-html") {
        return { isPending: false, isError: false, data: undefined, dataUpdatedAt: 0, error: null, refetch: vi.fn() };
      }
      return { isPending: false, isError: false, data: makeWorkbench(), dataUpdatedAt: 100, error: null, refetch: vi.fn() };
    };

    const el = makePanelElement(makeTab());
    let tree = renderTree(el, "editAsk");
    // Stage draft 1
    tree.pressables.find((p) => p.label.includes("方案正文"))?.onPress?.();
    tree = renderTree(el, "editAsk");
    tree.inputs.find((inp) => inp.placeholder.includes("输入批注草稿"))?.onChangeText?.("原始草稿");
    tree = renderTree(el, "editAsk");
    tree.pressables.find((p) => p.text === "暂存草稿")?.onPress?.();
    tree = renderTree(el, "editAsk");

    // Re-open staged draft for editing & type replacement text
    tree.pressables.find((p) => p.text === "编辑")?.onPress?.();
    tree = renderTree(el, "editAsk");
    tree.inputs.find((inp) => inp.placeholder.includes("输入批注草稿"))?.onChangeText?.("补充后的未发文字");
    tree = renderTree(el, "editAsk");

    // Submit ask -> original staged draft is sent & removed, composer keeps "补充后的未发文字"
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    tree = renderTree(el, "editAsk");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("输入批注草稿"))?.value).toBe("补充后的未发文字");

    // Clicking save MUST append a new draft (NOT silently drop it due to stale editingDraftId)!
    tree.pressables.find((p) => p.text === "暂存草稿" || p.text === "保存修改")?.onPress?.();
    tree = renderTree(el, "editAsk");
    expect(tree.text).toContain("补充后的未发文字");
    expect(
      getStoredReviewDraft("ws_1", "tsk_1", "http://127.0.0.1:47321/TeamA")?.draftAnnotations.map((a) => a.body),
    ).toContain("补充后的未发文字");
  });

  it("rejects mismatched expectedApiUrl on server before HTTP write, keeps error feedback without onAuthDenied, and keys queries by siteKey (#C18-6)", async () => {
    const fetchSpy = vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === "GET" && url.endsWith("/health")) {
        return new Response(JSON.stringify({ ok: true, demo: false, sdk: "0.22.1" }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const decideOut = await decideFolioReviewBrief({
      savedUrl: "http://127.0.0.1:47321/teama",
      savedHealthUrl: "http://127.0.0.1:47321/teama",
      savedToken: "tok",
      env: {},
      taskId: "tsk_1",
      briefId: "brf_c18",
      action: "reject",
      expectedStageId: "stg_design",
      expectedRunId: "run_1",
      expectedRev: 2,
      expectedStatus: "pending_review",
      idempotencyKey: "idem_1",
      note: "no cross site write",
      expectedApiUrl: "http://127.0.0.1:47321/TeamA",
      fetchImpl: fetchSpy,
    });
    expect(decideOut.result.state).toBe("conflict");
    if (decideOut.result.state === "conflict") expect(decideOut.result.code).toBe("site_changed");
    expect(fetchSpy.mock.calls.some(([, init]) => init.method === "POST" || init.method === "PATCH")).toBe(false);

    const patchOut = await updateFolioReviewBriefAnnotationStatus({
      savedUrl: "http://127.0.0.1:47321/teama",
      savedHealthUrl: "http://127.0.0.1:47321/teama",
      savedToken: "tok",
      env: {},
      taskId: "tsk_1",
      briefId: "brf_c18",
      annotationId: "ann_1",
      status: "addressed",
      expectedApiUrl: "http://127.0.0.1:47321/TeamA",
      fetchImpl: fetchSpy,
    });
    expect(patchOut.result.state).toBe("conflict");
    if (patchOut.result.state === "conflict") expect(patchOut.result.code).toBe("site_changed");
    expect(fetchSpy.mock.calls.some(([, init]) => init.method === "POST" || init.method === "PATCH")).toBe(false);

    // Shared FolioReviewBriefCard WITHOUT onAuthDenied MUST still display auth error text (no silent swallow!).
    rpcHandlers.set("folio.review_brief_decide", async () => ({
      site: { state: "online" },
      result: { state: "unauthorized", message: "主屏令牌失效提示" },
    }));
    capturedQueryKeys.length = 0;
    const standalone = React.createElement(FolioReviewBriefCard, {
      taskId: "tsk_1",
      brief: makeBrief(),
      siteUrl: "https://folio.internal.example/TeamA",
      siteKey: "http://127.0.0.1:47321/TeamA",
      theme: DARK_THEME,
      compact: false,
      surface: "workbench",
    });
    let tree = renderTree(standalone, "noAuthCb");
    expect(
      capturedQueryKeys.some(
        (key) =>
          key[0] === "folio" &&
          key[1] === "review-brief" &&
          typeof key[5] === "object" &&
          key[5] !== null &&
          (key[5] as { siteKey?: string }).siteKey === "http://127.0.0.1:47321/TeamA",
      ),
    ).toBe(true);
    expect(
      capturedQueryKeys.some(
        (key) =>
          key[0] === "folio" &&
          key[1] === "attachment-html" &&
          typeof key[4] === "object" &&
          key[4] !== null &&
          (key[4] as { siteKey?: string }).siteKey === "http://127.0.0.1:47321/TeamA",
      ),
    ).toBe(true);
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("测试");
    tree = renderTree(standalone, "noAuthCb");
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    tree = renderTree(standalone, "noAuthCb");
    expect(tree.text).toContain("主屏令牌失效提示");
  });
});
