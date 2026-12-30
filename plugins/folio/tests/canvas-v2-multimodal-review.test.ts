import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Window, type HTMLElement as HappyHtmlElement } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  matchCanvasToolCall,
  transformCanvasToolCall,
  type ToolCallTimelineItem,
} from "../client/canvas/tool-call-transform.js";
import { resolveDraftAnnotationComment, toSandboxBadges } from "../client/canvas/logic.js";
import { buildReviewCardHtml, sanitizeMediaUrl } from "../server/canvas/review-templates.js";
import { CanvasStore } from "../server/canvas/storage.js";
import { parseSandboxMessage } from "../shared/canvas/bridge.js";
import {
  ANNOTATION_QUICK_TAGS,
  canvasAddAnnotationRpc,
  canvasAnnotationSchema,
  canvasToolCallTimelineDataSchema,
} from "../shared/canvas/contract.js";
import {
  buildCanvasAttachmentItem,
  formatAnnotationsPrompt,
  formatTimecode,
} from "../shared/canvas/format.js";
import { buildSandboxDocument } from "../shared/canvas/sandbox-document.js";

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

describe("Canvas v2 backward compatibility & structured annotation schemas", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "paseo-canvas-v2-"));
  });

  afterEach(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("preserves 100% backward compatibility with legacy v1 annotations without v2 fields", async () => {
    const legacyAnnotation = {
      id: "ann_legacy01",
      number: 1,
      version: 1,
      status: "open" as const,
      comment: "旧版纯文本批注",
      target: {
        kind: "semantic" as const,
        label: "旧组件",
        semanticId: "legacy-comp",
        rect: { x: 10, y: 20, width: 100, height: 40 },
      },
      createdAt: "2026-12-20T08:00:00.000Z",
      updatedAt: "2026-12-20T08:00:00.000Z",
    };

    const parsed = canvasAnnotationSchema.parse(legacyAnnotation);
    expect(parsed.timecodeSec).toBeUndefined();
    expect(parsed.timecodeLabel).toBeUndefined();
    expect(parsed.tag).toBeUndefined();
    expect(parsed.decisionChoice).toBeUndefined();

    const prompt = formatAnnotationsPrompt({
      cardId: "crd_legacy01",
      title: "旧卡片",
      version: 1,
      annotations: [parsed],
    });
    expect(prompt).toContain("#1 [ann_legacy01] (语义组件 · 旧组件)：旧版纯文本批注");
    expect(prompt).not.toContain("时间码=");
    expect(prompt).not.toContain("标签=");
    expect(prompt).not.toContain("决策选择=");

    const badges = toSandboxBadges([parsed], 1);
    expect(badges[0]).not.toHaveProperty("timecodeLabel");
    expect(badges[0]).not.toHaveProperty("tag");
    expect(badges[0]).not.toHaveProperty("decisionOptionId");
  });

  it("formats timecodes accurately including rounding boundaries and validates structured fields", () => {
    expect(formatTimecode(0)).toBe("00:00.0");
    expect(formatTimecode(-5)).toBe("00:00.0");
    expect(formatTimecode(Number.NaN)).toBe("00:00.0");
    expect(formatTimecode(14.23)).toBe("00:14.2");
    expect(formatTimecode(59.96)).toBe("01:00.0");
    expect(formatTimecode(3661.44)).toBe("01:01:01.4");

    const validInput = canvasAddAnnotationRpc.input.safeParse({
      storageGeneration: "fixture:1",
      workspaceId: "wks_1",
      cardId: "crd_1234",
      version: 1,
      comment: "这里转场偏慢",
      target: {
        kind: "semantic",
        label: "样片 A",
        rect: { x: 0, y: 0, width: 320, height: 180 },
      },
      timecodeSec: 14.2,
      timecodeLabel: "00:14.2",
      tag: ANNOTATION_QUICK_TAGS[2],
      decisionChoice: { optionId: "opt_a", optionLabel: "方案 A" },
    });
    expect(validInput.success).toBe(true);

    // Rejects negative timecodeSec, empty decision optionId, and overly long tag
    expect(
      canvasAddAnnotationRpc.input.safeParse({
        storageGeneration: "fixture:1",
        workspaceId: "wks_1",
        cardId: "crd_1234",
        version: 1,
        comment: "bad",
        target: { kind: "dom", label: "v", rect: { x: 0, y: 0, width: 10, height: 10 } },
        timecodeSec: -1,
      }).success,
    ).toBe(false);

    expect(
      canvasAddAnnotationRpc.input.safeParse({
        storageGeneration: "fixture:1",
        workspaceId: "wks_1",
        cardId: "crd_1234",
        version: 1,
        comment: "bad",
        target: { kind: "dom", label: "v", rect: { x: 0, y: 0, width: 10, height: 10 } },
        decisionChoice: { optionId: "   ", optionLabel: "方案 A" },
      }).success,
    ).toBe(false);

    expect(
      canvasAddAnnotationRpc.input.safeParse({
        storageGeneration: "fixture:1",
        workspaceId: "wks_1",
        cardId: "crd_1234",
        version: 1,
        comment: "bad",
        target: { kind: "dom", label: "v", rect: { x: 0, y: 0, width: 10, height: 10 } },
        tag: "a".repeat(61),
      }).success,
    ).toBe(false);
  });

  it("persists timecode, quick tags, and decision choices in CanvasStore and formats them in prompts/attachments", async () => {
    const store = new CanvasStore(() => ({ baseDir: tmpDir, isCustom: true }));
    const card = await store.createCard({
      workspaceId: "wks_v2",
      agentId: "agent_v2",
      title: "样片审阅卡",
      html: `<video id="v1" src="https://example.com/v.mp4"></video>`,
    });

    // Auto-fills timecodeLabel from timecodeSec when omitted
    const addedTc = await store.addAnnotation({
      workspaceId: "wks_v2",
      cardId: card.cardId,
      version: 1,
      comment: "主标题字号偏小",
      timecodeSec: 14.2,
      tag: "字号/对比度",
      target: {
        kind: "semantic",
        label: "30s 主视频",
        semanticId: "media-1",
        rect: { x: 0, y: 0, width: 640, height: 360 },
      },
    });
    expect(addedTc.annotation.timecodeSec).toBe(14.2);
    expect(addedTc.annotation.timecodeLabel).toBe("00:14.2");
    expect(addedTc.annotation.tag).toBe("字号/对比度");

    const addedDec = await store.addAnnotation({
      workspaceId: "wks_v2",
      cardId: card.cardId,
      version: 1,
      comment: "选择方案：方案 B（更稳妥）",
      decisionChoice: { optionId: "opt_b", optionLabel: "方案 B：渐进迁移" },
      target: {
        kind: "semantic",
        label: "方案 B：渐进迁移",
        semanticId: "decision-opt_b",
        rect: { x: 0, y: 400, width: 300, height: 120 },
      },
    });
    expect(addedDec.annotation.decisionChoice).toEqual({
      optionId: "opt_b",
      optionLabel: "方案 B：渐进迁移",
    });

    // Update tag and clear tag
    const retagged = await store.updateAnnotation({
      workspaceId: "wks_v2",
      cardId: card.cardId,
      annotationId: addedTc.annotation.id,
      tag: "构图/裁剪",
    });
    expect(retagged.annotation.tag).toBe("构图/裁剪");

    // Attachment search matches tag and decision optionLabel
    const byTag = await store.searchAttachmentItems("构图/裁剪");
    expect(byTag).toHaveLength(1);
    expect(byTag[0]?.subtitle).toContain("[00:14.2]");
    expect(byTag[0]?.subtitle).toContain("[构图/裁剪]");

    const byDecision = await store.searchAttachmentItems("渐进迁移");
    expect(byDecision).toHaveLength(1);

    const latest = (await store.getCard("wks_v2", card.cardId))!;
    const prompt = formatAnnotationsPrompt({
      cardId: latest.cardId,
      title: latest.title,
      version: latest.activeVersion,
      annotations: latest.annotations,
    });
    expect(prompt).toContain("时间码 00:14.2");
    expect(prompt).toContain("时间码=00:14.2 (14.2s)");
    expect(prompt).toContain('标签="构图/裁剪"');
    expect(prompt).toContain('决策选择="方案 B：渐进迁移" (opt_b)');

    const att = buildCanvasAttachmentItem({
      cardId: latest.cardId,
      title: latest.title,
      version: latest.activeVersion,
      annotations: latest.annotations,
    });
    expect(att.text).toContain('决策选择="方案 B：渐进迁移" (opt_b)');

    // Clearing tag removes it cleanly
    const cleared = await store.updateAnnotation({
      workspaceId: "wks_v2",
      cardId: card.cardId,
      annotationId: addedTc.annotation.id,
      tag: null,
    });
    expect(cleared.annotation.tag).toBeUndefined();
  });

  it("resolves zero-typing draft comments for quick tags and decision choices", () => {
    expect(resolveDraftAnnotationComment({ text: "" })).toBe("");
    expect(resolveDraftAnnotationComment({ text: "  自定义意见  ", tag: "文案调整" })).toBe("自定义意见");
    expect(resolveDraftAnnotationComment({ text: "", tag: "确认通过" })).toBe("确认通过");
    expect(resolveDraftAnnotationComment({ text: "", tag: "节奏偏慢", timecodeLabel: "00:14.2" })).toBe(
      "[00:14.2] 节奏偏慢",
    );
    expect(
      resolveDraftAnnotationComment({
        text: "",
        decisionChoice: { optionId: "opt_1", optionLabel: "方案 A" },
      }),
    ).toBe("选择方案：方案 A");
    expect(
      resolveDraftAnnotationComment({
        text: "",
        tag: "确认通过",
        decisionChoice: { optionId: "opt_1", optionLabel: "方案 A" },
      }),
    ).toBe("选择方案：方案 A（确认通过）");
  });
});

describe("canvas_create_review safe HTML generation & URL/XSS security", () => {
  it("escapes XSS payloads across all titles, labels, captions, pros/cons, and ids", () => {
    const html = buildReviewCardHtml({
      title: `<script>alert("xss-title")</script> & "报价"`,
      description: `<img src=x onerror=alert(1)>`,
      media: [
        {
          id: `a"><svg onload=alert(1)>`,
          label: `封面 <script>evil()</script> 'A'`,
          kind: "image",
          url: "https://cdn.example.com/a.png?x=1&y=2",
          caption: `<b>粗体尝试</b> & "引号"`,
        },
        {
          id: "b",
          label: "样片 B",
          kind: "video",
          url: "https://cdn.example.com/b.mp4",
          poster: "data:image/png;base64,iVBORw0KGgo=",
        },
      ],
      decisions: [
        {
          id: `opt_"bad"`,
          label: `<iframe src="https://evil.test"></iframe> 方案 1`,
          summary: `<script>steal()</script>`,
          recommended: true,
          risk: "low",
          pros: [`<img src=x onerror=alert(2)> 快`],
          cons: [`"高风险" & <tag>`],
          meta: `<a href="javascript:alert(3)">2 天</a>`,
        },
      ],
    });

    expect(html).not.toContain(`<script>alert("xss-title")</script>`);
    expect(html).not.toContain("<img src=x onerror=alert(1)>");
    expect(html).not.toContain("<svg onload=alert(1)>");
    expect(html).not.toContain(`<iframe src="https://evil.test">`);
    expect(html).not.toContain("<script>steal()</script>");
    expect(html).toContain("&lt;script&gt;alert(&quot;xss-title&quot;)&lt;/script&gt;");
    expect(html).toContain("https://cdn.example.com/a.png?x=1&amp;y=2");
    expect(html).toContain("data:image/png;base64,iVBORw0KGgo=");
    expect(html).toContain("var(--paseo-surface-1)");
    expect(html).toContain("var(--paseo-accent)");
    expect(html).toContain("A/B 切换");
    expect(html).toContain("并排对比");
    expect(html).toContain("data-canvas-pin-timecode");
    expect(html).toContain("data-canvas-decision-option=");
  });

  it("rejects javascript:, vbscript:, data:text/html, data:image/svg+xml, file:, and invalid URLs", () => {
    const badUrls: Array<[string, "image" | "video" | "audio"]> = [
      ["javascript:alert(1)", "image"],
      ["  JaVaScRiPt:alert(1)", "video"],
      ["vbscript:msgbox(1)", "audio"],
      ["data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==", "image"],
      ["data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+", "image"],
      ["data:image/png;base64,iVBORw0KGgo=", "video"],
      ["file:///etc/passwd", "video"],
      ["blob:https://example.com/123", "video"],
      ["//evil.test/video.mp4", "video"],
      ["https://example.com/a.mp4\u0000", "video"],
      ["not a url", "image"],
    ];

    for (const [url, kind] of badUrls) {
      expect(() => sanitizeMediaUrl(url, kind), `${kind}:${url}`).toThrow();
    }

    // Valid http(s) and matching base64 data URIs pass
    expect(sanitizeMediaUrl("https://example.com/clip.mp4", "video")).toBe("https://example.com/clip.mp4");
    expect(sanitizeMediaUrl("http://127.0.0.1:8080/audio.mp3", "audio")).toBe("http://127.0.0.1:8080/audio.mp3");
    expect(sanitizeMediaUrl("data:image/webp;base64,UklGRh4=", "image")).toBe("data:image/webp;base64,UklGRh4=");
    expect(sanitizeMediaUrl("data:video/mp4;base64,AAAA", "video")).toBe("data:video/mp4;base64,AAAA");
    expect(sanitizeMediaUrl("data:audio/mpeg;base64,AAAA", "audio")).toBe("data:audio/mpeg;base64,AAAA");

    // Rejects bad poster URL too
    expect(() =>
      buildReviewCardHtml({
        title: "Bad Poster",
        media: [{ label: "Video", kind: "video", url: "https://example.com/v.mp4", poster: "javascript:alert(1)" }],
      }),
    ).toThrow();

    // Deduplicates colliding semanticId slugs and allows >2048-char base64 data URIs while capping http(s) URLs
    const bigBase64Png = `data:image/png;base64,${"A".repeat(4096)}`;
    const dedupHtml = buildReviewCardHtml({
      title: "Slug Dedup & Base64",
      media: [
        { id: "opt/a", label: "图 1", kind: "image", url: bigBase64Png },
        { id: "opt-a", label: "图 2", kind: "image", url: "https://example.com/2.png" },
      ],
      decisions: [
        { id: "方案 1", label: "方案 1" },
        { id: "版本 1", label: "版本 1" },
      ],
    });
    expect(dedupHtml).toContain(`data-canvas-id="media-opt-a"`);
    expect(dedupHtml).toContain(`data-canvas-id="media-opt-a-2"`);
    expect(dedupHtml).toContain(`data-canvas-id="decision-1"`);
    expect(dedupHtml).toContain(`data-canvas-id="decision-1-2"`);
    expect(dedupHtml).toContain(bigBase64Png);
    expect(() => sanitizeMediaUrl(`https://example.com/${"a".repeat(2100)}`, "image")).toThrow(/长度超出上限/);

    // Rejects empty media + decisions and duplicate decision IDs
    expect(() => buildReviewCardHtml({ title: "Empty" })).toThrow(/至少需要提供/);
    expect(() =>
      buildReviewCardHtml({
        title: "Dup",
        decisions: [
          { id: "dup", label: "A" },
          { id: "dup", label: "B" },
        ],
      }),
    ).toThrow(/重复/);
  });
});

describe("Sandbox iframe bridge for media timecode pinning & decision options", () => {
  const frameId = "multimodal-fixture-v2";
  it("detects media, pauses & pins currentTime via host message and inline button, seeks on scroll-to, and emits decision selections", () => {
    const reviewHtml = buildReviewCardHtml({
      title: "样片与决策审阅",
      media: [{ id: "hero_vid", label: "开场样片", kind: "video", url: "https://example.com/hero.mp4" }],
      decisions: [
        { id: "opt_a", label: "方案 A：保留原剪辑", recommended: true, risk: "low" },
        { id: "opt_b", label: "方案 B：提速 15%", risk: "medium" },
      ],
    });

    const docHtml = buildSandboxDocument({
      frameId,
      html: reviewHtml,
      mode: "interact",
      theme: DARK_THEME,
      annotations: [
        {
          id: "ann_tc1",
          number: 1,
          status: "open",
          kind: "semantic",
          label: "开场样片",
          semanticId: "media-hero_vid",
          timecodeLabel: "00:14.2",
          tag: "节奏偏慢",
          rect: { x: 10, y: 10, width: 300, height: 180 },
        },
      ],
    });

    const { win, posted } = mountInHappyDom(docHtml);
    try {
      // 1. Emits canvas:ready followed by canvas:media-state
      expect(parseSandboxMessage(posted[0], frameId)).toEqual({ ok: true, message: { type: "canvas:ready" } });
      expect(parseSandboxMessage(posted[1], frameId)).toEqual({
        ok: true,
        message: { type: "canvas:media-state", hasMedia: true, mediaCount: 1 },
      });

      const sr = win.document.getElementById("paseo-canvas-shadow-host")!.shadowRoot!;
      const video = sr.querySelector("video") as unknown as HappyHtmlElement & {
        currentTime: number;
        pause: () => void;
      };
      expect(video).not.toBeNull();
      let pauseCount = 0;
      Object.defineProperty(video, "currentTime", { value: 14.24, writable: true, configurable: true });
      video.pause = () => {
        pauseCount += 1;
      };

      // 2. Host sends canvas:pin-timecode -> pauses video, formats 00:14.2, posts canvas:select
      const beforePin = posted.length;
      const pinMsg = new win.MessageEvent("message", { data: { frameId, type: "canvas:pin-timecode" } });
      Object.defineProperty(pinMsg, "source", { value: win.parent });
      win.dispatchEvent(pinMsg);

      expect(pauseCount).toBe(1);
      expect(posted.length).toBe(beforePin + 1);
      const pinParsed = parseSandboxMessage(posted[posted.length - 1], frameId);
      expect(pinParsed.ok).toBe(true);
      if (pinParsed.ok && pinParsed.message.type === "canvas:select") {
        expect(pinParsed.message.timecodeSec).toBe(14.2);
        expect(pinParsed.message.timecodeLabel).toBe("00:14.2");
        expect(pinParsed.message.target.kind).toBe("semantic");
        expect(pinParsed.message.target.semanticId).toBe("media-hero_vid");
        expect(pinParsed.message.target.label).toBe("开场样片");
      } else {
        throw new Error("Expected canvas:select with timecode");
      }

      // 3. Clicking inline [data-canvas-pin-timecode] button also pauses and emits timecode
      video.currentTime = 61.5;
      const inlinePinBtn = sr.querySelector("[data-canvas-pin-timecode]") as unknown as HappyHtmlElement;
      expect(inlinePinBtn).not.toBeNull();
      inlinePinBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true, composed: true, cancelable: true }));
      expect(pauseCount).toBe(2);
      const inlinePinParsed = parseSandboxMessage(posted[posted.length - 1], frameId);
      if (inlinePinParsed.ok && inlinePinParsed.message.type === "canvas:select") {
        expect(inlinePinParsed.message.timecodeSec).toBe(61.5);
        expect(inlinePinParsed.message.timecodeLabel).toBe("01:01.5");
      } else {
        throw new Error("Expected inline pin canvas:select");
      }

      // 4. Host sends canvas:scroll-to with timecodeSec -> seeks video and pauses
      const scrollMsg = new win.MessageEvent("message", {
        data: { frameId, type: "canvas:scroll-to", annotationId: "ann_tc1", timecodeSec: 14.2 },
      });
      Object.defineProperty(scrollMsg, "source", { value: win.parent });
      win.dispatchEvent(scrollMsg);
      expect(video.currentTime).toBe(14.2);
      expect(pauseCount).toBe(3);

      // 5. Clicking a decision option button in interact mode highlights card and emits canvas:decision-select
      const chooseBtn = sr.querySelector('button[data-canvas-decision-option="opt_b"]') as unknown as HappyHtmlElement;
      expect(chooseBtn).not.toBeNull();
      const beforeDecision = posted.length;
      chooseBtn.dispatchEvent(new win.MouseEvent("click", { bubbles: true, composed: true, cancelable: true }));
      expect(posted.length).toBe(beforeDecision + 1);
      const decParsed = parseSandboxMessage(posted[posted.length - 1], frameId);
      expect(decParsed.ok).toBe(true);
      if (decParsed.ok && decParsed.message.type === "canvas:decision-select") {
        expect(decParsed.message.decisionChoice).toEqual({
          optionId: "opt_b",
          optionLabel: "方案 B：提速 15%",
        });
        expect(decParsed.message.target.semanticId).toBe("decision-opt_b");
      } else {
        throw new Error("Expected canvas:decision-select");
      }

      const cardB = sr.querySelector('article[data-canvas-decision-option="opt_b"]')!;
      expect(cardB.getAttribute("data-canvas-decision-selected")).toBe("true");

      // 6. Host sends canvas:clear-draft -> clears decision visual selection too
      const clearMsg = new win.MessageEvent("message", { data: { frameId, type: "canvas:clear-draft" } });
      Object.defineProperty(clearMsg, "source", { value: win.parent });
      win.dispatchEvent(clearMsg);
      expect(cardB.getAttribute("data-canvas-decision-selected")).toBeNull();
    } finally {
      win.close();
    }
  });

  it("pauses hidden A/B media on tab switch, pins the visible media, ignores non-decision interactive controls inside decision cards, and seeks by selector", () => {
    const abHtml = buildReviewCardHtml({
      title: "A/B 视频对比",
      media: [
        { id: "vid_a", label: "视频 A", kind: "video", url: "https://example.com/a.mp4" },
        { id: "vid_b", label: "视频 B", kind: "video", url: "https://example.com/b.mp4" },
      ],
    });
    const docAb = buildSandboxDocument({
      frameId,
      html: abHtml,
      mode: "interact",
      theme: DARK_THEME,
      annotations: [],
    });
    const abMount = mountInHappyDom(docAb);
    try {
      const sr = abMount.win.document.getElementById("paseo-canvas-shadow-host")!.shadowRoot!;
      const videos = Array.from(sr.querySelectorAll("video")) as unknown as Array<
        HappyHtmlElement & { currentTime: number; pause: () => void }
      >;
      expect(videos).toHaveLength(2);
      let pausedA = 0;
      let pausedB = 0;
      Object.defineProperty(videos[0]!, "currentTime", { value: 5.5, writable: true, configurable: true });
      Object.defineProperty(videos[1]!, "currentTime", { value: 19.4, writable: true, configurable: true });
      videos[0]!.pause = () => {
        pausedA += 1;
      };
      videos[1]!.pause = () => {
        pausedB += 1;
      };

      // Interact with Video A first so activeMediaEl = videos[0]
      videos[0]!.dispatchEvent(new abMount.win.Event("play", { bubbles: true, composed: true }));

      // Switch to Tab B in A/B single-view mode -> pauses hidden Video A
      const tabB = sr.querySelector('[data-rv-tab="1"]') as unknown as HappyHtmlElement;
      tabB.click();
      expect(pausedA).toBe(1);

      // Simulate browser display:none on inactive card (happy-dom doesn't compute all CSS rules)
      const cardA = sr.querySelector('[data-media-index="0"]') as unknown as HappyHtmlElement;
      cardA.style.display = "none";

      // Host sends canvas:pin-timecode -> pins visible Video B (19.4s), NOT hidden Video A (5.5s)
      const pinMsg = new abMount.win.MessageEvent("message", { data: { frameId, type: "canvas:pin-timecode" } });
      Object.defineProperty(pinMsg, "source", { value: abMount.win.parent });
      abMount.win.dispatchEvent(pinMsg);

      expect(pausedB).toBe(1);
      const last = parseSandboxMessage(abMount.posted[abMount.posted.length - 1], frameId);
      expect(last.ok).toBe(true);
      if (last.ok && last.message.type === "canvas:select") {
        expect(last.message.timecodeSec).toBe(19.4);
        expect(last.message.timecodeLabel).toBe("00:19.4");
        expect(last.message.target.semanticId).toBe("media-vid_b");
      } else {
        throw new Error("Expected pin on visible Video B");
      }
    } finally {
      abMount.win.close();
    }

    // Custom decision card with nested link, summary, and secondary button must NOT hijack those clicks
    const customDecisionHtml = `
      <div data-canvas-decision-option="opt_x" data-canvas-label="自定义方案 X">
        <a id="doc-link" href="https://example.com/spec"><span>查看详情</span></a>
        <details><summary id="more-sum">展开细节</summary><p>细节内容</p></details>
        <button id="sec-btn" type="button">复制代码</button>
        <button id="pick-btn" type="button" data-canvas-decision-option="opt_x">确认选此项</button>
      </div>
      <video id="raw-v1" src="https://example.com/1.mp4"></video>
      <video id="raw-v2" src="https://example.com/2.mp4"></video>
    `;
    const docCustom = buildSandboxDocument({
      frameId,
      html: customDecisionHtml,
      mode: "interact",
      theme: DARK_THEME,
      annotations: [
        {
          id: "ann_dom_v2",
          number: 1,
          status: "open",
          kind: "dom",
          label: "video#raw-v2",
          selector: "video#raw-v2",
          timecodeLabel: "00:09.5",
          rect: { x: 0, y: 0, width: 200, height: 100 },
        },
      ],
    });
    const customMount = mountInHappyDom(docCustom);
    try {
      const sr = customMount.win.document.getElementById("paseo-canvas-shadow-host")!.shadowRoot!;
      const before = customMount.posted.length;
      const linkSpan = sr.querySelector("#doc-link span") as unknown as HappyHtmlElement;
      const summary = sr.getElementById("more-sum") as unknown as HappyHtmlElement;
      const secBtn = sr.getElementById("sec-btn") as unknown as HappyHtmlElement;
      linkSpan.dispatchEvent(new customMount.win.MouseEvent("click", { bubbles: true, composed: true, cancelable: true }));
      summary.dispatchEvent(new customMount.win.MouseEvent("click", { bubbles: true, composed: true, cancelable: true }));
      secBtn.dispatchEvent(new customMount.win.MouseEvent("click", { bubbles: true, composed: true, cancelable: true }));
      expect(customMount.posted.length).toBe(before);

      // Clicking the explicit decision CTA DOES submit canvas:decision-select
      const pickBtn = sr.getElementById("pick-btn") as unknown as HappyHtmlElement;
      pickBtn.dispatchEvent(new customMount.win.MouseEvent("click", { bubbles: true, composed: true, cancelable: true }));
      expect(customMount.posted.length).toBe(before + 1);
      const dec = parseSandboxMessage(customMount.posted[customMount.posted.length - 1], frameId);
      expect(dec).toEqual({
        ok: true,
        message: expect.objectContaining({
          type: "canvas:decision-select",
          decisionChoice: { optionId: "opt_x", optionLabel: "自定义方案 X" },
        }),
      });

      // Seeking a DOM-targeted annotation resolves video#raw-v2 via selector
      const v1 = sr.getElementById("raw-v1") as unknown as { currentTime: number; pause: () => void };
      const v2 = sr.getElementById("raw-v2") as unknown as { currentTime: number; pause: () => void };
      Object.defineProperty(v1, "currentTime", { value: 0, writable: true, configurable: true });
      Object.defineProperty(v2, "currentTime", { value: 0, writable: true, configurable: true });
      v1.pause = () => {};
      v2.pause = () => {};
      const scrollMsg = new customMount.win.MessageEvent("message", {
        data: { frameId, type: "canvas:scroll-to", annotationId: "ann_dom_v2", timecodeSec: 9.5 },
      });
      Object.defineProperty(scrollMsg, "source", { value: customMount.win.parent });
      customMount.win.dispatchEvent(scrollMsg);
      expect(v1.currentTime).toBe(0);
      expect(v2.currentTime).toBe(9.5);
    } finally {
      customMount.win.close();
    }
  });

  it("shows floating pin button for raw custom <video> HTML without built-in pin button", () => {
    const rawVideoHtml = `<div data-canvas-id="custom-clip" data-canvas-label="自定义视频"><video src="https://example.com/raw.mp4" controls></video></div>`;
    const docHtml = buildSandboxDocument({
      frameId,
      html: rawVideoHtml,
      mode: "interact",
      theme: DARK_THEME,
      annotations: [],
    });
    const { win, posted } = mountInHappyDom(docHtml);
    try {
      const floatPin = win.document.getElementById("pc-media-pin") as unknown as HappyHtmlElement;
      expect(floatPin.style.display).toBe("inline-flex");

      const sr = win.document.getElementById("paseo-canvas-shadow-host")!.shadowRoot!;
      const video = sr.querySelector("video") as unknown as { currentTime: number; pause: () => void };
      let paused = false;
      Object.defineProperty(video, "currentTime", { value: 7.8, writable: true, configurable: true });
      video.pause = () => {
        paused = true;
      };

      floatPin.click();
      expect(paused).toBe(true);
      const last = parseSandboxMessage(posted[posted.length - 1], frameId);
      expect(last.ok).toBe(true);
      if (last.ok && last.message.type === "canvas:select") {
        expect(last.message.timecodeSec).toBe(7.8);
        expect(last.message.timecodeLabel).toBe("00:07.8");
        expect(last.message.target.label).toBe("自定义视频");
      } else {
        throw new Error("Expected float pin canvas:select");
      }
    } finally {
      win.close();
    }
  });
});

describe("tool-call-transform support for canvas_create_review", () => {
  it("matches and summarizes canvas_create_review as a standalone timeline row", () => {
    const item: ToolCallTimelineItem = {
      type: "tool_call",
      callId: "call_rv_1",
      name: "mcp__paseo__canvas_create_review",
      status: "completed",
      error: null,
      detail: {
        type: "unknown",
        input: {
          title: "封面与方案审阅",
          media: [{ label: "A", kind: "image", url: "https://example.com/a.png" }],
          decisions: [
            { id: "a", label: "方案 A" },
            { id: "b", label: "方案 B" },
          ],
        },
        output: {
          structuredContent: {
            cardId: "crd_rv01",
            title: "封面与方案审阅",
            version: 1,
            mediaCount: 1,
            decisionCount: 2,
            byteLength: 4200,
          },
        },
      },
    };

    expect(matchCanvasToolCall(item)).toEqual({
      toolName: "canvas_create_review",
      server: "paseo",
    });

    const transformed = transformCanvasToolCall({ item, phase: "complete" });
    expect(transformed?.items).toHaveLength(1);
    const data = canvasToolCallTimelineDataSchema.parse(transformed!.items[0]!.data);
    expect(data.actionLabel).toBe("创建审阅卡");
    expect(data.targetSummary).toContain("封面与方案审阅");
    expect(data.targetSummary).toContain("1 项媒体");
    expect(data.targetSummary).toContain("2 个方案");
  });
});
