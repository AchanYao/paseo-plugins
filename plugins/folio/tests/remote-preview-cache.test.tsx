import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { folioAttachmentHtmlRpc, buildRemotePreviewSiteScope, matchesRemotePreviewSite } from "../shared/review-brief.js";
import { folioStatusRpc } from "../shared/contract.js";
import type { FolioReviewBriefAttachment } from "../shared/review-brief.js";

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
  for (let i = 0; i < prev.length; i += 1) if (!Object.is(prev[i], next[i])) return true;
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
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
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

const settingsState = {
  status: "ready" as string,
  revision: "rev_1",
  values: {
    url: "https://display.example",
    healthUrl: "https://api.example",
    token: "desk_test_token",
  },
};
let statusResponse: Record<string, unknown> = {
  state: "online",
  url: "https://display.example",
  healthUrl: "https://api.example",
  siteId: "site_a",
  demo: false,
  sdk: "0.22.1",
  message: "",
  checkedAt: "2026-12-28T00:00:00.000Z",
  urlSource: "settings",
};
let attachmentResponse: Record<string, unknown> = {};
const statusRpcCalls: unknown[] = [];
const htmlRpcCalls: unknown[] = [];

vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: { queryKey: unknown[]; queryFn?: () => unknown }) => {
    capturedQueries.push(opts);
    const key = opts.queryKey;
    if (key[0] === "folio" && key[1] === "remote-preview-site") {
      return { isPending: false, isError: false, data: statusResponse, error: null, refetch: vi.fn() };
    }
    return { isPending: false, isError: false, data: attachmentResponse, error: null, refetch: vi.fn() };
  },
  useMutation: () => ({ mutate: vi.fn(), isPending: false }),
  useQueryClient: () => ({ invalidateQueries: vi.fn(async () => {}) }),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: unknown) => {
    if (contract === folioStatusRpc) {
      return async (input: unknown) => {
        statusRpcCalls.push(input);
        return statusResponse;
      };
    }
    if (contract === folioAttachmentHtmlRpc) {
      return async (input: unknown) => {
        htmlRpcCalls.push(input);
        return attachmentResponse;
      };
    }
    return vi.fn(async () => ({}));
  },
  useSettings: () => ({
    ...settingsState,
    saving: false,
    saveError: null,
    save: vi.fn(),
    reset: vi.fn(),
    reload: vi.fn(),
  }),
  openExternalUrl: vi.fn(async () => {}),
  defineTranslations: (v: unknown) => v,
}));

vi.mock("@getpaseo/plugin/client/ui", () => {
  const Modal = Object.assign(
    ({ open, title, children }: { open?: boolean; title?: string; children?: React.ReactNode }) =>
      open ? React.createElement("Modal", { title }, children) : null,
    { Content: ({ children }: { children?: React.ReactNode }) => React.createElement("ModalContent", null, children) },
  );
  return {
    Icon: ({ name }: { name: string }) => React.createElement("Icon", { name }),
    HtmlFrame: (props: Record<string, unknown>) => {
      lastFrameProps = props;
      return React.createElement("HtmlFrame", props);
    },
    Modal,
    ScrollView: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
      React.createElement("ScrollView", props, children),
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  useWindowDimensions: () => ({ width: 1440, height: 900, scale: 2, fontScale: 1 }),
  Modal: ({ visible, children, ...props }: React.PropsWithChildren<Record<string, unknown>>) =>
    visible ? React.createElement("Modal", props, children) : null,
  View: (props: Record<string, unknown>) => React.createElement("View", props, props.children as React.ReactNode),
  Text: (props: Record<string, unknown>) => React.createElement("Text", props, props.children as React.ReactNode),
  Pressable: (props: Record<string, unknown>) => React.createElement("Pressable", props, props.children as React.ReactNode),
  ScrollView: (props: Record<string, unknown>) => React.createElement("ScrollView", props, props.children as React.ReactNode),
  Image: (props: Record<string, unknown>) => React.createElement("Image", props),
  ActivityIndicator: () => React.createElement("ActivityIndicator", null),
}));

const capturedQueries: Array<{ queryKey: unknown[]; queryFn?: () => unknown }> = [];
let lastFrameProps: Record<string, unknown> | null = null;

interface Rendered {
  text: string;
  frameCount: number;
}

function walkTree(node: React.ReactNode, path: string): Rendered {
  let text = "";
  let frameCount = 0;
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
      walk(rendered, `${p}/fn`);
      return;
    }
    const tag = String(n.type);
    if (tag === "HtmlFrame") frameCount += 1;
    walk(props.children as React.ReactNode, `${p}/${tag}`);
  }
  walk(node, path);
  return { text, frameCount };
}

function renderElement(element: React.ReactElement): Rendered {
  stateDirty = false;
  let out: Rendered = { text: "", frameCount: 0 };
  for (let pass = 0; pass < 4; pass += 1) {
    out = walkTree(element, "root");
    flushEffects();
    if (!stateDirty) break;
    stateDirty = false;
  }
  return out;
}

function renderStage(props: React.ComponentProps<typeof FolioHtmlPreviewStage>): Rendered {
  return renderElement(React.createElement(FolioHtmlPreviewStage, props));
}

import { FolioHtmlPreviewStage, FolioVisualAttachments } from "../client/visual-preview.js";

const THEME = {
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

const ATT_A: FolioReviewBriefAttachment = {
  id: "att_a",
  filename: "a.html",
  mimeType: "text/html",
  sizeBytes: 100,
  createdAt: "2026-12-28T00:00:00.000Z",
};
const ATT_B: FolioReviewBriefAttachment = {
  id: "att_b",
  filename: "b.html",
  mimeType: "text/html",
  sizeBytes: 100,
  createdAt: "2026-12-28T00:00:00.000Z",
};

function baseProps(overrides: Partial<React.ComponentProps<typeof FolioHtmlPreviewStage>> = {}) {
  return {
    taskId: "tsk_1",
    siteKey: "https://api.example",
    siteUrl: "https://display.example",
    htmlItems: [ATT_A],
    defaultExpanded: true,
    theme: THEME as never,
    compact: false,
    onOpenFolio: vi.fn(),
    ...overrides,
  };
}

function attachmentQuery() {
  return capturedQueries.find((q) => q.queryKey[0] === "folio" && q.queryKey[1] === "attachment-html");
}

function frameHtml(): unknown {
  return lastFrameProps && "html" in lastFrameProps ? lastFrameProps.html : undefined;
}

function keyScope() {
  const q = attachmentQuery();
  const key = q?.queryKey;
  return key && key.length > 4 && key[4] && typeof key[4] === "object"
    ? (key[4] as Record<string, unknown>)
    : null;
}

describe("remote preview cache trust bindings", () => {
  beforeEach(() => {
    resetHooks();
    capturedQueries.length = 0;
    statusRpcCalls.length = 0;
    htmlRpcCalls.length = 0;
    lastFrameProps = null;
    settingsState.status = "ready";
    settingsState.revision = "rev_1";
    settingsState.values = {
      url: "https://display.example",
      healthUrl: "https://api.example",
      token: "desk_test_token",
    };
    statusResponse = {
      state: "online",
      url: "https://display.example",
      healthUrl: "https://api.example",
      siteId: "site_a",
      demo: false,
      sdk: "0.22.1",
      message: "",
      checkedAt: "2026-12-28T00:00:00.000Z",
      urlSource: "settings",
    };
    attachmentResponse = {
      site: { ...statusResponse },
      result: {
        state: "ready",
        attachmentId: "att_a",
        html: "<!doctype html><html><body><p>SITE-A-HTML</p></body></html>",
        sizeBytes: 100,
        mimeType: "text/html",
      },
    };
  });

  afterEach(() => {
    resetHooks();
  });

  it("builds and validates the non-secret scope from display base, siteId and auth generation", () => {
    const scope = buildRemotePreviewSiteScope({
      siteKey: "https://api.example/",
      siteUrl: "https://display.example/",
      siteId: " site_a ",
      authGeneration: 7,
    });
    expect(scope).toEqual({
      siteKey: "https://api.example",
      displayUrl: "https://display.example",
      apiUrl: "https://api.example",
      siteId: "site_a",
      authGeneration: "7",
    });
    expect(matchesRemotePreviewSite({ url: "https://display.example", healthUrl: "https://api.example", siteId: "site_a" }, scope)).toBe(true);
    expect(matchesRemotePreviewSite({ url: "https://display.example", healthUrl: "https://api.example", siteId: "site_b" }, scope)).toBe(false);
    expect(matchesRemotePreviewSite({ url: "https://display.example", healthUrl: "https://other-api.example", siteId: "site_a" }, scope)).toBe(false);
    expect(matchesRemotePreviewSite({ url: "https://display.example", healthUrl: "https://api.example" }, scope)).toBe(true);
    expect(matchesRemotePreviewSite({ state: "online" } as never, scope)).toBe(true);
  });

  it("keys the HTML cache by display URL, actual base, same-URL siteId and settings generation", async () => {
    const rendered = renderStage(baseProps());
    expect(rendered.frameCount).toBe(1);
    expect(lastFrameProps?.html).toContain("SITE-A-HTML");
    expect(capturedQueries.some((q) => q.queryKey[1] === "remote-preview-site")).toBe(true);
    expect(keyScope()).toEqual({
      siteKey: "https://api.example",
      displayUrl: "https://display.example",
      apiUrl: "https://api.example",
      siteId: "site_a",
      authGeneration: "rev_1",
    });

    const q = attachmentQuery();
    await q?.queryFn?.();
    expect(htmlRpcCalls[0]).toMatchObject({
      taskId: "tsk_1",
      attachmentId: "att_a",
      expectedSiteUrl: "https://display.example",
      expectedApiUrl: "https://api.example",
      expectedSiteId: "site_a",
      expectedConfigRevision: "rev_1",
    });

    // Same URL/base/site, but host settings revision changed (token/site config generation).
    settingsState.revision = "rev_2";
    capturedQueries.length = 0;
    renderStage(baseProps());
    expect(keyScope()?.authGeneration).toBe("rev_2");

    // Same URL/base, but same-address siteId changed -> distinct cache identity.
    statusResponse = { ...statusResponse, siteId: "site_b" };
    settingsState.revision = "rev_1";
    capturedQueries.length = 0;
    renderStage(baseProps());
    expect(keyScope()?.siteId).toBe("site_b");
  });

  it("isolates raster preview bytes cache by the same display/base/siteId/auth-generation scope", () => {
    renderElement(
      React.createElement(FolioVisualAttachments, {
        taskId: "tsk_1",
        siteKey: "https://api.example",
        siteUrl: "https://display.example",
        attachmentIds: ["att_img"],
        attachments: [
          {
            id: "att_img",
            filename: "shot.png",
            mimeType: "image/png",
            sizeBytes: 1200,
            createdAt: "2026-12-28T00:00:00.000Z",
          },
        ],
        defaultHtmlExpanded: false,
        theme: THEME as never,
        compact: false,
        onOpenFolio: vi.fn(),
      }),
    );
    const imageQuery = capturedQueries.find((q) => q.queryKey[0] === "folio-timeline-attachment");
    expect(imageQuery?.queryKey[3]).toEqual({
      siteKey: "https://api.example",
      displayUrl: "https://display.example",
      apiUrl: "https://api.example",
      siteId: "site_a",
      authGeneration: "rev_1",
    });

    settingsState.revision = "rev_2";
    capturedQueries.length = 0;
    renderElement(
      React.createElement(FolioVisualAttachments, {
        taskId: "tsk_1",
        siteKey: "https://api.example",
        siteUrl: "https://display.example",
        attachmentIds: ["att_img"],
        attachments: [
          {
            id: "att_img",
            filename: "shot.png",
            mimeType: "image/png",
            sizeBytes: 1200,
            createdAt: "2026-12-28T00:00:00.000Z",
          },
        ],
        defaultHtmlExpanded: false,
        theme: THEME as never,
        compact: false,
        onOpenFolio: vi.fn(),
      }),
    );
    const nextImageQuery = capturedQueries.find((q) => q.queryKey[0] === "folio-timeline-attachment");
    const nextImageScope = nextImageQuery?.queryKey[3];
    expect(
      nextImageScope && typeof nextImageScope === "object" && "authGeneration" in nextImageScope
        ? nextImageScope.authGeneration
        : "",
    ).toBe("rev_2");
  });

  it("rejects a late old-site/old-view HTML response instead of rendering stale content", () => {
    renderStage(baseProps());

    // Simulate an old site's late response arriving after the same-URL siteId changed.
    statusResponse = { ...statusResponse, siteId: "site_b" };
    attachmentResponse = {
      site: { ...statusResponse, siteId: "site_a" },
      result: {
        state: "ready",
        attachmentId: "att_a",
        html: "<!doctype html><html><body><p>STALE-SITE-A-HTML</p></body></html>",
        sizeBytes: 100,
        mimeType: "text/html",
      },
    };
    lastFrameProps = null;
    const staleSite = renderStage(baseProps());
    expect(staleSite.frameCount).toBe(0);
    expect(frameHtml()).toBeUndefined();
    expect(staleSite.text).toContain("站点或附件身份已变化");

    // Matching new-site response renders normally.
    attachmentResponse = {
      site: { ...statusResponse, siteId: "site_b" },
      result: {
        state: "ready",
        attachmentId: "att_a",
        html: "<!doctype html><html><body><p>SITE-B-HTML</p></body></html>",
        sizeBytes: 100,
        mimeType: "text/html",
      },
    };
    const freshSite = renderStage(baseProps());
    expect(freshSite.frameCount).toBe(1);
    expect(frameHtml()).toContain("SITE-B-HTML");

    // View change (att_a -> att_b): a late response carrying att_a's payload is not shown for att_b.
    attachmentResponse = {
      site: { ...statusResponse, siteId: "site_b" },
      result: {
        state: "ready",
        attachmentId: "att_a",
        html: "<!doctype html><html><body><p>STALE-VIEW-A-HTML</p></body></html>",
        sizeBytes: 100,
        mimeType: "text/html",
      },
    };
    lastFrameProps = null;
    const staleView = renderStage(baseProps({ htmlItems: [ATT_B] }));
    expect(staleView.frameCount).toBe(0);
    expect(frameHtml()).toBeUndefined();
    expect(staleView.text).toContain("站点或附件身份已变化");
  });
});
