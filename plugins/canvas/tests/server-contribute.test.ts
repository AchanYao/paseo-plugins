import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import {
  canvasAddAnnotationRpc,
  canvasDeleteAnnotationRpc,
  canvasGetCardRpc,
  canvasListCardsRpc,
  canvasSearchAttachmentsRpc,
  canvasStorageInfoRpc,
  canvasUpdateAnnotationRpc,
  canvasWatchCardSub,
} from "../shared/contract.js";

describe("index.server.ts plugin registration, RPCs, subscriptions, and settings hook", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-canvas-server-"));
  });

  afterEach(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("handles full RPC + subscription lifecycle and enforces enableAgentTools toggle", async () => {
    let settingsValues = { enableAgentTools: true, allowFolioStageAgents: true, storageDir: tmpDir };
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    let openHook: ((input: { request: Record<string, unknown> }) => Promise<Record<string, unknown> | undefined>) | null = null;

    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({ status: "ready", values: settingsValues, revision: "1" }),
      }),
      handle: (contract: { name: string }, handler: (...args: unknown[]) => unknown) => {
        handlers.set(contract.name, handler);
        return () => {
          handlers.delete(contract.name);
        };
      },
      addHook: (name: string, handler: (...args: unknown[]) => unknown) => {
        if (name === "agent.open.before") {
          openHook = handler as typeof openHook;
        }
        return () => {
          openHook = null;
        };
      },
    } as unknown as PluginServerContext;

    const cleanup = contribute(fakeServer);
    expect(openHook).not.toBeNull();

    // 1. Storage info RPC reflects custom storage dir
    const storageHandler = handlers.get(canvasStorageInfoRpc.name)!;
    const storageInfo = (await storageHandler({ workspaceId: "wks_demo" })) as {
      baseDir: string;
      resolvedWorkspaceDir: string;
      isCustom: boolean;
    };
    expect(storageInfo.baseDir).toBe(path.resolve(tmpDir));
    expect(storageInfo.isCustom).toBe(true);
    expect(storageInfo.resolvedWorkspaceDir).toContain("wks_demo");

    // 2. Open hook attaches tools + system prompt when enabled, skips when disabled
    const opened = await openHook!({
      request: {
        purpose: "interactive",
        background: false,
        labels: {},
        tools: [],
        appendSystemPrompt: [],
      },
    });
    expect(opened).toBeDefined();
    const attachedTools = opened!.tools as Array<{ name: string; execute: (i: unknown, c: unknown) => Promise<unknown> }>;
    expect(attachedTools.map((t) => t.name)).toEqual([
      "canvas_create",
      "canvas_create_review",
      "canvas_read",
      "canvas_patch",
      "canvas_get_annotations",
    ]);
    expect((opened!.appendSystemPrompt as string[]).length).toBe(1);

    settingsValues = { ...settingsValues, enableAgentTools: false };
    const openedDisabled = await openHook!({
      request: {
        purpose: "interactive",
        background: false,
        labels: {},
        tools: [],
        appendSystemPrompt: [],
      },
    });
    expect(openedDisabled).toBeUndefined();

    // 3. Subscribe to live updates via canvas.card.watch
    const receivedEvents: Array<{ type: string; cardId: string; latestVersion: number }> = [];
    const watchHandler = handlers.get(canvasWatchCardSub.name)!;
    const unsub = watchHandler(
      { workspaceId: "wks_demo" },
      {
        push: async (ev: { type: string; cardId: string; latestVersion: number }) => {
          receivedEvents.push(ev);
        },
        signal: new AbortController().signal,
      },
    ) as () => void;
    expect(typeof unsub).toBe("function");

    // 4. Create card via tool -> triggers live event + RPC queries work
    const createTool = attachedTools.find((t) => t.name === "canvas_create")!;
    const createResult = (await createTool.execute(
      {
        title: "指标仪表盘",
        html: `<div data-canvas-id="kpi"><span>99.9%</span></div>`,
      },
      {
        agent: {
          id: "agent_demo",
          workspaceId: "wks_demo",
          parentAgentId: null,
          provider: "codex",
          cwd: "/tmp/non-touched-repo",
          title: "设计",
          background: false,
          metadata: {},
        },
        paseo: {
          agents: {
            ref: () => ({ timeline: { append: vi.fn(async () => undefined) } }),
          },
        },
        notifications: { notify: vi.fn() },
        signal: new AbortController().signal,
      },
    )) as { structuredContent: { cardId: string } };
    const cardId = createResult.structuredContent.cardId;

    const listRes = (await handlers.get(canvasListCardsRpc.name)!({ workspaceId: "wks_demo" })) as {
      cards: Array<{ cardId: string }>;
    };
    expect(listRes.cards.map((c) => c.cardId)).toEqual([cardId]);

    const getRes = (await handlers.get(canvasGetCardRpc.name)!({
      workspaceId: "wks_demo",
      cardId,
    })) as { found: boolean; card: { title: string } };
    expect(getRes.found).toBe(true);
    expect(getRes.card.title).toBe("指标仪表盘");

    // 5. Annotation RPCs (add -> update -> search -> delete) emit live updates
    const added = (await handlers.get(canvasAddAnnotationRpc.name)!({
      workspaceId: "wks_demo",
      cardId,
      version: 1,
      comment: "加粗数字",
      target: {
        kind: "semantic",
        label: "KPI 卡片",
        semanticId: "kpi",
        rect: { x: 0, y: 0, width: 100, height: 50 },
      },
    })) as { annotation: { id: string } };

    await handlers.get(canvasUpdateAnnotationRpc.name)!({
      workspaceId: "wks_demo",
      cardId,
      annotationId: added.annotation.id,
      comment: "加粗数字并改为绿色",
    });

    const searched = (await handlers.get(canvasSearchAttachmentsRpc.name)!({
      query: "仪表盘",
    })) as { items: Array<{ url: string }> };
    expect(searched.items).toHaveLength(1);
    expect(searched.items[0]?.url).toBe(`paseo://canvas/${cardId}?v=1`);

    await handlers.get(canvasDeleteAnnotationRpc.name)!({
      workspaceId: "wks_demo",
      cardId,
      annotationId: added.annotation.id,
    });

    expect(receivedEvents.map((e) => e.type)).toEqual([
      "card-updated",
      "annotations-updated",
      "annotations-updated",
      "annotations-updated",
    ]);

    unsub();
    cleanup();
  });
});
