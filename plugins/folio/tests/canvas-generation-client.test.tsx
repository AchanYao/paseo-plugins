import { createRequire } from "node:module";
import { Window } from "happy-dom";
import { act, StrictMode, useLayoutEffect, type ReactNode, type RefObject } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { CanvasState } from "../shared/canvas-settings.js";

let current: { html: string; onMessage(raw: unknown): void; isReadyMessage(raw: unknown): boolean };
const sent = vi.fn();
vi.mock("../client/preview-frame.js", () => ({
  PreviewFrame: (
    props: typeof current & {
      frameRef: RefObject<{ postMessage(raw: unknown): void } | null>;
    },
  ) => {
    current = props;
    useLayoutEffect(() => {
      props.frameRef.current = { postMessage: sent };
      return () => {
        props.frameRef.current = null;
      };
    }, [props.frameRef]);
    return null;
  },
}));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: vi.fn() }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ HtmlFrame: () => null }));
vi.mock("@tanstack/react-query", () => ({ useQueries: () => [] }));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => children,
  Text: () => null,
  Pressable: () => null,
}));

import { CanvasStage } from "../client/canvas/canvas-stage.js";
import {
  getCanvasState,
  getCanvasStorageGate,
  isCanvasStateReady,
  readyCanvasStorageGeneration,
  setCanvasState,
} from "../client/canvas/storage-generation.js";

function state(overrides: Partial<CanvasState> = {}): CanvasState {
  return {
    state: "ready",
    enabled: true,
    enableAgentTools: true,
    allowFolioStageAgents: true,
    storageDir: "",
    storageRoot: "/private/canvas-data",
    defaultBaseDir: "/private/canvas-data",
    isCustom: false,
    storageError: null,
    hostPlatform: "posix",
    storageGeneration: "gen_1",
    ...overrides,
  };
}

afterEach(() => {
  setCanvasState(null);
  sent.mockClear();
});

it("treats unavailable/disconnected/disabled/invalid states as not ready and never uses their generation", () => {
  setCanvasState(null);
  expect(getCanvasState()).toBeNull();
  expect(getCanvasStorageGate()).toEqual({ ready: false, storageGeneration: "" });
  expect(readyCanvasStorageGeneration(null)).toBeNull();
  expect(isCanvasStateReady(null)).toBe(false);

  for (const nonReady of [
    state({ state: "unavailable", storageGeneration: "gen_unavailable" }),
    state({ state: "disabled", storageGeneration: "gen_disabled" }),
    state({ state: "invalid", storageGeneration: "gen_invalid", storageError: "目录无效" }),
  ]) {
    setCanvasState(nonReady);
    expect(getCanvasStorageGate()).toEqual({ ready: false, storageGeneration: "" });
    expect(readyCanvasStorageGeneration(getCanvasState())).toBeNull();
    expect(isCanvasStateReady(getCanvasState())).toBe(false);
  }

  setCanvasState(state({ storageGeneration: "gen_ready" }));
  expect(getCanvasStorageGate()).toEqual({ ready: true, storageGeneration: "gen_ready" });
  expect(readyCanvasStorageGeneration(getCanvasState())).toBe("gen_ready");
});

it("rebuilds the mounted canvas bridge for every opaque generation including A→B→A", async () => {
  const window = new Window();
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { createRoot } = createRequire(import.meta.url)("react-dom/client") as {
    createRoot(host: unknown): { render(content: ReactNode): void; unmount(): void };
  };
  const root = createRoot(window.document.body.appendChild(window.document.createElement("div")));
  const selected = vi.fn();
  const target = { kind: "box", label: "Section", rect: { x: 2, y: 3, width: 30, height: 20 } };
  const theme = {
    colors: {
      surface0: "#121212",
      surface1: "#222",
      surface2: "#333",
      border: "#444",
      foreground: "#fff",
      foregroundMuted: "#ddd",
      accent: "#68c",
      accentForeground: "#111",
      statusSuccess: "#6b6",
      statusWarning: "#da4",
      statusDanger: "#d66",
    },
  } as never;
  const render = () =>
    act(async () =>
      root.render(
        <StrictMode>
          <CanvasStage
            cardId="crd_versioned"
            workspaceId="wks_1"
            activeVersion={1}
            totalVersions={1}
            html="<p>same bytes</p>"
            mode="box"
            theme={theme}
            badges={[]}
            selectedAnnotationId={null}
            draftRect={null}
            viewportWidth={null}
            openCount={0}
            resolvedCount={0}
            scrollToSignal={null}
            onScrollHandled={vi.fn()}
            clearDraftNonce={0}
            onSelectTarget={selected}
            onBadgeClick={vi.fn()}
          />
        </StrictMode>,
      ),
    );
  const frameId = () => {
    const match = /"frameId":"([^"]+)"/.exec(current.html);
    if (!match) throw new Error("missing frame identity");
    return match[1]!;
  };
  try {
    setCanvasState(state({ storageGeneration: "gen_A1" }));
    await render();
    const oldFrame = current;
    const oldId = frameId();
    await act(async () => oldFrame.onMessage({ type: "canvas:ready", frameId: oldId }));

    setCanvasState(state({ storageGeneration: "gen_B2" }));
    await render();
    const bId = frameId();
    expect(bId).not.toBe(oldId);
    await act(async () => {
      oldFrame.onMessage({ type: "canvas:select", frameId: oldId, target });
      expect(current.isReadyMessage({ type: "canvas:ready", frameId: oldId })).toBe(false);
      current.onMessage({ type: "canvas:ready", frameId: bId });
      current.onMessage({ type: "canvas:select", frameId: bId, target });
    });
    expect(selected).toHaveBeenCalledExactlyOnceWith(target, undefined);

    // A root switched away and back receives a new opaque generation, not the old bridge.
    setCanvasState(state({ storageGeneration: "gen_A3" }));
    await render();
    const a3Id = frameId();
    expect(a3Id).not.toBe(oldId);
    expect(a3Id).not.toBe(bId);
    await act(async () => {
      current.onMessage({ type: "canvas:select", frameId: oldId, target });
      current.onMessage({ type: "canvas:select", frameId: bId, target });
      expect(current.isReadyMessage({ type: "canvas:ready", frameId: bId })).toBe(false);
      current.onMessage({ type: "canvas:ready", frameId: a3Id });
      current.onMessage({ type: "canvas:select", frameId: a3Id, target });
    });
    expect(selected).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    await window.close();
    vi.unstubAllGlobals();
  }
});
