import { Window, type HTMLElement as HappyHtmlElement } from "happy-dom";
import { describe, expect, it } from "vitest";
import { parseSandboxMessage } from "../shared/canvas/bridge.js";
import { buildSandboxDocument, sanitizeAgentHtml } from "../shared/canvas/sandbox-document.js";

const frameId = "sandbox-runtime-v1";
const DARK_THEME = {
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
};

function mountInHappyDom(htmlDoc: string) {
  const win = new Window({
    url: "https://sandbox.local/",
    settings: {
      enableJavaScriptEvaluation: true,
    },
  });
  const posted: unknown[] = [];
  Object.defineProperty(win, "parent", {
    configurable: true,
    value: {
      postMessage(msg: unknown) {
        posted.push(msg);
      },
    },
  });
  win.document.write(htmlDoc);
  win.document.close();
  return { win, posted };
}

describe("sanitizeAgentHtml & DOM sanitization", () => {
  it("strips null bytes linearly on host and strips meta refresh, base, and nested iframes inside Shadow DOM", () => {
    const raw = `
      <meta http-equiv="refresh" content="0;url=https://evil.test">
      <base href="https://evil.test/">
      <iframe src="https://evil.test"></iframe>
      <div data-canvas-id="hero" data-canvas-label="主标题区"><h1>Hello\0</h1></div>
    `;
    expect(sanitizeAgentHtml(raw)).not.toContain("\0");
    const doc = buildSandboxDocument({
      frameId,
      html: raw,
      mode: "interact",
      theme: DARK_THEME,
      annotations: [],
    });
    const { win } = mountInHappyDom(doc);
    try {
      const sr = win.document.getElementById("paseo-canvas-shadow-host")!.shadowRoot!;
      expect(sr.querySelector("meta")).toBeNull();
      expect(sr.querySelector("base")).toBeNull();
      expect(sr.querySelector("iframe")).toBeNull();
      expect(sr.querySelector('[data-canvas-id="hero"]')?.textContent?.trim()).toBe("Hello");
    } finally {
      win.close();
    }
  });
});

describe("Shadow DOM sandbox runtime", () => {
  it("mounts agent HTML in Shadow DOM, executes interactive scripts, announces ready, and handles semantic + DOM + box selection", () => {
    const agentHtml = `
      <style>.pro { padding: 12px; }</style>
      <script id="card-config" type="application/json">{"currency":"USD","discount":20}</script>
      <div class="pricing">
        <div class="pro" data-canvas-id="pro-card" data-canvas-label="Pro 套餐卡片" data-canvas-role="pricing-card" data-canvas-meta='{"tier":"pro","price":49}'>
          <span id="price">$49</span>
          <button id="toggle-btn" type="button">切换年付</button>
        </div>
        <div class="plain-box">
          <button id="plain-btn" class="secondary-cta" type="button">联系销售</button>
        </div>
      </div>
      <script>
        var cfgEl = document.getElementById("card-config");
        var cfg = cfgEl ? JSON.parse(cfgEl.textContent || "{}") : {};
        var btn = document.getElementById("toggle-btn");
        var price = document.getElementById("price");
        if (btn && price && cfg.currency === "USD") {
          btn.addEventListener("click", function () {
            price.textContent = "$39";
          });
        }
      </script>
    `;

    const docHtml = buildSandboxDocument({
      frameId,
      html: agentHtml,
      mode: "interact",
      theme: DARK_THEME,
      annotations: [
        {
          id: "ann_1",
          number: 1,
          status: "open",
          kind: "semantic",
          label: "Pro 套餐卡片",
          rect: { x: 10, y: 10, width: 120, height: 60 },
        },
      ],
      selectedAnnotationId: null,
      viewportWidth: null,
    });

    const { win, posted } = mountInHappyDom(docHtml);
    try {
      // 1. Handshake ready emitted and valid per Zod schema
      expect(posted.length).toBeGreaterThanOrEqual(1);
      const readyParsed = parseSandboxMessage(posted[0], frameId);
      expect(readyParsed).toEqual({ ok: true, message: { type: "canvas:ready" } });

      // 2. Shadow DOM mounted and isolated
      const hostEl = win.document.getElementById("paseo-canvas-shadow-host");
      expect(hostEl).not.toBeNull();
      const shadowRoot = hostEl!.shadowRoot;
      expect(shadowRoot).not.toBeNull();

      // 3. Interactive mode runs classic inline script via dynamic <script> (no eval) and preserves JSON data scripts
      const configScript = shadowRoot!.getElementById("card-config");
      expect(configScript).not.toBeNull();
      expect(configScript!.textContent).toContain('"currency":"USD"');
      const toggleBtn = shadowRoot!.getElementById("toggle-btn") as unknown as HappyHtmlElement;
      const priceEl = shadowRoot!.getElementById("price") as unknown as HappyHtmlElement;
      expect(priceEl.textContent).toBe("$49");
      toggleBtn.click();
      expect(priceEl.textContent).toBe("$39");

      // 4. Existing badge renders and emits badge-click
      const badge = win.document.querySelector('[data-badge-id="ann_1"]') as unknown as HappyHtmlElement | null;
      expect(badge).not.toBeNull();
      expect(badge!.textContent?.trim()).toBe("1");
      badge!.click();
      expect(parseSandboxMessage(posted[posted.length - 1], frameId)).toEqual({
        ok: true,
        message: { type: "canvas:badge-click", annotationId: "ann_1" },
      });

      // 5. Switch to annotate mode via canvas:sync message
      const syncMsg = new win.MessageEvent("message", {
        data: {
          frameId,
          type: "canvas:sync",
          mode: "annotate",
          theme: DARK_THEME,
          annotations: [
            {
              id: "ann_1",
              number: 1,
              status: "open",
              kind: "semantic",
              label: "Pro 套餐卡片",
              rect: { x: 10, y: 10, width: 120, height: 60 },
            },
          ],
          selectedAnnotationId: "ann_1",
          draftRect: null,
          viewportWidth: 768,
        },
      });
      Object.defineProperty(syncMsg, "source", { value: win.parent });
      win.dispatchEvent(syncMsg);

      const frame = win.document.getElementById("paseo-canvas-viewport") as unknown as HappyHtmlElement;
      expect(frame.style.maxWidth).toBe("768px");

      // 6. Semantic-first snap when clicking nested element inside data-canvas-id container
      const prevCount = posted.length;
      toggleBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true, composed: true, cancelable: true }));
      expect(posted.length).toBe(prevCount + 1);
      const semParsed = parseSandboxMessage(posted[posted.length - 1], frameId);
      expect(semParsed.ok).toBe(true);
      if (semParsed.ok && semParsed.message.type === "canvas:select") {
        expect(semParsed.message.target.kind).toBe("semantic");
        expect(semParsed.message.target.semanticId).toBe("pro-card");
        expect(semParsed.message.target.label).toBe("Pro 套餐卡片");
        expect(semParsed.message.target.semanticRole).toBe("pricing-card");
        expect(semParsed.message.target.semanticMeta).toEqual({ tier: "pro", price: 49 });
      } else {
        throw new Error("Expected canvas:select semantic message");
      }

      // 7. DOM fallback when clicking an element with no semantic ancestor
      const plainBtn = shadowRoot!.getElementById("plain-btn")!;
      const beforePlain = posted.length;
      plainBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true, composed: true, cancelable: true }));
      expect(posted.length).toBe(beforePlain + 1);
      const domParsed = parseSandboxMessage(posted[posted.length - 1], frameId);
      expect(domParsed.ok).toBe(true);
      if (domParsed.ok && domParsed.message.type === "canvas:select") {
        expect(domParsed.message.target.kind).toBe("dom");
        expect(domParsed.message.target.selector).toContain("plain-btn");
        expect(domParsed.message.target.textExcerpt).toBe("联系销售");
      } else {
        throw new Error("Expected canvas:select dom fallback message");
      }

      // 8. Box selection mode drag emits kind: "box"
      const boxSync = new win.MessageEvent("message", {
        data: {
          frameId,
          type: "canvas:sync",
          mode: "box",
          theme: DARK_THEME,
          annotations: [],
          selectedAnnotationId: null,
          draftRect: null,
          viewportWidth: null,
        },
      });
      Object.defineProperty(boxSync, "source", { value: win.parent });
      win.dispatchEvent(boxSync);

      const boxLayer = win.document.getElementById("paseo-canvas-box-layer")!;
      const beforeBox = posted.length;
      boxLayer.dispatchEvent(new win.MouseEvent("mousedown", { clientX: 20, clientY: 30, bubbles: true }));
      win.dispatchEvent(new win.MouseEvent("mousemove", { clientX: 268, clientY: 74, bubbles: true }));
      win.dispatchEvent(new win.MouseEvent("mouseup", { clientX: 268, clientY: 74, bubbles: true }));
      expect(posted.length).toBe(beforeBox + 1);
      const boxParsed = parseSandboxMessage(posted[posted.length - 1], frameId);
      expect(boxParsed.ok).toBe(true);
      if (boxParsed.ok && boxParsed.message.type === "canvas:select") {
        expect(boxParsed.message.target.kind).toBe("box");
        expect(Math.round(boxParsed.message.target.rect.width)).toBe(248);
        expect(Math.round(boxParsed.message.target.rect.height)).toBe(44);
      } else {
        throw new Error("Expected canvas:select box message");
      }
    } finally {
      win.close();
    }
  });
});
