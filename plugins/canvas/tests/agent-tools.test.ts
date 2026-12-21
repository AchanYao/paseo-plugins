import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CANVAS_SYSTEM_PROMPT,
  buildCanvasTools,
  shouldAttachCanvasTools,
  toolsAndPromptForSession,
} from "../server/agent-tools.js";
import { CanvasEventBus } from "../server/events.js";
import { CanvasStore } from "../server/storage.js";
import { CANVAS_CARD_TIMELINE_KIND, CANVAS_CARD_TIMELINE_VERSION } from "../shared/contract.js";

describe("Canvas agent tool session isolation", () => {
  it("injects only into ordinary interactive sessions without Folio stage labels", () => {
    expect(shouldAttachCanvasTools({ purpose: "interactive", background: false, labels: {} })).toBe(true);
    expect(shouldAttachCanvasTools({ purpose: "interactive", background: false, labels: { "team.env": "dev" } })).toBe(true);
    expect(shouldAttachCanvasTools({ purpose: "interactive", background: true, labels: {} })).toBe(false);
    expect(shouldAttachCanvasTools({ purpose: "interactive", background: false, labels: {}, capabilities: { tools: false } })).toBe(false);
    expect(shouldAttachCanvasTools({ purpose: "history", background: false, labels: {} })).toBe(false);
    for (const label of ["folio.task_id", "folio.run_id", "folio.stage_id", "folio.spawn_nonce"]) {
      expect(shouldAttachCanvasTools({ purpose: "interactive", background: false, labels: { [label]: "123" } }), label).toBe(false);
    }
  });

  it("respects enableAgentTools setting toggle", async () => {
    const tools = buildCanvasTools({
      store: {} as CanvasStore,
      events: new CanvasEventBus(),
    });
    const enabled = await toolsAndPromptForSession({
      request: { purpose: "interactive", background: false, labels: {} },
      readEnabled: async () => true,
      tools,
    });
    expect(enabled?.tools.map((t) => t.name)).toEqual([
      "canvas_create",
      "canvas_read",
      "canvas_patch",
      "canvas_get_annotations",
    ]);
    expect(enabled?.systemPrompt).toBe(CANVAS_SYSTEM_PROMPT);

    const disabled = await toolsAndPromptForSession({
      request: { purpose: "interactive", background: false, labels: {} },
      readEnabled: async () => false,
      tools,
    });
    expect(disabled).toBeNull();
  });
});

describe("Canvas agent tools end-to-end loop", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-canvas-tools-"));
  });

  afterEach(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("creates lightweight timeline card (<64KiB), reads annotations, patches to v2, and resolves annotations", async () => {
    const store = new CanvasStore(() => ({ baseDir: tmpDir, isCustom: true }));
    const events = new CanvasEventBus();
    const emitted: string[] = [];
    events.subscribe("wks_1", undefined, (ev) => emitted.push(`${ev.type}:v${ev.latestVersion}`));

    const appendTimeline = vi.fn(async () => undefined);
    const ctx: AgentToolContext = {
      agent: {
        id: "agent_1",
        workspaceId: "wks_1",
        parentAgentId: null,
        provider: "codex",
        cwd: "/tmp/project",
        title: "UI 设计",
        background: false,
        metadata: {},
      },
      paseo: {
        agents: {
          ref: () => ({
            timeline: {
              append: appendTimeline,
            },
          }),
        },
      } as never,
      notifications: { notify: vi.fn() } as never,
      signal: new AbortController().signal,
    };

    const tools = buildCanvasTools({ store, events });
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    const hugeHtml = `<div data-canvas-id="card"><h2>Pricing</h2><p>${"a".repeat(90_000)}</p></div>`;
    const created = await byName.canvas_create!.execute(
      { title: "Pricing Card", html: hugeHtml, summary: "v1" },
      ctx,
    );
    expect(created.isError).toBeFalsy();
    const cardId = (created.structuredContent as { cardId: string }).cardId;
    expect(cardId).toMatch(/^crd_/);

    // Verify timeline payload stays tiny even when HTML is >90KiB
    expect(appendTimeline).toHaveBeenCalledTimes(1);
    const appendedItem = (appendTimeline.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]![0]!;
    expect(appendedItem.kind).toBe(CANVAS_CARD_TIMELINE_KIND);
    expect(appendedItem.version).toBe(CANVAS_CARD_TIMELINE_VERSION);
    expect(Buffer.byteLength(JSON.stringify(appendedItem.data), "utf8")).toBeLessThan(1024);

    // User adds an annotation
    const { annotation } = await store.addAnnotation({
      workspaceId: "wks_1",
      cardId,
      version: 1,
      comment: "标题改成 SaaS 定价",
      target: {
        kind: "semantic",
        label: "卡片标题",
        semanticId: "card",
        rect: { x: 0, y: 0, width: 200, height: 32 },
      },
    });

    // Agent inspects annotations & reads HTML
    const gotAnn = await byName.canvas_get_annotations!.execute({ cardId, status: "open" }, ctx);
    expect(gotAnn.isError).toBeFalsy();
    expect(gotAnn.text).toContain("标题改成 SaaS 定价");

    const readRes = await byName.canvas_read!.execute({ cardId }, ctx);
    expect(readRes.isError).toBeFalsy();
    expect((readRes.structuredContent as { html: string }).html).toContain("<h2>Pricing</h2>");

    // Agent patches locally and marks annotation resolved
    const patchRes = await byName.canvas_patch!.execute(
      {
        cardId,
        edits: [{ search: "<h2>Pricing</h2>", replace: "<h2>SaaS 定价</h2>" }],
        summary: "更新标题",
        resolvedAnnotationIds: [annotation.id],
      },
      ctx,
    );
    expect(patchRes.isError).toBeFalsy();
    expect((patchRes.structuredContent as { version: number; remainingOpenAnnotations: number }).version).toBe(2);
    expect((patchRes.structuredContent as { remainingOpenAnnotations: number }).remainingOpenAnnotations).toBe(0);

    const openAfter = await byName.canvas_get_annotations!.execute({ cardId, status: "open" }, ctx);
    expect((openAfter.structuredContent as { annotations: unknown[] }).annotations).toHaveLength(0);

    expect(emitted).toContain("card-updated:v1");
    expect(emitted).toContain("card-updated:v2");
  });
});
