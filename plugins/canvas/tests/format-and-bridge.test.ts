import { describe, expect, it } from "vitest";
import { parseSandboxMessage } from "../shared/bridge.js";
import {
  buildCanvasAttachmentItem,
  formatAnnotationsPrompt,
  formatTargetChipLabel,
  validateStorageDir,
} from "../shared/format.js";
import type { CanvasAnnotation } from "../shared/contract.js";

const SAMPLE_ANNOTATIONS: CanvasAnnotation[] = [
  {
    id: "ann_1",
    number: 1,
    version: 1,
    status: "open",
    comment: "改成渐变主色，字号调大到 15px",
    target: {
      kind: "semantic",
      label: "Pro 主按钮",
      semanticId: "pro-cta",
      semanticRole: "cta-button",
      semanticMeta: { plan: "pro", price: 49 },
      selector: "button.pro-btn",
      textExcerpt: "开始 14 天试用",
      rect: { x: 120, y: 240, width: 180, height: 40 },
    },
    createdAt: "2026-12-21T08:00:00.000Z",
    updatedAt: "2026-12-21T08:00:00.000Z",
  },
  {
    id: "ann_2",
    number: 2,
    version: 1,
    status: "open",
    comment: "增加「年付立省 20%」绿色徽章",
    target: {
      kind: "box",
      label: "标题与计费区",
      rect: { x: 80, y: 20, width: 248, height: 44 },
    },
    createdAt: "2026-12-21T08:01:00.000Z",
    updatedAt: "2026-12-21T08:01:00.000Z",
  },
  {
    id: "ann_3",
    number: 3,
    version: 1,
    status: "resolved",
    resolvedInVersion: 2,
    comment: "旧批注",
    target: {
      kind: "dom",
      label: "div.footer",
      selector: "div.footer",
      rect: { x: 0, y: 400, width: 300, height: 24 },
    },
    createdAt: "2026-12-21T07:50:00.000Z",
    updatedAt: "2026-12-21T08:02:00.000Z",
  },
];

describe("validateStorageDir", () => {
  it("accepts empty string as default daemon-private directory", () => {
    expect(validateStorageDir("")).toEqual({ ok: true, normalized: "", isCustom: false });
    expect(validateStorageDir("   ")).toEqual({ ok: true, normalized: "", isCustom: false });
  });

  it("accepts clean absolute POSIX and Windows paths and strips trailing slashes", () => {
    expect(validateStorageDir("/Users/demo/canvas-data/")).toEqual({
      ok: true,
      normalized: "/Users/demo/canvas-data",
      isCustom: true,
    });
    expect(validateStorageDir("C:\\Users\\demo\\canvas-data\\")).toEqual({
      ok: true,
      normalized: "C:\\Users\\demo\\canvas-data",
      isCustom: true,
    });
    expect(validateStorageDir("C:\\").ok).toBe(false);
    expect(validateStorageDir("/").ok).toBe(false);
    expect(validateStorageDir("\\\\server\\share\\dir").ok).toBe(false);
    expect(validateStorageDir("//server/share/dir").ok).toBe(false);
    expect(validateStorageDir("C:\\canvas-data", "posix").ok).toBe(false);
    expect(validateStorageDir("/tmp/canvas-data", "win32").ok).toBe(false);
  });

  it("rejects relative paths, path traversal segments, and null bytes", () => {
    expect(validateStorageDir("relative/path").ok).toBe(false);
    expect(validateStorageDir("./canvas").ok).toBe(false);
    expect(validateStorageDir("/tmp/canvas/../escape").ok).toBe(false);
    expect(validateStorageDir("C:\\data\\..\\escape").ok).toBe(false);
    expect(validateStorageDir("/tmp/bad\0dir").ok).toBe(false);
  });
});

describe("annotation prompt and attachment formatting", () => {
  it("formats open annotations with semantic metadata and patch instructions", () => {
    const prompt = formatAnnotationsPrompt({
      cardId: "crd_8f2a",
      title: "SaaS 定价方案卡片",
      version: 1,
      annotations: SAMPLE_ANNOTATIONS,
    });
    expect(prompt).toContain("crd_8f2a");
    expect(prompt).toContain("v1");
    expect(prompt).toContain('#1 [ann_1] (语义组件 · Pro 主按钮)：改成渐变主色，字号调大到 15px');
    expect(prompt).toContain('data-canvas-id="pro-cta"');
    expect(prompt).toContain('#2 [ann_2] (区域框选 · 标题与计费区)');
    expect(prompt).not.toContain("旧批注");
    expect(prompt).toContain('["ann_1", "ann_2"]');

    const resolvedOnly = formatAnnotationsPrompt({
      cardId: "crd_8f2a",
      title: "SaaS 定价方案卡片",
      version: 2,
      annotations: [SAMPLE_ANNOTATIONS[2]!],
    });
    expect(resolvedOnly).toContain("历史批注参考");
    expect(resolvedOnly).not.toContain("resolvedAnnotationIds");
  });

  it("builds a valid paseo:// attachment item", () => {
    const item = buildCanvasAttachmentItem({
      cardId: "crd_8f2a",
      title: "SaaS 定价方案卡片",
      version: 1,
      annotations: SAMPLE_ANNOTATIONS,
    });
    expect(item.url).toBe("paseo://canvas/crd_8f2a?v=1");
    expect(item.title).toContain("待发 2 条");
    expect(item.resourceType).toBe("canvas-annotations");
    expect(item.text).toContain("canvas_patch");
  });

  it("formats target chip labels cleanly", () => {
    expect(formatTargetChipLabel(SAMPLE_ANNOTATIONS[0]!.target, 1)).toBe("#1 语义 · Pro 主按钮");
    expect(formatTargetChipLabel(SAMPLE_ANNOTATIONS[1]!.target, 2)).toBe("#2 框选 · 标题与计费区 (248×44)");
  });
});

describe("parseSandboxMessage", () => {
  it("validates well-formed sandbox messages and rejects malformed payloads", () => {
    expect(parseSandboxMessage({ type: "canvas:ready" })).toEqual({
      ok: true,
      message: { type: "canvas:ready" },
    });
    expect(
      parseSandboxMessage({
        type: "canvas:select",
        target: SAMPLE_ANNOTATIONS[0]!.target,
      }).ok,
    ).toBe(true);
    expect(parseSandboxMessage({ type: "canvas:select", target: { kind: "unknown" } }).ok).toBe(false);
    expect(parseSandboxMessage("not-an-object").ok).toBe(false);
  });
});
