import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import type { FolioReviewBriefDetail } from "../shared/review-brief.js";
import type { FolioToolCardData } from "../shared/timeline-cards.js";

const mockRpc = vi.fn(async () => ({}));
let mockAgentLabelTaskId = "";
const capturedQueries: Array<{ queryKey: unknown[]; enabled?: boolean }> = [];
let mockQueryResponder: (opts: { queryKey: unknown[]; enabled?: boolean }) => {
  isPending: boolean;
  isError: boolean;
  isFetching?: boolean;
  data: unknown;
  error: unknown;
  refetch: () => void;
} = () => ({ isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() });

let mockSidebarInitialState: unknown = undefined;

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: (init: unknown) => [
      mockSidebarInitialState !== undefined
        ? mockSidebarInitialState
        : typeof init === "function"
          ? (init as () => unknown)()
          : init,
      vi.fn(),
    ],
    useRef: (init: unknown) => ({ current: init }),
    useMemo: (fn: () => unknown) => fn(),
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

vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: { queryKey: unknown[]; enabled?: boolean }) => {
    capturedQueries.push(opts);
    return mockQueryResponder(opts);
  },
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn(async () => {}) }),
}));

let mockSubStatus: "connecting" | "live" | "closed" | "error" = "live";
let mockSubEvent: unknown = null;

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: vi.fn(async () => {}),
  useAgent: (_id: string, selector: (agent: { labels?: Record<string, string> }) => unknown) =>
    selector(mockAgentLabelTaskId ? { labels: { "folio.task_id": mockAgentLabelTaskId } } : {}),
  useAgents: () => [],
  useRpc: () => mockRpc,
  useSubscription: (_contract: unknown, _input: unknown, onEvent: (event: unknown) => void) => {
    if (mockSubEvent !== null) {
      onEvent(mockSubEvent);
    }
    return { status: mockSubStatus };
  },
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
  SidebarRow: (props: Record<string, unknown>) =>
    React.createElement("SidebarRow", props, props.trailing as React.ReactNode),
  ComposerPill: () => null,
  Loading: () => null,
  copyText: vi.fn(async () => {}),
}));

import { FolioChatFooterItem } from "../client/chat-footer.js";
import { FolioReviewBriefCard } from "../client/review-brief-card.js";
import { FolioSidebarItem } from "../client/screen.js";
import { FolioToolCardView } from "../client/timeline-tool-card.js";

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

function renderTree(node: React.ReactNode): { text: string; htmlFrameCount: number } {
  let htmlFrameCount = 0;
  function walk(n: React.ReactNode): string {
    if (n === null || n === undefined || typeof n === "boolean") return "";
    if (typeof n === "string" || typeof n === "number") return String(n);
    if (Array.isArray(n)) return n.map(walk).join("");
    if (React.isValidElement(n)) {
      const type = n.type;
      const props = n.props as Record<string, unknown>;
      if (typeof type === "function") {
        return walk((type as (p: Record<string, unknown>) => React.ReactNode)(props));
      }
      const tag = typeof type === "string" ? type : "Node";
      if (tag === "HtmlFrame") htmlFrameCount += 1;
      const inner = walk(props.children as React.ReactNode);
      return tag === "View" || tag === "Pressable" || tag === "SidebarRow" ? ` ${inner} ` : inner;
    }
    return "";
  }
  return { text: walk(node), htmlFrameCount };
}

function makeBrief(overrides: Partial<FolioReviewBriefDetail> = {}): FolioReviewBriefDetail {
  return {
    id: "brf_01",
    taskId: "tsk_demo",
    taskStageId: "stg_design",
    stageName: "界面设计与确认",
    stagePosition: 1,
    kind: "decision",
    latestRev: 2,
    rev: 2,
    status: "pending_review",
    activeRunId: "run_1",
    approvalEffect: "continue_stage",
    title: "审阅简报",
    bottomLine: "双端复用原生 HtmlFrame 与大图 A/B 对比",
    decisionCount: 1,
    openAnnotationCount: 1,
    totalAnnotationCount: 2,
    createdAt: "",
    updatedAt: "",
    revision: {
      briefId: "brf_01",
      rev: 2,
      stageRunId: "run_1",
      approvalEffect: "continue_stage",
      title: "审阅简报",
      bottomLine: "双端复用原生 HtmlFrame 与大图 A/B 对比",
      sections: [{ id: "s1", heading: "视觉架构", body: "详细设计说明" }],
      decisions: [
        {
          id: "d1",
          prompt: "是否继续本阶段细化？",
          options: [
            { id: "o1", label: "继续本阶段细化", recommended: true, pros: ["更稳妥"], cons: [] },
            { id: "o2", label: "直接推进开发", pros: ["更快"], cons: ["风险略高"] },
          ],
        },
      ],
      attachmentIds: ["att_html1", "att_svg1", "att_deleted1"],
      attachments: [
        { id: "att_html1", filename: "01-workbench.html", mimeType: "text/html", sizeBytes: 2048, createdAt: "" },
        { id: "att_svg1", filename: "arch.svg", mimeType: "image/svg+xml", sizeBytes: 1024, createdAt: "" },
      ],
      changeSummary: "补齐窄屏 44px 热区",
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
      {
        rev: 1,
        stageRunId: "run_1",
        approvalEffect: "continue_stage",
        changeSummary: "v1",
        outcome: "superseded",
        outcomeBy: null,
        outcomeAt: null,
        actorType: "agent",
        actorName: "designer",
        createdAt: "",
      },
      {
        rev: 2,
        stageRunId: "run_1",
        approvalEffect: "continue_stage",
        changeSummary: "v2",
        outcome: null,
        outcomeBy: null,
        outcomeAt: null,
        actorType: "agent",
        actorName: "designer",
        createdAt: "",
      },
    ],
    annotations: [
      {
        id: "bann_1",
        briefId: "brf_01",
        taskId: "tsk_demo",
        shortId: "a1",
        rev: 1,
        anchorType: "section",
        sectionId: "s1",
        sectionHeading: "视觉架构",
        quote: "",
        body: "请确认单帧挂载纪律",
        status: "open",
        submittedMode: "reject",
        submittedCommentId: null,
        addressedInRev: null,
        addressedAt: null,
        addressedBy: null,
        actorType: "agent",
        actorName: "owner",
        createdAt: "",
        updatedAt: "",
      },
    ],
    ...overrides,
  };
}

describe("review brief UI surfaces and single-frame discipline", () => {
  it("renders sidebar attention count badge when > 0 and hides when 0 or offline", () => {
    mockSubStatus = "live";
    mockSubEvent = null;
    mockSidebarInitialState = {
      version: 1,
      state: "ready",
      attentionCount: 2,
      activeCount: 3,
      checkedAt: "2026-12-26T00:00:00.000Z",
      message: "",
      siteUrl: "http://127.0.0.1:47321",
      siteState: "online",
    };
    const withBadge = renderTree(
      React.createElement(FolioSidebarItem, {
        currentScreen: null,
        openScreen: vi.fn(),
        openPopover: vi.fn(),
        theme: DARK_THEME,
        layout: { compact: false, platform: "web" },
        host: { id: "h1", label: "Mac", connected: true },
      } as never),
    );
    expect(withBadge.text).toContain("2");

    mockSubStatus = "live";
    mockSidebarInitialState = {
      version: 2,
      state: "unavailable",
      attentionCount: 0,
      activeCount: 0,
      checkedAt: "2026-12-26T00:00:01.000Z",
      message: "offline",
      siteUrl: "http://127.0.0.1:47321",
      siteState: "offline",
    };
    const offline = renderTree(
      React.createElement(FolioSidebarItem, {
        currentScreen: null,
        openScreen: vi.fn(),
        openPopover: vi.fn(),
        theme: DARK_THEME,
        layout: { compact: false, platform: "web" },
        host: { id: "h1", label: "Mac", connected: true },
      } as never),
    );
    expect(offline.text.trim()).toBe("");
    mockSidebarInitialState = undefined;
  });

  it("renders FolioReviewBriefCard with single HtmlFrame, SVG & deleted fallbacks, and continue_stage CTA", () => {
    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "attachment-html") {
        return {
          isPending: false,
          isError: false,
          data: {
            site: { state: "online" },
            result: { state: "ready", html: "<html><body>Proto</body></html>", sizeBytes: 2048, mimeType: "text/html" },
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
    };

    const rendered = renderTree(
      React.createElement(FolioReviewBriefCard, {
        taskId: "tsk_demo",
        brief: makeBrief(),
        siteUrl: "http://127.0.0.1:47321",
        theme: DARK_THEME,
        compact: false,
        surface: "workbench",
      }),
    );

    expect(rendered.htmlFrameCount).toBe(1);
    expect(rendered.text).toContain("结构化决策简报");
    expect(rendered.text).toContain("双端复用原生 HtmlFrame 与大图 A/B 对比");
    expect(rendered.text).toContain("SVG 不开放内联预览");
    expect(rendered.text).toContain("附件已删除 · att_deleted1");
    expect(rendered.text).toContain("按此拍板并继续本阶段");
    expect(rendered.text).toContain("带批注打回修订");
    expect(rendered.text).toContain("仅追问");
  });

  it("enforces zero RPCs and zero render for FolioChatFooterItem on ordinary non-Folio sessions", () => {
    capturedQueries.length = 0;
    mockAgentLabelTaskId = "";
    const ordinary = renderTree(
      React.createElement(FolioChatFooterItem, {
        agentId: "agt_ordinary",
        workspaceId: "ws_1",
        theme: DARK_THEME,
        layout: { compact: false, platform: "web" },
        host: { id: "h1", label: "Mac", connected: true },
        openScreen: vi.fn(),
      } as never),
    );
    expect(ordinary.text.trim()).toBe("");
    expect(ordinary.htmlFrameCount).toBe(0);
    expect(capturedQueries.every((q) => q.enabled === false)).toBe(true);

    // Folio task session with active pending brief renders single-line footer with ZERO inline HtmlFrame.
    capturedQueries.length = 0;
    mockAgentLabelTaskId = "tsk_demo";
    mockQueryResponder = () => ({
      isPending: false,
      isError: false,
      data: {
        taskId: "tsk_demo",
        folioState: "ready",
        folioUrl: "http://127.0.0.1:47321",
        capabilities: { reviewBriefs: 1 },
        activeBrief: makeBrief(),
        stages: [],
        task: { title: "Demo", currentStageName: "界面设计与确认" },
      },
      error: null,
      refetch: vi.fn(),
    });
    const folioFooter = renderTree(
      React.createElement(FolioChatFooterItem, {
        agentId: "agt_stage",
        workspaceId: "ws_1",
        theme: DARK_THEME,
        layout: { compact: false, platform: "web" },
        host: { id: "h1", label: "Mac", connected: true },
        openScreen: vi.fn(),
      } as never),
    );
    expect(folioFooter.text).toContain("待审简报 v2");
    expect(folioFooter.text).toContain("立即审阅");
    expect(folioFooter.text).toContain("Folio 页 ↗");
    expect(folioFooter.htmlFrameCount).toBe(0);
  });

  it("renders interactive brief in timeline for latest rev and collapses superseded v1 without HtmlFrame", () => {
    const liveBrief = makeBrief();
    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "review-brief") {
        return {
          isPending: false,
          isError: false,
          data: {
            site: { state: "online", url: "http://127.0.0.1:47321", capabilities: { reviewBriefs: 1 } },
            result: { state: "ready", briefs: [liveBrief], activeBrief: liveBrief },
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      if (opts.queryKey[1] === "attachment-html") {
        return {
          isPending: false,
          isError: false,
          data: {
            site: { state: "online" },
            result: { state: "ready", html: "<html><body>Live</body></html>", sizeBytes: 1200, mimeType: "text/html" },
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
    };

    const baseToolCard: FolioToolCardData = {
      action: "submit_review_brief",
      status: "completed",
      toolName: "submit_review_brief",
      callId: "c1",
      taskId: "tsk_demo",
      entityId: "brf_01",
      stageRunId: "run_1",
      commentKind: "",
      commentStatus: "",
      scopeLabel: "",
      title: "审阅简报",
      body: "",
      summary: "",
      nextAction: "",
      fromStage: "",
      toStage: "",
      briefKind: "decision",
      briefApprovalEffect: "continue_stage",
      briefBottomLine: "双端复用原生 HtmlFrame 与大图 A/B 对比",
      briefSections: [],
      briefDecisions: [],
      evidenceKind: "",
      evidenceStatus: "",
      command: "",
      commitSha: "",
      exitCode: null,
      attachmentIds: [],
      attachmentsMeta: [],
      errorText: "",
      rawPreview: "",
      truncated: false,
      isShellUpload: false,
    };

    const activeRendered = renderTree(
      React.createElement(FolioToolCardView, {
        data: baseToolCard,
        theme: DARK_THEME,
        layout: { compact: false },
        agentTaskId: "tsk_demo",
        onOpenFolioScreen: vi.fn(),
      }),
    );
    expect(activeRendered.htmlFrameCount).toBe(1);
    expect(activeRendered.text).toContain("在 Folio 审阅台打开 ↗");
    expect(activeRendered.text).toContain("按此拍板并继续本阶段");

    const supersededRendered = renderTree(
      React.createElement(FolioToolCardView, {
        data: { ...baseToolCard, briefBottomLine: "旧版 v1 的结论" },
        theme: DARK_THEME,
        layout: { compact: false },
        agentTaskId: "tsk_demo",
        onOpenFolioScreen: vi.fn(),
      }),
    );
    expect(supersededRendered.htmlFrameCount).toBe(0);
    expect(supersededRendered.text).toContain("已替代");
    expect(supersededRendered.text).toContain("默认收起不挂载 HtmlFrame");
  });

  it("keeps all new client modules free of DOM globals and raw HTML elements outside web.ts", () => {
    const files = [
      "visual-preview.tsx",
      "review-brief-card.tsx",
      "ordinary-task-panel.tsx",
      "chat-footer.tsx",
      "review-brief-logic.ts",
      "html-sandbox.ts",
    ];
    for (const file of files) {
      const content = readFileSync(resolve("client", file), "utf8");
      expect(content).not.toMatch(/document\.|window\.|localStorage|navigator\.|className=|onClick=/);
      expect(content).not.toMatch(/<(div|span|button|input|textarea|select|a|p|h[1-6])[ />]/);
    }
  });
});
