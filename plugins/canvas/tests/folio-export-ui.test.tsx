// @vitest-environment happy-dom
import type { PluginTheme } from "@getpaseo/plugin";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Document as HappyDocument, HTMLElement as HappyHtmlElement } from "happy-dom";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canvasExportFolioAttachmentRpc,
  canvasGetAssetRpc,
  canvasGetCardRpc,
  canvasListCardsRpc,
  canvasStorageInfoRpc,
  type CanvasCardDetail,
} from "../shared/contract.js";

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = {
  agentLabels: {} as Record<string, string>,
  agentStatus: "idle",
  rpcHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  lastSwitchHints: new Map<string, string>(),
};

vi.mock("react-native", () => ({
  View: ({ children, style }: { children?: ReactNode; style?: Record<string, unknown> }) =>
    React.createElement("div", { style: style?.display === "none" ? { display: "none" } : undefined }, children),
  ScrollView: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  Text: ({ children }: { children?: ReactNode }) => React.createElement("span", null, children),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    style,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    style?: Record<string, unknown>;
  }) =>
    React.createElement(
      "button",
      {
        type: "button",
        disabled,
        "aria-label": accessibilityLabel,
        "data-min-height": typeof style?.minHeight === "number" ? String(style.minHeight) : undefined,
        onClick: disabled ? undefined : onPress,
      },
      children,
    ),
  TextInput: ({ value, onChangeText }: { value?: string; onChangeText?: (t: string) => void }) =>
    React.createElement("input", {
      value: value ?? "",
      onChange: (ev: { target: { value: string } }) => onChangeText?.(ev.target.value),
    }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  HtmlFrame: React.forwardRef(function MockHtmlFrame(
    _props: Record<string, unknown>,
    ref: React.ForwardedRef<{ postMessage: (msg: unknown) => void }>,
  ) {
    React.useImperativeHandle(ref, () => ({ postMessage: () => undefined }));
    return React.createElement("div", { "data-testid": "html-frame" }, "FRAME");
  }),
  Icon: React.forwardRef(function MockIcon({ name }: { name?: string }, _ref: React.ForwardedRef<unknown>) {
    return React.createElement("span", { "data-icon": name ?? "" });
  }),
  SettingsSection: ({ title, children }: { title?: string; children?: ReactNode }) =>
    React.createElement("section", null, React.createElement("h2", null, title), children),
  SettingsCard: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  SettingsRow: ({ label }: { label?: string }) => React.createElement("div", null, label),
  SettingsSwitch: ({ label, hint }: { label?: string; hint?: string }) => {
    if (label && hint) mockState.lastSwitchHints.set(label, hint);
    return React.createElement("div", { "data-switch-label": label }, `${label} :: ${hint ?? ""}`);
  },
  SettingsInput: ({ label }: { label?: string }) => React.createElement("input", { "aria-label": label }),
  SettingsAction: ({ label, actionLabel }: { label?: string; actionLabel?: string }) =>
    React.createElement("button", { type: "button", "aria-label": label }, actionLabel ?? label),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: (id: string, selector?: (agent: { status: string; labels: Record<string, string> }) => unknown) => {
    const snap = { status: mockState.agentStatus, labels: id ? mockState.agentLabels : {} };
    return selector ? selector(snap) : snap;
  },
  useComposers: () => [],
  usePaseo: () => ({ agents: { ref: () => ({ send: vi.fn() }) } }),
  useRpc: (contract: { name: string }) => async (input: unknown) => {
    const fn = mockState.rpcHandlers.get(contract.name);
    if (!fn) throw new Error(`Missing mock RPC ${contract.name}`);
    return fn(input);
  },
  useSubscription: () => ({ status: "live" }),
  useSettings: () => ({
    status: "ready",
    values: { enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" },
    revision: "rev-1",
    saving: false,
    saveError: null,
    save: vi.fn(async () => true),
  }),
  useWorkspaceLayout: () => ({ open: vi.fn() }),
}));

const { CanvasTimelineCard } = await import("../client/inline-card.js");
const { CanvasReviewPanel } = await import("../client/review-panel.js");
const { CanvasSettingsScreen } = await import("../client/settings.js");
const { CanvasToolCallRow } = await import("../client/tool-call-row.js");

const THEME: PluginTheme = {
  colors: {
    surface0: "#181B1A",
    surface1: "#202422",
    surface2: "#282D2B",
    border: "#343B38",
    foreground: "#F3F5F4",
    foregroundMuted: "#9BA6A0",
    accent: "#20744A",
    accentForeground: "#FFFFFF",
    statusSuccess: "#2DA468",
    statusWarning: "#D9922B",
    statusDanger: "#DC4C46",
  },
};

function makeCard(overrides: Partial<CanvasCardDetail> = {}): CanvasCardDetail {
  return {
    cardId: "crd_folio01",
    workspaceId: "wks_f",
    agentId: "agent_1",
    title: "精修原型",
    sourceType: "html",
    latestVersion: 2,
    activeVersion: 2,
    html: `<div data-canvas-id="hero">Hello</div>`,
    versions: [
      { version: 1, summary: "v1", createdAt: "2026-12-25T00:00:00Z", byteLength: 32 },
      { version: 2, summary: "v2", createdAt: "2026-12-25T00:01:00Z", byteLength: 38 },
    ],
    annotations: [],
    createdAt: "2026-12-25T00:00:00Z",
    updatedAt: "2026-12-25T00:01:00Z",
    ...overrides,
  };
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

describe("Folio export UI & settings copy", () => {
  let container: HappyHtmlElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    const doc = testDocument();
    container = doc.createElement("div") as unknown as HappyHtmlElement;
    doc.body.appendChild(container as never);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockState.agentLabels = {};
    mockState.rpcHandlers.clear();
    mockState.lastSwitchHints.clear();
    mockState.rpcHandlers.set(canvasStorageInfoRpc.name, async () => ({
      baseDir: "/tmp/canvas",
      resolvedWorkspaceDir: "/tmp/canvas/wks_f",
      isCustom: false,
    }));
    mockState.rpcHandlers.set(canvasGetAssetRpc.name, async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("hides Folio export button completely in non-Folio sessions and makes zero export RPCs", async () => {
    const exportSpy = vi.fn();
    mockState.rpcHandlers.set(canvasExportFolioAttachmentRpc.name, exportSpy);
    mockState.rpcHandlers.set(canvasGetCardRpc.name, async () => ({ found: true, card: makeCard() }));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CanvasTimelineCard
            agentId="agent_plain"
            timestamp={new Date("2026-12-25T00:00:00Z")}
            item={{
              id: "tl_1",
              type: "plugin",
              kind: "canvas-card",
              version: 1,
              data: { cardId: "crd_folio01", workspaceId: "wks_f", title: "普通卡片", initialVersion: 2, createdAt: "2026-12-25T00:00:00Z" },
            } as never}
            theme={THEME}
            layout={{ compact: false, width: 900, height: 600 } as never}
            host={{ id: "local", label: "Local" } as never}
          />
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(container.querySelector('button[aria-label="入库 Folio 附件"]')).toBeNull();
    expect(container.textContent).not.toContain("入库 Folio 附件");
    expect(exportSpy).not.toHaveBeenCalled();
  });

  it("uploads pure HTML directly in 1 click on Folio-bound inline card and shows filename + attachmentId", async () => {
    mockState.agentLabels = { "folio.task_id": "tsk_PoqVYFTXgWFO" };
    const exportSpy = vi.fn(async () => ({
      taskId: "tsk_PoqVYFTXgWFO",
      attachmentId: "att_html99",
      filename: "精修原型-v2.html",
      mimeType: "text/html",
      byteLength: 38,
      kind: "html",
      version: 2,
      inlinedAssetCount: 0,
    }));
    mockState.rpcHandlers.set(canvasExportFolioAttachmentRpc.name, exportSpy);
    mockState.rpcHandlers.set(canvasGetCardRpc.name, async () => ({ found: true, card: makeCard() }));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CanvasTimelineCard
            agentId="agent_folio"
            timestamp={new Date("2026-12-25T00:00:00Z")}
            item={{
              id: "tl_2",
              type: "plugin",
              kind: "canvas-card",
              version: 1,
              data: { cardId: "crd_folio01", workspaceId: "wks_f", title: "精修原型", initialVersion: 2, createdAt: "2026-12-25T00:00:00Z" },
            } as never}
            theme={THEME}
            layout={{ compact: false, width: 900, height: 600 } as never}
            host={{ id: "local", label: "Local" } as never}
          />
        </QueryClientProvider>,
      );
    });
    await flush();

    const btn = container.querySelector('button[aria-label="入库 Folio 附件"]') as unknown as HappyHtmlElement;
    expect(btn).not.toBeNull();

    await act(async () => {
      btn.click();
    });
    await flush();

    expect(exportSpy).toHaveBeenCalledWith({
      workspaceId: "wks_f",
      cardId: "crd_folio01",
      version: 2,
    });
    expect(container.textContent).toContain("精修原型-v2.html");
    expect(container.textContent).toContain("att_html99");
  });

  it("shows compact inline target strip (minHeight >= 44) for cards with hosted image assets and supports image export & error display", async () => {
    const assetId = "ast_112233445566";
    let shouldFail = false;
    const exportSpy = vi.fn(async (input: unknown) => {
      if (shouldFail) throw new Error("Folio 认证失败（HTTP 401）");
      return {
        taskId: "tsk_card",
        attachmentId: "att_img1",
        filename: "精修原型-ast_112233445566.png",
        mimeType: "image/png",
        byteLength: 4096,
        kind: "image",
        assetId: (input as { assetId?: string }).assetId,
      };
    });
    mockState.rpcHandlers.set(canvasExportFolioAttachmentRpc.name, exportSpy);
    const cardWithAsset = makeCard({
      folioTaskId: "tsk_card",
      assets: [{ assetId, mimeType: "image/png", byteLength: 4096, width: 800, height: 600 }],
    });
    mockState.rpcHandlers.set(canvasGetCardRpc.name, async () => ({ found: true, card: cardWithAsset }));
    mockState.rpcHandlers.set(canvasListCardsRpc.name, async () => ({
      cards: [
        {
          cardId: cardWithAsset.cardId,
          workspaceId: cardWithAsset.workspaceId,
          agentId: cardWithAsset.agentId,
          title: cardWithAsset.title,
          sourceType: "html",
          folioTaskId: "tsk_card",
          latestVersion: 2,
          openAnnotationCount: 0,
          resolvedAnnotationCount: 0,
          createdAt: cardWithAsset.createdAt,
          updatedAt: cardWithAsset.updatedAt,
        },
      ],
    }));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CanvasReviewPanel
            workspaceId="wks_f"
            params={{ cardId: cardWithAsset.cardId }}
            revision={1}
            tab={{ setTitle: vi.fn() } as never}
            theme={THEME}
            layout={{ compact: true, width: 375, height: 780 } as never}
            host={{ id: "local", label: "Local" } as never}
            context={{} as never}
            openScreen={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flush();

    const trigger = container.querySelector('button[aria-label="入库 Folio 附件"]') as unknown as HappyHtmlElement;
    expect(trigger).not.toBeNull();
    expect(Number(trigger.getAttribute("data-min-height"))).toBeGreaterThanOrEqual(44);

    await act(async () => {
      trigger.click();
    });
    await flush();

    const htmlOpt = container.querySelector('button[aria-label="导出当前 HTML 草稿 v2"]') as unknown as HappyHtmlElement;
    const imgOpt = container.querySelector(`button[aria-label="导出图片 1 ${assetId}"]`) as unknown as HappyHtmlElement;
    expect(htmlOpt).not.toBeNull();
    expect(imgOpt).not.toBeNull();
    expect(Number(imgOpt.getAttribute("data-min-height"))).toBeGreaterThanOrEqual(44);

    await act(async () => {
      imgOpt.click();
    });
    await flush();
    expect(exportSpy).toHaveBeenCalledWith({
      workspaceId: "wks_f",
      cardId: "crd_folio01",
      version: 2,
      assetId,
    });
    expect(container.textContent).toContain("att_img1");

    // Error state keeps card intact
    shouldFail = true;
    await act(async () => {
      trigger.click();
    });
    await act(async () => {
      (container.querySelector(`button[aria-label="导出图片 1 ${assetId}"]`) as unknown as HappyHtmlElement).click();
    });
    await flush();
    expect(container.textContent).toContain("入库失败：Folio 认证失败（HTTP 401）");

    // Dismiss button clears error notice
    const dismissBtn = container.querySelector('button[aria-label="关闭入库提示"]') as unknown as HappyHtmlElement;
    expect(dismissBtn).not.toBeNull();
    await act(async () => {
      dismissBtn.click();
    });
    expect(container.textContent).not.toContain("入库失败");
  });

  it("renders exactly ONE export button (minHeight >= 44) on compact CanvasTimelineCard and ignores stale in-flight response after switching cards", async () => {
    mockState.agentLabels = { "folio.task_id": "tsk_compact" };
    let resolveFirst!: (v: unknown) => void;
    const exportSpy = vi.fn(
      (input: unknown) =>
        new Promise((resolve) => {
          const req = input as { cardId: string };
          if (req.cardId === "crd_cardA") resolveFirst = resolve;
          else
            resolve({
              taskId: "tsk_compact",
              attachmentId: "att_B",
              filename: "B-v1.html",
              mimeType: "text/html",
              byteLength: 10,
              kind: "html",
              version: 1,
            });
        }),
    );
    mockState.rpcHandlers.set(canvasExportFolioAttachmentRpc.name, exportSpy);
    mockState.rpcHandlers.set(canvasGetCardRpc.name, async (input: unknown) => {
      const { cardId } = input as { cardId: string };
      return {
        found: true,
        card: makeCard({ cardId, title: cardId === "crd_cardA" ? "卡片A" : "卡片B", activeVersion: 1, latestVersion: 1 }),
      };
    });

    const renderCard = (cardId: string) => (
      <QueryClientProvider client={queryClient}>
        <CanvasTimelineCard
          agentId="agent_folio"
          timestamp={new Date("2026-12-25T00:00:00Z")}
          item={{
            id: `tl_${cardId}`,
            type: "plugin",
            kind: "canvas-card",
            version: 1,
            data: { cardId, workspaceId: "wks_f", title: cardId, initialVersion: 1, createdAt: "2026-12-25T00:00:00Z" },
          } as never}
          theme={THEME}
          layout={{ compact: true, width: 375, height: 780 } as never}
          host={{ id: "local", label: "Local" } as never}
        />
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderCard("crd_cardA"));
    });
    await flush();

    // [B1] Exactly ONE button on compact CanvasTimelineCard, minHeight >= 44
    const buttons = container.querySelectorAll('button[aria-label="入库 Folio 附件"]');
    expect(buttons.length).toBe(1);
    expect(Number(buttons[0]!.getAttribute("data-min-height"))).toBeGreaterThanOrEqual(44);

    // [I1] Start upload on card A, switch to card B before resolving -> A's stale result must NOT appear on B
    await act(async () => {
      (buttons[0] as unknown as HappyHtmlElement).click();
    });
    await act(async () => {
      root.render(renderCard("crd_cardB"));
    });
    await flush();

    await act(async () => {
      resolveFirst({
        taskId: "tsk_compact",
        attachmentId: "att_STALE_A",
        filename: "A-v1.html",
        mimeType: "text/html",
        byteLength: 10,
        kind: "html",
        version: 1,
      });
    });
    await flush();

    expect(container.textContent).not.toContain("att_STALE_A");
    expect(container.textContent).not.toContain("A-v1.html");
  });

  it("updates allowFolioStageAgents switch hint and renders canvas_export_folio_attachment tool call row", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <>
            <CanvasSettingsScreen
              theme={THEME}
              layout={{ compact: false, width: 800, height: 600 } as never}
              host={{ id: "local", label: "Local" } as never}
            />
            <CanvasToolCallRow
              agentId="agent_1"
              timestamp={new Date("2026-12-25T00:00:00Z")}
              item={{
                id: "canvas-tool:c1",
                type: "plugin",
                kind: "canvas-tool-call",
                version: 1,
                data: {
                  callId: "c1",
                  toolName: "canvas_export_folio_attachment",
                  actionLabel: "入库 Folio 附件",
                  rawName: "canvas_export_folio_attachment",
                  status: "completed",
                  phase: "complete",
                  targetSummary: "原型-v1.html · att_123",
                  detailFields: [{ label: "附件编号", value: "att_123" }],
                },
              } as never}
              theme={THEME}
              layout={{ compact: false, width: 800, height: 600 } as never}
              host={{ id: "local", label: "Local" } as never}
            />
          </>
        </QueryClientProvider>,
      );
    });
    await flush();

    const folioHint = mockState.lastSwitchHints.get("允许 Folio 阶段 Agent 使用画布工具") ?? "";
    expect(folioHint).toContain("草稿精修");
    expect(folioHint).toContain("正式看图、审阅与拍板由 Folio 承接");
    expect(folioHint).toContain("canvas_create_review");

    expect(container.textContent).toContain("入库 Folio 附件");
    expect(container.textContent).toContain("原型-v1.html · att_123");
    expect(container.querySelector('[data-icon="Paperclip"]')).not.toBeNull();
  });
});
