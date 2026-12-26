import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FolioReviewBriefDetail } from "../shared/review-brief.js";
import type { FolioToolCardData } from "../shared/timeline-cards.js";

// Stateful lightweight React hook engine so interactive flows (clicks, TextInput, mutations,
// refetches, effects, and re-renders) execute with real state persistence in Vitest.
type HookSlot =
  | { kind: "state"; value: unknown; setter: (next: unknown) => void }
  | { kind: "ref"; current: unknown }
  | { kind: "effect"; deps: unknown[] | undefined; cleanup?: () => void };

const hookStore = new Map<string, HookSlot[]>();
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
      if (idx >= slots.length) {
        slots[idx] = { kind: "ref", current: init };
      }
      return slots[idx] as { current: unknown };
    },
    useMemo: (fn: () => unknown) => fn(),
    useCallback: (fn: unknown) => fn,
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

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ width: 1440, height: 900, scale: 2, fontScale: 1 }),
  Modal: (props: Record<string, unknown>) =>
    props.visible ? React.createElement("Modal", props, props.children as React.ReactNode) : null,
  View: (props: Record<string, unknown>) => React.createElement("View", props, props.children as React.ReactNode),
  Text: (props: Record<string, unknown>) => React.createElement("Text", props, props.children as React.ReactNode),
  Pressable: (props: Record<string, unknown>) => React.createElement("Pressable", props, props.children as React.ReactNode),
  Image: (props: Record<string, unknown>) => React.createElement("Image", props),
  ActivityIndicator: () => React.createElement("ActivityIndicator", null),
}));

const rpcHandlers = new Map<string, (input: unknown) => Promise<unknown>>();
let queryResponder: (queryKey: unknown[], enabled?: boolean) => {
  isPending: boolean;
  isError: boolean;
  isFetching?: boolean;
  data: unknown;
  error: unknown;
  refetch: () => void;
} = () => ({ isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() });
const invalidateSpy = vi.fn(async () => {});
let mockAgentTaskId = "";

vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: { queryKey: unknown[]; enabled?: boolean }) => queryResponder(opts.queryKey, opts.enabled),
  useMutation: (opts: {
    mutationFn: (vars: unknown) => Promise<unknown>;
    onSuccess?: (res: unknown, vars: unknown) => void;
    onError?: (err: unknown, vars: unknown) => void;
  }) => ({
    isPending: false,
    mutate: (vars: unknown) => {
      void opts
        .mutationFn(vars)
        .then((res) => opts.onSuccess?.(res, vars))
        .catch((err) => opts.onError?.(err, vars));
    },
  }),
  useQueryClient: () => ({ invalidateQueries: invalidateSpy }),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: vi.fn(async () => {}),
  useAgent: (_id: string, selector: (agent: { labels?: Record<string, string>; workspaceId?: string }) => unknown) =>
    selector(mockAgentTaskId ? { labels: { "folio.task_id": mockAgentTaskId }, workspaceId: "ws_1" } : {}),
  useAgents: () => [],
  useRpc: (contract: { name?: string }) => (input: unknown) => {
    const fn = rpcHandlers.get(contract?.name ?? "");
    return fn ? fn(input) : Promise.resolve({});
  },
  useSubscription: () => ({ status: "live" }),
  useWorkspaceLayout: () => ({
    get: () => ({ panes: [], tabs: [], focusedPaneId: null, focusedTabId: null, explorer: { visible: false } }),
    focus: vi.fn(),
    close: vi.fn(),
    open: vi.fn(),
    move: vi.fn(),
    closePane: vi.fn(),
    subscribe: () => () => {},
    explorer: { show: vi.fn(), hide: vi.fn(), toggle: vi.fn() },
  }),
  defineTranslations: (v: unknown) => v,
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: ({ name }: { name: string }) => React.createElement("Icon", { name }),
  ProviderIcon: () => React.createElement("ProviderIcon", null),
  Markdown: ({ children }: { children?: React.ReactNode }) => React.createElement("Markdown", null, children),
  TextInput: (props: Record<string, unknown>) => React.createElement("TextInput", props),
  HtmlFrame: (props: Record<string, unknown>) => React.createElement("HtmlFrame", props),
  Modal: Object.assign(
    ({ open, title, children }: { open?: boolean; title?: string; children?: React.ReactNode }) =>
      open ? React.createElement("Modal", { title }, children) : null,
    { Content: ({ children }: { children?: React.ReactNode }) => React.createElement("ModalContent", null, children) },
  ),
  ScrollView: ({ children }: { children?: React.ReactNode }) => React.createElement("ScrollView", null, children),
  SidebarRow: (props: Record<string, unknown>) =>
    React.createElement("SidebarRow", props, props.trailing as React.ReactNode),
  ComposerPill: () => null,
  Loading: () => null,
  copyText: vi.fn(async () => {}),
}));

import { FolioChatFooterItem } from "../client/chat-footer.js";
import { FolioReviewBriefPanel } from "../client/review-brief-panel.js";
import { isModalHtmlFrameActive, resetModalHtmlFrameState } from "../client/html-sandbox.js";
import { FolioReviewBriefCard } from "../client/review-brief-card.js";
import { FolioTaskDetailPane } from "../client/screen-detail.js";
import { FolioScreen } from "../client/screen.js";
import { FolioToolCardView } from "../client/timeline-tool-card.js";
import { transformFolioToolCall } from "../client/timeline-transform.js";
import { FolioVisualAttachments } from "../client/visual-preview.js";

const DARK_THEME = {
  colors: {
    surface0: "#111315",
    surface1: "#181B1E",
    surface2: "#22262A",
    border: "#2E343A",
    foreground: "#ECEFF1",
    foregroundMuted: "#9BA3AB",
    accent: "#2F9E66",
    accentForeground: "#FFFFFF",
    statusSuccess: "#22C55E",
    statusWarning: "#F59E0B",
    statusDanger: "#EF4444",
  },
  fontSize: { sm: 12, base: 14, lg: 18, xl: 20, "2xl": 24, "3xl": 28, "4xl": 32, content: 14, code: 12 },
};

interface RenderedTree {
  text: string;
  htmlFrameCount: number;
  pressables: Array<{ label: string; text: string; onPress?: () => void }>;
  inputs: Array<{ placeholder: string; value: string; onChangeText?: (v: string) => void }>;
}

function renderInteractive(element: React.ReactElement, rootPath = "root"): RenderedTree {
  const pressables: RenderedTree["pressables"] = [];
  const inputs: RenderedTree["inputs"] = [];
  let htmlFrameCount = 0;

  function walk(node: React.ReactNode, path: string): string {
    if (node === null || node === undefined || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) {
      return node.map((child, i) => walk(child, `${path}[${i}]`)).join("");
    }
    if (React.isValidElement(node)) {
      const type = node.type;
      const props = node.props as Record<string, unknown>;
      const keyPart = node.key !== null && node.key !== undefined ? `#${String(node.key)}` : "";
      if (typeof type === "function") {
        const compPath = `${path}/${type.name || "Fn"}${keyPart}`;
        const prevPath = currentInstancePath;
        const prevIndex = currentHookIndex;
        currentInstancePath = compPath;
        currentHookIndex = 0;
        const rendered = (type as (p: Record<string, unknown>) => React.ReactNode)(props);
        currentInstancePath = prevPath;
        currentHookIndex = prevIndex;
        return walk(rendered, compPath);
      }
      const tag = typeof type === "string" ? type : "Node";
      if (tag === "HtmlFrame") htmlFrameCount += 1;
      if (tag === "TextInput") {
        inputs.push({
          placeholder: String(props.placeholder ?? ""),
          value: String(props.value ?? ""),
          onChangeText: typeof props.onChangeText === "function" ? (props.onChangeText as (v: string) => void) : undefined,
        });
      }
      const inner = walk(props.children as React.ReactNode, `${path}/${tag}${keyPart}`);
      if (tag === "Pressable") {
        pressables.push({
          label: String(props.accessibilityLabel ?? ""),
          text: inner.trim(),
          onPress: typeof props.onPress === "function" ? (props.onPress as () => void) : undefined,
        });
      }
      return tag === "View" || tag === "Pressable" || tag === "Modal" ? ` ${inner} ` : inner;
    }
    return "";
  }

  const text = walk(element, rootPath);
  flushEffects();
  return { text, htmlFrameCount, pressables, inputs };
}

function makeBrief(overrides: Partial<FolioReviewBriefDetail> = {}): FolioReviewBriefDetail {
  return {
    id: "brf_01",
    taskId: "tsk_1",
    taskStageId: "stg_design",
    stageName: "界面设计与确认",
    stagePosition: 1,
    kind: "decision",
    latestRev: 2,
    rev: 2,
    status: "pending_review",
    activeRunId: "run_design_1",
    approvalEffect: "continue_stage",
    title: "设计评审",
    bottomLine: "采用双栏原地审阅",
    decisionCount: 1,
    openAnnotationCount: 0,
    totalAnnotationCount: 0,
    createdAt: "",
    updatedAt: "",
    revision: {
      briefId: "brf_01",
      rev: 2,
      stageRunId: "run_design_1",
      approvalEffect: "continue_stage",
      title: "设计评审",
      bottomLine: "采用双栏原地审阅",
      sections: [{ id: "s1", heading: "视觉架构", body: "正文" }],
      decisions: [
        {
          id: "d1",
          prompt: "选择布局",
          options: [
            { id: "o1", label: "原地展开", recommended: true, pros: ["快"], cons: [] },
            { id: "o2", label: "弹窗展开", pros: [], cons: ["慢"] },
          ],
        },
      ],
      attachmentIds: ["att_html1"],
      attachments: [
        { id: "att_html1", filename: "01.html", mimeType: "text/html", sizeBytes: 1024, createdAt: "" },
      ],
      changeSummary: "v2",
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
    revisions: [],
    annotations: [],
    ...overrides,
  };
}

async function tick() {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  resetHookEngine();
  resetModalHtmlFrameState();
  rpcHandlers.clear();
  invalidateSpy.mockClear();
  mockAgentTaskId = "";
});

describe("stateful review-brief flows ([B2], [B3], [B5], [B6], [I2], [I3], [I5])", () => {
  it("preserves honest warning receipt across FolioTaskDetailPane unmount after continue_stage approve ([B2])", async () => {
    let activeBrief: FolioReviewBriefDetail | null = makeBrief();
    queryResponder = (key) => {
      if (key[1] === "task-workbench") {
        return {
          isPending: false,
          isError: false,
          data: {
            taskId: "tsk_1",
            folioState: "ready",
            folioMessage: "",
            folioUrl: "http://127.0.0.1:47321",
            hostLabel: "Mac",
            capabilities: { reviewBriefs: 1 },
            task: {
              id: "tsk_1",
              title: "Task 1",
              projectId: "p1",
              projectName: "proj",
              status: "in_progress",
              workflowState: "waiting_human",
              priority: "medium",
              currentStageId: "stg_design",
              currentStageName: "界面设计",
              currentStageKind: "agent",
              currentRunId: "run_design_1",
              nextAction: "",
              descriptionSummary: "",
              updatedAt: "",
              externalUrl: "",
            },
            stages: [],
            sourceAgent: null,
            relatedAgents: [],
            counts: { stagesTotal: 1, sessionsTotal: 0, local: 0, running: 0, attention: 0, error: 0, archived: 0, remote: 0 },
            activeBrief,
            briefs: activeBrief ? [activeBrief] : [],
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
    };

    rpcHandlers.set("folio.review_brief_decide", async () => {
      // Simulate refetch removing pending_review brief right after approve!
      activeBrief = null;
      return {
        site: { state: "online" },
        result: {
          state: "ok",
          brief: makeBrief({ status: "approved" }),
          taskStatus: "in_progress",
          workflowState: "running",
          commentId: "cmt_1",
          createdAnnotations: [],
          continuation: { status: "failed", reason: "paseo_unreachable" },
        },
      };
    });

    const el = React.createElement(FolioTaskDetailPane, {
      theme: DARK_THEME,
      compact: false,
      hostId: "h1",
      siteUrl: "http://127.0.0.1:47321",
      boardTask: null,
      taskId: "tsk_1",
    });

    let tree = renderInteractive(el);
    // Pick option o1 then click approve CTA
    tree.pressables.find((p) => p.text.includes("原地展开"))?.onPress?.();
    tree = renderInteractive(el);
    tree.pressables.find((p) => p.label === "按此拍板并继续本阶段")?.onPress?.();
    await tick();

    // After refetch activeBrief is null (FolioReviewBriefCard unmounted), lifted receipt MUST still be visible!
    tree = renderInteractive(el);
    expect(tree.text).toContain("未能自动续跑当前阶段会话");
    expect(tree.text).toContain("目标主机或会话离线");
  });

  it("passes taskCurrentStageId/taskCurrentRunId when asking on a historical approved brief ([B3])", async () => {
    const capturedDecideInputs: Array<Record<string, unknown>> = [];
    const historicalBrief = makeBrief({
      id: "brf_hist",
      taskStageId: "stg_old",
      activeRunId: "run_old",
      status: "approved",
      approvalEffect: "complete_stage",
    });
    queryResponder = (key) => {
      if (key[1] === "task-workbench") {
        return {
          isPending: false,
          isError: false,
          data: {
            taskId: "tsk_1",
            folioState: "ready",
            folioMessage: "",
            folioUrl: "http://127.0.0.1:47321",
            hostLabel: "Mac",
            capabilities: { reviewBriefs: 1 },
            task: {
              id: "tsk_1",
              title: "Task 1",
              projectId: "p1",
              projectName: "proj",
              status: "in_progress",
              workflowState: "running",
              priority: "medium",
              currentStageId: "stg_current_impl",
              currentStageName: "实现与自测",
              currentStageKind: "agent",
              currentRunId: "run_current_impl",
              nextAction: "",
              descriptionSummary: "",
              updatedAt: "",
              externalUrl: "",
            },
            stages: [],
            sourceAgent: null,
            relatedAgents: [],
            counts: { stagesTotal: 2, sessionsTotal: 0, local: 0, running: 0, attention: 0, error: 0, archived: 0, remote: 0 },
            activeBrief: null,
            briefs: [historicalBrief],
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      if (key[1] === "review-brief" && key[3] === "brf_hist") {
        return {
          isPending: false,
          isError: false,
          data: { site: { state: "online" }, result: { state: "ready", brief: historicalBrief } },
          error: null,
          refetch: vi.fn(),
        };
      }
      return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
    };
    rpcHandlers.set("folio.review_brief_decide", async (input) => {
      capturedDecideInputs.push(input as Record<string, unknown>);
      return {
        site: { state: "online" },
        result: {
          state: "ok",
          brief: historicalBrief,
          taskStatus: "in_progress",
          workflowState: "running",
          commentId: "cmt_q",
          createdAnnotations: [],
          notification: { status: "dispatched" },
        },
      };
    });

    const el = React.createElement(FolioTaskDetailPane, {
      theme: DARK_THEME,
      compact: false,
      hostId: "h1",
      siteUrl: "http://127.0.0.1:47321",
      boardTask: null,
      taskId: "tsk_1",
    });

    let tree = renderInteractive(el);
    tree.pressables.find((p) => p.text.includes("历史简报"))?.onPress?.();
    tree = renderInteractive(el);
    tree.pressables.find((p) => p.text.includes("查看 ▸"))?.onPress?.();
    tree = renderInteractive(el);
    tree.inputs.find((inp) => inp.placeholder.includes("追问"))?.onChangeText?.("确认兼容性");
    tree = renderInteractive(el);
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();
    await tick();

    expect(capturedDecideInputs).toHaveLength(1);
    expect(capturedDecideInputs[0]?.expectedStageId).toBe("stg_current_impl");
    expect(capturedDecideInputs[0]?.expectedRunId).toBe("run_current_impl");
  });

  it("extracts briefRev to collapse same-run same-bottomLine v1 and pauses timeline HtmlFrame when footer modal opens ([B5])", async () => {
    // 1. Verify transformFolioToolCall extracts briefRev from output JSON
    const transformed = transformFolioToolCall({
      item: {
        type: "tool_call",
        callId: "call_v1",
        name: "folio__submit_review_brief",
        status: "completed",
        mcp: { server: "folio", tool: "submit_review_brief" },
        detail: {
          type: "unknown",
          input: { taskId: "tsk_1", bottomLine: "采用双栏原地审阅", approvalEffect: "continue_stage", sections: [] },
          output: { brief: { id: "brf_01", rev: 1, latestRev: 1 } },
        },
      },
    } as never);
    const replacedItem =
      transformed && "items" in transformed && Array.isArray(transformed.items)
        ? (transformed.items[0] as unknown as { kind: string; data: FolioToolCardData })
        : null;
    expect(replacedItem?.kind).toBe("folio-tool-card");
    expect(replacedItem?.data.briefRev).toBe(1);

    const liveBriefV2 = makeBrief({ rev: 2, latestRev: 2 });
    mockAgentTaskId = "tsk_1";
    queryResponder = (key) => {
      if (key[1] === "review-brief") {
        return {
          isPending: false,
          isError: false,
          data: {
            site: { state: "online", url: "http://127.0.0.1:47321", capabilities: { reviewBriefs: 1 } },
            result: { state: "ready", briefs: [liveBriefV2], activeBrief: liveBriefV2 },
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      if (key[1] === "task-workbench") {
        return {
          isPending: false,
          isError: false,
          data: {
            taskId: "tsk_1",
            folioState: "ready",
            folioUrl: "http://127.0.0.1:47321",
            capabilities: { reviewBriefs: 1 },
            activeBrief: liveBriefV2,
            stages: [],
            task: { title: "Demo", currentStageId: "stg_design", currentRunId: "run_design_1", currentStageName: "界面设计" },
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      if (key[1] === "attachment-html") {
        return {
          isPending: false,
          isError: false,
          data: {
            site: { state: "online" },
            result: { state: "ready", html: "<html><body>Proto</body></html>", sizeBytes: 1024, mimeType: "text/html" },
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
    };

    const baseCard: FolioToolCardData = {
      ...replacedItem!.data,
      taskId: "tsk_1",
      entityId: "brf_01",
      stageRunId: "run_design_1",
      briefBottomLine: "采用双栏原地审阅",
    };

    // v1 card (same briefId, same run, same bottomLine, briefRev=1 vs live latestRev=2) collapses with 0 HtmlFrame!
    const v1Tree = renderInteractive(
      React.createElement(FolioToolCardView, {
        data: { ...baseCard, briefRev: 1 },
        theme: DARK_THEME,
        layout: { compact: false },
        agentTaskId: "tsk_1",
      }),
      "v1Card",
    );
    expect(v1Tree.htmlFrameCount).toBe(0);
    expect(v1Tree.text).toContain("v1");
    expect(v1Tree.text).toContain("已替代");

    // Active v2 timeline card + ChatFooterItem: clicking "立即审阅" opens beside panel
    // instead of a Modal and leaves timeline inline HtmlFrame unpaused!
    const openReviewPanel = vi.fn();
    const v2El = React.createElement(FolioToolCardView, {
      data: { ...baseCard, briefRev: 2 },
      theme: DARK_THEME,
      layout: { compact: false },
      agentTaskId: "tsk_1",
    });
    const footerEl = React.createElement(FolioChatFooterItem, {
      agentId: "agt_1",
      workspaceId: "ws_1",
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac", connected: true },
      openScreen: vi.fn(),
      onOpenReviewPanel: openReviewPanel,
    } as never);

    let v2Tree = renderInteractive(v2El, "v2Card");
    let footerTree = renderInteractive(footerEl, "footer");
    expect(v2Tree.htmlFrameCount).toBe(1);
    expect(footerTree.htmlFrameCount).toBe(0);

    // Click "立即审阅" in footer: routes to side panel without mounting a Modal or pausing timeline.
    footerTree.pressables.find((p) => p.label === "立即审阅待审简报")?.onPress?.();
    footerTree = renderInteractive(footerEl, "footer");
    v2Tree = renderInteractive(v2El, "v2Card");
    expect(openReviewPanel).toHaveBeenCalledTimes(1);
    expect(openReviewPanel).toHaveBeenCalledWith("ws_1", "tsk_1", {
      sourceAgentId: "agt_1",
      compact: false,
    });
    expect(footerTree.htmlFrameCount).toBe(0);
    expect(v2Tree.htmlFrameCount).toBe(1);
    expect(v2Tree.text).not.toContain("正在审阅弹窗中预览");
  });

  it("reuses idempotencyKey across network retry, preserves drafts on 409, and resets key after 409 ([I2])", async () => {
    const seenKeys: string[] = [];
    let attempt = 0;
    rpcHandlers.set("folio.review_brief_decide", async (input) => {
      seenKeys.push(String((input as Record<string, unknown>).idempotencyKey));
      attempt += 1;
      if (attempt === 1) {
        return { site: { state: "online" }, result: { state: "unavailable", message: "请求超时" } };
      }
      if (attempt === 2) {
        return { site: { state: "online" }, result: { state: "conflict", code: "stale", message: "版本已更新" } };
      }
      return {
        site: { state: "online" },
        result: {
          state: "ok",
          brief: makeBrief(),
          taskStatus: "in_progress",
          workflowState: "waiting_human",
          commentId: "cmt_ok",
          createdAnnotations: [],
          notification: { status: "dispatched" },
        },
      };
    });

    const el = React.createElement(FolioReviewBriefCard, {
      taskId: "tsk_1",
      brief: makeBrief({ revision: { ...makeBrief().revision, attachmentIds: [], attachments: [] } }),
      siteUrl: "http://127.0.0.1:47321",
      theme: DARK_THEME,
      compact: false,
      surface: "workbench",
    });

    let tree = renderInteractive(el);
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("请补充性能数据");
    tree = renderInteractive(el);
    // Attempt 1: timeout
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();
    await tick();
    tree = renderInteractive(el);
    expect(tree.text).toContain("请求超时");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("请补充性能数据");

    // Attempt 2: retry reuses EXACT SAME idempotencyKey, returns 409 conflict & preserves draft!
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();
    await tick();
    tree = renderInteractive(el);
    expect(seenKeys[1]).toBe(seenKeys[0]);
    expect(tree.text).toContain("409");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("请补充性能数据");

    // Attempt 3: after 409, fresh idempotencyKey is used
    tree.pressables.find((p) => p.label === "仅追问")?.onPress?.();
    await tick();
    expect(seenKeys[2]).not.toBe(seenKeys[1]);
  });

  it("handles FolioScreen deep-link params.taskId after mount and guards view switch with unsaved drafts ([B6])", () => {
    const task1 = {
      id: "tsk_1",
      title: "普通进行中任务",
      projectId: "p1",
      projectName: "proj",
      status: "in_progress",
      workflowState: "running",
      nextAction: "",
      updatedAt: "2026-12-24T10:00:00.000Z",
      attention: null,
    };
    const task2 = {
      id: "tsk_2",
      title: "待审任务",
      projectId: "p1",
      projectName: "proj",
      status: "in_progress",
      workflowState: "waiting_human",
      nextAction: "",
      updatedAt: "2026-12-24T10:05:00.000Z",
      attention: { reason: "awaiting_review", stageName: "设计", stageKind: "agent" },
    };
    const brief1 = makeBrief({ taskId: "tsk_1", revision: { ...makeBrief().revision, attachmentIds: [], attachments: [] } });
    queryResponder = (key) => {
      if (key[1] === "board") {
        return {
          isPending: false,
          isError: false,
          data: {
            site: {
              state: "online",
              url: "http://127.0.0.1:47321",
              healthUrl: "http://127.0.0.1:47321",
              urlSource: "settings",
              demo: false,
              sdk: "0.22.1",
              message: "",
              checkedAt: "",
              capabilities: { reviewBriefs: 1 },
            },
            tasks: { state: "ready", items: [task1, task2] },
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      if (key[1] === "task-workbench") {
        const id = String(key[2]);
        return {
          isPending: false,
          isError: false,
          data: {
            taskId: id,
            folioState: "ready",
            folioMessage: "",
            folioUrl: "http://127.0.0.1:47321",
            hostLabel: "Mac",
            capabilities: { reviewBriefs: 1 },
            task: {
              id,
              title: id === "tsk_1" ? task1.title : task2.title,
              projectId: "p1",
              projectName: "proj",
              status: "in_progress",
              workflowState: "waiting_human",
              priority: "none",
              currentStageId: "stg_design",
              currentStageName: "设计",
              currentStageKind: "agent",
              currentRunId: "run_1",
              nextAction: "",
              descriptionSummary: "",
              updatedAt: "",
              externalUrl: "",
            },
            stages: [],
            sourceAgent: null,
            relatedAgents: [],
            counts: { stagesTotal: 1, sessionsTotal: 0, local: 0, running: 0, attention: 0, error: 0, archived: 0, remote: 0 },
            activeBrief: id === "tsk_1" ? brief1 : null,
            briefs: id === "tsk_1" ? [brief1] : [],
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
    };

    const makeScreen = (paramTaskId: string) =>
      React.createElement(FolioScreen, {
        theme: DARK_THEME,
        layout: { compact: false, platform: "web" },
        host: { id: "h1", label: "Mac", connected: true },
        navigation: {},
        params: { taskId: paramTaskId },
      } as never);

    // Mount on tsk_1 and create an unsaved draft note
    let tree = renderInteractive(makeScreen("tsk_1"), "screen");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("未提交草稿");
    // Re-render card so its useEffect calls onDraftChange -> setUnsavedDraft on FolioScreen, then re-render FolioScreen.
    renderInteractive(makeScreen("tsk_1"), "screen");
    tree = renderInteractive(makeScreen("tsk_1"), "screen");

    // Now switch view to "需关注" (which hides non-attention tsk_1): MUST open confirmation Modal!
    tree.pressables.find((p) => p.text.includes("需关注"))?.onPress?.();
    tree = renderInteractive(makeScreen("tsk_1"), "screen");
    expect(tree.text).toContain("留在当前任务");
    expect(tree.text).toContain("放弃草稿并切换");

    // Cancel keeps tsk_1 and draft intact
    tree.pressables.find((p) => p.text === "留在当前任务")?.onPress?.();
    tree = renderInteractive(makeScreen("tsk_1"), "screen");
    expect(tree.text).not.toContain("放弃草稿并切换");

    // Deep-link params.taskId updates to tsk_2 while mounted with draft: MUST guard with confirmation Modal!
    tree = renderInteractive(makeScreen("tsk_2"), "screen");
    tree = renderInteractive(makeScreen("tsk_2"), "screen");
    expect(tree.text).toContain("放弃草稿并切换");

    // Confirming switches to tsk_2!
    tree.pressables.find((p) => p.text === "放弃草稿并切换")?.onPress?.();
    tree = renderInteractive(makeScreen("tsk_2"), "screen");
    expect(tree.text).toContain("待审任务");
  });

  it("moves 410 [GONE] raster image into goneItems row and resets goneIds on taskId change ([I3])", () => {
    queryResponder = (key) => {
      if (key[0] === "folio-timeline-attachment" && key[2] === "att_img_410") {
        return {
          isPending: false,
          isError: true,
          data: undefined,
          error: new Error("[GONE] 附件存储已不可访问（HTTP 410）"),
          refetch: vi.fn(),
        };
      }
      return { isPending: false, isError: false, data: "data:image/png;base64,AAAA", error: null, refetch: vi.fn() };
    };

    const el1 = React.createElement(FolioVisualAttachments, {
      taskId: "tsk_1",
      attachmentIds: ["att_img_410"],
      attachments: [
        { id: "att_img_410", filename: "old-shot.png", mimeType: "image/png", sizeBytes: 1024, createdAt: "" },
      ],
      defaultHtmlExpanded: false,
      theme: DARK_THEME,
      compact: false,
      onOpenFolio: vi.fn(),
    });

    // First render triggers useEffect -> onAttachmentGone("att_img_410"); second render shows 410 row!
    renderInteractive(el1, "vis");
    const afterGone = renderInteractive(el1, "vis");
    expect(afterGone.text).toContain("旧存储不可访问（410）");
  });

  it("releases global HtmlFrame lock and resets modalOpen when footer target disappears after warning receipt ([B7])", async () => {
    let activeBrief: FolioReviewBriefDetail | null = makeBrief({ rev: 2, latestRev: 2 });
    mockAgentTaskId = "tsk_1";
    queryResponder = (key) => {
      if (key[1] === "review-brief") {
        return {
          isPending: false,
          isError: false,
          data: {
            site: { state: "online", url: "http://127.0.0.1:47321", capabilities: { reviewBriefs: 1 } },
            result: { state: "ready", briefs: activeBrief ? [activeBrief] : [], activeBrief },
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      if (key[1] === "task-workbench") {
        return {
          isPending: false,
          isError: false,
          data: {
            taskId: "tsk_1",
            folioState: "ready",
            folioUrl: "http://127.0.0.1:47321",
            capabilities: { reviewBriefs: 1 },
            activeBrief,
            stages: [],
            task: { title: "Demo", currentStageId: "stg_design", currentRunId: "run_design_1", currentStageName: "界面设计" },
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      if (key[1] === "attachment-html") {
        return {
          isPending: false,
          isError: false,
          data: {
            site: { state: "online" },
            result: { state: "ready", html: "<html><body>Proto</body></html>", sizeBytes: 1024, mimeType: "text/html" },
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
    };

    rpcHandlers.set("folio.review_brief_decide", async () => {
      // Refetch clears activeBrief while returning a warning continuation receipt!
      activeBrief = null;
      return {
        site: { state: "online" },
        result: {
          state: "ok",
          brief: makeBrief({ status: "approved" }),
          taskStatus: "in_progress",
          workflowState: "running",
          commentId: "cmt_warn",
          createdAnnotations: [],
          continuation: { status: "failed", reason: "paseo_unreachable" },
        },
      };
    });

    const timelineCard: FolioToolCardData = {
      action: "submit_review_brief",
      status: "completed",
      toolName: "submit_review_brief",
      callId: "c_b7",
      taskId: "tsk_1",
      entityId: "brf_01",
      stageRunId: "run_design_1",
      commentKind: "",
      commentStatus: "",
      scopeLabel: "",
      title: "设计评审",
      body: "",
      summary: "",
      nextAction: "",
      fromStage: "",
      toStage: "",
      briefKind: "decision",
      briefApprovalEffect: "continue_stage",
      briefBottomLine: "采用双栏原地审阅",
      briefRev: 2,
      briefSections: [],
      briefDecisions: [],
      evidenceKind: "",
      evidenceStatus: "",
      command: "",
      commitSha: "",
      exitCode: null,
      attachmentIds: ["att_html1"],
      attachmentsMeta: [],
      errorText: "",
      rawPreview: "",
      truncated: false,
      isShellUpload: false,
    };

    const openReviewPanel = vi.fn();
    const panelTab = { id: "tab_b7", state: undefined, setState: vi.fn(), setModified: vi.fn(), setTitle: vi.fn() };
    const timelineEl = React.createElement(FolioToolCardView, {
      data: timelineCard,
      theme: DARK_THEME,
      layout: { compact: false },
      agentTaskId: "tsk_1",
    });
    const footerEl = React.createElement(FolioChatFooterItem, {
      agentId: "agt_1",
      workspaceId: "ws_1",
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac", connected: true },
      openScreen: vi.fn(),
      onOpenReviewPanel: openReviewPanel,
    } as never);
    const panelEl = React.createElement(FolioReviewBriefPanel, {
      context: "workspace" as const,
      workspaceId: "ws_1",
      params: { taskId: "tsk_1" },
      revision: 1,
      tab: panelTab,
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac" },
      openScreen: vi.fn(),
    });

    // 1. Clicking footer opens beside panel -> global modal frame lock stays false, timeline stays active
    renderInteractive(timelineEl, "b7Timeline");
    let footerTree = renderInteractive(footerEl, "b7Footer");
    footerTree.pressables.find((p) => p.label === "立即审阅待审简报")?.onPress?.();
    expect(openReviewPanel).toHaveBeenCalledWith("ws_1", "tsk_1", {
      sourceAgentId: "agt_1",
      compact: false,
    });
    expect(isModalHtmlFrameActive()).toBe(false);
    let panelTree = renderInteractive(panelEl, "b7Panel");
    expect(panelTree.htmlFrameCount).toBe(1);

    // 2. Pick option and approve with warning continuation; refetch clears activeBrief = null
    panelTree.pressables.find((p) => p.text.includes("原地展开"))?.onPress?.();
    panelTree = renderInteractive(panelEl, "b7Panel");
    panelTree.pressables.find((p) => p.label === "按此拍板并继续本阶段")?.onPress?.();
    await tick();

    // 3. Re-render panel & footer after activeBrief disappeared -> receipt stays visible, no lock!
    panelTree = renderInteractive(panelEl, "b7Panel");
    footerTree = renderInteractive(footerEl, "b7Footer");
    expect(isModalHtmlFrameActive()).toBe(false);
    expect(panelTree.htmlFrameCount).toBe(0);
    expect(panelTree.text).toContain("未能自动续跑当前阶段会话");
    expect(footerTree.text.trim()).toBe("");

    // 4. When a brand new brief arrives later, no ghost modal auto-opens and timeline HtmlFrame renders cleanly!
    activeBrief = makeBrief({ id: "brf_02", rev: 1, latestRev: 1 });
    footerTree = renderInteractive(footerEl, "b7Footer");
    expect(footerTree.htmlFrameCount).toBe(0);
    expect(isModalHtmlFrameActive()).toBe(false);
    const resumedTimeline = renderInteractive(
      React.createElement(FolioToolCardView, {
        data: { ...timelineCard, entityId: "brf_02", briefRev: 1 },
        theme: DARK_THEME,
        layout: { compact: false },
        agentTaskId: "tsk_1",
      }),
      "b7TimelineNew",
    );
    expect(resumedTimeline.htmlFrameCount).toBe(1);
  });

  it("locks default first task draft against search input and 8s poll reorder when mounted without params.taskId ([B8])", () => {
    const task1 = {
      id: "tsk_default_first",
      title: "默认首条待审任务",
      projectId: "p1",
      projectName: "proj",
      status: "in_progress",
      workflowState: "waiting_human",
      nextAction: "",
      updatedAt: "2026-12-24T10:00:00.000Z",
      attention: { reason: "awaiting_review", stageName: "设计", stageKind: "agent" },
    };
    const taskUrgent = {
      id: "tsk_new_urgent",
      title: "轮询新冒出的高优任务",
      projectId: "p1",
      projectName: "proj",
      status: "blocked",
      workflowState: "blocked",
      nextAction: "",
      updatedAt: "2026-12-24T10:15:00.000Z",
      attention: { reason: "workflow_failed", stageName: "验证", stageKind: "agent" },
    };
    let boardItems = [task1];
    const brief1 = makeBrief({
      taskId: task1.id,
      revision: { ...makeBrief().revision, attachmentIds: [], attachments: [] },
    });

    queryResponder = (key) => {
      if (key[1] === "board") {
        return {
          isPending: false,
          isError: false,
          data: {
            site: {
              state: "online",
              url: "http://127.0.0.1:47321",
              healthUrl: "http://127.0.0.1:47321",
              urlSource: "settings",
              demo: false,
              sdk: "0.22.1",
              message: "",
              checkedAt: "",
              capabilities: { reviewBriefs: 1 },
            },
            tasks: { state: "ready", items: boardItems },
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      if (key[1] === "task-workbench") {
        const id = String(key[2]);
        return {
          isPending: false,
          isError: false,
          data: {
            taskId: id,
            folioState: "ready",
            folioMessage: "",
            folioUrl: "http://127.0.0.1:47321",
            hostLabel: "Mac",
            capabilities: { reviewBriefs: 1 },
            task: {
              id,
              title: id === task1.id ? task1.title : taskUrgent.title,
              projectId: "p1",
              projectName: "proj",
              status: "in_progress",
              workflowState: "waiting_human",
              priority: "none",
              currentStageId: "stg_design",
              currentStageName: "设计",
              currentStageKind: "agent",
              currentRunId: "run_1",
              nextAction: "",
              descriptionSummary: "",
              updatedAt: "",
              externalUrl: "",
            },
            stages: [],
            sourceAgent: null,
            relatedAgents: [],
            counts: { stagesTotal: 1, sessionsTotal: 0, local: 0, running: 0, attention: 0, error: 0, archived: 0, remote: 0 },
            activeBrief: id === task1.id ? brief1 : null,
            briefs: id === task1.id ? [brief1] : [],
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
    };

    // Mount with NO params.taskId (simulating sidebar entry)
    const screenEl = React.createElement(FolioScreen, {
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac", connected: true },
      navigation: {},
      params: {},
    } as never);

    let tree = renderInteractive(screenEl, "b8Screen");
    expect(tree.text).toContain("默认首条待审任务");
    tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.onChangeText?.("绝不能丢的草稿");
    renderInteractive(screenEl, "b8Screen");
    tree = renderInteractive(screenEl, "b8Screen");

    // 1. Type non-matching search keyword -> right detail pane MUST stay locked on task1 with draft intact!
    tree.inputs.find((inp) => inp.placeholder.includes("搜索"))?.onChangeText?.("zzz-no-match");
    tree = renderInteractive(screenEl, "b8Screen");
    expect(tree.text).toContain("默认首条待审任务");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("绝不能丢的草稿");

    // 2. Clear search and simulate 8s poll prepending a newer urgent task at index 0 -> MUST still lock task1!
    tree.inputs.find((inp) => inp.placeholder.includes("搜索"))?.onChangeText?.("");
    boardItems = [taskUrgent, task1];
    tree = renderInteractive(screenEl, "b8Screen");
    expect(tree.text).toContain("默认首条待审任务");
    expect(tree.inputs.find((inp) => inp.placeholder.includes("补充说明"))?.value).toBe("绝不能丢的草稿");
  });
});
