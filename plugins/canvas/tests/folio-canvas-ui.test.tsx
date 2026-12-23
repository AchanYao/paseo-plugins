// @vitest-environment happy-dom
import type { PluginTheme } from "@getpaseo/plugin";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Document as HappyDocument, HTMLElement as HappyHtmlElement } from "happy-dom";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canvasGetAssetRpc, canvasStorageInfoRpc } from "../shared/contract.js";

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = {
  lastFrameProps: null as Record<string, unknown> | null,
  lastOnMessage: null as ((msg: unknown) => void) | null,
  postedMessages: [] as unknown[],
  rpcHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  settingsState: {
    status: "ready" as const,
    values: { enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" },
    revision: "rev-1",
    saving: false,
    saveError: null as string | null,
    save: vi.fn(async () => true),
  },
};

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  Text: ({ children }: { children?: ReactNode }) => React.createElement("span", null, children),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) =>
    React.createElement(
      "button",
      {
        type: "button",
        disabled,
        "aria-label": accessibilityLabel,
        onClick: disabled ? undefined : onPress,
      },
      children,
    ),
}));

vi.mock("@getpaseo/plugin/client/ui", () => {
  const MockHtmlFrame = React.forwardRef(function MockHtmlFrame(
    props: Record<string, unknown> & { onMessage?: (msg: unknown) => void },
    ref: React.ForwardedRef<{ postMessage: (msg: unknown) => void }>,
  ) {
    mockState.lastFrameProps = props;
    mockState.lastOnMessage = props.onMessage ?? null;
    React.useImperativeHandle(ref, () => ({
      postMessage(msg: unknown) {
        mockState.postedMessages.push(msg);
      },
    }));
    return React.createElement("div", { "data-testid": "html-frame" }, "FRAME");
  });
  return {
    HtmlFrame: MockHtmlFrame,
    SettingsSection: ({ title, children }: { title?: string; children?: ReactNode }) =>
      React.createElement("section", null, React.createElement("h2", null, title), children),
    SettingsCard: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
    SettingsRow: ({ label }: { label?: string }) => React.createElement("div", null, label),
    SettingsSwitch: ({
      label,
      value,
      disabled,
      onValueChange,
    }: {
      label?: string;
      value?: boolean;
      disabled?: boolean;
      onValueChange?: (v: boolean) => void;
    }) =>
      React.createElement(
        "button",
        {
          type: "button",
          "aria-label": label,
          "data-disabled": disabled ? "true" : "false",
          disabled,
          onClick: () => onValueChange?.(!value),
        },
        `${label}:${String(value)}`,
      ),
    SettingsInput: ({ label, initialValue }: { label?: string; initialValue?: string }) =>
      React.createElement("input", { "aria-label": label, defaultValue: initialValue ?? "" }),
    SettingsAction: ({ label, actionLabel, onPress }: { label?: string; actionLabel?: string; onPress?: () => void }) =>
      React.createElement("button", { type: "button", "aria-label": label, onClick: onPress }, actionLabel ?? label),
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: { name: string }) => async (input: unknown) => {
    const fn = mockState.rpcHandlers.get(contract.name);
    if (!fn) throw new Error(`Missing mock RPC ${contract.name}`);
    return fn(input);
  },
  useSettings: () => mockState.settingsState,
}));

const { CanvasStage } = await import("../client/canvas-stage.js");
const { CanvasSettingsScreen } = await import("../client/settings.js");

const THEME = {
  mode: "dark",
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
} as unknown as PluginTheme;

async function flushMicrotasks() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 15));
  });
}

describe("Canvas settings switch & CanvasStage asset bridge", () => {
  let container: HappyHtmlElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    const doc = testDocument();
    container = doc.createElement("div") as unknown as HappyHtmlElement;
    doc.body.appendChild(container as never);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockState.lastFrameProps = null;
    mockState.lastOnMessage = null;
    mockState.postedMessages = [];
    mockState.rpcHandlers.clear();
    mockState.settingsState = {
      status: "ready",
      values: { enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" },
      revision: "rev-1",
      saving: false,
      saveError: null,
      save: vi.fn(async () => true),
    };
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("renders allowFolioStageAgents switch, grays it out when master switch is off while preserving value, and saves both flags", async () => {
    mockState.rpcHandlers.set(canvasStorageInfoRpc.name, async () => ({
      baseDir: "/tmp/canvas-data",
      resolvedWorkspaceDir: "/tmp/canvas-data",
      isCustom: false,
    }));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CanvasSettingsScreen
            theme={THEME}
            layout={{ compact: false, width: 800, height: 600 } as never}
            host={{ id: "local", label: "Local" } as never}
          />
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    const masterBtn = container.querySelector('button[aria-label="启用对话内 Agent 画布工具"]') as unknown as HappyHtmlElement;
    const folioBtn = container.querySelector('button[aria-label="允许 Folio 阶段 Agent 使用画布工具"]') as unknown as HappyHtmlElement;
    const saveBtn = container.querySelector('button[aria-label="保存设置"]') as unknown as HappyHtmlElement;
    expect(masterBtn.textContent).toContain(":true");
    expect(folioBtn.textContent).toContain(":true");
    expect(folioBtn.getAttribute("data-disabled")).toBe("false");

    // Disable master switch -> folio switch becomes disabled while retaining true value
    await act(async () => {
      masterBtn.click();
    });
    expect(masterBtn.textContent).toContain(":false");
    expect(folioBtn.getAttribute("data-disabled")).toBe("true");
    expect(folioBtn.textContent).toContain(":true");

    await act(async () => {
      saveBtn.click();
    });
    await flushMicrotasks();
    expect(mockState.settingsState.save).toHaveBeenCalledWith(
      { enableAgentTools: false, allowFolioStageAgents: true, storageDir: "" },
      "rev-1",
    );
  });

  it("fetches large binary assets once via canvas.asset.get, posts <=1 MiB chunks after ready, and never passes csp to HtmlFrame", async () => {
    const assetId = "ast_112233445566";
    const bigBytes = new Uint8Array(950 * 1024);
    bigBytes.fill(0xab);
    const assetSpy = vi.fn(async () => bigBytes);
    mockState.rpcHandlers.set(canvasGetAssetRpc.name, assetSpy);

    const html = `<div><img data-canvas-asset="${assetId}" data-canvas-mime="image/png" alt="HD" /></div>`;
    const assets = [{ assetId, mimeType: "image/png" as const, byteLength: bigBytes.byteLength, width: 1440, height: 900 }];

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CanvasStage
            cardId="crd_hd01"
            workspaceId="wks_hd"
            activeVersion={1}
            totalVersions={1}
            html={html}
            assets={assets}
            mode="interact"
            theme={THEME}
            badges={[]}
            selectedAnnotationId={null}
            draftRect={null}
            viewportWidth={null}
            openCount={0}
            resolvedCount={0}
            scrollToSignal={null}
            clearDraftNonce={0}
            onSelectTarget={vi.fn()}
            onBadgeClick={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    // Zero external network CSP enforced by leaving csp undefined
    expect(mockState.lastFrameProps?.csp).toBeUndefined();
    expect(assetSpy).toHaveBeenCalledTimes(1);

    // No asset chunks sent before canvas:ready
    expect(
      mockState.postedMessages.filter((m) => (m as { type?: string }).type === "canvas:asset-chunk"),
    ).toHaveLength(0);

    // Simulate canvas:ready from sandbox
    await act(async () => {
      mockState.lastOnMessage?.({ type: "canvas:ready" });
    });
    await flushMicrotasks();

    const chunkMsgs = mockState.postedMessages.filter(
      (m) => (m as { type?: string }).type === "canvas:asset-chunk",
    ) as Array<{ assetId: string; chunkIndex: number; totalChunks: number; dataBase64: string }>;
    expect(chunkMsgs.length).toBeGreaterThanOrEqual(2);
    expect(chunkMsgs.every((c) => c.dataBase64.length <= 1024 * 1024)).toBe(true);
    expect(chunkMsgs.map((c) => c.chunkIndex)).toEqual(chunkMsgs.map((_, i) => i));

    // Updating badges does not refetch assets
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <CanvasStage
            cardId="crd_hd01"
            workspaceId="wks_hd"
            activeVersion={1}
            totalVersions={1}
            html={html}
            assets={assets}
            mode="annotate"
            theme={THEME}
            badges={[
              {
                id: "ann_1",
                number: 1,
                status: "open",
                kind: "box",
                label: "Region",
                rect: { x: 10, y: 10, width: 100, height: 80 },
              },
            ]}
            selectedAnnotationId={null}
            draftRect={null}
            viewportWidth={null}
            openCount={1}
            resolvedCount={0}
            scrollToSignal={null}
            clearDraftNonce={0}
            onSelectTarget={vi.fn()}
            onBadgeClick={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();
    expect(assetSpy).toHaveBeenCalledTimes(1);

    // Switching version v1 -> v2 -> v1 with same assets MUST deliver all chunks on FIRST canvas:ready without refetching RPC
    const renderVersion = (version: number, text: string) => (
      <QueryClientProvider client={queryClient}>
        <CanvasStage
          cardId="crd_hd01"
          workspaceId="wks_hd"
          activeVersion={version}
          totalVersions={2}
          html={`<div><p>${text}</p><img data-canvas-asset="${assetId}" data-canvas-mime="image/png" alt="HD" /></div>`}
          assets={assets}
          mode="interact"
          theme={THEME}
          badges={[]}
          selectedAnnotationId={null}
          draftRect={null}
          viewportWidth={null}
          openCount={0}
          resolvedCount={0}
          scrollToSignal={null}
          clearDraftNonce={0}
          onSelectTarget={vi.fn()}
          onBadgeClick={vi.fn()}
        />
      </QueryClientProvider>
    );

    mockState.postedMessages = [];
    await act(async () => {
      root.render(renderVersion(2, "v2 text"));
    });
    await flushMicrotasks();
    // Before canvas:ready on v2, no chunks sent yet
    expect(mockState.postedMessages.filter((m) => (m as { type?: string }).type === "canvas:asset-chunk")).toHaveLength(0);

    await act(async () => {
      mockState.lastOnMessage?.({ type: "canvas:ready" });
    });
    await flushMicrotasks();
    const v2Chunks = mockState.postedMessages.filter((m) => (m as { type?: string }).type === "canvas:asset-chunk");
    expect(v2Chunks.length).toBeGreaterThanOrEqual(2);
    expect(assetSpy).toHaveBeenCalledTimes(1);

    // Round-trip back to cached v1
    mockState.postedMessages = [];
    await act(async () => {
      root.render(renderVersion(1, "v1 text"));
    });
    await flushMicrotasks();
    expect(mockState.postedMessages.filter((m) => (m as { type?: string }).type === "canvas:asset-chunk")).toHaveLength(0);
    await act(async () => {
      mockState.lastOnMessage?.({ type: "canvas:ready" });
    });
    await flushMicrotasks();
    const backV1Chunks = mockState.postedMessages.filter((m) => (m as { type?: string }).type === "canvas:asset-chunk");
    expect(backV1Chunks.length).toBeGreaterThanOrEqual(2);
    expect(assetSpy).toHaveBeenCalledTimes(1);
  });

  it("retries ONLY failed assets when retryAssetNonce increments and shows visible error banner with retry button", async () => {
    const okId = "ast_111111111111";
    const badId = "ast_222222222222";
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    let failBad = true;
    let okCalls = 0;
    let badCalls = 0;
    mockState.rpcHandlers.set(canvasGetAssetRpc.name, async (input) => {
      const { assetId } = input as { assetId: string };
      if (assetId === okId) {
        okCalls += 1;
        return pngBytes;
      }
      badCalls += 1;
      if (failBad) throw new Error("network down");
      return pngBytes;
    });

    const assets = [
      { assetId: okId, mimeType: "image/png" as const, byteLength: pngBytes.byteLength },
      { assetId: badId, mimeType: "image/png" as const, byteLength: pngBytes.byteLength },
    ];
    const html = `<div><img data-canvas-asset="${okId}" /><img data-canvas-asset="${badId}" /></div>`;
    const renderStage = (retryAssetNonce: number) => (
      <QueryClientProvider client={queryClient}>
        <CanvasStage
          cardId="crd_retry01"
          workspaceId="wks_r"
          activeVersion={1}
          totalVersions={1}
          html={html}
          assets={assets}
          mode="interact"
          theme={THEME}
          badges={[]}
          selectedAnnotationId={null}
          draftRect={null}
          viewportWidth={null}
          openCount={0}
          resolvedCount={0}
          scrollToSignal={null}
          clearDraftNonce={0}
          retryAssetNonce={retryAssetNonce}
          onSelectTarget={vi.fn()}
          onBadgeClick={vi.fn()}
        />
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderStage(0));
    });
    await flushMicrotasks();

    expect(okCalls).toBe(1);
    expect(badCalls).toBe(1);
    expect(container.textContent).toContain("图片加载失败");
    expect(container.textContent).toContain("重试");

    // Reconnect (retryAssetNonce 0 -> 1) retries ONLY failed badId, leaves okId cached
    failBad = false;
    await act(async () => {
      root.render(renderStage(1));
    });
    await flushMicrotasks();

    expect(okCalls).toBe(1);
    expect(badCalls).toBe(2);
    expect(container.textContent).not.toContain("图片加载失败");
  });
});
