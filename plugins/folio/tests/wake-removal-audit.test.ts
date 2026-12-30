import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../server/contribute.js";
import { DEFAULT_FOLIO_CANVAS_SETTINGS } from "../shared/canvas-settings.js";
import { folioStatusRpc } from "../shared/contract.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "folio-audit-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("AC 5 & AC 7: plugin wake removal, zero background polling, and site switching without unsubscribing", () => {
  it("registers zero wake_attach RPC, zero wake polling/sends even when legacy wake-watches.json exists, and switches sites cleanly while old site is offline", async () => {
    const paseoHome = await makeTempDir();
    const folioDataDir = path.join(paseoHome, "folio-data");
    await fs.mkdir(folioDataDir, { recursive: true, mode: 0o700 });
    const legacyPath = path.join(folioDataDir, "wake-watches.json");
    const legacyOriginal = JSON.stringify({
      version: 1,
      watches: {
        tsk_legacy_active: {
          taskId: "tsk_legacy_active",
          title: "旧关注",
          projectName: "P",
          sourceAgentId: "agt_1",
          hostId: "srv_1",
          workspaceId: "wks_1",
          siteOrigin: "https://site-a.offline.example",
          siteUrl: "https://site-a.offline.example",
          status: "watching",
          createdAt: "2026-12-28T00:00:00.000Z",
          updatedAt: "2026-12-28T00:00:00.000Z",
          expiresAt: "2027-01-10T00:00:00.000Z",
        },
      },
    });
    await fs.writeFile(legacyPath, legacyOriginal, "utf8");

    const prevEnv: Record<string, string | undefined> = {};
    const envKeys = [
      "PASEO_HOME",
      "FOLIO_PLUGIN_URL",
      "FOLIO_PLUGIN_HEALTH_URL",
      "FOLIO_BASE_URL",
      "FOLIO_PLUGIN_TOKEN",
      "FOLIO_TOKEN",
    ];
    for (const key of envKeys) {
      prevEnv[key] = process.env[key];
      delete process.env[key];
    }
    const prevFetch = globalThis.fetch;
    process.env.PASEO_HOME = paseoHome;

    const fetchCalls: Array<{ url: string; method: string; auth: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      fetchCalls.push({ url, method: init?.method ?? "GET", auth: headers.get("authorization") });
      if (url.startsWith("https://site-a.offline.example")) {
        throw new TypeError("site A is offline");
      }
      if (url === "https://site-b.online.example/health") {
        return new Response(
          JSON.stringify({
            ok: true,
            demo: false,
            sdk: "0.22.1",
            siteId: "site_b",
            capabilities: { sessionWatches: 1, sessionWatchHandoff: 1 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
    const hooks = new Map<string, Array<(payload: unknown, context?: unknown) => unknown>>();
    const settingsListeners: Array<(state: unknown) => void> = [];
    let currentSettings = {
      status: "ready" as const,
      revision: "rev_1",
      values: {
        url: "https://site-a.offline.example",
        healthUrl: "",
        token: "desk_site_a_secret",
        enableAgentTools: true,
        templateShortcuts: [],
        canvas: { ...DEFAULT_FOLIO_CANVAS_SETTINGS },
      },
    };

    const server = {
      registerSettings: (def: { schema: { parse: (v: unknown) => unknown } }) => ({
        read: async () => ({
          status: "ready" as const,
          revision: currentSettings.revision,
          values: def.schema.parse(currentSettings.values),
        }),
        subscribe: (listener: (state: unknown) => void) => {
          settingsListeners.push(listener);
          return () => {};
        },
      }),
      handle: (contract: { name: string }, handler: (input: unknown, context: unknown) => unknown) => {
        handlers.set(contract.name, handler);
      },
      addHook: (name: string, fn: (payload: unknown, context?: unknown) => unknown) => {
        const list = hooks.get(name) ?? [];
        list.push(fn);
        hooks.set(name, list);
        return () => {};
      },
    } as unknown as PluginServerContext;

    const dispose = contribute(server);
    try {
      // 1. Legacy wake handshake RPC is gone; core Folio + Canvas RPCs remain intact.
      expect(handlers.has("folio.wake_attach")).toBe(false);
      expect(handlers.has("folio.status")).toBe(true);
      expect(handlers.has("folio.board")).toBe(true);
      expect(handlers.has("folio.create_task")).toBe(true);
      expect(handlers.has("folio.review_brief_decide")).toBe(true);
      expect(handlers.has("folio.canvas_handoff_submit")).toBe(true);
      expect(hooks.has("agent.open.before")).toBe(true);

      // 2. Idle startup with legacy wake-watches.json present makes ZERO HTTP calls and never modifies disk.
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(fetchCalls).toHaveLength(0);
      expect(await fs.readFile(legacyPath, "utf8")).toBe(legacyOriginal);

      // 3. AC 5: Switch from offline site A to online site B without any cancel call to site A or credential forwarding.
      currentSettings = {
        status: "ready",
        revision: "rev_2",
        values: {
          ...currentSettings.values,
          url: "https://site-b.online.example",
          token: "desk_site_b_secret",
        },
      };
      for (const listener of settingsListeners) listener(currentSettings);
      await new Promise((resolve) => setTimeout(resolve, 30));

      const statusHandler = handlers.get(folioStatusRpc.name)!;
      const status = (await statusHandler({}, { paseo: {} })) as { state: string; siteId?: string };
      expect(status.state).toBe("online");
      expect(status.siteId).toBe("site_b");

      // Zero requests to offline site A (no cancel, no invalidate, no polling), zero site A token sent to site B!
      expect(fetchCalls.filter((c) => c.url.includes("site-a.offline.example"))).toHaveLength(0);
      expect(fetchCalls.filter((c) => c.auth?.includes("desk_site_a_secret"))).toHaveLength(0);

      // Zero wake-handoff-state.json or local ledger created on disk!
      const files = await fs.readdir(folioDataDir);
      expect(files).toEqual(["wake-watches.json"]);
    } finally {
      await dispose();
      globalThis.fetch = prevFetch;
      for (const [key, val] of Object.entries(prevEnv)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    }
  });
});
