import React from "react";
import { describe, expect, it, vi } from "vitest";
import {
  FOLIO_TOOL_CARD_KIND,
  FOLIO_TOOL_CARD_TRANSFORMER_ID,
  FOLIO_TOOL_CARD_VERSION,
  type FolioToolCardData,
} from "../shared/timeline-cards.js";

const mockRpc = vi.fn(async () => ({
  site: { state: "online", url: "https://folio.example", healthUrl: "https://folio.example", siteId: "site_a", demo: false, sdk: "1", message: "", checkedAt: "", urlSource: "settings" },
  result: { state: "ready", data: { folioUrl: "https://folio.example", attachments: [] } },
}));

const capturedQueries: Array<{ queryKey: unknown[]; enabled?: boolean; queryFn?: () => Promise<unknown> }> = [];
let configRevision = "rev_a";
let mockQueryResponder: (opts: { queryKey: unknown[]; enabled?: boolean }) => {
  isPending: boolean;
  isError: boolean;
  data: unknown;
  error: unknown;
  refetch: () => void;
} = () => ({ isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() });

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: (init: unknown) => [typeof init === "function" ? (init as () => unknown)() : init, () => {}],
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
}));

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: vi.fn(async () => {}),
  useAgent: () => null,
  useAgents: () => [],
  useRpc: () => mockRpc,
  useSettings: () => ({ status: "ready", revision: configRevision }),
  useWorkspaceLayout: () => ({}),
  defineTranslations: (v: unknown) => v,
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: ({ name }: { name: string }) => React.createElement("Icon", { name }),
  Markdown: ({ children }: { children?: React.ReactNode }) => React.createElement("Markdown", null, children),
  Modal: Object.assign(
    ({ children }: { children?: React.ReactNode }) => React.createElement("Modal", null, children),
    { Content: ({ children }: { children?: React.ReactNode }) => React.createElement("ModalContent", null, children) },
  ),
  ScrollView: ({ children }: { children?: React.ReactNode }) => React.createElement("ScrollView", null, children),
  SidebarRow: () => null,
  ComposerPill: () => null,
  Loading: () => null,
}));

import contribute from "../index.client.js";
import { FolioToolCardView } from "../client/timeline-tool-card.js";
import { subscribeLightboxKeys } from "../client/web.js";

function renderTreeText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(renderTreeText).join("");
  if (React.isValidElement(node)) {
    const type = node.type;
    const props = node.props as Record<string, unknown>;
    if (typeof type === "function") {
      return renderTreeText((type as (p: Record<string, unknown>) => React.ReactNode)(props));
    }
    const tag = typeof type === "string" ? type : "Node";
    const inner = renderTreeText(props.children as React.ReactNode);
    if (tag === "Markdown") return `[MD:${inner}]`;
    return tag === "View" || tag === "Pressable" ? ` ${inner} ` : inner;
  }
  return "";
}

const DARK_THEME = {
  colors: {
    surface0: "#111315",
    surface1: "#181B1E",
    surface2: "#22262A",
    border: "#2E343A",
    foreground: "#ECEFF1",
    foregroundMuted: "#9BA3AB",
    accent: "#4C9AFF",
    accentForeground: "#FFFFFF",
    statusSuccess: "#22C55E",
    statusWarning: "#F59E0B",
    statusDanger: "#EF4444",
  },
  fontSize: { sm: 12, base: 14, lg: 18, xl: 20, "2xl": 24, "3xl": 28, "4xl": 32, content: 14, code: 12 },
};

function makeCard(overrides: Partial<FolioToolCardData> = {}): FolioToolCardData {
  return {
    action: "add_comment",
    status: "completed",
    toolName: "add_comment",
    callId: "call_1",
    taskId: "tsk_Azv1",
    entityId: "cmt_1",
    stageRunId: "",
    commentKind: "decision",
    commentStatus: "",
    scopeLabel: "本阶段",
    title: "",
    body: "## 结论\n正文内容",
    summary: "",
    nextAction: "",
    fromStage: "",
    toStage: "",
    briefKind: "",
    briefApprovalEffect: "",
    briefBottomLine: "",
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
    rawPreview: `{"taskId":"tsk_Azv1"}`,
    truncated: false,
    isShellUpload: false,
    ...overrides,
  };
}

describe("FolioToolCardView rendering", () => {
  it("pins thumbnail reads to the observed site identity and never starts with an unresolved scope", async () => {
    const previousResponder = mockQueryResponder;
    const data = makeCard({ attachmentIds: ["att_photo"], attachmentsMeta: [
      { id: "att_photo", filename: "photo.png", mimeType: "image/png", sizeBytes: 1024 },
    ] });
    try {
      const scopes: unknown[][] = [];
      for (const siteId of [null, "site_a", "site_b"]) {
        configRevision = siteId === "site_b" ? "rev_b" : "rev_a";
        capturedQueries.length = 0;
        mockQueryResponder = (opts) => ({ isPending: opts.queryKey[1] === "remote-preview-site" && !siteId,
          isError: false, data: opts.queryKey[1] === "remote-preview-site" && siteId
            ? { url: "https://folio.example", healthUrl: "https://api.example", siteId } : undefined,
          error: null, refetch: vi.fn() });
        renderTreeText(FolioToolCardView({ data, theme: DARK_THEME, layout: { compact: false }, agentTaskId: "tsk_Azv1" }));
        const thumbnail = capturedQueries.find((query) => query.queryKey[0] === "folio-timeline-attachment")!;
        expect(thumbnail.enabled).toBe(Boolean(siteId));
        if (!siteId) continue;
        scopes.push(thumbnail.queryKey);
        mockRpc.mockClear();
        // The default response isn't raster bytes; inspect the request before decoding rejects it.
        await expect(thumbnail.queryFn?.()).rejects.toThrow("[NOT_RASTER]");
        expect(mockRpc).toHaveBeenCalledExactlyOnceWith({ taskId: data.taskId, attachmentId: "att_photo",
          expectedSiteUrl: "https://folio.example", expectedApiUrl: "https://api.example",
          expectedSiteId: siteId, expectedConfigRevision: configRevision });
      }
      expect(scopes[0]).not.toEqual(scopes[1]);
    } finally {
      mockQueryResponder = previousResponder;
      configRevision = "rev_a";
      mockRpc.mockClear();
    }
  });

  it("discards previous-site timeline metadata and retries under the new site and config revision", async () => {
    const previous = mockQueryResponder;
    const data = makeCard({ truncated: true, body: "Local summary", attachmentIds: ["att_old"] });
    const oldSite = { url: "https://folio.example", healthUrl: "https://folio.example", siteId: "site_a" };
    const newSite = { url: "https://next.example", healthUrl: "https://next.example", siteId: "site_b" };
    const oldPayload = { folioUrl: oldSite.url, body: "old remote content", attachments: [{ id: "att_old", filename: "old-site.pdf", mimeType: "application/pdf", sizeBytes: 500 }] };
    try {
      const scopes: unknown[][] = [];
      for (const active of [oldSite, newSite]) {
        configRevision = active.siteId === "site_a" ? "rev_a" : "rev_b";
        capturedQueries.length = 0;
        mockQueryResponder = (opts) => ({ isPending: false, isError: false, error: null, refetch: vi.fn(),
          data: opts.queryKey[1] === "remote-preview-site" ? active : opts.queryKey[0] === "folio-timeline-hydrate"
            ? { site: oldSite, payload: oldPayload } : undefined });
        const text = renderTreeText(FolioToolCardView({ data, theme: DARK_THEME, layout: { compact: false }, agentTaskId: "tsk_Azv1" }));
        const hydrate = capturedQueries.find((q) => q.queryKey[0] === "folio-timeline-hydrate")!;
        scopes.push(hydrate.queryKey);
        if (active === oldSite) expect(text).toContain("old-site.pdf");
        else {
          expect(text).not.toContain("old-site.pdf");
          expect(text).not.toContain("old remote content");
          await expect(hydrate.queryFn?.()).rejects.toThrow("此前的 Folio 站点");
          expect(mockRpc).toHaveBeenLastCalledWith(expect.objectContaining({ expectedSiteUrl: newSite.url,
            expectedApiUrl: newSite.healthUrl, expectedSiteId: newSite.siteId, expectedConfigRevision: "rev_b" }));
        }
      }
      expect(scopes[0]).not.toEqual(scopes[1]);
    } finally { mockQueryResponder = previous; configRevision = "rev_a"; mockRpc.mockClear(); }
  });

  it("renders comment, delivery, brief (read-only), reject, and evidence cards natively", () => {
    capturedQueries.length = 0;
    const commentText = renderTreeText(
      FolioToolCardView({
        data: makeCard(),
        theme: DARK_THEME,
        layout: { compact: false },
        agentTaskId: "tsk_Azv1",
      }),
    );
    expect(commentText).toContain("评论");
    expect(commentText).toContain("决策定稿");
    expect(commentText).toContain("[MD:## 结论");
    expect(commentText).toContain("打开 Folio ↗");

    const briefText = renderTreeText(
      FolioToolCardView({
        data: makeCard({
          action: "submit_review_brief",
          briefKind: "plan",
          briefApprovalEffect: "complete_stage",
          briefBottomLine: "推荐二进制代理方案",
          briefSections: [{ id: "s1", heading: "传输对比", summary: "", body: "节内容" }],
          briefDecisions: [{ id: "d1", prompt: "折叠阈值", options: ["A. 360 字", "B. 全部展开"] }],
        }),
        theme: DARK_THEME,
        layout: { compact: true },
        agentTaskId: "tsk_Azv1",
      }),
    );
    expect(briefText).toContain("审阅简报");
    expect(briefText).toContain("核心结论");
    expect(briefText).toContain("推荐二进制代理方案");
    expect(briefText).toContain("审阅拍板与批注请在 Folio 页面完成，时间线仅作只读预览。");
    expect(briefText).toContain("前往 Folio 审阅 ↗");

    const deliveryText = renderTreeText(
      FolioToolCardView({
        data: makeCard({ action: "deliver_stage", summary: "阶段已交付", nextAction: "进入审查" }),
        theme: DARK_THEME,
        layout: { compact: false },
        agentTaskId: "tsk_Azv1",
      }),
    );
    expect(deliveryText).toContain("阶段交付");
    expect(deliveryText).toContain("下一步指引");

    const rejectText = renderTreeText(
      FolioToolCardView({
        data: makeCard({ action: "reject_stage", body: "缺少边界测试", nextAction: "补齐单测" }),
        theme: DARK_THEME,
        layout: { compact: false },
        agentTaskId: "tsk_Azv1",
      }),
    );
    expect(rejectText).toContain("打回阶段");
    expect(rejectText).toContain("修复后下一步");

    const evidenceText = renderTreeText(
      FolioToolCardView({
        data: makeCard({
          action: "add_evidence",
          evidenceKind: "test",
          evidenceStatus: "pass",
          command: "npm test",
          commitSha: "abcdef123456",
          body: "all green",
        }),
        theme: DARK_THEME,
        layout: { compact: false },
        agentTaskId: "tsk_Azv1",
      }),
    );
    expect(evidenceText).toContain("补充证据");
    expect(evidenceText).toContain("$ npm test");
    expect(evidenceText).toContain("abcdef12");
  });

  it("gates unknown-MIME attachment byte fetch while hydrateQuery is pending and renders FileChipRow for PDF/SVG [B1]", () => {
    capturedQueries.length = 0;
    mockQueryResponder = (opts) => {
      if (opts.queryKey[0] === "folio-timeline-hydrate") {
        return { isPending: true, isError: false, data: undefined, error: null, refetch: vi.fn() };
      }
      return { isPending: true, isError: false, data: undefined, error: null, refetch: vi.fn() };
    };

    const pendingText = renderTreeText(
      FolioToolCardView({
        data: makeCard({ attachmentIds: ["att_pdf1"], attachmentsMeta: [] }),
        theme: DARK_THEME,
        layout: { compact: false },
        agentTaskId: "tsk_Azv1",
      }),
    );
    const attQueryPending = capturedQueries.find((q) => q.queryKey[0] === "folio-timeline-attachment");
    expect(attQueryPending?.enabled).toBe(false);
    expect(pendingText).toContain("校验类型…");

    // Once metadata resolves as PDF / SVG, zero attachment byte queries are even mounted.
    capturedQueries.length = 0;
    mockQueryResponder = (opts) => {
      if (opts.queryKey[1] === "remote-preview-site") {
        return { isPending: false, isError: false, data: { url: "https://folio.example", healthUrl: "https://folio.example", siteId: "site_a" }, error: null, refetch: vi.fn() };
      }
      if (opts.queryKey[0] === "folio-timeline-hydrate") {
        return {
          isPending: false,
          isError: false,
          data: { site: { url: "https://folio.example", healthUrl: "https://folio.example", siteId: "site_a" }, payload: {
            folioUrl: "https://folio.example",
            attachments: [
              { id: "att_pdf1", filename: "report.pdf", mimeType: "application/pdf", sizeBytes: 4096 },
              { id: "att_svg1", filename: "icon.svg", mimeType: "image/svg+xml", sizeBytes: 512 },
            ],
          } },
          error: null,
          refetch: vi.fn(),
        };
      }
      return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
    };

    const resolvedText = renderTreeText(
      FolioToolCardView({
        data: makeCard({ attachmentIds: ["att_pdf1", "att_svg1"], attachmentsMeta: [] }),
        theme: DARK_THEME,
        layout: { compact: false },
        agentTaskId: "tsk_Azv1",
      }),
    );
    expect(capturedQueries.filter((q) => q.queryKey[0] === "folio-timeline-attachment")).toHaveLength(0);
    expect(resolvedText).toContain("report.pdf");
    expect(resolvedText).toContain("icon.svg");
    expect(resolvedText).toContain("打开 ↗");
  });

  it("renders loading and degraded hydration banners while keeping existing summary [I3]", () => {
    mockQueryResponder = (opts) => {
      if (opts.queryKey[0] === "folio-timeline-hydrate") {
        return { isPending: true, isError: false, data: undefined, error: null, refetch: vi.fn() };
      }
      return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
    };
    const loadingText = renderTreeText(
      FolioToolCardView({
        data: makeCard({ truncated: true, summary: "保留摘要", body: "保留摘要" }),
        theme: DARK_THEME,
        layout: { compact: false },
        agentTaskId: "tsk_Azv1",
      }),
    );
    expect(loadingText).toContain("正在按记录 ID 拉取完整正文与附件");
    expect(loadingText).toContain("补全中…");

    mockQueryResponder = (opts) => {
      if (opts.queryKey[0] === "folio-timeline-hydrate") {
        return { isPending: false, isError: true, data: undefined, error: new Error("Folio 离线"), refetch: vi.fn() };
      }
      return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
    };
    const degradedText = renderTreeText(
      FolioToolCardView({
        data: makeCard({ truncated: true, summary: "保留摘要", body: "保留摘要" }),
        theme: DARK_THEME,
        layout: { compact: false },
        agentTaskId: "tsk_Azv1",
      }),
    );
    expect(degradedText).toContain("Folio 离线；已保留已有摘要。");
    expect(degradedText).toContain("仅摘要");
    expect(degradedText).toContain("重试");
  });

  it("renders compact zero-RPC fallback for shell uploads in non-Folio sessions", () => {
    const text = renderTreeText(
      FolioToolCardView({
        data: makeCard({
          action: "shell_upload",
          isShellUpload: true,
          attachmentIds: ["att_9K2mPqR7xL"],
        }),
        theme: DARK_THEME,
        layout: { compact: false },
        agentTaskId: "",
      }),
    );
    expect(text).toContain("POST /attachments · att_9K2mPqR7xL");
    expect(text).toContain("原始命令 ▸");
    expect(text).not.toContain("打开 Folio ↗");
  });

  it("returns no-op cleanup for subscribeLightboxKeys on non-web platforms [I3]", () => {
    const cleanup = subscribeLightboxKeys({ onPrev: vi.fn(), onNext: vi.fn(), onClose: vi.fn() });
    expect(typeof cleanup).toBe("function");
    cleanup();
  });
});

describe("index.client.tsx registration", () => {
  it("registers folio-tool-card renderer and tool_call transformer and cleans both up", () => {
    const stopRenderer = vi.fn();
    const stopTransformer = vi.fn();
    const mockClient = {
      addScreen: vi.fn(() => () => {}),
      addSidebarHeaderItem: vi.fn(() => () => {}),
      addSettingsScreen: vi.fn(() => () => {}),
      addWorkspacePanel: vi.fn(() => () => {}),
      addCommandCenterItem: vi.fn(() => () => {}),
      addSlashCommand: vi.fn(() => () => {}),
      addTimelineRenderer: vi.fn(() => stopRenderer),
      addTimelineTransformer: vi.fn(() => stopTransformer),
      subscribe: vi.fn(() => Object.assign(() => {}, { ready: Promise.resolve() })),
      i18n: { t: (_: unknown, key: string) => key },
    };

    const cleanup = contribute(mockClient as unknown as Parameters<typeof contribute>[0]);
    expect(mockClient.addTimelineRenderer).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: FOLIO_TOOL_CARD_KIND,
        version: FOLIO_TOOL_CARD_VERSION,
      }),
    );
    expect(mockClient.addTimelineTransformer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: FOLIO_TOOL_CARD_TRANSFORMER_ID,
        query: { itemType: "tool_call" },
      }),
    );
    cleanup();
    expect(stopTransformer).toHaveBeenCalledTimes(1);
    expect(stopRenderer).toHaveBeenCalledTimes(1);
  });
});
