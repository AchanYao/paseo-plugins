import { describe, expect, it } from "vitest";
import { parseSandboxMessage } from "../shared/canvas/bridge.js";
import {
  buildCanvasAttachmentItem,
  formatAnnotationsPrompt,
  formatTargetChipLabel,
  validateStorageDir,
} from "../shared/canvas/format.js";
import type { CanvasAnnotation } from "../shared/canvas/contract.js";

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
    expect(prompt).toContain("无需再调用 canvas_get_annotations");
    expect(prompt).toContain("直接乐观调用 canvas_patch");
    expect(prompt).toContain("再调用 canvas_read 补读");

    const resolvedOnly = formatAnnotationsPrompt({
      cardId: "crd_8f2a",
      title: "SaaS 定价方案卡片",
      version: 2,
      annotations: [SAMPLE_ANNOTATIONS[2]!],
    });
    expect(resolvedOnly).toContain("历史批注参考");
    expect(resolvedOnly).not.toContain("resolvedAnnotationIds");
  });

  it("distinguishes pure decision, timecode-only review, and mixed annotations in prompt instructions", () => {
    const decisionOnly = formatAnnotationsPrompt({
      cardId: "crd_dec",
      title: "发布方案决策",
      version: 1,
      annotations: [
        {
          id: "ann_dec_1",
          number: 1,
          version: 1,
          status: "open",
          comment: "选择方案 A",
          decisionChoice: { optionId: "opt_a", optionLabel: "方案 A" },
          target: {
            kind: "semantic",
            label: "方案 A",
            semanticId: "decision-opt_a",
            rect: { x: 0, y: 0, width: 200, height: 80 },
          },
          createdAt: "2026-12-21T08:00:00.000Z",
          updatedAt: "2026-12-21T08:00:00.000Z",
        },
      ],
    });
    expect(decisionOnly).toContain("用户已在可视化卡片「发布方案决策」完成方案拍板：");
    expect(decisionOnly).toContain("无需先调用 canvas_read / canvas_get_annotations");
    expect(decisionOnly).toContain("无需为了更新画布本身而改写 HTML");
    expect(decisionOnly).toContain('["ann_dec_1"]');

    const timecodeOnly = formatAnnotationsPrompt({
      cardId: "crd_tc",
      title: "视频样片审阅",
      version: 1,
      annotations: [
        {
          id: "ann_tc_1",
          number: 1,
          version: 1,
          status: "open",
          comment: "转场太慢",
          timecodeSec: 12.5,
          timecodeLabel: "00:12.5",
          target: {
            kind: "semantic",
            label: "样片 A",
            semanticId: "media-a",
            rect: { x: 0, y: 0, width: 320, height: 180 },
          },
          createdAt: "2026-12-21T08:00:00.000Z",
          updatedAt: "2026-12-21T08:00:00.000Z",
        },
      ],
    });
    expect(timecodeOnly).toContain("以下为可视化卡片「视频样片审阅」的多模态时间码审片批注：");
    expect(timecodeOnly).toContain("无需调用 canvas_get_annotations");
    expect(timecodeOnly).toContain("无需先调用 canvas_read 读取画布 HTML 壳子");
    expect(timecodeOnly).toContain('["ann_tc_1"]');

    const mixed = formatAnnotationsPrompt({
      cardId: "crd_mix",
      title: "混合卡片",
      version: 3,
      annotations: [
        {
          id: "ann_dec_1",
          number: 1,
          version: 3,
          status: "open",
          comment: "选择方案 A",
          decisionChoice: { optionId: "opt_a", optionLabel: "方案 A" },
          target: {
            kind: "semantic",
            label: "方案 A",
            rect: { x: 0, y: 0, width: 200, height: 80 },
          },
          createdAt: "2026-12-21T08:00:00.000Z",
          updatedAt: "2026-12-21T08:00:00.000Z",
        },
        SAMPLE_ANNOTATIONS[0]!,
      ],
    });
    expect(mixed).toContain("请根据以下画布批注局部更新可视化卡片「混合卡片」：");
    expect(mixed).toContain("若当前上下文已有 v3 源码，请直接乐观调用 canvas_patch");
    expect(mixed).toContain("再调用 canvas_read 补读");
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
    const frameId = "current-v2";
    expect(parseSandboxMessage({ type: "canvas:ready", frameId }, frameId)).toEqual({
      ok: true,
      message: { type: "canvas:ready" },
    });
    expect(
      parseSandboxMessage({
        frameId,
        type: "canvas:select",
        target: SAMPLE_ANNOTATIONS[0]!.target,
      }, frameId).ok,
    ).toBe(true);
    expect(parseSandboxMessage({ frameId, type: "canvas:select", target: { kind: "unknown" } }, frameId).ok).toBe(false);
    expect(parseSandboxMessage("not-an-object", frameId).ok).toBe(false);
  });
});
