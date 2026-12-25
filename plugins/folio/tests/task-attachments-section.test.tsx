import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FolioBoardTask } from "../shared/contract.js";
import type { FolioReviewBriefAttachment, FolioReviewBriefDetail } from "../shared/review-brief.js";
import type { FolioTaskDetailOutput } from "../shared/task-detail.js";

// Lightweight stateful hook engine so lightbox open/switch interactions and Rules-of-Hooks
// consistency across re-renders (e.g. taskId "" -> "tsk_test" -> "") can be verified.
type HookSlot =
  | { kind: "state"; value: unknown; setter: (next: unknown) => void }
  | { kind: "ref"; current: unknown }
  | { kind: "memo"; value: unknown }
  | { kind: "effect"; deps: unknown[] | undefined; cleanup?: () => void };

const hookStore = new Map<string, HookSlot[]>();
const renderHookCounts = new Map<string, number>();
let currentInstancePath = "root";
let currentHookIndex = 0;

function resetHookEngine() {
  for (const slots of hookStore.values()) {
    for (const slot of slots) {
      if (slot.kind === "effect" && slot.cleanup) slot.cleanup();
    }
  }
  hookStore.clear();
  renderHookCounts.clear();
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
    useMemo: (fn: () => unknown) => {
      const slots = hookStore.get(currentInstancePath) ?? [];
      hookStore.set(currentInstancePath, slots);
      const idx = currentHookIndex++;
      const value = fn();
      if (idx >= slots.length) {
        slots[idx] = { kind: "memo", value };
      } else {
        const slot = slots[idx]!;
        if (slot.kind !== "memo") {
          throw new Error(`Hook order mismatch at ${currentInstancePath}[${idx}]: expected memo, got ${slot.kind}`);
        }
        slot.value = value;
      }
      return value;
    },
    useCallback: (fn: unknown) => fn,
    useEffect: () => {},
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

let queryResponder: (queryKey: unknown[]) => {
  isPending: boolean;
  isError: boolean;
  isFetching?: boolean;
  data: unknown;
  error: unknown;
  refetch: () => void;
} = () => ({ isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() });

vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: { queryKey: unknown[] }) => queryResponder(opts.queryKey),
  useMutation: () => ({ isPending: false, mutate: vi.fn() }),
  useQueryClient: () => ({ invalidateQueries: vi.fn(async () => {}) }),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: vi.fn(async () => {}),
  useAgent: (_id: string, selector: (agent: { labels?: Record<string, string> }) => unknown) => selector({}),
  useAgents: () => [],
  useRpc: () => async () => ({}),
  useWorkspaceLayout: () => ({}),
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
  copyText: vi.fn(async () => {}),
}));

import {
  resolveOrdinaryTaskActions,
  selectStandaloneTaskAttachments,
} from "../client/review-brief-logic.js";
import { FolioTaskDetailPane } from "../client/screen-detail.js";

const LIGHT_THEME = {
  colors: {
    surface0: "#FFFFFF",
    surface1: "#F5F7FA",
    surface2: "#EBEEF2",
    border: "#D8DEE6",
    foreground: "#111827",
    foregroundMuted: "#6B7280",
    accent: "#16A34A",
    accentForeground: "#FFFFFF",
    statusSuccess: "#16A34A",
    statusWarning: "#D97706",
    statusDanger: "#DC2626",
  },
  fontSize: { sm: 12, base: 14, lg: 18, xl: 20, "2xl": 24, "3xl": 28, "4xl": 32, content: 14, code: 12 },
};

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

function makeAttachment(overrides: Partial<FolioReviewBriefAttachment> & { id: string }): FolioReviewBriefAttachment {
  return {
    filename: `${overrides.id}.png`,
    mimeType: "image/png",
    sizeBytes: 12_000,
    createdAt: "2026-12-25T00:00:00Z",
    ...overrides,
  };
}

function makeDetail(overrides: Partial<FolioTaskDetailOutput> = {}): FolioTaskDetailOutput {
  return {
    taskId: "tsk_test",
    folioState: "ready",
    folioMessage: "",
    folioUrl: "http://127.0.0.1:47321",
    hostLabel: "Mac",
    capabilities: { reviewBriefs: 1, adminAccept: true },
    task: {
      id: "tsk_test",
      title: "测试任务",
      projectId: "prj_1",
      projectName: "proj",
      status: "in_progress",
      workflowState: "running",
      priority: "medium",
      currentStageId: "stg_1",
      currentStageName: "实现",
      currentStageKind: "agent",
      currentRunId: "run_1",
      nextAction: "继续推进",
      descriptionSummary: "任务描述",
      updatedAt: "2026-12-25T00:00:00Z",
      externalUrl: "",
    },
    stages: [
      {
        id: "stg_1",
        position: 0,
        name: "实现",
        kind: "agent",
        status: "active",
        roleName: "",
        archived: false,
        isCurrent: true,
        runs: [],
      },
    ],
    sourceAgent: null,
    relatedAgents: [],
    counts: { stagesTotal: 1, sessionsTotal: 0, local: 0, running: 0, attention: 0, error: 0, archived: 0, remote: 0 },
    attachments: [],
    ...overrides,
  };
}

function makePendingBrief(
  attachmentIds: string[],
  attachments: FolioReviewBriefAttachment[],
): FolioReviewBriefDetail {
  return {
    id: "brf_pending",
    taskId: "tsk_test",
    taskStageId: "stg_1",
    stageName: "审阅",
    stagePosition: 0,
    kind: "decision",
    latestRev: 1,
    rev: 1,
    status: "pending_review",
    activeRunId: "run_1",
    approvalEffect: "complete_stage",
    title: "设计评审",
    bottomLine: "请确认方案",
    decisionCount: 1,
    openAnnotationCount: 0,
    totalAnnotationCount: 0,
    createdAt: "",
    updatedAt: "",
    revision: {
      briefId: "brf_pending",
      rev: 1,
      stageRunId: "run_1",
      approvalEffect: "complete_stage",
      title: "设计评审",
      bottomLine: "请确认方案",
      sections: [],
      decisions: [
        {
          id: "d1",
          prompt: "选一个",
          options: [{ id: "o1", label: "方案 A", recommended: true, pros: [], cons: [] }],
        },
      ],
      attachmentIds,
      attachments,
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
    revisions: [],
    annotations: [],
  };
}

interface RenderedSnapshot {
  text: string;
  views: Array<{ style: Record<string, unknown>; text: string }>;
  modals: Array<{ title: string; text: string }>;
  pressables: Array<{ label: string; text: string; onPress?: () => void }>;
  htmlFrameCount: number;
}

function renderTree(element: React.ReactElement, rootPath = "root"): RenderedSnapshot {
  const views: RenderedSnapshot["views"] = [];
  const modals: RenderedSnapshot["modals"] = [];
  const pressables: RenderedSnapshot["pressables"] = [];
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
        const count = currentHookIndex;
        const previousCount = renderHookCounts.get(compPath);
        if (previousCount !== undefined && previousCount !== count) {
          throw new Error(
            `Rendered ${count > previousCount ? "more" : "fewer"} hooks than during the previous render at ${compPath} (${previousCount} -> ${count})`,
          );
        }
        renderHookCounts.set(compPath, count);
        currentInstancePath = prevPath;
        currentHookIndex = prevIndex;
        return walk(rendered, compPath);
      }
      const tag = typeof type === "string" ? type : "Node";
      if (tag === "HtmlFrame") htmlFrameCount += 1;
      const inner = walk(props.children as React.ReactNode, `${path}/${tag}${keyPart}`);
      if (tag === "View") {
        const style =
          props.style && typeof props.style === "object" && !Array.isArray(props.style)
            ? (props.style as Record<string, unknown>)
            : {};
        views.push({ style, text: inner });
      }
      if (tag === "Modal") {
        modals.push({ title: String(props.title ?? ""), text: inner });
      }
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
  return { text, views, modals, pressables, htmlFrameCount };
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count += 1;
    pos += needle.length;
  }
  return count;
}

function mockDetailQuery(detail: FolioTaskDetailOutput) {
  queryResponder = (key) => {
    if (key[1] === "task-workbench") {
      return {
        isPending: false,
        isError: false,
        data: detail,
        error: null,
        refetch: vi.fn(),
      };
    }
    if (key[0] === "folio-timeline-attachment") {
      return {
        isPending: false,
        isError: false,
        data: "data:image/png;base64,iVBORw0KGgo=",
        error: null,
        refetch: vi.fn(),
      };
    }
    return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
  };
}

beforeEach(() => {
  resetHookEngine();
  queryResponder = () => ({ isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() });
});

describe("selectStandaloneTaskAttachments and resolveOrdinaryTaskActions", () => {
  it("does not trigger warning ordinary action card solely because attachments exist", () => {
    const detail = makeDetail({
      attachments: [makeAttachment({ id: "att_1", filename: "shot-1.png" })],
    });
    const plan = resolveOrdinaryTaskActions({
      detail,
      boardTask: null,
      capabilities: { reviewBriefs: 1, adminAccept: true },
    });

    expect(plan.showCard).toBe(false);
    expect(plan.reasonLabel).toBe("");
  });

  it("returns all deduplicated attachments for done/closed and ordinary no-attention tasks", () => {
    const att1 = makeAttachment({ id: "att_1", filename: "before.png" });
    const att2 = makeAttachment({ id: "att_2", filename: "after.png" });
    const dup = makeAttachment({ id: "att_1", filename: "before.png" });
    const detail = makeDetail({
      task: {
        ...makeDetail().task!,
        status: "done",
        workflowState: "completed",
      },
      attachments: [att1, att2, dup],
    });

    const selected = selectStandaloneTaskAttachments({
      detail,
      activePendingBrief: null,
      ordinaryCardShowsAttachments: false,
    });
    expect(selected.map((a) => a.id)).toEqual(["att_1", "att_2"]);
  });

  it("excludes attachments already shown by activePendingBrief via attachmentIds or attachments array", () => {
    const attBriefId = makeAttachment({ id: "att_brief_id", filename: "brief-1.png" });
    const attBriefObj = makeAttachment({ id: "att_brief_obj", filename: "brief-2.png" });
    const attExtra = makeAttachment({ id: "att_extra", filename: "extra.png" });
    const brief = makePendingBrief(["att_brief_id"], [attBriefObj]);
    const detail = makeDetail({
      activeBrief: brief,
      attachments: [attBriefId, attBriefObj, attExtra],
    });

    const selected = selectStandaloneTaskAttachments({
      detail,
      activePendingBrief: brief,
      ordinaryCardShowsAttachments: false,
    });
    expect(selected.map((a) => a.id)).toEqual(["att_extra"]);

    // When all task attachments are already in the active brief, return empty list.
    const allInBrief = selectStandaloneTaskAttachments({
      detail: makeDetail({ activeBrief: brief, attachments: [attBriefId, attBriefObj] }),
      activePendingBrief: brief,
      ordinaryCardShowsAttachments: false,
    });
    expect(allInBrief).toEqual([]);
  });

  it("returns empty when ordinaryCardShowsAttachments is true and no pending brief exists", () => {
    const detail = makeDetail({
      attachments: [makeAttachment({ id: "att_1" })],
    });
    expect(
      selectStandaloneTaskAttachments({
        detail,
        activePendingBrief: null,
        ordinaryCardShowsAttachments: true,
      }),
    ).toEqual([]);
  });
});

describe("FolioTaskDetailPane attachment coverage and neutral presentation", () => {
  it("renders neutral 任务附件 section with image gallery and lightbox on done/closed tasks", () => {
    for (const status of ["done", "closed"] as const) {
      resetHookEngine();
      const att1 = makeAttachment({ id: "att_a", filename: "archive-a.png" });
      const att2 = makeAttachment({ id: "att_b", filename: "archive-b.png" });
      const attSvg = makeAttachment({ id: "att_s", filename: "diagram.svg", mimeType: "image/svg+xml" });
      const detail = makeDetail({
        task: {
          ...makeDetail().task!,
          status,
          workflowState: status === "done" ? "completed" : "closed",
        },
        attachments: [att1, att2, attSvg],
      });
      mockDetailQuery(detail);

      const el = React.createElement(FolioTaskDetailPane, {
        theme: DARK_THEME,
        compact: false,
        hostId: "h1",
        siteUrl: "http://127.0.0.1:47321",
        boardTask: null,
        taskId: "tsk_test",
      });

      let snap = renderTree(el);
      expect(snap.text).toContain("任务附件（3）");
      expect(snap.text).toContain("archive-a.png");
      expect(snap.text).toContain("archive-b.png");
      expect(snap.text).toContain("diagram.svg");
      expect(snap.text).toContain("SVG 不开放内联预览");
      expect(snap.text).not.toContain("需关注：任务附件");

      const sectionView = snap.views.find((v) => v.text.includes("任务附件（3）") && v.style.borderRadius === 10);
      expect(sectionView?.style.borderColor).toBe(DARK_THEME.colors.border);
      expect(sectionView?.style.borderLeftWidth).toBeUndefined();

      // Clicking an image opens the lightbox modal with A/B comparison controls.
      const openImgBtn = snap.pressables.find((p) => p.label.includes("archive-a.png"));
      expect(openImgBtn?.onPress).toBeTypeOf("function");
      openImgBtn?.onPress?.();
      snap = renderTree(el);
      expect(snap.modals.length).toBeGreaterThan(0);
      expect(snap.modals[0]?.text).toContain("并排对比");
    }
  });

  it("deduplicates activePendingBrief attachments and displays remaining standalone task attachments", () => {
    const attBrief = makeAttachment({ id: "att_brief", filename: "in-brief.png" });
    const attBriefHtml = makeAttachment({ id: "att_html", filename: "mock.html", mimeType: "text/html" });
    const attExtra = makeAttachment({ id: "att_extra", filename: "standalone-extra.png" });
    const attExtraHtml = makeAttachment({ id: "att_extra_html", filename: "extra.html", mimeType: "text/html" });
    const brief = makePendingBrief(["att_brief", "att_html"], [attBrief, attBriefHtml]);

    mockDetailQuery(
      makeDetail({
        activeBrief: brief,
        briefs: [brief],
        attachments: [attBrief, attBriefHtml, attExtra, attExtraHtml],
      }),
    );

    const el = React.createElement(FolioTaskDetailPane, {
      theme: LIGHT_THEME,
      compact: true,
      hostId: "h1",
      siteUrl: "http://127.0.0.1:47321",
      boardTask: null,
      taskId: "tsk_test",
    });

    const snap = renderTree(el);
    expect(snap.text).toContain("其他任务附件（2）");
    expect(countOccurrences(snap.text, "in-brief.png")).toBe(1);
    expect(countOccurrences(snap.text, "standalone-extra.png")).toBe(1);
    expect(snap.text).toContain("extra.html");
    // Standalone HTML stays collapsed by default so it never mounts a second HtmlFrame alongside the brief.
    expect(snap.htmlFrameCount).toBeLessThanOrEqual(1);
  });

  it("renders zero standalone attachment section when all task attachments are already in activePendingBrief", () => {
    const attBrief = makeAttachment({ id: "att_brief", filename: "only-in-brief.png" });
    const brief = makePendingBrief(["att_brief"], [attBrief]);
    mockDetailQuery(
      makeDetail({
        activeBrief: brief,
        briefs: [brief],
        attachments: [attBrief],
      }),
    );

    const snap = renderTree(
      React.createElement(FolioTaskDetailPane, {
        theme: DARK_THEME,
        compact: false,
        hostId: "h1",
        siteUrl: "http://127.0.0.1:47321",
        boardTask: null,
        taskId: "tsk_test",
      }),
    );

    expect(snap.text).not.toContain("其他任务附件");
    expect(snap.text).not.toContain("任务附件（");
    expect(countOccurrences(snap.text, "only-in-brief.png")).toBe(1);
  });

  it("shows neutral 任务附件 without warning border for ordinary in-progress task with no attention", () => {
    const att1 = makeAttachment({ id: "att_plain", filename: "plain-shot.png" });
    mockDetailQuery(makeDetail({ attachments: [att1] }));

    const snap = renderTree(
      React.createElement(FolioTaskDetailPane, {
        theme: LIGHT_THEME,
        compact: false,
        hostId: "h1",
        siteUrl: "http://127.0.0.1:47321",
        boardTask: null,
        taskId: "tsk_test",
      }),
    );

    expect(snap.text).toContain("任务附件（1）");
    expect(snap.text).toContain("plain-shot.png");
    expect(snap.text).not.toContain("需关注：任务附件");
    const sectionView = snap.views.find((v) => v.text.includes("任务附件（1）") && v.style.borderRadius === 10);
    expect(sectionView?.style.borderColor).toBe(LIGHT_THEME.colors.border);
    expect(sectionView?.style.borderLeftWidth).toBeUndefined();
    // Next action callout remains neutral and intact.
    expect(snap.text).toContain("下一步指引");
  });

  it("keeps approval buttons and neutral 任务附件 visible without duplication on attention ordinary tasks", () => {
    const att1 = makeAttachment({ id: "att_att", filename: "review-shot.png" });
    const boardTask: FolioBoardTask = {
      id: "tsk_test",
      title: "待审批普通任务",
      projectId: "prj_1",
      projectName: "proj",
      status: "awaiting_review",
      workflowState: "waiting_human",
      nextAction: "",
      updatedAt: "2026-12-25T00:00:00Z",
      attention: { reason: "awaiting_review", stageName: "实现", stageKind: "agent" },
    };
    mockDetailQuery(
      makeDetail({
        task: {
          ...makeDetail().task!,
          status: "awaiting_review",
          workflowState: "waiting_human",
        },
        attachments: [att1],
      }),
    );

    const snap = renderTree(
      React.createElement(FolioTaskDetailPane, {
        theme: DARK_THEME,
        compact: false,
        hostId: "h1",
        siteUrl: "http://127.0.0.1:47321",
        boardTask,
        taskId: "tsk_test",
      }),
    );

    expect(snap.text).toContain("批准通过");
    expect(snap.text).toContain("任务附件（1）");
    expect(countOccurrences(snap.text, "review-shot.png")).toBe(1);
    const sectionView = snap.views.find((v) => v.text.includes("任务附件（1）") && v.style.borderRadius === 10);
    expect(sectionView?.style.borderColor).toBe(DARK_THEME.colors.border);
  });

  it("renders zero placeholder when task has no attachments across in_progress, done, and closed", () => {
    for (const status of ["in_progress", "done", "closed"] as const) {
      resetHookEngine();
      mockDetailQuery(
        makeDetail({
          task: {
            ...makeDetail().task!,
            status,
            workflowState: status === "done" ? "completed" : status === "closed" ? "closed" : "running",
          },
          attachments: [],
        }),
      );

      const snap = renderTree(
        React.createElement(FolioTaskDetailPane, {
          theme: DARK_THEME,
          compact: false,
          hostId: "h1",
          siteUrl: "http://127.0.0.1:47321",
          boardTask: null,
          taskId: "tsk_test",
        }),
      );

      expect(snap.text).not.toContain("任务附件");
      expect(snap.text).not.toContain("其他任务附件");
    }
  });

  it("keeps hook count stable across same-instance taskId transitions (\"\" -> \"tsk_test\" -> \"\")", () => {
    const att1 = makeAttachment({ id: "att_switch", filename: "switch-shot.png" });
    mockDetailQuery(makeDetail({ attachments: [att1] }));

    const makePane = (taskId: string) =>
      React.createElement(FolioTaskDetailPane, {
        theme: DARK_THEME,
        compact: false,
        hostId: "h1",
        siteUrl: "http://127.0.0.1:47321",
        boardTask: null,
        taskId,
      });

    const emptyFirst = renderTree(makePane(""), "same-instance");
    expect(emptyFirst.text).toContain("从左侧选择一个任务查看阶段脉络与关联会话");

    const selected = renderTree(makePane("tsk_test"), "same-instance");
    expect(selected.text).toContain("任务附件（1）");
    expect(selected.text).toContain("switch-shot.png");

    const emptyAgain = renderTree(makePane(""), "same-instance");
    expect(emptyAgain.text).toContain("从左侧选择一个任务查看阶段脉络与关联会话");
  });
});
