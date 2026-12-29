import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CanvasStore, resolveCanvasBaseDir, sanitizeWorkspaceKey } from "../server/canvas/storage.js";

describe("CanvasStore", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "paseo-canvas-store-"));
  });

  afterEach(async () => {
    if (tmpDir) {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("isolates workspaces in daemon-private directory and sanitizes keys", () => {
    expect(sanitizeWorkspaceKey("wks_0cb3dba8820a0630")).toBe("wks_0cb3dba8820a0630");
    expect(sanitizeWorkspaceKey("../escape/../../etc")).not.toContain("..");
    expect(sanitizeWorkspaceKey("../escape/../../etc")).not.toContain("/");
    const resolved = resolveCanvasBaseDir({
      savedStorageDir: "",
      env: { PASEO_HOME: "/custom/paseo" },
      homedir: "/Users/demo",
    });
    expect(resolved.baseDir).toBe(path.join("/custom/paseo", "canvas-data"));
    expect(resolved.isCustom).toBe(false);
  });

  it("creates versioned cards, adds/edits/deletes annotations, patches to v2 and resolves annotations", async () => {
    const store = new CanvasStore(() => ({ baseDir: tmpDir, isCustom: true }));
    const created = await store.createCard({
      workspaceId: "wks_alpha",
      agentId: "agent_1",
      title: "SaaS 定价方案卡片",
      html: `<div data-canvas-id="pro-btn"><button>开始试用</button></div>`,
      summary: "初始三档定价卡片",
    });

    expect(created.latestVersion).toBe(1);
    expect(created.activeVersion).toBe(1);
    expect(created.cardId).toMatch(/^crd_/);

    // Ensure workspace B cannot see workspace A's card
    expect(await store.listCards("wks_beta")).toEqual([]);
    expect(await store.getCard("wks_beta", created.cardId)).toBeNull();

    const added1 = await store.addAnnotation({
      workspaceId: "wks_alpha",
      cardId: created.cardId,
      version: 1,
      comment: "改成渐变主色",
      target: {
        kind: "semantic",
        label: "Pro 主按钮",
        semanticId: "pro-btn",
        rect: { x: 10, y: 20, width: 120, height: 40 },
      },
    });
    expect(added1.annotation.number).toBe(1);
    expect(added1.annotation.status).toBe("open");

    const added2 = await store.addAnnotation({
      workspaceId: "wks_alpha",
      cardId: created.cardId,
      version: 1,
      comment: "临时备注",
      target: {
        kind: "box",
        label: "顶部标题",
        rect: { x: 0, y: 0, width: 200, height: 50 },
      },
    });
    expect(added2.annotation.number).toBe(2);

    const edited = await store.updateAnnotation({
      workspaceId: "wks_alpha",
      cardId: created.cardId,
      annotationId: added1.annotation.id,
      comment: "改成渐变主色，字号调大到 15px",
    });
    expect(edited.annotation.comment).toBe("改成渐变主色，字号调大到 15px");

    const afterDelete = await store.deleteAnnotation({
      workspaceId: "wks_alpha",
      cardId: created.cardId,
      annotationId: added2.annotation.id,
    });
    expect(afterDelete.annotations).toHaveLength(1);

    // Attachment search finds cards with open annotations and excludes cards with 0 open annotations
    const openSearchHits = await store.searchAttachmentItems("SaaS");
    expect(openSearchHits).toHaveLength(1);
    expect(openSearchHits[0]?.url).toBe(`paseo://canvas/${created.cardId}?v=1`);

    const patched = await store.patchCard({
      workspaceId: "wks_alpha",
      cardId: created.cardId,
      edits: [{ search: "<button>开始试用</button>", replace: "<button class='grad'>开始 14 天免费试用</button>" }],
      summary: "更新 Pro 主按钮样式",
      resolvedAnnotationIds: [added1.annotation.id],
    });
    expect(patched.latestVersion).toBe(2);
    expect(patched.activeVersion).toBe(2);
    expect(patched.html).toContain("开始 14 天免费试用");
    expect(patched.annotations[0]?.status).toBe("resolved");
    expect(patched.annotations[0]?.resolvedInVersion).toBe(2);

    // Historical v1 remains readable for comparison
    const v1 = await store.getCard("wks_alpha", created.cardId, 1);
    expect(v1?.activeVersion).toBe(1);
    expect(v1?.html).toContain("开始试用");
    expect(v1?.versions).toHaveLength(2);

    // All annotations are resolved now -> attachment search omits this card
    expect(await store.searchAttachmentItems("SaaS")).toHaveLength(0);
  });

  it("rejects non-existent version in addAnnotation without mutating metadata and skips corrupt meta.json", async () => {
    const store = new CanvasStore(() => ({ baseDir: tmpDir, isCustom: true }));
    const created = await store.createCard({
      workspaceId: "wks_safe",
      agentId: "agent_safe",
      title: "安全测试卡片",
      html: "<div>safe</div>",
    });

    await expect(
      store.addAnnotation({
        workspaceId: "wks_safe",
        cardId: created.cardId,
        version: 99,
        comment: "无效版本",
        target: { kind: "dom", label: "div", rect: { x: 0, y: 0, width: 10, height: 10 } },
      }),
    ).rejects.toThrow(/不存在版本 v99/);

    // Verify metadata was not mutated and next annotation still gets #1
    const afterInvalid = await store.getCard("wks_safe", created.cardId);
    expect(afterInvalid?.annotations).toHaveLength(0);
    const valid = await store.addAnnotation({
      workspaceId: "wks_safe",
      cardId: created.cardId,
      version: 1,
      comment: "有效批注",
      target: { kind: "dom", label: "div", rect: { x: 0, y: 0, width: 10, height: 10 } },
    });
    expect(valid.annotation.number).toBe(1);

    // Corrupt another card's meta.json -> listCards skips it cleanly instead of failing
    const corruptDir = path.join(tmpDir, "wks_safe", "cards", "crd_corrupt01");
    await fs.mkdir(corruptDir, { recursive: true });
    await fs.writeFile(path.join(corruptDir, "meta.json"), "{not-valid-json", "utf8");
    const listed = await store.listCards("wks_safe");
    expect(listed.map((c) => c.cardId)).toEqual([created.cardId]);
  });

  it("handles large HTML (>100 KiB) cleanly in storage while keeping card metadata compact", async () => {
    const store = new CanvasStore(() => ({ baseDir: tmpDir, isCustom: true }));
    const bigHtml = `<section data-canvas-id="big">${"<p>row</p>".repeat(15000)}</section>`;
    expect(Buffer.byteLength(bigHtml, "utf8")).toBeGreaterThan(100 * 1024);

    const created = await store.createCard({
      workspaceId: "wks_big",
      agentId: "agent_big",
      title: "大型可视化画布",
      html: bigHtml,
    });
    const readBack = await store.getCard("wks_big", created.cardId);
    expect(readBack?.html).toBe(bigHtml);
    expect(readBack?.versions[0]?.byteLength).toBe(Buffer.byteLength(bigHtml, "utf8"));
  });
});
