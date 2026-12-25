import { afterEach, describe, expect, it, vi } from "vitest";
import type { FetchLike } from "../server/probe.js";
import {
  createWorkspaceStatesHub,
  parseTaskSummaryMap,
  resolveWorkspaceAssociations,
  type WorkspaceStatesPaseoLike,
} from "../server/workspace-states.js";
import type { FolioWorkspaceStatesEvent } from "../shared/workspace-states.js";

const TOKEN = "folio-test-admin-token-secret";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function health(): Response {
  return json(200, { ok: true, demo: false, sdk: "0.22.1" });
}

function makeAgent(overrides: Record<string, unknown> = {}) {
  return {
    id: "agt_1",
    workspaceId: "wks_1",
    labels: {} as Record<string, string>,
    archivedAt: null as string | null,
    lastActivityAt: "2026-12-23T04:00:00.000Z",
    ...overrides,
  };
}

function makePaseo(
  agents: Array<Record<string, unknown>>,
  workspaces?: Array<{ id: string; archivingAt?: string | null }>,
): WorkspaceStatesPaseoLike {
  return {
    agents: {
      list: async () => ({
        entries: agents.map((agent) => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
    ...(workspaces
      ? {
          workspaces: {
            list: async () => ({
              entries: workspaces,
              pageInfo: { hasMore: false, nextCursor: null },
            }),
          },
        }
      : {}),
  };
}

function absentFile(): () => Promise<string> {
  return () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("resolveWorkspaceAssociations", () => {
  it("ignores non-Folio workspaces and prefers active stage sessions over archived or non-stage ones", async () => {
    const paseo = makePaseo(
      [
        makeAgent({ id: "agt_plain", workspaceId: "wks_plain", labels: {} }),
        makeAgent({
          id: "agt_old_stage",
          workspaceId: "wks_1",
          labels: { "folio.task_id": "tsk_old", "folio.stage_id": "stg_1" },
          archivedAt: "2026-12-22T00:00:00.000Z",
          lastActivityAt: "2026-12-23T05:00:00.000Z",
        }),
        makeAgent({
          id: "agt_active_source",
          workspaceId: "wks_1",
          labels: { "folio.task_id": "tsk_related" },
          lastActivityAt: "2026-12-23T04:50:00.000Z",
        }),
        makeAgent({
          id: "agt_active_stage",
          workspaceId: "wks_1",
          labels: { "folio.task_id": "tsk_active", "folio.run_id": "run_2" },
          lastActivityAt: "2026-12-23T04:10:00.000Z",
        }),
        makeAgent({
          id: "agt_archived_only",
          workspaceId: "wks_waiting",
          labels: { "folio.task_id": "tsk_wait", "folio.stage_id": "stg_w" },
          archivedAt: "2026-12-23T04:00:00.000Z",
        }),
        makeAgent({
          id: "agt_archived_ws",
          workspaceId: "wks_deleted",
          labels: { "folio.task_id": "tsk_gone" },
        }),
      ],
      [
        { id: "wks_plain" },
        { id: "wks_1" },
        { id: "wks_waiting" },
        { id: "wks_archiving", archivingAt: "2026-12-23T04:00:00.000Z" },
      ],
    );

    const map = await resolveWorkspaceAssociations(paseo);
    expect(Array.from(map.keys()).sort()).toEqual(["wks_1", "wks_waiting"]);
    expect(map.get("wks_1")).toMatchObject({ taskId: "tsk_active", sourceArchived: false });
    expect(map.get("wks_waiting")).toMatchObject({ taskId: "tsk_wait", sourceArchived: true });
  });
});

describe("parseTaskSummaryMap", () => {
  it("supports optional currentStageName/currentStageKind and degrades cleanly for old Folio", () => {
    const parsed = parseTaskSummaryMap(
      {
        tasks: [
          {
            id: "tsk_new",
            title: "新版任务",
            status: "in_progress",
            workflowState: "running",
            currentStageId: "stg_1",
            currentStageName: "实现与自测",
            currentStageKind: "agent",
          },
          {
            id: "tsk_old",
            title: "旧版任务",
            status: "in_progress",
            workflowState: "waiting_timer",
            currentStageId: "stg_2",
          },
          {
            id: "tsk_inbox",
            title: "收件箱任务",
            status: "awaiting_review",
            workflowState: "waiting_human",
            currentStageId: "stg_3",
          },
        ],
      },
      {
        items: [
          {
            taskId: "tsk_inbox",
            reason: "awaiting_review",
            stageName: "人工验收",
            stageKind: "human_only",
          },
        ],
      },
    );

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.tasks.get("tsk_new")).toMatchObject({
      currentStageName: "实现与自测",
      currentStageKind: "agent",
      currentStageId: "stg_1",
      attention: null,
    });
    expect(parsed.tasks.get("tsk_old")).toMatchObject({
      currentStageName: "",
      currentStageKind: "",
      currentStageId: "stg_2",
      attention: null,
    });
    expect(parsed.tasks.get("tsk_inbox")).toMatchObject({
      currentStageName: "",
      attention: { reason: "awaiting_review", stageName: "人工验收", stageKind: "human_only" },
    });
  });
});

describe("createWorkspaceStatesHub", () => {
  it("makes zero Folio HTTP requests when no workspaces are associated with Folio", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => health());
    const hub = createWorkspaceStatesHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN },
      }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
      pollIntervalMs: 10_000,
    });

    const events: FolioWorkspaceStatesEvent[] = [];
    const unsubscribe = hub.subscribe(makePaseo([{ id: "agt_1", workspaceId: "wks_plain", labels: {} }]), (e) => {
      events.push(e);
    });
    await hub.flush();

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(events.at(-1)).toMatchObject({
      folioState: "idle",
      siteUrl: "http://127.0.0.1:47321",
      items: [],
    });

    unsubscribe();
    hub.stop();
  });

  it("resolves stage names with priority currentStageName -> inbox -> cached task detail and hides badges for terminal tasks", async () => {
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push(url);
      expect(init.redirect).toBe("manual");
      expect(init.credentials).toBe("omit");
      if (url.endsWith("/health")) return health();
      if (new URL(url).pathname === "/api/agent/v1/tasks") {
        return json(200, {
          tasks: [
            {
              id: "tsk_new",
              title: "新版",
              status: "in_progress",
              workflowState: "running",
              currentStageId: "stg_new",
              currentStageName: "独立审查",
              currentStageKind: "agent",
            },
            {
              id: "tsk_inbox",
              title: "待人工",
              status: "awaiting_review",
              workflowState: "waiting_human",
              currentStageId: "stg_in",
            },
            {
              id: "tsk_detail",
              title: "等待定时",
              status: "in_progress",
              workflowState: "waiting_timer",
              currentStageId: "stg_wait",
            },
            {
              id: "tsk_done",
              title: "已完成",
              status: "done",
              workflowState: "completed",
              currentStageId: "stg_done",
              currentStageName: "归档",
            },
          ],
        });
      }
      if (url.endsWith("/api/agent/v1/inbox")) {
        return json(200, {
          items: [
            {
              taskId: "tsk_inbox",
              reason: "awaiting_review",
              stageName: "最终拍板",
              stageKind: "human_only",
            },
          ],
        });
      }
      if (url.endsWith("/api/agent/v1/tasks/tsk_detail")) {
        return json(200, {
          task: { id: "tsk_detail", title: "等待定时" },
          stages: [{ id: "stg_wait", name: "冷却等待", position: 2, kind: "delay" }],
          archivedStages: [],
          runs: [],
        });
      }
      return json(404, {});
    };

    const paseo = makePaseo([
      makeAgent({ id: "a1", workspaceId: "wks_new", labels: { "folio.task_id": "tsk_new", "folio.stage_id": "stg_new" } }),
      makeAgent({ id: "a2", workspaceId: "wks_inbox", labels: { "folio.task_id": "tsk_inbox", "folio.stage_id": "stg_in" } }),
      makeAgent({
        id: "a3",
        workspaceId: "wks_detail",
        labels: { "folio.task_id": "tsk_detail", "folio.stage_id": "stg_wait" },
        archivedAt: "2026-12-23T04:00:00.000Z",
      }),
      makeAgent({ id: "a4", workspaceId: "wks_done", labels: { "folio.task_id": "tsk_done" } }),
    ]);

    const hub = createWorkspaceStatesHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "http://127.0.0.1:47321/", healthUrl: "", token: TOKEN },
      }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
      pollIntervalMs: 10_000,
    });

    const events: FolioWorkspaceStatesEvent[] = [];
    const unsubscribe = hub.subscribe(paseo, (e) => events.push(e));
    await hub.flush();

    const latest = events.at(-1)!;
    const byWs = new Map(latest.items.map((item) => [item.workspaceId, item]));
    expect(byWs.get("wks_new")).toMatchObject({
      stageName: "独立审查",
      stageKind: "agent",
      tone: "info",
      showBadge: true,
      taskUrl: "http://127.0.0.1:47321/tasks/tsk_new",
    });
    expect(byWs.get("wks_inbox")).toMatchObject({
      stageName: "最终拍板",
      stageKind: "human_only",
      tone: "warning",
      showBadge: true,
    });
    expect(byWs.get("wks_detail")).toMatchObject({
      stageName: "冷却等待",
      stageKind: "delay",
      tone: "muted",
      showBadge: true,
      sourceArchived: true,
    });
    expect(byWs.get("wks_done")).toMatchObject({
      showBadge: false,
      taskUrl: "http://127.0.0.1:47321/tasks/tsk_done",
    });

    // Second refresh must reuse the cached stage name for tsk_detail (no duplicate /tasks/tsk_detail call).
    const detailCallsFirst = calls.filter((u) => u.endsWith("/tasks/tsk_detail")).length;
    expect(detailCallsFirst).toBe(1);
    hub.triggerRefresh();
    await hub.flush();
    const detailCallsSecond = calls.filter((u) => u.endsWith("/tasks/tsk_detail")).length;
    expect(detailCallsSecond).toBe(1);

    // Ensure token is never leaked in emitted snapshot.
    expect(JSON.stringify(latest)).not.toContain(TOKEN);

    unsubscribe();
    hub.stop();
  });

  it("hides stale badges when Folio is offline but preserves taskUrl for header button", async () => {
    const fetchImpl: FetchLike = async () => {
      throw new TypeError("fetch failed");
    };
    const paseo = makePaseo([
      makeAgent({ id: "a1", workspaceId: "wks_1", labels: { "folio.task_id": "tsk_1" } }),
    ]);

    const hub = createWorkspaceStatesHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN },
      }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
    });

    const events: FolioWorkspaceStatesEvent[] = [];
    const unsubscribe = hub.subscribe(paseo, (e) => events.push(e));
    await hub.flush();

    const latest = events.at(-1)!;
    expect(latest.folioState).toBe("degraded");
    expect(latest.items[0]).toMatchObject({
      workspaceId: "wks_1",
      taskId: "tsk_1",
      showBadge: false,
      folioState: "degraded",
      taskUrl: "http://127.0.0.1:47321/tasks/tsk_1",
    });

    unsubscribe();
    hub.stop();
  });

  it("stops polling when all subscribers disconnect and backs off exponentially on repeated failures", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<FetchLike>(async () => {
      throw new TypeError("offline");
    });
    const paseo = makePaseo([
      makeAgent({ id: "a1", workspaceId: "wks_1", labels: { "folio.task_id": "tsk_1" } }),
    ]);

    const hub = createWorkspaceStatesHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN },
      }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
      pollIntervalMs: 10_000,
      maxBackoffMs: 60_000,
    });

    const unsubscribe = hub.subscribe(paseo, () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // First failure -> backoff 20s (pollIntervalMs * 2^1)
    await vi.advanceTimersByTimeAsync(19_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    // Second failure -> backoff 40s (pollIntervalMs * 2^2)
    await vi.advanceTimersByTimeAsync(39_000);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    // Unsubscribe -> zero further requests.
    unsubscribe();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchImpl).toHaveBeenCalledTimes(3);

    hub.stop();
  });

  it("exposes clear siteError and empty taskUrl when configured site URL is invalid", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () => health());
    const paseo = makePaseo([
      makeAgent({ id: "a1", workspaceId: "wks_1", labels: { "folio.task_id": "tsk_1" } }),
    ]);

    const hub = createWorkspaceStatesHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "ftp://bad.example.com", healthUrl: "", token: TOKEN },
      }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
    });

    const events: FolioWorkspaceStatesEvent[] = [];
    const unsubscribe = hub.subscribe(paseo, (e) => events.push(e));
    await hub.flush();

    expect(fetchImpl).not.toHaveBeenCalled();
    const latest = events.at(-1)!;
    expect(latest.siteUrl).toBe("");
    expect(latest.siteError).toContain("http://");
    expect(latest.items[0]).toMatchObject({
      workspaceId: "wks_1",
      taskId: "tsk_1",
      showBadge: false,
      taskUrl: "",
      siteUrl: "",
    });
    expect(latest.items[0]?.siteError).toContain("http://");

    unsubscribe();
    hub.stop();
  });

  it("B1: pushes a fresh snapshot on reconnect even when Folio state is unchanged", async () => {
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/health")) return health();
      if (new URL(url).pathname === "/api/agent/v1/tasks") {
        return json(200, {
          tasks: [
            {
              id: "tsk_1",
              title: "稳定任务",
              status: "in_progress",
              workflowState: "running",
              currentStageId: "stg_1",
              currentStageName: "实现与自测",
              currentStageKind: "agent",
            },
          ],
        });
      }
      return json(200, { items: [] });
    };
    const paseo = makePaseo([
      makeAgent({ id: "a1", workspaceId: "wks_1", labels: { "folio.task_id": "tsk_1", "folio.stage_id": "stg_1" } }),
    ]);

    const hub = createWorkspaceStatesHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN },
      }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
    });

    const firstEvents: FolioWorkspaceStatesEvent[] = [];
    const unsub1 = hub.subscribe(paseo, (e) => firstEvents.push(e));
    await hub.flush();
    expect(firstEvents).toHaveLength(1);
    expect(firstEvents[0]?.items[0]?.showBadge).toBe(true);

    unsub1();

    const secondEvents: FolioWorkspaceStatesEvent[] = [];
    const unsub2 = hub.subscribe(paseo, (e) => secondEvents.push(e));
    await hub.flush();
    expect(secondEvents).toHaveLength(1);
    expect(secondEvents[0]?.items[0]).toMatchObject({
      workspaceId: "wks_1",
      taskId: "tsk_1",
      stageName: "实现与自测",
      showBadge: true,
    });

    unsub2();
    hub.stop();
  });

  it("B2: catches readSettings and agents.list failures without unhandledRejection, clears stale badges, and backs off", async () => {
    vi.useFakeTimers();
    const rejections: unknown[] = [];
    const onRejection = (err: unknown) => rejections.push(err);
    process.on("unhandledRejection", onRejection);
    try {
      let settingsShouldFail = false;
      let agentsShouldFail = false;
      const readSettings = vi.fn(async () => {
        if (settingsShouldFail) throw new Error("settings unavailable");
        return {
          status: "ready" as const,
          values: { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN },
        };
      });
      const fetchImpl: FetchLike = async (url) => {
        if (url.endsWith("/health")) return health();
        if (new URL(url).pathname === "/api/agent/v1/tasks") {
          return json(200, {
            tasks: [{ id: "tsk_1", title: "活跃", status: "in_progress", workflowState: "running", currentStageName: "阶段一" }],
          });
        }
        return json(200, { items: [] });
      };
      const paseo: WorkspaceStatesPaseoLike = {
        agents: {
          list: async () => {
            if (agentsShouldFail) throw new Error("daemon temporarily unavailable");
            return {
              entries: [{ agent: makeAgent({ id: "a1", workspaceId: "wks_1", labels: { "folio.task_id": "tsk_1" } }) }],
              pageInfo: { hasMore: false, nextCursor: null },
            };
          },
        },
      };

      const hub = createWorkspaceStatesHub({
        readSettings,
        env: {},
        fetchImpl,
        readFile: absentFile(),
        pollIntervalMs: 10_000,
        maxBackoffMs: 60_000,
      });

      const events: FolioWorkspaceStatesEvent[] = [];
      const unsub = hub.subscribe(paseo, (e) => events.push(e));
      await vi.advanceTimersByTimeAsync(0);
      expect(events.at(-1)?.items[0]?.showBadge).toBe(true);

      // Failure 1: agents.list throws -> backoff 20s, stale badge cleared.
      agentsShouldFail = true;
      await vi.advanceTimersByTimeAsync(10_000);
      expect(events.at(-1)).toMatchObject({ folioState: "degraded", items: [] });

      // Must NOT retry after 10s (exponential backoff = 20s).
      const callsBefore = readSettings.mock.calls.length;
      await vi.advanceTimersByTimeAsync(19_000);
      expect(readSettings.mock.calls.length).toBe(callsBefore);

      // Failure 2: readSettings throws at +20s -> backoff 40s.
      agentsShouldFail = false;
      settingsShouldFail = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(readSettings.mock.calls.length).toBe(callsBefore + 1);
      expect(events.at(-1)).toMatchObject({ folioState: "degraded", items: [] });

      await vi.advanceTimersByTimeAsync(39_000);
      expect(readSettings.mock.calls.length).toBe(callsBefore + 1);

      unsub();
      hub.stop();
      expect(rejections).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("I1: aborts detail lookups on unsubscribe without queuing next batch or poisoning the negative cache", async () => {
    const detailCalls: string[] = [];
    let abortObserved = false;
    let blockDetails = true;
    let releaseFirstBatch: (() => void) | null = null;
    const firstBatchStarted = new Promise<void>((resolve) => {
      releaseFirstBatch = resolve;
    });

    const fetchImpl: FetchLike = async (url, init) => {
      if (url.endsWith("/health")) return health();
      if (new URL(url).pathname === "/api/agent/v1/tasks") {
        return json(200, {
          tasks: [1, 2, 3, 4, 5].map((n) => ({
            id: `tsk_${n}`,
            title: `任务 ${n}`,
            status: "in_progress",
            workflowState: "running",
            currentStageId: `stg_${n}`,
          })),
        });
      }
      if (url.endsWith("/api/agent/v1/inbox")) return json(200, { items: [] });
      if (url.includes("/api/agent/v1/tasks/tsk_")) {
        detailCalls.push(url);
        const id = url.split("/").pop()!;
        if (blockDetails) {
          if (detailCalls.length === 3) releaseFirstBatch?.();
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener(
              "abort",
              () => {
                abortObserved = true;
                reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
              },
              { once: true },
            );
          });
        }
        return json(200, {
          task: { id, title: id },
          stages: [{ id: `stg_${id.split("_")[1]}`, name: `阶段-${id}`, position: 0, kind: "agent" }],
          archivedStages: [],
          runs: [],
        });
      }
      return json(404, {});
    };

    const paseo = makePaseo(
      [1, 2, 3, 4, 5].map((n) =>
        makeAgent({ id: `a${n}`, workspaceId: `wks_${n}`, labels: { "folio.task_id": `tsk_${n}` } }),
      ),
    );
    const hub = createWorkspaceStatesHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN },
      }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
    });

    const unsub1 = hub.subscribe(paseo, () => {});
    await firstBatchStarted;
    unsub1();
    await hub.flush();

    expect(detailCalls).toHaveLength(3);
    expect(abortObserved).toBe(true);

    // Resubscribe with unblocked server -> previously aborted tasks must NOT hit negative cache.
    blockDetails = false;
    const events: FolioWorkspaceStatesEvent[] = [];
    const unsub2 = hub.subscribe(paseo, (e) => events.push(e));
    await hub.flush();
    const byWs = new Map(events.at(-1)!.items.map((i) => [i.workspaceId, i]));
    expect(byWs.get("wks_1")?.stageName).toBe("阶段-tsk_1");
    expect(byWs.get("wks_5")?.stageName).toBe("阶段-tsk_5");

    unsub2();
    hub.stop();
  });

  it("I3 & I4: stops polling when linked workspaces drop to zero, propagates workspaces.list failure, and paginates agents.list", async () => {
    vi.useFakeTimers();
    let hasLinked = true;
    const fetchImpl = vi.fn<FetchLike>(async (url) => {
      if (url.endsWith("/health")) return health();
      if (new URL(url).pathname === "/api/agent/v1/tasks") {
        return json(200, { tasks: [{ id: "tsk_p2", title: "分页任务", status: "in_progress", workflowState: "running" }] });
      }
      return json(200, { items: [] });
    });

    const paseo: WorkspaceStatesPaseoLike = {
      workspaces: {
        list: async () => ({
          entries: [{ id: "wks_p2" }],
          pageInfo: { hasMore: false, nextCursor: null },
        }),
      },
      agents: {
        list: async (opts) => {
          const page = opts?.page as { cursor?: string } | undefined;
          if (!hasLinked) return { entries: [], pageInfo: { hasMore: false, nextCursor: null } };
          if (!page?.cursor) {
            return {
              entries: [{ agent: makeAgent({ id: "a_page1", workspaceId: "wks_p2", labels: {} }) }],
              pageInfo: { hasMore: true, nextCursor: "cur_2" },
            };
          }
          return {
            entries: [{ agent: makeAgent({ id: "a_page2", workspaceId: "wks_p2", labels: { "folio.task_id": "tsk_p2" } }) }],
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
      },
    };

    const hub = createWorkspaceStatesHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN },
      }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
      pollIntervalMs: 10_000,
    });

    const events: FolioWorkspaceStatesEvent[] = [];
    const unsub = hub.subscribe(paseo, (e) => events.push(e));
    await vi.advanceTimersByTimeAsync(0);
    expect(events.at(-1)?.items[0]?.taskId).toBe("tsk_p2");
    const callsAfterFirst = fetchImpl.mock.calls.length;

    // Associations drop to 0 -> next poll emits idle and stops future Folio HTTP requests.
    hasLinked = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events.at(-1)?.folioState).toBe("idle");
    expect(fetchImpl.mock.calls.length).toBe(callsAfterFirst);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchImpl.mock.calls.length).toBe(callsAfterFirst);

    unsub();
    hub.stop();

    // workspaces.list failure must propagate rather than returning null.
    await expect(
      resolveWorkspaceAssociations({
        workspaces: { list: async () => Promise.reject(new Error("ws down")) },
        agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }) },
      }),
    ).rejects.toThrow("ws down");
  });
});
