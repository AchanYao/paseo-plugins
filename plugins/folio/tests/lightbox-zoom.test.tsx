import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FolioToolCardData } from "../shared/timeline-cards.js";

// Stateful React hook engine with real useEffect execution & cleanup so Image.getSize,
// active-lightbox registration, and Rules-of-Hooks consistency are verified faithfully.
type HookSlot =
  | { kind: "state"; value: unknown; setter: (next: unknown) => void }
  | { kind: "ref"; current: unknown }
  | { kind: "memo"; value: unknown }
  | { kind: "effect"; deps: unknown[] | undefined; cleanup?: () => void };

const hookStore = new Map<string, HookSlot[]>();
const renderHookCounts = new Map<string, number>();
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
  renderHookCounts.clear();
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

let mockPlatformOS: "web" | "ios" | "android" = "web";
let mockWindowDimensions = { width: 1440, height: 900, scale: 2, fontScale: 1 };
let mockAgentTaskId = "";
let mockGetSizeSizes: Record<string, { width: number; height: number }> = {};
const mockGetSizeCalls: string[] = [];

let mockQueryResponder: (queryKey: unknown[]) => {
  isPending: boolean;
  isError: boolean;
  isFetching?: boolean;
  data: unknown;
  error: unknown;
  refetch: () => void;
} = () => ({ isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() });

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
          throw new Error(`Hook order mismatch at ${currentInstancePath}[${idx}]`);
        }
        slot.value = value;
      }
      return value;
    },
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
  Platform: {
    get OS() {
      return mockPlatformOS;
    },
  },
  useWindowDimensions: () => mockWindowDimensions,
  Modal: (props: Record<string, unknown>) =>
    props.visible ? React.createElement("RNModal", props, props.children as React.ReactNode) : null,
  View: (props: Record<string, unknown>) => React.createElement("View", props, props.children as React.ReactNode),
  Text: (props: Record<string, unknown>) => React.createElement("Text", props, props.children as React.ReactNode),
  Pressable: (props: Record<string, unknown>) => React.createElement("Pressable", props, props.children as React.ReactNode),
  Image: Object.assign(
    (props: Record<string, unknown>) => React.createElement("Image", props),
    {
      getSize: (uri: string, success: (w: number, h: number) => void, failure?: () => void) => {
        mockGetSizeCalls.push(uri);
        const hit = mockGetSizeSizes[uri];
        if (hit) success(hit.width, hit.height);
        else failure?.();
      },
    },
  ),
  ActivityIndicator: () => React.createElement("ActivityIndicator", null),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: { queryKey: unknown[] }) => mockQueryResponder(opts.queryKey),
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn(async () => {}) }),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  openExternalUrl: vi.fn(async () => {}),
  useAgent: (_id: string, selector: (agent: { labels?: Record<string, string> }) => unknown) =>
    selector(mockAgentTaskId ? { labels: { "folio.task_id": mockAgentTaskId } } : {}),
  useAgents: () => [],
  useRpc: () => async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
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
    ({
      open,
      title,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      title?: string;
      onOpenChange?: (nextOpen: boolean) => void;
      children?: React.ReactNode;
    }) => (open ? React.createElement("UIModal", { title, onOpenChange }, children) : null),
    { Content: ({ children }: { children?: React.ReactNode }) => React.createElement("UIModalContent", null, children) },
  ),
  ScrollView: (props: Record<string, unknown>) =>
    React.createElement("ScrollView", props, props.children as React.ReactNode),
  SidebarRow: () => null,
  ComposerPill: () => null,
  Loading: () => null,
  copyText: vi.fn(async () => {}),
}));

import { FolioChatFooterItem } from "../client/chat-footer.js";
import {
  LIGHTBOX_MAX_ZOOM,
  clampLightboxIndex,
  computeClickZoomToggle,
  computeFitScale,
  computeImageDisplaySize,
  computeLightboxDialogLayout,
  computePaneViewport,
  formatNaturalDimensions,
  isImageLightboxActive,
  resetActiveLightboxClosers,
  stepLightboxZoom,
} from "../client/lightbox-logic.js";
import { FolioToolCardView } from "../client/timeline-tool-card.js";
import { FolioImageLightboxModal } from "../client/visual-preview.js";
import { subscribeLightboxKeys } from "../client/web.js";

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

const LIGHT_THEME = {
  colors: {
    surface0: "#FFFFFF",
    surface1: "#F4F6F8",
    surface2: "#EAECEF",
    border: "#D0D7DE",
    foreground: "#1F2328",
    foregroundMuted: "#656D76",
    accent: "#0969DA",
    accentForeground: "#FFFFFF",
    statusSuccess: "#1A7F37",
    statusWarning: "#9A6700",
    statusDanger: "#CF222E",
  },
  fontSize: { sm: 12, base: 14, lg: 18, xl: 20, "2xl": 24, "3xl": 28, "4xl": 32, content: 14, code: 12 },
};

interface Snap {
  text: string;
  rnModals: Array<{ props: Record<string, unknown>; text: string }>;
  uiModals: Array<{ props: Record<string, unknown>; text: string }>;
  views: Array<{ style: Record<string, unknown>; text: string }>;
  scrollViews: Array<{
    horizontal: boolean;
    style: Record<string, unknown>;
    contentContainerStyle: Record<string, unknown>;
  }>;
  images: Array<{
    style: Record<string, unknown>;
    onLoad?: (ev: { nativeEvent: { source?: { width: number; height: number; uri: string } } }) => void;
  }>;
  pressables: Array<{
    label: string;
    text: string;
    style: Record<string, unknown>;
    onPress?: () => void;
  }>;
}

function flattenStyle(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (Array.isArray(raw)) {
    return Object.assign({}, ...raw.map(flattenStyle));
  }
  return typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

function renderTree(element: React.ReactNode, rootPath = "root"): Snap {
  const rnModals: Snap["rnModals"] = [];
  const uiModals: Snap["uiModals"] = [];
  const views: Snap["views"] = [];
  const scrollViews: Snap["scrollViews"] = [];
  const images: Snap["images"] = [];
  const pressables: Snap["pressables"] = [];

  function walk(node: React.ReactNode, path: string): string {
    if (node === null || node === undefined || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) {
      return node.map((child, idx) => walk(child, `${path}[${idx}]`)).join("");
    }
    if (React.isValidElement(node)) {
      const type = node.type;
      const props = node.props as Record<string, unknown>;
      const keyPart = node.key !== null ? `#${String(node.key)}` : "";
      if (typeof type === "function") {
        const compPath = `${path}/${type.name || "Anon"}${keyPart}`;
        const prevPath = currentInstancePath;
        const prevIndex = currentHookIndex;
        currentInstancePath = compPath;
        currentHookIndex = 0;
        const rendered = (type as (p: Record<string, unknown>) => React.ReactNode)(props);
        const count = currentHookIndex;
        const previousCount = renderHookCounts.get(compPath);
        if (previousCount !== undefined && previousCount !== count) {
          throw new Error(`Hook count mismatch at ${compPath}: ${previousCount} -> ${count}`);
        }
        renderHookCounts.set(compPath, count);
        currentInstancePath = prevPath;
        currentHookIndex = prevIndex;
        return walk(rendered, compPath);
      }
      const tag = typeof type === "string" ? type : "Node";
      const inner = walk(props.children as React.ReactNode, `${path}/${tag}${keyPart}`);
      if (tag === "RNModal") rnModals.push({ props, text: inner });
      if (tag === "UIModal") uiModals.push({ props, text: inner });
      if (tag === "View") views.push({ style: flattenStyle(props.style), text: inner });
      if (tag === "ScrollView") {
        scrollViews.push({
          horizontal: Boolean(props.horizontal),
          style: flattenStyle(props.style),
          contentContainerStyle: flattenStyle(props.contentContainerStyle),
        });
      }
      if (tag === "Image") {
        images.push({
          style: flattenStyle(props.style),
          onLoad: typeof props.onLoad === "function" ? (props.onLoad as Snap["images"][0]["onLoad"]) : undefined,
        });
      }
      if (tag === "Pressable") {
        pressables.push({
          label: String(props.accessibilityLabel ?? ""),
          text: inner.trim(),
          style: flattenStyle(props.style),
          onPress: typeof props.onPress === "function" ? (props.onPress as () => void) : undefined,
        });
      }
      return tag === "View" || tag === "Pressable" || tag === "RNModal" || tag === "UIModal" ? ` ${inner} ` : inner;
    }
    return "";
  }

  return { text: walk(element, rootPath), rnModals, uiModals, views, scrollViews, images, pressables };
}

function makeCard(overrides: Partial<FolioToolCardData> = {}): FolioToolCardData {
  return {
    action: "add_comment",
    status: "completed",
    toolName: "add_comment",
    callId: "call_1",
    taskId: "tsk_demo",
    entityId: "cmt_1",
    stageRunId: "",
    commentKind: "note",
    commentStatus: "",
    scopeLabel: "本阶段",
    title: "",
    body: "截图已附上",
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
    attachmentIds: ["att_1", "att_2"],
    attachmentsMeta: [
      { id: "att_1", filename: "shot-1.png", mimeType: "image/png", sizeBytes: 1_200_000 },
      { id: "att_2", filename: "shot-2.png", mimeType: "image/png", sizeBytes: 980_000 },
    ],
    errorText: "",
    rawPreview: "",
    truncated: false,
    isShellUpload: false,
    ...overrides,
  };
}

describe("lightbox zoom and layout pure logic", () => {
  it("computes wide desktop dialog layout far beyond 520px and full-viewport compact layout", () => {
    const fhd = computeLightboxDialogLayout(1920, 1080, false);
    expect(fhd.isCompact).toBe(false);
    expect(fhd.cardWidth).toBe(1440);
    expect(fhd.cardHeight).toBeGreaterThanOrEqual(960);

    const laptop = computeLightboxDialogLayout(1440, 900, false);
    expect(laptop.cardWidth).toBeGreaterThan(1280);
    expect(laptop.cardWidth).toBeLessThanOrEqual(1440);
    expect(laptop.cardHeight).toBeGreaterThan(780);

    const mobile = computeLightboxDialogLayout(390, 844, true);
    expect(mobile.isCompact).toBe(true);
    expect(mobile.cardWidth).toBe(374);
    expect(mobile.cardHeight).toBe(828);

    const fallback = computeLightboxDialogLayout(0, NaN, false);
    expect(fallback.cardWidth).toBeGreaterThan(1000);
    expect(fallback.cardHeight).toBeGreaterThan(600);
  });

  it("fits large images without clipping and avoids upscaling small images in fit mode", () => {
    expect(computeFitScale({ width: 2560, height: 1600 }, { width: 1280, height: 800 })).toBeCloseTo(0.5, 4);
    expect(computeFitScale({ width: 400, height: 300 }, { width: 1280, height: 800 })).toBe(1);
    expect(computeFitScale({ width: 1000, height: 2000 }, { width: 1200, height: 800 })).toBeCloseTo(0.4, 4);
  });

  it("toggles fit to 100% for oversized images and 200% for small images on click", () => {
    const large = { width: 2400, height: 1600 };
    const small = { width: 480, height: 320 };
    const viewport = { width: 1200, height: 800 };

    const zoomedLarge = computeClickZoomToggle({ mode: "fit", scale: 1 }, large, viewport);
    expect(zoomedLarge).toEqual({ mode: "scale", scale: 1 });
    expect(computeClickZoomToggle(zoomedLarge, large, viewport)).toEqual({ mode: "fit", scale: 1 });

    const zoomedSmall = computeClickZoomToggle({ mode: "fit", scale: 1 }, small, viewport);
    expect(zoomedSmall).toEqual({ mode: "scale", scale: 2 });
    expect(computeClickZoomToggle(zoomedSmall, small, viewport)).toEqual({ mode: "fit", scale: 1 });
  });

  it("steps zoom smoothly across stops and snaps back to fit when zooming out", () => {
    const large = { width: 2400, height: 1600 };
    const viewport = { width: 1200, height: 800 };

    const s1 = stepLightboxZoom({ mode: "fit", scale: 1 }, "in", large, viewport);
    expect(s1).toEqual({ mode: "scale", scale: 0.75 });
    const s2 = stepLightboxZoom(s1, "in", large, viewport);
    expect(s2).toEqual({ mode: "scale", scale: 1 });
    const s3 = stepLightboxZoom(s2, "in", large, viewport);
    expect(s3).toEqual({ mode: "scale", scale: 1.5 });
    const sMax = stepLightboxZoom({ mode: "scale", scale: LIGHTBOX_MAX_ZOOM }, "in", large, viewport);
    expect(sMax).toEqual({ mode: "scale", scale: LIGHTBOX_MAX_ZOOM });

    const backTo075 = stepLightboxZoom(s2, "out", large, viewport);
    expect(backTo075).toEqual({ mode: "scale", scale: 0.75 });
    const backToFit = stepLightboxZoom(backTo075, "out", large, viewport);
    expect(backToFit).toEqual({ mode: "fit", scale: 1 });
    expect(stepLightboxZoom(backToFit, "out", large, viewport)).toEqual({ mode: "fit", scale: 1 });
  });

  it("computes real pixel dimensions and scrolling flags for zoomed states", () => {
    const large = { width: 2560, height: 1440 };
    const viewport = { width: 1200, height: 700 };

    const fit = computeImageDisplaySize({ mode: "fit", scale: 1 }, large, viewport);
    expect(fit.renderWidth).toBeLessThanOrEqual(viewport.width);
    expect(fit.renderHeight).toBeLessThanOrEqual(viewport.height);
    expect(fit.shouldScrollX).toBe(false);
    expect(fit.shouldScrollY).toBe(false);
    expect(fit.zoomLabel).toBe("适应");
    expect(fit.isZoomed).toBe(false);

    const exact = computeImageDisplaySize({ mode: "scale", scale: 1 }, large, viewport);
    expect(exact.renderWidth).toBe(2560);
    expect(exact.renderHeight).toBe(1440);
    expect(exact.shouldScrollX).toBe(true);
    expect(exact.shouldScrollY).toBe(true);
    expect(exact.zoomLabel).toBe("100%");
    expect(exact.isZoomed).toBe(true);

    const twoX = computeImageDisplaySize({ mode: "scale", scale: 2 }, large, viewport);
    expect(twoX.renderWidth).toBe(5120);
    expect(twoX.renderHeight).toBe(2880);
    expect(twoX.zoomLabel).toBe("200%");

    const unknown = computeImageDisplaySize({ mode: "scale", scale: 1.5 }, null, viewport);
    expect(unknown.renderWidth).toBe(1800);
    expect(unknown.renderHeight).toBe(1050);
    expect(unknown.shouldScrollX).toBe(true);
    expect(unknown.shouldScrollY).toBe(true);
  });

  it("splits pane viewport horizontally on desktop side-by-side and vertically on compact", () => {
    const desktopLayout = computeLightboxDialogLayout(1440, 900, false);
    const singlePane = computePaneViewport(desktopLayout, "single", true, false);
    const sbsDesktop = computePaneViewport(desktopLayout, "side_by_side", true, false);
    expect(sbsDesktop.width).toBeLessThan(singlePane.width * 0.55);
    expect(sbsDesktop.height).toBeCloseTo(singlePane.height, -1);

    const compactLayout = computeLightboxDialogLayout(390, 844, true);
    const singleCompact = computePaneViewport(compactLayout, "single", true, false);
    const sbsCompact = computePaneViewport(compactLayout, "side_by_side", true, false);
    expect(sbsCompact.height).toBeLessThan(singleCompact.height * 0.55);

    expect(clampLightboxIndex(-1, 3)).toBe(0);
    expect(clampLightboxIndex(5, 3)).toBe(2);
    expect(clampLightboxIndex(1, 0)).toBe(0);
    expect(formatNaturalDimensions({ width: 1920.4, height: 1080.2 })).toBe("1920 × 1080");
    expect(formatNaturalDimensions(null)).toBe("");
  });
});

describe("web lightbox keyboard shortcuts", () => {
  beforeEach(() => {
    mockPlatformOS = "web";
  });

  it("handles nav/zoom/Esc, calls stopPropagation, and ignores IME composing and input targets", () => {
    const listeners: Array<(e: Record<string, unknown>) => void> = [];
    const g = globalThis as unknown as Record<string, unknown>;
    const prevAdd = g.addEventListener;
    const prevRemove = g.removeEventListener;
    g.addEventListener = (_type: string, fn: (e: Record<string, unknown>) => void) => {
      listeners.push(fn);
    };
    g.removeEventListener = (_type: string, fn: (e: Record<string, unknown>) => void) => {
      const idx = listeners.indexOf(fn);
      if (idx >= 0) listeners.splice(idx, 1);
    };

    try {
      const handlers = {
        onPrev: vi.fn(),
        onNext: vi.fn(),
        onClose: vi.fn(),
        onToggleAb: vi.fn(),
        onZoomIn: vi.fn(),
        onZoomOut: vi.fn(),
        onZoomReset: vi.fn(),
      };
      const cleanup = subscribeLightboxKeys(handlers);
      expect(listeners).toHaveLength(1);
      const fire = (event: Record<string, unknown>) => {
        const stopPropagation = vi.fn();
        const preventDefault = vi.fn();
        listeners[0]?.({ preventDefault, stopPropagation, ...event });
        return { preventDefault, stopPropagation };
      };

      fire({ key: "ArrowLeft" });
      fire({ key: "ArrowRight" });
      fire({ key: " ", code: "Space" });
      fire({ key: "+" });
      fire({ key: "=" });
      fire({ key: "-" });
      fire({ key: "0" });
      const escEv = fire({ key: "Escape" });

      expect(handlers.onPrev).toHaveBeenCalledTimes(1);
      expect(handlers.onNext).toHaveBeenCalledTimes(1);
      expect(handlers.onToggleAb).toHaveBeenCalledTimes(1);
      expect(handlers.onZoomIn).toHaveBeenCalledTimes(2);
      expect(handlers.onZoomOut).toHaveBeenCalledTimes(1);
      expect(handlers.onZoomReset).toHaveBeenCalledTimes(1);
      expect(handlers.onClose).toHaveBeenCalledTimes(1);
      expect(escEv.stopPropagation).toHaveBeenCalledTimes(1);

      // Ignore IME composing keystrokes ([M3]).
      fire({ key: "Escape", isComposing: true });
      fire({ key: "+", keyCode: 229 });
      expect(handlers.onClose).toHaveBeenCalledTimes(1);
      expect(handlers.onZoomIn).toHaveBeenCalledTimes(2);

      // Ignore zoom shortcuts when Ctrl/Cmd/Alt is pressed so native browser zoom stays intact.
      fire({ key: "+", ctrlKey: true });
      fire({ key: "-", metaKey: true });
      fire({ key: "0", altKey: true });
      expect(handlers.onZoomIn).toHaveBeenCalledTimes(2);
      expect(handlers.onZoomOut).toHaveBeenCalledTimes(1);
      expect(handlers.onZoomReset).toHaveBeenCalledTimes(1);

      // Ignore shortcuts inside editable inputs (except Escape).
      fire({ key: "ArrowRight", target: { tagName: "INPUT" } });
      fire({ key: "+", target: { tagName: "TEXTAREA" } });
      fire({ key: "Escape", target: { tagName: "INPUT" } });
      expect(handlers.onNext).toHaveBeenCalledTimes(1);
      expect(handlers.onZoomIn).toHaveBeenCalledTimes(2);
      expect(handlers.onClose).toHaveBeenCalledTimes(2);

      cleanup();
      expect(listeners).toHaveLength(0);
    } finally {
      g.addEventListener = prevAdd;
      g.removeEventListener = prevRemove;
    }
  });
});

describe("unified FolioImageLightboxModal, B1 scrolling, B2 nested Esc, and Web Image.getSize", () => {
  beforeEach(() => {
    resetHookEngine();
    resetActiveLightboxClosers();
    mockPlatformOS = "web";
    mockAgentTaskId = "";
    mockWindowDimensions = { width: 1440, height: 900, scale: 2, fontScale: 1 };
    mockGetSizeCalls.length = 0;
    mockGetSizeSizes = {
      "data:image/png;base64,LARGE_A": { width: 2560, height: 1440 },
      "data:image/png;base64,SMALL_B": { width: 480, height: 320 },
    };
    mockQueryResponder = (key) => {
      if (key[0] === "folio-timeline-attachment") {
        const id = key[2];
        return {
          isPending: false,
          isError: false,
          data: id === "att_2" ? "data:image/png;base64,SMALL_B" : "data:image/png;base64,LARGE_A",
          error: null,
          refetch: vi.fn(),
        };
      }
      return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
    };
  });

  it("resolves natural dimensions via Image.getSize on Web and fixes B1 nested ScrollView flex layout", () => {
    const images = [
      { id: "att_1", filename: "hi-res-1.png", mimeType: "image/png", sizeBytes: 1_200_000 },
      { id: "att_2", filename: "small-2.png", mimeType: "image/png", sizeBytes: 98_000 },
    ];
    const onClose = vi.fn();

    const closed = renderTree(
      React.createElement(FolioImageLightboxModal, {
        taskId: "tsk_demo",
        images,
        open: false,
        initialIndex: 0,
        theme: DARK_THEME,
        compact: false,
        onClose,
        onOpenFolio: vi.fn(),
      }),
    );
    flushEffects();
    expect(closed.rnModals).toHaveLength(0);
    expect(isImageLightboxActive()).toBe(false);

    const openEl = React.createElement(FolioImageLightboxModal, {
      taskId: "tsk_demo",
      images,
      open: true,
      initialIndex: 0,
      theme: DARK_THEME,
      compact: false,
      onClose,
      onOpenFolio: vi.fn(),
    });
    let snap = renderTree(openEl);
    flushEffects();
    expect(mockGetSizeCalls).toContain("data:image/png;base64,LARGE_A");
    expect(isImageLightboxActive()).toBe(true);

    // Re-render to observe state updated by Image.getSize (even when onLoad omits nativeEvent.source on Web).
    snap = renderTree(openEl);
    expect(snap.rnModals).toHaveLength(1);
    expect(snap.uiModals).toHaveLength(0);
    expect(snap.rnModals[0]?.props.transparent).toBe(true);
    expect(snap.text).toContain("2560 × 1440");

    // Outer overlay sits above Paseo #overlay-root; desktop dialog far exceeds 520px.
    expect(snap.views.some((v) => typeof v.style.zIndex === "number" && v.style.zIndex >= 1000)).toBe(true);
    expect(snap.views.some((v) => typeof v.style.width === "number" && v.style.width > 1200)).toBe(true);

    // Click image to toggle Fit -> 100% (1:1 real pixels = 2560×1440).
    const toggleZoomBtn = snap.pressables.find((p) => p.label.includes("放大或还原图片"));
    expect(toggleZoomBtn?.onPress).toBeTypeOf("function");
    toggleZoomBtn?.onPress?.();
    snap = renderTree(openEl);

    // Verify B1 Flexbox contract on outer horizontal and inner vertical ScrollViews.
    const outerH = snap.scrollViews.find((s) => s.horizontal && s.contentContainerStyle.alignItems === "stretch");
    expect(outerH).toBeDefined();
    expect(outerH?.style.flex).toBe(1);
    expect(outerH?.style.minHeight).toBe(0);
    expect(outerH?.contentContainerStyle.height).toBe("100%");
    expect(outerH?.contentContainerStyle.justifyContent).toBe("flex-start");

    const innerV = snap.scrollViews.find((s) => !s.horizontal && s.contentContainerStyle.padding === 8);
    expect(innerV).toBeDefined();
    expect(innerV?.style.flex).toBeUndefined();
    expect(innerV?.style.flexGrow).toBe(0);
    expect(innerV?.style.flexShrink).toBe(0);
    expect(innerV?.style.height).toBe("100%");
    expect(innerV?.style.width).toBe(2560 + 16);
    expect(innerV?.contentContainerStyle.justifyContent).toBe("flex-start");

    const zoomedPressable = snap.pressables.find((p) => p.label.includes("当前已放大"));
    expect(zoomedPressable?.style.flexShrink).toBe(0);
    expect(zoomedPressable?.style.width).toBe(2560);
    expect(zoomedPressable?.style.height).toBe(1440);
    expect(snap.images.some((img) => img.style.width === 2560 && img.style.height === 1440)).toBe(true);

    // Preset button 200% updates real rendered pixels.
    const preset200 = snap.pressables.find((p) => p.label === "缩放至 200%");
    preset200?.onPress?.();
    snap = renderTree(openEl);
    expect(snap.images.some((img) => img.style.width === 5120 && img.style.height === 2880)).toBe(true);

    // Reset via "适应窗口".
    const fitBtn = snap.pressables.find((p) => p.label === "适应窗口");
    fitBtn?.onPress?.();
    snap = renderTree(openEl);
    expect(snap.scrollViews.some((s) => !s.horizontal && s.contentContainerStyle.padding === 8)).toBe(false);

    // Switch to side_by_side and verify clicking Pane B scales by SMALL_B (480x320 -> 200% = 960x640) ([M1]).
    const sbsBtn = snap.pressables.find((p) => p.text === "并排对比");
    sbsBtn?.onPress?.();
    snap = renderTree(openEl);
    flushEffects();
    snap = renderTree(openEl);
    const zoomBtns = snap.pressables.filter((p) => p.label.includes("放大或还原图片"));
    expect(zoomBtns).toHaveLength(2);
    zoomBtns[1]?.onPress?.();
    snap = renderTree(openEl);
    expect(snap.images.some((img) => img.style.width === 960 && img.style.height === 640)).toBe(true);

    // Backdrop close triggers onClose and closing unregisters active lightbox closer.
    const backdropBtn = snap.pressables.find((p) => p.label === "关闭大图背景");
    backdropBtn?.onPress?.();
    expect(onClose).toHaveBeenCalledTimes(1);

    const closedAgain = renderTree(
      React.createElement(FolioImageLightboxModal, {
        taskId: "tsk_demo",
        images,
        open: false,
        initialIndex: 0,
        theme: DARK_THEME,
        compact: false,
        onClose,
        onOpenFolio: vi.fn(),
      }),
    );
    flushEffects();
    expect(closedAgain.rnModals).toHaveLength(0);
    expect(isImageLightboxActive()).toBe(false);
  });

  it("isolates naturalSizes per taskId ([M2]) and wraps bottom bar without shortcuts on 760px desktop ([I2])", () => {
    mockWindowDimensions = { width: 760, height: 700, scale: 2, fontScale: 1 };
    const imgs = [
      { id: "att_1", filename: "a.png", mimeType: "image/png", sizeBytes: 100_000 },
      { id: "att_2", filename: "b.png", mimeType: "image/png", sizeBytes: 100_000 },
    ];
    let snap = renderTree(
      React.createElement(FolioImageLightboxModal, {
        taskId: "tsk_one",
        images: imgs,
        open: true,
        initialIndex: 0,
        theme: LIGHT_THEME,
        compact: false,
        onClose: vi.fn(),
        onOpenFolio: vi.fn(),
      }),
    );
    flushEffects();
    snap = renderTree(
      React.createElement(FolioImageLightboxModal, {
        taskId: "tsk_one",
        images: imgs,
        open: true,
        initialIndex: 0,
        theme: LIGHT_THEME,
        compact: false,
        onClose: vi.fn(),
        onOpenFolio: vi.fn(),
      }),
    );
    expect(snap.text).toContain("2560 × 1440");
    // 760px wide -> cardWidth 707 < 960 -> shortcut legend hidden and bottom bar wraps.
    expect(snap.text).not.toContain("Space 切 A/B");
    expect(snap.views.some((v) => v.style.borderTopWidth === 1 && v.style.flexWrap === "wrap")).toBe(true);

    // Switching taskId with the same attachment id must not leak cached dimensions from tsk_one.
    mockGetSizeSizes = {};
    const taskTwoSnap = renderTree(
      React.createElement(FolioImageLightboxModal, {
        taskId: "tsk_two",
        images: imgs,
        open: true,
        initialIndex: 0,
        theme: LIGHT_THEME,
        compact: false,
        onClose: vi.fn(),
        onOpenFolio: vi.fn(),
      }),
    );
    flushEffects();
    expect(taskTwoSnap.text).not.toContain("2560 × 1440");
  });

  it("coordinates nested Escape in chat-footer Modal so first Esc closes only lightbox ([B2])", () => {
    mockAgentTaskId = "tsk_demo";
    mockQueryResponder = (key) => {
      if (key[0] === "folio") {
        return {
          isPending: false,
          isError: false,
          data: {
            taskId: "tsk_demo",
            folioState: "ready",
            folioUrl: "http://127.0.0.1:47321",
            capabilities: { reviewBriefs: 1 },
            activeBrief: {
              id: "brf_1",
              taskId: "tsk_demo",
              taskStageId: "stg_1",
              stageName: "设计",
              stagePosition: 0,
              kind: "decision",
              latestRev: 1,
              rev: 1,
              status: "pending_review",
              activeRunId: "run_1",
              approvalEffect: "continue_stage",
              title: "简报",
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
                title: "简报",
                bottomLine: "结论",
                sections: [],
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
              revisions: [],
              annotations: [],
            },
            stages: [],
            task: { title: "Demo", currentStageName: "设计" },
          },
          error: null,
          refetch: vi.fn(),
        };
      }
      return { isPending: false, isError: false, data: undefined, error: null, refetch: vi.fn() };
    };

    const footerEl = React.createElement(FolioChatFooterItem, {
      agentId: "agt_1",
      workspaceId: "ws_1",
      theme: DARK_THEME,
      layout: { compact: false, platform: "web" },
      host: { id: "h1", label: "Mac", connected: true },
      openScreen: vi.fn(),
    } as never);

    let snap = renderTree(footerEl, "footer");
    flushEffects();
    const openBtn = snap.pressables.find((p) => p.text.includes("立即审阅"));
    openBtn?.onPress?.();
    snap = renderTree(footerEl, "footer");
    flushEffects();
    expect(snap.uiModals).toHaveLength(1);

    // Mount an active image lightbox on top of the review modal.
    const lightboxCloseSpy = vi.fn();
    renderTree(
      React.createElement(FolioImageLightboxModal, {
        taskId: "tsk_demo",
        images: [{ id: "att_1", filename: "nested.png", mimeType: "image/png", sizeBytes: 100_000 }],
        open: true,
        initialIndex: 0,
        theme: DARK_THEME,
        compact: false,
        onClose: lightboxCloseSpy,
        onOpenFolio: vi.fn(),
      }),
      "nestedLightbox",
    );
    flushEffects();
    expect(isImageLightboxActive()).toBe(true);

    // First Escape fires parent UIModal.onOpenChange(false): closes ONLY lightbox, review modal stays open!
    const onOpenChange = snap.uiModals[0]?.props.onOpenChange as (nextOpen: boolean) => void;
    onOpenChange(false);
    expect(lightboxCloseSpy).toHaveBeenCalledTimes(1);
    snap = renderTree(footerEl, "footer");
    flushEffects();
    expect(snap.uiModals).toHaveLength(1);

    // Once lightbox unmounts, second Escape closes the review modal.
    renderTree(
      React.createElement(FolioImageLightboxModal, {
        taskId: "tsk_demo",
        images: [{ id: "att_1", filename: "nested.png", mimeType: "image/png", sizeBytes: 100_000 }],
        open: false,
        initialIndex: 0,
        theme: DARK_THEME,
        compact: false,
        onClose: lightboxCloseSpy,
        onOpenFolio: vi.fn(),
      }),
      "nestedLightbox",
    );
    flushEffects();
    expect(isImageLightboxActive()).toBe(false);
    onOpenChange(false);
    snap = renderTree(footerEl, "footer");
    expect(snap.uiModals).toHaveLength(0);
  });

  it("uses the unified wide zoomable lightbox from timeline card thumbnails", () => {
    const el = React.createElement(FolioToolCardView, {
      data: makeCard(),
      theme: LIGHT_THEME,
      layout: { compact: false },
      agentTaskId: "tsk_demo",
    });
    let snap = renderTree(el);
    expect(snap.rnModals).toHaveLength(0);

    const thumbBtn = snap.pressables.find((p) => p.label.includes("shot-1.png"));
    thumbBtn?.onPress?.();

    snap = renderTree(el);
    expect(snap.rnModals).toHaveLength(1);
    expect(snap.uiModals).toHaveLength(0);
    expect(snap.text).toContain("适应");
    expect(snap.text).toContain("200%");
    expect(snap.text).toContain("并排对比");
  });

  it("keeps compact mobile touch targets >= 44px and zero DOM globals outside web.ts", () => {
    mockWindowDimensions = { width: 390, height: 844, scale: 3, fontScale: 1 };
    const snap = renderTree(
      React.createElement(FolioImageLightboxModal, {
        taskId: "tsk_demo",
        images: [{ id: "att_1", filename: "mobile.png", mimeType: "image/png", sizeBytes: 512_000 }],
        open: true,
        initialIndex: 0,
        theme: LIGHT_THEME,
        compact: true,
        onClose: vi.fn(),
        onOpenFolio: vi.fn(),
      }),
    );
    expect(snap.rnModals).toHaveLength(1);
    const closeBtn = snap.pressables.find((p) => p.label === "关闭图片灯箱");
    expect(typeof closeBtn?.style.minHeight === "number" && closeBtn.style.minHeight >= 44).toBe(true);
    const zoomInBtn = snap.pressables.find((p) => p.label === "放大图片");
    expect(typeof zoomInBtn?.style.minHeight === "number" && zoomInBtn.style.minHeight >= 44).toBe(true);

    for (const file of ["lightbox-logic.ts", "visual-preview.tsx", "timeline-tool-card.tsx", "chat-footer.tsx"]) {
      const content = readFileSync(resolve("client", file), "utf8");
      expect(content).not.toMatch(/document\.|window\.|localStorage|navigator\.|className=|onClick=/);
      expect(content).not.toMatch(/<(div|span|button|input|textarea|select|a|p|h[1-6])[ />]/);
    }
  });
});
