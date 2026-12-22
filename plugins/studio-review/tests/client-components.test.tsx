// @vitest-environment happy-dom
import type { PluginTheme } from "@getpaseo/plugin";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Document as HappyDocument, HTMLElement as HappyHtmlElement } from "happy-dom";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeliverableDetail, DeliverableSummary } from "../shared/contract.js";
import { DEFAULT_STUDIO_SETTINGS } from "../shared/settings.js";

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = {
  focusedComposers: [] as Array<{
    attachments: Array<{ sourceId: string; item: { id: string } }>;
    addAttachment: ReturnType<typeof vi.fn>;
    removeAttachment: ReturnType<typeof vi.fn>;
    insertText: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
  }>,
  rpcHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  openExternalUrl: vi.fn(async (_url: string) => undefined),
  copyText: vi.fn(async (_text: string) => undefined),
  settingsState: {
    status: "ready" as "ready" | "invalid" | "loading" | "error",
    values: { ...DEFAULT_STUDIO_SETTINGS },
    revision: "rev-1",
    saving: false,
    saveError: null as string | null,
    error: "corrupt json",
    save: vi.fn(async () => true),
    reset: vi.fn(async () => true),
    reload: vi.fn(async () => undefined),
  },
};

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  ScrollView: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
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
  TextInput: ({
    value,
    onChangeText,
    placeholder,
    accessibilityLabel,
  }: {
    value?: string;
    onChangeText?: (text: string) => void;
    placeholder?: string;
    accessibilityLabel?: string;
  }) =>
    React.createElement("input", {
      "aria-label": accessibilityLabel,
      value: value ?? "",
      placeholder,
      onChange: (ev: { target: { value: string } }) => onChangeText?.(ev.target.value),
    }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  SidebarRow: ({ label, onPress }: { label?: string; onPress?: () => void }) =>
    React.createElement("button", { type: "button", onClick: onPress }, label),
  copyText: (text: string) => mockState.copyText(text),
  SettingsSection: ({ title, children }: { title?: string; children?: ReactNode }) =>
    React.createElement("section", null, React.createElement("h2", null, title), children),
  SettingsCard: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  SettingsRow: ({ label, error }: { label?: string; error?: string }) =>
    React.createElement("div", null, label, error ? ` ${error}` : ""),
  SettingsSwitch: ({
    label,
    value,
    onValueChange,
  }: {
    label?: string;
    value?: boolean;
    onValueChange?: (v: boolean) => void;
  }) =>
    React.createElement(
      "button",
      { type: "button", "aria-label": label, onClick: () => onValueChange?.(!value) },
      `${label}:${String(value)}`,
    ),
  SettingsInput: ({
    label,
    initialValue,
    onChangeText,
  }: {
    label?: string;
    initialValue?: string;
    onChangeText?: (v: string) => void;
  }) =>
    React.createElement("input", {
      "aria-label": label,
      defaultValue: initialValue ?? "",
      onChange: (ev: { target: { value: string } }) => onChangeText?.(ev.target.value),
    }),
  SettingsAction: ({
    label,
    actionLabel,
    onPress,
  }: {
    label?: string;
    actionLabel?: string;
    onPress?: () => void;
  }) =>
    React.createElement("button", { type: "button", "aria-label": label, onClick: onPress }, actionLabel ?? label),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useComposers: () => mockState.focusedComposers,
  useRpc: (contract: { name: string }) => async (input: unknown) => {
    const fn = mockState.rpcHandlers.get(contract.name);
    if (!fn) throw new Error(`Missing mock RPC ${contract.name}`);
    return fn(input);
  },
  useSettings: () => mockState.settingsState,
  openExternalUrl: (url: string) => mockState.openExternalUrl(url),
}));

import { StudioScreen, StudioSidebarItem } from "../client/screen.js";
import { StudioSettingsScreen } from "../client/settings.js";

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

const SUMMARY: DeliverableSummary = {
  bundleId: "drop:content-factory/kit-01",
  source: "drop",
  relativePath: "content-factory/kit-01",
  slug: "kit-01",
  title: "Goodhart Explainer",
  kind: "video",
  fileCount: 3,
  totalBytes: 12_000_000,
  updatedAt: "2026-12-22T00:10:00.000Z",
  previewUrl: "http://localhost/content-factory/kit-01/",
  readiness: { mp4: true, cover16x9: true, cover3x4: true, publishMd: true, sha256: true },
  hasTimeline: true,
  durationSec: 120,
};

const DETAIL: DeliverableDetail = {
  ...SUMMARY,
  files: [
    {
      relativePath: "final.mp4",
      name: "final.mp4",
      sizeBytes: 11_000_000,
      mtimeIso: "2026-12-22T00:10:00.000Z",
      kind: "video",
      previewUrl: "http://localhost/content-factory/kit-01/final.mp4",
    },
  ],
  timeline: {
    sourceFile: "timeline.json",
    totalDurationSec: 120,
    engine: "edge",
    voice: "zh-CN-YunjianNeural",
    lufsTarget: -16,
    sampleRate: 48000,
    actCount: 1,
    acts: [{ id: "act1_hook", startSec: 0, endSec: 29, durationSec: 29, lineCount: 4 }],
  },
  publishExcerpt: "# Goodhart Explainer\nReady to ship.",
  publishTruncated: false,
  primaryVideoUrl: "http://localhost/content-factory/kit-01/final.mp4",
  primaryAudioUrl: null,
  cover16x9Url: "http://localhost/content-factory/kit-01/cover-16x9.png",
  cover3x4Url: "http://localhost/content-factory/kit-01/cover-3x4.png",
  compareImageUrls: [],
  sha256ManifestFile: "SHA256SUMS.txt",
  sha256CheckedCount: 1,
  sha256MismatchCount: 0,
};

async function flushMicrotasks() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe("Studio Review client components", () => {
  let container: HappyHtmlElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    const doc = testDocument();
    container = doc.createElement("div") as unknown as HappyHtmlElement;
    doc.body.appendChild(container as never);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockState.focusedComposers = [];
    mockState.rpcHandlers.clear();
    mockState.openExternalUrl.mockClear();
    mockState.copyText.mockClear();
    mockState.settingsState = {
      status: "ready",
      values: { ...DEFAULT_STUDIO_SETTINGS },
      revision: "rev-1",
      saving: false,
      saveError: null,
      error: "corrupt json",
      save: vi.fn(async () => true),
      reset: vi.fn(async () => true),
      reload: vi.fn(async () => undefined),
    };
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("StudioSidebarItem opens the studio screen", async () => {
    const openScreen = vi.fn();
    await act(async () => {
      root.render(
        <StudioSidebarItem
          currentScreen={null}
          openScreen={openScreen}
          openPopover={vi.fn()}
          theme={THEME}
          host={{ id: "h1", label: "Local" }}
          layout={{ compact: false, platform: "web" }}
        />,
      );
    });
    const btn = container.querySelector("button") as unknown as HappyHtmlElement;
    await act(async () => {
      btn.click();
    });
    expect(openScreen).toHaveBeenCalledWith({ screenId: "studio" });
  });

  it("StudioScreen renders deliverables, inspects bundle, and attaches feedback to focused composer", async () => {
    mockState.rpcHandlers.set("studio.deliverables.list", async () => ({
      deliverables: [SUMMARY],
      roots: [],
      dropBaseUrl: "http://localhost",
      maxBundles: 40,
      scannedAt: "2026-12-22T00:10:00.000Z",
      settingsError: null,
    }));
    mockState.rpcHandlers.set("studio.deliverables.inspect", async () => ({
      found: true,
      detail: DETAIL,
      error: null,
    }));

    const addAttachment = vi.fn();
    const insertText = vi.fn();
    const focus = vi.fn(async () => undefined);
    mockState.focusedComposers = [
      {
        attachments: [],
        addAttachment,
        removeAttachment: vi.fn(),
        insertText,
        focus,
      },
    ];

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <StudioScreen
            params={{}}
            openScreen={vi.fn()}
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
          />
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    expect(container.textContent).toContain("Goodhart Explainer");
    expect(container.textContent).toContain("MP4");
    expect(container.textContent).toContain("16:9");
    expect(container.textContent).toContain("PUBLISH.md");
    expect(container.textContent).toContain("Timeline Summary");
    expect(container.textContent).toContain("Ready to ship.");

    const attachCanvasBtn = container.querySelector(
      'button[aria-label="Attach Canvas v2 Review Request"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      attachCanvasBtn.click();
    });
    await flushMicrotasks();

    expect(addAttachment).toHaveBeenCalledTimes(1);
    expect(insertText).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Attached deliverable + Canvas v2 review request");
  });

  it("StudioScreen resets verifySha256 when switching bundles and runs single-RPC force refresh", async () => {
    const summaryB: DeliverableSummary = {
      ...SUMMARY,
      bundleId: "drop:content-factory/kit-02",
      relativePath: "content-factory/kit-02",
      slug: "kit-02",
      title: "Second Kit",
    };
    const inspectCalls: Array<{ bundleId: string; verifySha256?: boolean }> = [];
    const listCalls: Array<{ forceRefresh?: boolean }> = [];

    mockState.rpcHandlers.set("studio.deliverables.list", async (input) => {
      listCalls.push(input as { forceRefresh?: boolean });
      return {
        deliverables: [SUMMARY, summaryB],
        roots: [],
        dropBaseUrl: "http://localhost",
        maxBundles: 40,
        scannedAt: "2026-12-22T00:10:00.000Z",
        settingsError: null,
      };
    });
    mockState.rpcHandlers.set("studio.deliverables.inspect", async (input) => {
      const req = input as { bundleId: string; verifySha256?: boolean };
      inspectCalls.push(req);
      return {
        found: true,
        detail: req.bundleId === summaryB.bundleId ? { ...DETAIL, ...summaryB } : DETAIL,
        error: null,
      };
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <StudioScreen
            params={{}}
            openScreen={vi.fn()}
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
          />
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    // Verify SHA256 on first bundle
    const verifyBtn = container.querySelector('button[aria-label="Verify SHA256"]') as unknown as HappyHtmlElement;
    await act(async () => {
      verifyBtn.click();
    });
    await flushMicrotasks();

    // Switch to second bundle -> must inspect with verifySha256: false only
    const secondBtn = container.querySelector('button[aria-label="Inspect Second Kit"]') as unknown as HappyHtmlElement;
    await act(async () => {
      secondBtn.click();
    });
    await flushMicrotasks();

    const kit2Calls = inspectCalls.filter((c) => c.bundleId === summaryB.bundleId);
    expect(kit2Calls.length).toBeGreaterThan(0);
    expect(kit2Calls.every((c) => c.verifySha256 === false)).toBe(true);

    // Click Refresh -> triggers a single forceRefresh list RPC
    const beforeRefreshCount = listCalls.length;
    const refreshBtn = container.querySelector('button[aria-label="Refresh deliverables"]') as unknown as HappyHtmlElement;
    await act(async () => {
      refreshBtn.click();
    });
    await flushMicrotasks();
    expect(listCalls.length).toBe(beforeRefreshCount + 1);
    expect(listCalls.at(-1)?.forceRefresh).toBe(true);
  });

  it("StudioSettingsScreen validates settings and supports Reset to Defaults", async () => {
    mockState.rpcHandlers.set("studio.roots.info", async () => ({
      roots: [
        { source: "drop", configured: "~/Public/drop", resolvedPath: "/tmp/drop", exists: true, error: null },
        { source: "kits", configured: "~/paseo-scratch/content-factory/kits", resolvedPath: null, exists: false, error: null },
      ],
      dropBaseUrl: "http://localhost",
      maxBundles: 40,
      settingsError: null,
    }));

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <StudioSettingsScreen
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
          />
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    const saveBtn = container.querySelector('button[aria-label="Save Settings"]') as unknown as HappyHtmlElement;
    await act(async () => {
      saveBtn.click();
    });
    await flushMicrotasks();
    expect(mockState.settingsState.save).toHaveBeenCalledTimes(1);

    const resetBtn = container.querySelector('button[aria-label="Reset to Defaults"]') as unknown as HappyHtmlElement;
    await act(async () => {
      resetBtn.click();
    });
    await flushMicrotasks();
    expect(mockState.settingsState.reset).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("Settings reset to portable defaults.");
  });
});
