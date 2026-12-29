import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildStaticPreview } from "../server/static-preview.js";
import { STATIC_PREVIEW_CSP } from "../shared/html-sandbox.js";

// Minimal hook engine with real effects and timers so PreviewFrame's GPUI readiness probe runs.
type HookSlot =
  | { kind: "state"; value: unknown; setter: (next: unknown) => void }
  | { kind: "ref"; current: unknown }
  | { kind: "effect"; deps: unknown[] | undefined; cleanup?: () => void };

const hookStore = new Map<string, HookSlot[]>();
let currentPath = "root";
let currentIndex = 0;
let pendingEffects: Array<{ path: string; idx: number; fn: () => void | (() => void); deps: unknown[] | undefined }> = [];
let stateDirty = false;

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

function resetHooks() {
  for (const slots of hookStore.values()) {
    for (const slot of slots) {
      if (slot.kind === "effect" && slot.cleanup) slot.cleanup();
    }
  }
  hookStore.clear();
  pendingEffects = [];
  currentPath = "root";
  currentIndex = 0;
  stateDirty = false;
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
      const slots = hookStore.get(currentPath) ?? [];
      hookStore.set(currentPath, slots);
      const idx = currentIndex++;
      if (idx >= slots.length) {
        const initial = typeof init === "function" ? (init as () => unknown)() : init;
        const slot: { kind: "state"; value: unknown; setter: (next: unknown) => void } = {
          kind: "state",
          value: initial,
          setter: (next: unknown) => {
            const resolved = typeof next === "function" ? (next as (prev: unknown) => unknown)(slot.value) : next;
            if (!Object.is(slot.value, resolved)) {
              slot.value = resolved;
              stateDirty = true;
            }
          },
        };
        slots[idx] = slot;
      }
      const slot = slots[idx] as { value: unknown; setter: (next: unknown) => void };
      return [slot.value, slot.setter];
    },
    useRef: (init: unknown) => {
      const slots = hookStore.get(currentPath) ?? [];
      hookStore.set(currentPath, slots);
      const idx = currentIndex++;
      if (idx >= slots.length) slots[idx] = { kind: "ref", current: init };
      return slots[idx] as { current: unknown };
    },
    useMemo: (fn: () => unknown) => fn(),
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      const slots = hookStore.get(currentPath) ?? [];
      hookStore.set(currentPath, slots);
      const idx = currentIndex++;
      if (idx >= slots.length) {
        slots[idx] = { kind: "effect", deps: undefined };
        pendingEffects.push({ path: currentPath, idx, fn, deps });
      } else {
        const slot = slots[idx] as { kind: "effect"; deps: unknown[] | undefined; cleanup?: () => void };
        if (depsChanged(slot.deps, deps)) {
          pendingEffects.push({ path: currentPath, idx, fn, deps });
        }
      }
    },
  };
});

let lastFrameProps: Record<string, unknown> | null = null;

vi.mock("react-native", () => ({
  View: (props: Record<string, unknown>) => React.createElement("View", props, props.children as React.ReactNode),
  Text: (props: Record<string, unknown>) => React.createElement("Text", props, props.children as React.ReactNode),
  Pressable: (props: Record<string, unknown>) => React.createElement("Pressable", props, props.children as React.ReactNode),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  HtmlFrame: (props: Record<string, unknown>) => {
    lastFrameProps = props;
    return React.createElement("HtmlFrame", props);
  },
}));

import { PreviewFrame, type PreviewFrameProps } from "../client/preview-frame.js";
import { HTML_FRAME_READY_TIMEOUT_MS } from "../shared/html-sandbox.js";

const DARK_THEME = {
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
  fontSize: { sm: 12, base: 14, lg: 18, xl: 20, "2xl": 24, "3xl": 28, "4xl": 32, content: 14, code: 12 },
};

const LIGHT_THEME = {
  ...DARK_THEME,
  colors: { ...DARK_THEME.colors, surface0: "#FFFFFF", foreground: "#111111" },
};

interface Rendered {
  text: string;
  frameCount: number;
  pressables: Array<{ label: string; text: string; onPress?: () => void }>;
}

function walkTree(node: React.ReactNode, path: string): { text: string; frameCount: number; pressables: Rendered["pressables"] } {
  let text = "";
  let frameCount = 0;
  const pressables: Rendered["pressables"] = [];
  function walk(n: React.ReactNode, p: string): void {
    if (n === null || n === undefined || typeof n === "boolean") return;
    if (typeof n === "string" || typeof n === "number") {
      text += String(n);
      return;
    }
    if (Array.isArray(n)) {
      n.forEach((child, i) => walk(child, `${p}[${i}]`));
      return;
    }
    if (!React.isValidElement(n)) return;
    const props = n.props as Record<string, unknown>;
    if (typeof n.type === "function") {
      const prevPath = currentPath;
      const prevIndex = currentIndex;
      currentPath = p;
      currentIndex = 0;
      const rendered = (n.type as (p: Record<string, unknown>) => React.ReactNode)(props);
      currentPath = prevPath;
      currentIndex = prevIndex;
      walk(rendered, p);
      return;
    }
    const tag = String(n.type);
    if (tag === "HtmlFrame") frameCount += 1;
    const before = text.length;
    walk(props.children as React.ReactNode, `${p}/${tag}`);
    if (tag === "Pressable") {
      pressables.push({
        label: String(props.accessibilityLabel ?? ""),
        text: text.slice(before).trim(),
        onPress: typeof props.onPress === "function" ? (props.onPress as () => void) : undefined,
      });
    }
  }
  walk(node, path);
  return { text, frameCount, pressables };
}

function renderPreview(props: PreviewFrameProps, root = "preview"): Rendered {
  stateDirty = false;
  let out = { text: "", frameCount: 0, pressables: [] as Rendered["pressables"] };
  for (let pass = 0; pass < 4; pass += 1) {
    out = walkTree(React.createElement(PreviewFrame, props as never), root);
    flushEffects();
    if (!stateDirty) break;
    stateDirty = false;
  }
  return out;
}

describe("PreviewFrame shared base", () => {
  beforeEach(() => {
    resetHooks();
    lastFrameProps = null;
  });

  afterEach(() => {
    vi.useRealTimers();
    resetHooks();
  });

  it("passes CSP at byte 0 and 13 theme vars to remote HtmlFrame with csp={{}} and no business bridge", () => {
    const controlled = buildStaticPreview(
      '<!doctype html><html><head><title>Static</title><script>window.__evil=1</script></head><body><p>Safe</p></body></html>',
    );
    const rendered = renderPreview({
      trust: "remote",
      previewHtml: controlled,
      theme: DARK_THEME as never,
      onMessage: vi.fn(),
    });
    expect(rendered.frameCount).toBe(1);
    expect(lastFrameProps).not.toBeNull();
    const html = String(lastFrameProps!.html);
    const expectedMeta = `<meta http-equiv="Content-Security-Policy" content="${STATIC_PREVIEW_CSP}">`;
    expect(html.startsWith(expectedMeta)).toBe(true);
    expect(html).toContain("color-scheme: dark;");
    expect(html).toContain("--paseo-surface-0: #181B1A;");
    expect(html).not.toContain("<script");
    expect(lastFrameProps!.csp).toEqual({});
    // No Canvas business bridge or local disclosures on the remote surface.
    expect("onMessage" in lastFrameProps!).toBe(false);
    expect(rendered.text).not.toContain("自导航限制");
    expect(rendered.text).not.toContain("WebRTC/ICE 限制");

    renderPreview({ trust: "remote", previewHtml: controlled, theme: LIGHT_THEME as never });
    const lightHtml = String(lastFrameProps!.html);
    expect(lightHtml.startsWith(expectedMeta)).toBe(true);
    expect(lightHtml).toContain("color-scheme: light;");
    expect(lightHtml).toContain("--paseo-surface-0: #FFFFFF;");
  });

  it("keeps local Canvas author-script CSP, onMessage bridge, and separate visible local disclosures", () => {
    const onMessage = vi.fn();
    const isReadyMessage = vi.fn(() => false);
    const rendered = renderPreview({
      trust: "local",
      html: "<!doctype html><html><body><script>window.__author=1</script></body></html>",
      theme: DARK_THEME as never,
      onMessage,
      isReadyMessage,
    });
    expect(rendered.frameCount).toBe(1);
    expect("csp" in lastFrameProps!).toBe(false);
    expect(lastFrameProps!.html).toContain("<script>window.__author=1</script>");
    expect(typeof lastFrameProps!.onMessage).toBe("function");
    expect(rendered.text).toContain("自导航限制");
    expect(rendered.text).toContain("WebRTC/ICE 限制");

    (lastFrameProps!.onMessage as ((message: unknown) => void) | undefined)?.({ type: "canvas:select", payload: {} });
    expect(onMessage).toHaveBeenCalledWith({ type: "canvas:select", payload: {} });
    expect(isReadyMessage).toHaveBeenCalled();
  });

  it("degrades honestly on GPUI readiness timeout with the original action, and cancels timeout on onMessage ready", () => {
    vi.useFakeTimers();
    const onOpenOriginal = vi.fn();
    const controlled = buildStaticPreview("<!doctype html><html><body><p>Remote</p></body></html>");
    const rendered = renderPreview({
      trust: "remote",
      previewHtml: controlled,
      theme: DARK_THEME as never,
      onOpenOriginal,
    });
    expect(rendered.frameCount).toBe(1);

    vi.advanceTimersByTime(HTML_FRAME_READY_TIMEOUT_MS + 1);
    const degraded = renderPreview({
      trust: "remote",
      previewHtml: controlled,
      theme: DARK_THEME as never,
      onOpenOriginal,
    });
    expect(degraded.frameCount).toBe(0);
    expect(degraded.text).toContain("未完成就绪握手");
    expect(degraded.text).toContain("GPUI");
    const openOriginal = degraded.pressables.find((p) => p.text.includes("打开 Folio"));
    expect(openOriginal).toBeDefined();
    openOriginal?.onPress?.();
    expect(onOpenOriginal).toHaveBeenCalledTimes(1);

    // A document that proves readiness via its own bridge message survives past the timeout.
    resetHooks();
    lastFrameProps = null;
    vi.useRealTimers();
    vi.useFakeTimers();
    const readyProps: PreviewFrameProps = {
      trust: "local",
      html: "<!doctype html><html><body>Canvas</body></html>",
      theme: DARK_THEME as never,
      onMessage: vi.fn(),
      isReadyMessage: (message) =>
        typeof message === "object" && message !== null && (message as { type?: string }).type === "canvas:ready",
    };
    renderPreview(readyProps);
    (lastFrameProps!.onMessage as ((message: unknown) => void) | undefined)?.({ type: "canvas:ready" });
    vi.advanceTimersByTime(HTML_FRAME_READY_TIMEOUT_MS + 1);
    const stillReady = renderPreview(readyProps);
    expect(stillReady.frameCount).toBe(1);
    expect(stillReady.text).not.toContain("未完成就绪握手");
  });

  it("settles readiness via onLoad before the timeout for web/native HtmlFrame", () => {
    vi.useFakeTimers();
    const props: PreviewFrameProps = {
      trust: "remote",
      previewHtml: buildStaticPreview("<!doctype html><html><body>Loaded</body></html>"),
      theme: DARK_THEME as never,
    };
    renderPreview(props);
    expect(typeof lastFrameProps!.onLoad).toBe("function");
    (lastFrameProps!.onLoad as () => void)();
    vi.advanceTimersByTime(HTML_FRAME_READY_TIMEOUT_MS + 1);
    const after = renderPreview(props);
    expect(after.frameCount).toBe(1);
    expect(after.text).not.toContain("未完成就绪握手");
  });

  it("does not re-enable a timed-out remote HtmlFrame from a late asynchronous frame event", () => {
    vi.useFakeTimers();
    const props: PreviewFrameProps = {
      trust: "remote",
      previewHtml: buildStaticPreview("<!doctype html><html><body>Late</body></html>"),
      theme: DARK_THEME as never,
      onMessage: vi.fn(),
    };
    const initial = renderPreview(props);
    expect(initial.frameCount).toBe(1);
    const lateOnLoad = lastFrameProps!.onLoad as (() => void) | undefined;
    expect(typeof lateOnLoad).toBe("function");

    vi.advanceTimersByTime(HTML_FRAME_READY_TIMEOUT_MS + 1);
    const degraded = renderPreview(props);
    expect(degraded.frameCount).toBe(0);
    expect(degraded.text).toContain("未完成就绪握手");

    // Asynchronous late event from the disposed frame must not re-enable the remote frame.
    lateOnLoad?.();
    const afterLateEvent = renderPreview(props);
    expect(afterLateEvent.frameCount).toBe(0);
    expect(afterLateEvent.text).toContain("未完成就绪握手");
    expect("onMessage" in (lastFrameProps ?? {})).toBe(false);
  });
});
