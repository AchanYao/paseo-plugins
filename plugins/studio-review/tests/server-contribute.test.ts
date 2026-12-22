import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import {
  studioInspectDeliverableRpc,
  studioListDeliverablesRpc,
  studioRootsInfoRpc,
  studioSearchAttachmentsRpc,
} from "../shared/contract.js";

describe("index.server.ts lifecycle, RPCs, settings.subscribe cache invalidation, and cleanup", () => {
  let tmpBase = "";
  let dropRoot = "";
  let kitsRoot = "";

  beforeEach(async () => {
    tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), "studio-review-server-"));
    dropRoot = path.join(tmpBase, "drop");
    kitsRoot = path.join(tmpBase, "kits");
    await fsp.mkdir(path.join(dropRoot, "clip-one"), { recursive: true });
    await fsp.mkdir(kitsRoot, { recursive: true });
    await fsp.writeFile(path.join(dropRoot, "clip-one", "final.mp4"), "video");
    await fsp.writeFile(path.join(dropRoot, "clip-one", "PUBLISH.md"), "# Clip One");
  });

  afterEach(async () => {
    if (tmpBase) await fsp.rm(tmpBase, { recursive: true, force: true });
  });

  it("wires RPCs, invalidates cache on settings.subscribe, and disposes subscriptions on cleanup", async () => {
    let settingsValues = {
      dropRoot,
      kitsRoot,
      dropBaseUrl: "http://localhost",
      maxBundles: 40,
      enableAgentTools: true,
    };

    const listeners = new Set<() => void>();
    const unsubscribeSpy = vi.fn();
    const offHookSpy = vi.fn();
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    let openHook: ((input: { request: Record<string, unknown> }) => Promise<Record<string, unknown> | undefined>) | null =
      null;

    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({ status: "ready", values: settingsValues, revision: "1" }),
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => {
            unsubscribeSpy();
            listeners.delete(listener);
          };
        },
      }),
      handle: (contract: { name: string }, handler: (...args: unknown[]) => unknown) => {
        handlers.set(contract.name, handler);
        return () => handlers.delete(contract.name);
      },
      addHook: (name: string, handler: (...args: unknown[]) => unknown) => {
        if (name === "agent.open.before") {
          openHook = handler as typeof openHook;
        }
        return () => {
          offHookSpy();
          openHook = null;
        };
      },
    } as unknown as PluginServerContext;

    const cleanup = contribute(fakeServer);
    expect(listeners.size).toBe(1);
    expect(openHook).not.toBeNull();

    // List + roots info + inspect + attachments search (validated against RPC Zod output schemas)
    const rootsRes = studioRootsInfoRpc.output.parse(await handlers.get(studioRootsInfoRpc.name)!({}));
    expect(rootsRes.roots.every((r) => r.exists)).toBe(true);

    const list1 = studioListDeliverablesRpc.output.parse(await handlers.get(studioListDeliverablesRpc.name)!({}));
    expect(list1.deliverables.map((d) => d.bundleId)).toEqual(["drop:clip-one"]);

    // Add second bundle while cache is warm; trigger settings.subscribe to invalidate cache
    await fsp.mkdir(path.join(dropRoot, "clip-two"), { recursive: true });
    await fsp.writeFile(path.join(dropRoot, "clip-two", "final.mp4"), "video-2");

    for (const listener of listeners) listener();

    const list2 = studioListDeliverablesRpc.output.parse(await handlers.get(studioListDeliverablesRpc.name)!({}));
    expect(list2.deliverables).toHaveLength(2);

    const inspected = studioInspectDeliverableRpc.output.parse(
      await handlers.get(studioInspectDeliverableRpc.name)!({
        bundleId: "drop:clip-one",
        verifySha256: true,
      }),
    );
    expect(inspected.found).toBe(true);
    expect(inspected.detail?.title).toBe("Clip One");
    expect(inspected.detail?.sha256CheckedCount).toBeGreaterThan(0);

    const searched = studioSearchAttachmentsRpc.output.parse(
      await handlers.get(studioSearchAttachmentsRpc.name)!({ query: "Clip One" }),
    );
    expect(searched.items.map((i) => i.id)).toEqual(["studio-drop:clip-one"]);

    // Agent open hook attaches both studio tools when enabled, skips when disabled
    const opened = await openHook!({
      request: { purpose: "interactive", background: false, labels: {}, tools: [], appendSystemPrompt: [] },
    });
    expect((opened!.tools as Array<{ name: string }>).map((t) => t.name)).toEqual([
      "studio_list_deliverables",
      "studio_build_review_card",
    ]);

    settingsValues = { ...settingsValues, enableAgentTools: false };
    const openedOff = await openHook!({
      request: { purpose: "interactive", background: false, labels: {}, tools: [], appendSystemPrompt: [] },
    });
    expect(openedOff).toBeUndefined();

    // Cleanup disposes settings subscription and hook
    cleanup();
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1);
    expect(offHookSpy).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
  });
});
