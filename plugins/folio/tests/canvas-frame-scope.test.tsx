import { createRequire } from "node:module";
import { Window } from "happy-dom";
import { act, StrictMode, useLayoutEffect, type ReactNode, type RefObject } from "react";
import { expect, it, vi } from "vitest";

let current: { html: string; onMessage(raw: unknown): void; isReadyMessage(raw: unknown): boolean };
const sent = vi.fn();
vi.mock("../client/preview-frame.js", () => ({ PreviewFrame: (props: typeof current & {
  frameRef: RefObject<{ postMessage(raw: unknown): void } | null>;
}) => {
  current = props;
  useLayoutEffect(() => {
    props.frameRef.current = { postMessage: sent };
    return () => { props.frameRef.current = null; };
  }, [props.frameRef]);
  return null;
} }));
vi.mock("@getpaseo/plugin/client", () => ({ useRpc: vi.fn() }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ HtmlFrame: () => null }));
vi.mock("@tanstack/react-query", () => ({ useQueries: () => [] }));
vi.mock("react-native", () => ({ View: ({ children }: { children?: ReactNode }) => children, Text: () => null, Pressable: () => null }));

import { CanvasStage, type CanvasScrollSignal } from "../client/canvas/canvas-stage.js";

it("only applies messages from the committed, ready card version, even across a switch back", async () => {
  const window = new Window();
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", window.document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { createRoot } = createRequire(import.meta.url)("react-dom/client") as {
    createRoot(host: unknown): { render(content: ReactNode): void; unmount(): void };
  };
  const root = createRoot(window.document.body.appendChild(window.document.createElement("div")));
  const selected = vi.fn();
  const handled = vi.fn();
  const target = { kind: "box", label: "Section", rect: { x: 2, y: 3, width: 30, height: 20 } };
  const theme = { colors: { surface0: "#121212", surface1: "#222", surface2: "#333", border: "#444",
    foreground: "#fff", foregroundMuted: "#ddd", accent: "#68c", accentForeground: "#111",
    statusSuccess: "#6b6", statusWarning: "#da4", statusDanger: "#d66" } } as never;
  const render = (version: number, seek?: CanvasScrollSignal, key = "same-stage") => act(async () => root.render(
    <StrictMode>
      <CanvasStage key={key} cardId="crd_versioned" activeVersion={version} totalVersions={2} html={`<p>v${version}</p>`}
        mode="box" theme={theme} badges={[]} selectedAnnotationId={null} draftRect={null}
        viewportWidth={null} openCount={0} resolvedCount={0} scrollToSignal={seek ?? null} onScrollHandled={handled} clearDraftNonce={0}
        onSelectTarget={selected} onBadgeClick={vi.fn()} />
    </StrictMode>,
  ));
  const frameId = () => {
    const match = /"frameId":"([^"]+)"/.exec(current.html);
    if (!match) throw new Error("missing frame identity");
    return match[1]!;
  };
  try {
    await render(1);
    const old = current;
    const oldId = frameId();
    await act(async () => old.onMessage({ type: "canvas:ready", frameId: oldId }));
    const seek = { cardId: "crd_versioned", version: 1, html: "<p>v1</p>", storage: "unavailable", annotationId: "ann_version_1", timecodeSec: 6 };
    await render(1, seek);
    await render(1);
    const freshSeek = { ...seek, timecodeSec: 7 };
    await render(1, freshSeek);
    expect(handled.mock.calls).toEqual([[seek], [freshSeek]]);
    expect(sent).toHaveBeenCalledWith({ type: "canvas:scroll-to", frameId: oldId, annotationId: seek.annotationId, timecodeSec: 7 });
    sent.mockClear();
    await render(2, seek);
    const nextId = frameId();
    const ready = { type: "canvas:ready", frameId: nextId };
    await act(async () => {
      old.onMessage({ type: "canvas:ready", frameId: oldId });
      expect(current.isReadyMessage({ type: "canvas:ready", frameId: oldId })).toBe(false);
      current.onMessage({ type: "canvas:select", frameId: nextId, target });
    });
    expect(selected).not.toHaveBeenCalled();
    await act(async () => {
      expect(current.isReadyMessage(ready)).toBe(true);
      current.onMessage(ready);
      current.onMessage({ type: "canvas:select", frameId: oldId, target });
      current.onMessage({ type: "canvas:select", frameId: nextId, target });
    });
    expect(selected).toHaveBeenCalledExactlyOnceWith(target, undefined);
    expect(sent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "canvas:scroll-to" }));
    await render(2, seek, "remounted");
    await act(async () => current.onMessage({ type: "canvas:ready", frameId: frameId() }));
    expect(sent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "canvas:scroll-to" }));
    await render(1, undefined, "remounted");
    expect(frameId()).not.toBe(oldId);
    await act(async () => current.onMessage({ type: "canvas:select", frameId: oldId, target }));
    expect(selected).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    await window.close();
    vi.unstubAllGlobals();
  }
});
