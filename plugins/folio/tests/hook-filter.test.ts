import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyAgentArchiveAfterHook,
  classifyAgentCloseAfterHook,
  classifyAgentCreateAfterHook,
  classifyAgentTurnAfterHook,
  classifyWorkspaceArchiveAfterHook,
} from "../server/hook-filter.js";
import type { FetchLike } from "../server/probe.js";
import { createFolioSyncHub } from "../server/sync-hub.js";
import { createWakeService } from "../server/wake-service.js";
import { createWakeStore } from "../server/wake-store.js";
import { createWorkspaceStatesHub, type WorkspaceStatesPaseoLike } from "../server/workspace-states.js";
import type { FolioWorkspaceStatesEvent } from "../shared/workspace-states.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "folio-hook-sync-"));
  tempDirs.push(dir);
  return dir;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function health(): Response {
  return json(200, { ok: true, demo: false, sdk: "0.22.1" });
}

function absentFile(): () => Promise<string> {
  return () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
}

afterEach(async () => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("lifecycle hook filtering", () => {
  const isKnown = (wsId: string) => wsId === "wks_folio";

  it("ignores ordinary non-Folio agent.turn.after turns completely", () => {
    expect(
      classifyAgentTurnAfterHook({
        agent: { id: "a_plain", workspaceId: "wks_plain", background: false },
        isKnownFolioWorkspace: isKnown,
        isSseHealthy: false,
      }),
    ).toBe("ignore");

    expect(
      classifyAgentTurnAfterHook({
        agent: { id: "a_bg", workspaceId: "wks_folio", background: true },
        isKnownFolioWorkspace: isKnown,
        isSseHealthy: false,
      }),
    ).toBe("ignore");

    expect(
      classifyAgentTurnAfterHook({
        agent: { id: "a_no_ws", workspaceId: null, background: false },
        isKnownFolioWorkspace: isKnown,
        isSseHealthy: false,
      }),
    ).toBe("ignore");

    // Known Folio workspace with healthy SSE relies on SSE stream (no duplicate turn refresh).
    expect(
      classifyAgentTurnAfterHook({
        agent: { id: "a_folio", workspaceId: "wks_folio", background: false },
        isKnownFolioWorkspace: isKnown,
        isSseHealthy: true,
      }),
    ).toBe("ignore");

    // Known Folio workspace when SSE is unhealthy triggers lightweight fallback refresh.
    expect(
      classifyAgentTurnAfterHook({
        agent: { id: "a_folio", workspaceId: "wks_folio", background: false },
        isKnownFolioWorkspace: isKnown,
        isSseHealthy: false,
      }),
    ).toBe("refresh_if_fallback");
  });

  it("filters create/archive/close hooks against background and non-Folio workspaces", () => {
    expect(classifyAgentCreateAfterHook({ agent: { id: "b", workspaceId: "wks_1", background: true } })).toBe("ignore");
    expect(classifyAgentCreateAfterHook({ agent: { id: "a", workspaceId: "wks_1", background: false } })).toBe("check_associations");

    expect(
      classifyAgentArchiveAfterHook({
        agent: { id: "a", workspaceId: "wks_plain", background: false },
        isKnownFolioWorkspace: isKnown,
      }),
    ).toBe("ignore");
    expect(
      classifyAgentArchiveAfterHook({
        agent: { id: "a", workspaceId: "wks_folio", background: false },
        isKnownFolioWorkspace: isKnown,
      }),
    ).toBe("check_associations");

    expect(
      classifyAgentCloseAfterHook({
        agent: { id: "a", workspaceId: "wks_plain", background: false },
        isKnownFolioWorkspace: isKnown,
      }),
    ).toBe("ignore");
    expect(
      classifyAgentCloseAfterHook({
        agent: { id: "a", workspaceId: "wks_folio", background: false },
        isKnownFolioWorkspace: isKnown,
      }),
    ).toBe("check_associations");

    expect(classifyWorkspaceArchiveAfterHook({ workspaceId: "wks_plain", isKnownFolioWorkspace: isKnown })).toBe("ignore");
    expect(classifyWorkspaceArchiveAfterHook({ workspaceId: "wks_folio", isKnownFolioWorkspace: isKnown })).toBe("check_associations");
  });
});

describe("shared syncHub integration across workspaceStatesHub and wakeService", () => {
  it("shares a single active snapshot across board, workspaceStatesHub, and wakeService with zero duplicate list fetches", async () => {
    const dir = await makeTempDir();
    const store = createWakeStore({ dataDir: dir });
    const calls: string[] = [];

    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      if (url.endsWith("/health")) return health();
      if (url.includes("/api/agent/v1/tasks?summary=true&activeOnly=true")) {
        return json(200, {
          tasks: [
            {
              id: "tsk_live",
              title: "共享活跃任务",
              projectName: "paseo-plugin",
              status: "in_progress",
              workflowState: "running",
              currentStageId: "stg_1",
              currentStageName: "实现与自测",
              currentStageKind: "agent",
              nextAction: "",
              updatedAt: "2026-12-26T00:00:00.000Z",
            },
          ],
        });
      }
      if (url.endsWith("/api/agent/v1/inbox")) return json(200, { items: [] });
      if (url.endsWith("/api/agent/v1/tasks/tsk_closed_ws")) {
        return json(200, {
          task: {
            id: "tsk_closed_ws",
            title: "已结束任务",
            projectName: "paseo-plugin",
            status: "done",
            workflowState: "completed",
            currentStageId: "",
          },
          stages: [],
          archivedStages: [],
          runs: [],
        });
      }
      return json(404, {});
    };

    const readSettings = async () => ({
      status: "ready" as const,
      values: { url: "http://127.0.0.1:47321", healthUrl: "", token: "tok_shared" },
    });

    const syncHub = createFolioSyncHub({
      readSettings,
      env: {},
      fetchImpl,
      readFile: absentFile(),
      disableSse: true,
    });

    const paseo: WorkspaceStatesPaseoLike = {
      agents: {
        list: async () => ({
          entries: [
            { agent: { id: "a1", workspaceId: "wks_live", labels: { "folio.task_id": "tsk_live" } } },
            { agent: { id: "a2", workspaceId: "wks_closed", labels: { "folio.task_id": "tsk_closed_ws" } } },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
    };

    const wsHub = createWorkspaceStatesHub({
      readSettings,
      syncHub,
      env: {},
      fetchImpl,
      readFile: absentFile(),
    });

    const wakeService = createWakeService({
      store,
      syncHub,
      fetchImpl,
      resolveAccess: async () => {
        const access = await syncHub.getAccessForCurrentSite();
        if (!access.ok) return { ok: false, message: access.problem.message };
        return { ok: true, healthUrl: access.healthUrl, siteUrl: access.site.url, token: access.token };
      },
    });

    const wsEvents: FolioWorkspaceStatesEvent[] = [];
    const unsubBoard = syncHub.subscribeBoardState("sidebar", () => {});
    const unsubWs = wsHub.subscribe(paseo, (e) => wsEvents.push(e));
    await wsHub.flush();
    await wakeService.pollOnce();

    // Only ONE active list + ONE inbox + ONE /health request across sidebar + workspaceStatesHub + wake!
    expect(calls.filter((u) => u.endsWith("/health"))).toHaveLength(1);
    expect(calls.filter((u) => u.includes("activeOnly=true"))).toHaveLength(1);
    expect(calls.filter((u) => u.endsWith("/api/agent/v1/inbox"))).toHaveLength(1);
    // Missing closed task verified once via single-task detail endpoint.
    expect(calls.filter((u) => u.endsWith("/api/agent/v1/tasks/tsk_closed_ws"))).toHaveLength(1);

    const byWs = new Map(wsEvents.at(-1)!.items.map((item) => [item.workspaceId, item]));
    expect(byWs.get("wks_live")).toMatchObject({ showBadge: true, stageName: "实现与自测" });
    expect(byWs.get("wks_closed")).toMatchObject({ showBadge: false, status: "done" });
    expect(wsHub.hasKnownWorkspace("wks_live")).toBe(true);
    expect(wsHub.hasKnownWorkspace("wks_plain")).toBe(false);

    // Unchanged association check triggers ZERO HTTP calls!
    const callsBeforeCheck = calls.length;
    wsHub.triggerAssociationCheck();
    await wsHub.flush();
    expect(calls.length).toBe(callsBeforeCheck);

    unsubWs();
    unsubBoard();
    expect(syncHub.hasActiveConsumers()).toBe(false);

    wsHub.stop();
    wakeService.stop();
    syncHub.stop();
  });

  it("B2: skips missing-task detail lookup if siteKey changed between snapshot and getAccessForCurrentSite", async () => {
    const detailCalls: string[] = [];
    let currentUrl = "https://site-a.example";
    let switched = false;

    const readSettings = async () => ({
      status: "ready" as const,
      values: { url: currentUrl, healthUrl: "", token: currentUrl.includes("site-a") ? "tok_a" : "tok_b" },
    });

    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/health")) return health();
      if (url.includes("/api/agent/v1/tasks?summary=true&activeOnly=true")) {
        return json(200, { tasks: [] });
      }
      if (url.endsWith("/api/agent/v1/inbox")) return json(200, { items: [] });
      if (url.includes("/api/agent/v1/tasks/tsk_from_a")) {
        detailCalls.push(url);
        return json(200, { task: { id: "tsk_from_a", title: "A" }, stages: [], archivedStages: [], runs: [] });
      }
      return json(404, {});
    };

    const realSyncHub = createFolioSyncHub({
      readSettings,
      env: {},
      fetchImpl,
      readFile: absentFile(),
      disableSse: true,
    });

    // Simulate a site switch occurring right after snapshot (site A) and before detail access check (site B).
    const racingSyncHub = {
      ...realSyncHub,
      async getAccessForCurrentSite() {
        if (!switched) {
          switched = true;
          currentUrl = "https://site-b.example";
        }
        return realSyncHub.getAccessForCurrentSite({ force: true });
      },
    };

    const paseo: WorkspaceStatesPaseoLike = {
      agents: {
        list: async () => ({
          entries: [{ agent: { id: "a1", workspaceId: "wks_a", labels: { "folio.task_id": "tsk_from_a" } } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
    };

    const wsHub = createWorkspaceStatesHub({
      readSettings,
      syncHub: racingSyncHub,
      env: {},
      fetchImpl,
      readFile: absentFile(),
    });

    const unsub = wsHub.subscribe(paseo, () => {});
    await wsHub.flush();

    // Must NEVER send site A's taskId to site B!
    expect(detailCalls).toHaveLength(0);

    unsub();
    wsHub.stop();
    realSyncHub.stop();
  });

  it("B3: detaches wakeService from syncHub when the last watching record expires", async () => {
    let fakeNowMs = Date.parse("2026-12-26T00:00:00.000Z");
    const fakeNow = () => new Date(fakeNowMs);
    const dir = await makeTempDir();
    const store = createWakeStore({ dataDir: dir });

    let fetchCalls = 0;
    const fetchImpl: FetchLike = async (url) => {
      fetchCalls += 1;
      if (url.endsWith("/health")) return health();
      if (url.includes("/api/agent/v1/tasks?summary=true&activeOnly=true")) return json(200, { tasks: [] });
      if (url.endsWith("/api/agent/v1/inbox")) return json(200, { items: [] });
      return json(404, {});
    };

    const syncHub = createFolioSyncHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "http://127.0.0.1:47321", healthUrl: "", token: "tok_wake" },
      }),
      env: {},
      now: fakeNow,
      fetchImpl,
      readFile: absentFile(),
      disableSse: true,
    });

    // Seed a watch that expires in 1 second.
    await store.update((map) => {
      map.tsk_expiring = {
        taskId: "tsk_expiring",
        title: "即将过期",
        projectName: "p",
        sourceAgentId: "agt_1",
        hostId: "",
        workspaceId: "",
        siteOrigin: "http://127.0.0.1:47321",
        siteUrl: "http://127.0.0.1:47321",
        status: "watching",
        createdAt: "2026-12-12T00:00:00.000Z",
        updatedAt: "2026-12-12T00:00:00.000Z",
        expiresAt: "2026-12-26T00:00:01.000Z",
        deliveryAttempts: 0,
        nextAttemptAt: null,
        lastError: "",
        terminalKind: null,
        finalStatus: "",
        finalWorkflowState: "",
        endedStageName: "",
        summary: "",
        message: "",
        deliveredAt: null,
        deliveredVia: null,
        activeAttentionKey: null,
        lastNotifiedAttentionKey: null,
        attentionEpisode: 0,
        pendingAttention: null,
      };
      return { changed: true, result: undefined };
    });

    const wakeService = createWakeService({
      store,
      syncHub,
      now: fakeNow,
      fetchImpl,
      resolveAccess: async () => ({
        ok: true,
        healthUrl: "http://127.0.0.1:47321",
        siteUrl: "http://127.0.0.1:47321",
        token: "tok_wake",
      }),
    });

    await wakeService.start();
    expect(wakeService.hasActiveTimer()).toBe(true);
    expect(syncHub.hasActiveConsumers()).toBe(true);

    // Wait for initial async snapshot-driven poll to finish before advancing injected clock.
    await new Promise((resolve) => setTimeout(resolve, 20));
    fakeNowMs += 2_000;
    await wakeService.pollOnce();
    expect(wakeService.hasActiveTimer()).toBe(false);
    expect(syncHub.hasActiveConsumers()).toBe(false);

    const callsAfterExpiry = fetchCalls;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchCalls).toBe(callsAfterExpiry);

    wakeService.stop();
    syncHub.stop();
  });

  it("Important: triggerAssociationCheck with unchanged associations skips HTTP even in degraded state", async () => {
    let fetchCalls = 0;
    const fetchImpl: FetchLike = async () => {
      fetchCalls += 1;
      throw new TypeError("offline");
    };
    const readSettings = async () => ({
      status: "ready" as const,
      values: { url: "http://127.0.0.1:47321", healthUrl: "", token: "tok" },
    });
    const syncHub = createFolioSyncHub({
      readSettings,
      env: {},
      fetchImpl,
      readFile: absentFile(),
      disableSse: true,
    });
    const paseo: WorkspaceStatesPaseoLike = {
      agents: {
        list: async () => ({
          entries: [{ agent: { id: "a1", workspaceId: "wks_live", labels: { "folio.task_id": "tsk_live" } } }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
    };
    const wsHub = createWorkspaceStatesHub({
      readSettings,
      syncHub,
      env: {},
      fetchImpl,
      readFile: absentFile(),
    });
    const events: FolioWorkspaceStatesEvent[] = [];
    const unsub = wsHub.subscribe(paseo, (e) => events.push(e));
    await wsHub.flush();
    expect(events.at(-1)?.folioState).toBe("degraded");
    const callsAfterInitial = fetchCalls;

    wsHub.triggerAssociationCheck();
    await wsHub.flush();
    expect(fetchCalls).toBe(callsAfterInitial);

    unsub();
    wsHub.stop();
    syncHub.stop();
  });
});
