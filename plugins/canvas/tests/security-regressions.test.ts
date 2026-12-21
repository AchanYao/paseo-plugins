import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { Window, type HTMLElement as HappyHtmlElement } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import contribute from "../index.server.js";
import { applyCanvasPatch } from "../server/patch.js";
import { CanvasStore, resolveCanvasBaseDir, sanitizeWorkspaceKey } from "../server/storage.js";
import { buildSandboxDocument, sanitizeCssColor } from "../shared/sandbox-document.js";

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

function mountSandbox(htmlDoc: string) {
  const win = new Window({
    url: "https://sandbox.local/",
    settings: {
      enableJavaScriptEvaluation: true,
      suppressInsecureJavaScriptEnvironmentWarning: true,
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

describe("Sandbox DOM sanitization & isolation regressions", () => {
  it("handles 20,000 unclosed <iframe> tags linearly without ReDoS and strips dangerous tags/handlers/urls", () => {
    const start = performance.now();
    const evilReDoS = "<iframe>".repeat(20_000) + "<div id='ok'>safe</div>";
    const doc1 = buildSandboxDocument({
      html: evilReDoS,
      mode: "interact",
      theme: DARK_THEME,
      annotations: [],
    });
    const hostElapsedMs = performance.now() - start;
    expect(hostElapsedMs).toBeLessThan(500);
    expect(doc1.length).toBeGreaterThan(0);

    const dangerousHtml = `
      <meta http-equiv="&#114;efresh" content="0;url=https://evil.test">
      <base href="https://evil.test/">
      <link rel="stylesheet" href="https://evil.test/x.css">
      a<iframe src="https://evil.test">INJECTED</iframe >b
      <object data="https://evil.test/x.swf"></object>
      <embed src="https://evil.test/x.swf">
      <form action="https://evil.test/steal"><input name="x"></form>
      <img id="bad-img" src="x" onerror="window.__pwned = true">
      <svg id="bad-svg" onload="window.__pwned = true"></svg>
      <a id="bad-link" href="  JaVaScRiPt:alert(1)">click</a>
      <div id="safe-node">kept</div>
    `;
    const doc2 = buildSandboxDocument({
      html: dangerousHtml,
      mode: "interact",
      theme: DARK_THEME,
      annotations: [],
    });
    const { win } = mountSandbox(doc2);
    try {
      const host = win.document.getElementById("paseo-canvas-shadow-host")!;
      const sr = host.shadowRoot!;
      expect(sr.querySelector("iframe")).toBeNull();
      expect(sr.querySelector("meta")).toBeNull();
      expect(sr.querySelector("base")).toBeNull();
      expect(sr.querySelector("link")).toBeNull();
      expect(sr.querySelector("object")).toBeNull();
      expect(sr.querySelector("embed")).toBeNull();
      expect(sr.querySelector("form")).toBeNull();

      const img = sr.getElementById("bad-img");
      expect(img?.getAttribute("onerror")).toBeNull();
      const svg = sr.getElementById("bad-svg");
      expect(svg?.getAttribute("onload")).toBeNull();
      const link = sr.getElementById("bad-link");
      expect(link?.getAttribute("href")).toBeNull();
      expect(sr.getElementById("safe-node")?.textContent).toBe("kept");
      expect((win as unknown as Record<string, unknown>).__pwned).toBeUndefined();
    } finally {
      win.close();
    }
  });

  it("does not leak outer #pc-badges to scopedDoc, does not forward nonce, and rejects ev.source === null", () => {
    const probeHtml = `
      <div id="inner">ok</div>
      <script>
        var leaked = document.getElementById("pc-badges");
        var inner = document.getElementById("inner");
        if (inner) {
          inner.setAttribute("data-leaked", leaked ? "yes" : "no");
        }
      </script>
    `;
    const doc = buildSandboxDocument({
      html: probeHtml,
      mode: "interact",
      theme: DARK_THEME,
      annotations: [],
    });
    // Ensure bootstrap code never forwards nonce to dynamically appended agent scripts.
    expect(doc).not.toContain("bootstrapNonce");
    expect(doc).not.toContain('setAttribute("nonce"');

    const { win } = mountSandbox(doc);
    try {
      const sr = win.document.getElementById("paseo-canvas-shadow-host")!.shadowRoot!;
      expect(sr.getElementById("inner")?.getAttribute("data-leaked")).toBe("no");

      // Dispatch forged canvas:sync with source === null -> must be ignored
      const forged = new win.MessageEvent("message", {
        data: {
          type: "canvas:sync",
          mode: "box",
          theme: DARK_THEME,
          annotations: [],
          selectedAnnotationId: null,
          draftRect: null,
          viewportWidth: 390,
        },
      });
      win.dispatchEvent(forged);
      expect(win.document.body.getAttribute("data-mode")).toBe("interact");
      const vp = win.document.getElementById("paseo-canvas-viewport") as unknown as HappyHtmlElement;
      expect(vp.style.maxWidth).toBe("100%");
    } finally {
      win.close();
    }
  });

  it("sanitizes malicious theme color tokens against CSS injection", () => {
    expect(sanitizeCssColor("#20744A", "Highlight")).toBe("#20744A");
    expect(sanitizeCssColor("#fff; } body { display:none", "Highlight")).toBe("Highlight");
    expect(sanitizeCssColor("red</style><script>alert(1)</script>", "Highlight")).toBe("Highlight");
  });
});

describe("Storage symlink isolation, cross-platform validation, and patch OOM pre-check", () => {
  let tmpDir = "";
  let outsideDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-canvas-sec-"));
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-canvas-out-"));
  });

  afterEach(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
    if (outsideDir) await fs.rm(outsideDir, { recursive: true, force: true });
  });

  it("rejects symlink workspace, card, meta.json, and v1.html escapes", async () => {
    const store = new CanvasStore(() => ({ baseDir: tmpDir, isCustom: true }));

    // 1. Symlink workspace dir
    await fs.symlink(outsideDir, path.join(tmpDir, "wks_link"));
    await expect(
      store.createCard({
        workspaceId: "wks_link",
        agentId: "a1",
        title: "Escape",
        html: "<div>x</div>",
      }),
    ).rejects.toThrow(/符号链接/);

    // 2. Symlink card dir
    const created = await store.createCard({
      workspaceId: "wks_real",
      agentId: "a1",
      title: "Real",
      html: "<div>v1</div>",
    });
    const cardsDir = path.join(tmpDir, "wks_real", "cards");
    await fs.symlink(outsideDir, path.join(cardsDir, "crd_symlink01"));
    // listCards skips symlinked card dir safely
    const listed = await store.listCards("wks_real");
    expect(listed.map((c) => c.cardId)).toEqual([created.cardId]);
    // Direct getCard on symlinked cardId throws
    await expect(store.getCard("wks_real", "crd_symlink01")).rejects.toThrow(/符号链接/);

    // 3. Symlink meta.json
    const secretFile = path.join(outsideDir, "secret.json");
    await fs.writeFile(secretFile, "{}", "utf8");
    const metaFile = path.join(cardsDir, created.cardId, "meta.json");
    const backupMeta = await fs.readFile(metaFile, "utf8");
    await fs.rm(metaFile);
    await fs.symlink(secretFile, metaFile);
    await expect(store.getCard("wks_real", created.cardId)).rejects.toThrow(/符号链接/);

    // Restore meta.json and test symlink v1.html
    await fs.rm(metaFile);
    await fs.writeFile(metaFile, backupMeta, "utf8");
    const v1File = path.join(cardsDir, created.cardId, "versions", "v1.html");
    const outsideHtml = path.join(outsideDir, "outside.html");
    await fs.writeFile(outsideHtml, "<div>secret</div>", "utf8");
    await fs.rm(v1File);
    await fs.symlink(outsideHtml, v1File);
    await expect(store.getCard("wks_real", created.cardId)).rejects.toThrow(/符号链接/);
  });

  it("rejects Windows paths on POSIX, root paths, and throws on invalid configured storageDir instead of silently diverting", async () => {
    const posixBad = resolveCanvasBaseDir({
      savedStorageDir: "C:\\canvas-data",
      platform: "posix",
    });
    expect(posixBad.error).toBeDefined();

    const store = new CanvasStore(() => posixBad);
    await expect(
      store.createCard({
        workspaceId: "wks_1",
        agentId: "a1",
        title: "Blocked",
        html: "<div>x</div>",
      }),
    ).rejects.toThrow(/配置无效/);

    // Windows reserved workspace names are hashed safely
    expect(sanitizeWorkspaceKey("CON")).not.toBe("CON");
    expect(sanitizeWorkspaceKey("nul")).not.toBe("nul");
  });

  it("pre-checks patch expansion before allocation to prevent OOM and rejects edits:[] + html", () => {
    const base = "a".repeat(200_000);
    const hugeReplace = "x".repeat(50);
    const bomb = applyCanvasPatch({
      currentHtml: base,
      edits: [{ search: "a", replace: hugeReplace, replaceAll: true }],
    });
    expect(bomb.ok).toBe(false);
    if (!bomb.ok) expect(bomb.message).toContain("超出上限");

    const both = applyCanvasPatch({
      currentHtml: "<div>a</div>",
      edits: [],
      html: "<div>b</div>",
    });
    expect(both.ok).toBe(false);
  });

  it("fails closed in agent.open.before when settings are invalid or read throws", async () => {
    let mode: "invalid" | "throw" = "invalid";
    let openHook:
      | ((
          input: { request: Record<string, unknown> },
          context?: { signal?: AbortSignal },
        ) => Promise<Record<string, unknown> | undefined>)
      | null = null;

    const fakeServer = {
      registerSettings: () => ({
        read: async () => {
          if (mode === "throw") throw new Error("disk failure");
          return { status: "invalid", error: "corrupt settings" };
        },
      }),
      handle: () => () => undefined,
      addHook: (name: string, handler: (...args: unknown[]) => unknown) => {
        if (name === "agent.open.before") openHook = handler as typeof openHook;
        return () => {
          openHook = null;
        };
      },
    } as unknown as PluginServerContext;

    const cleanup = contribute(fakeServer);
    try {
      const req = {
        purpose: "interactive",
        background: false,
        labels: {},
        tools: [],
        appendSystemPrompt: [],
      };
      expect(await openHook!({ request: req }, { signal: new AbortController().signal })).toBeUndefined();
      mode = "throw";
      expect(await openHook!({ request: req }, { signal: new AbortController().signal })).toBeUndefined();
    } finally {
      cleanup();
    }
  });
});
