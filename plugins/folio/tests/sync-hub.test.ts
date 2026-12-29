import { afterEach, describe, expect, it, vi } from "vitest";
import type { FolioBoardStateEvent } from "../shared/contract.js";
import {
  createSseLineParser,
  extractEventTaskId,
  openTaskEventStream,
  type SseFrame,
} from "../server/event-stream.js";
import type { FetchLike } from "../server/probe.js";
import { createFolioSyncHub, type FolioSyncResult } from "../server/sync-hub.js";
import { buildTasksListUrl } from "../server/tasks.js";

const TOKEN_A = "desk_secret_token_alpha_1234";
const TOKEN_B = "desk_secret_token_bravo_5678";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function health(): Response {
  return json(200, { ok: true, demo: false, sdk: "0.22.1" });
}

function makeActiveTasks(items?: Array<Record<string, unknown>>) {
  return {
    tasks: items ?? [
      {
        id: "tsk_active",
        title: "活跃任务",
        projectName: "paseo-plugin",
        status: "in_progress",
        workflowState: "running",
        nextAction: "继续",
        updatedAt: "2026-12-26T00:00:00.000Z",
        currentStageName: "实现与自测",
        currentStageKind: "agent",
      },
    ],
  };
}

function makeInbox(taskIds: string[] = ["tsk_active"]) {
  return {
    items: taskIds.map((taskId) => ({
      taskId,
      reason: "awaiting_review",
      stageName: "独立审查",
      stageKind: "agent",
    })),
  };
}

function makeControllableSseResponse(): {
  response: Response;
  push: (text: string) => void;
  close: () => void;
  error: (err: Error) => void;
} {
  const encoder = new TextEncoder();
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
    },
  });
  return {
    response: new Response(stream as unknown as ConstructorParameters<typeof Response>[0], {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    }),
    push(text: string) {
      controllerRef?.enqueue(encoder.encode(text));
    },
    close() {
      try {
        controllerRef?.close();
      } catch {
        // Already closed.
      }
    },
    error(err: Error) {
      try {
        controllerRef?.error(err);
      } catch {
        // Already closed.
      }
    },
  };
}

function absentFile(): () => Promise<string> {
  return () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }));
}

afterEach(() => {
  vi.useRealTimers();
});

describe("buildTasksListUrl", () => {
  it("requests summary=true&activeOnly=true by default and summary=true for all scope", () => {
    expect(buildTasksListUrl("http://127.0.0.1:47321")).toBe(
      "http://127.0.0.1:47321/api/agent/v1/tasks?summary=true&activeOnly=true",
    );
    expect(buildTasksListUrl("http://127.0.0.1:47321", "active")).toBe(
      "http://127.0.0.1:47321/api/agent/v1/tasks?summary=true&activeOnly=true",
    );
    expect(buildTasksListUrl("http://127.0.0.1:47321", "all")).toBe(
      "http://127.0.0.1:47321/api/agent/v1/tasks?summary=true",
    );
  });
});

describe("SSE line parser and helpers", () => {
  it("handles chunked CRLF, comment heartbeats, multi-line data, and optional taskId extraction", () => {
    const frames: SseFrame[] = [];
    let heartbeats = 0;
    const parser = createSseLineParser({
      onFrame: (frame) => frames.push(frame),
      onHeartbeat: () => {
        heartbeats += 1;
      },
    });

    parser.push(": ping\r");
    parser.push("\n\nevent: task\r\nid: 7\r\ndata: {\"taskId\":");
    parser.push("\"tsk_42\"}\r\n");
    parser.push("data: second-line\n\n");
    parser.flush();

    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({
      event: "task",
      id: "7",
      data: "{\"taskId\":\"tsk_42\"}\nsecond-line",
    });
    expect(heartbeats).toBeGreaterThanOrEqual(2);

    expect(extractEventTaskId('{"taskId":"tsk_a"}')).toBe("tsk_a");
    expect(extractEventTaskId('{"payload":{"taskId":"tsk_b"}}')).toBe("tsk_b");
    expect(extractEventTaskId('{"task":{"id":"tsk_c"}}')).toBe("tsk_c");
    expect(extractEventTaskId("not json")).toBeNull();
    expect(extractEventTaskId('{"type":"ping"}')).toBeNull();
  });

  it("enforces bearer auth, manual redirect, no credentials, and heartbeat timeout", async () => {
    vi.useFakeTimers();
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      seen.push({ url, init });
      const sse = makeControllableSseResponse();
      return sse.response;
    };

    const controller = new AbortController();
    const outcomePromise = openTaskEventStream({
      healthUrl: "http://127.0.0.1:47321",
      token: TOKEN_A,
      fetchImpl,
      signal: controller.signal,
      heartbeatTimeoutMs: 5_000,
      onFrame: () => {},
    });

    await vi.advanceTimersByTimeAsync(5_100);
    const outcome = await outcomePromise;
    expect(outcome).toEqual({ kind: "error", reason: "timeout" });
    expect(seen[0]?.url).toBe("http://127.0.0.1:47321/api/agent/v1/task-events/stream?tail=1");
    expect(seen[0]?.init.redirect).toBe("manual");
    expect(seen[0]?.init.credentials).toBe("omit");
    expect(new Headers(seen[0]?.init.headers).get("authorization")).toBe(`Bearer ${TOKEN_A}`);
  });
});

describe("createFolioSyncHub", () => {
  it("coalesces concurrent consumers into one upstream fetch, caches /health for 30s, and strips large fields", async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      if (url.endsWith("/health")) return health();
      if (url.includes("/api/agent/v1/tasks?summary=true&activeOnly=true")) {
        return json(
          200,
          makeActiveTasks([
            {
              id: "tsk_1",
              title: "精简任务",
              projectName: "paseo-plugin",
              status: "in_progress",
              workflowState: "running",
              nextAction: "继续",
              updatedAt: "2026-12-26T00:00:00.000Z",
              description: "HUGE-DESCRIPTION-SHOULD-NOT-LEAK",
              acceptanceCriteria: "HUGE-CRITERIA-SHOULD-NOT-LEAK",
            },
          ]),
        );
      }
      if (url.endsWith("/api/agent/v1/inbox")) return json(200, makeInbox(["tsk_1"]));
      return json(404, {});
    };

    const hub = createFolioSyncHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN_A },
      }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
      disableSse: true,
    });

    const [board1, board2, snap1] = await Promise.all([
      hub.loadBoard({ scope: "active" }),
      hub.loadBoard({ scope: "active" }),
      hub.getActiveSnapshot(),
    ]);

    expect(calls).toEqual([
      "http://127.0.0.1:47321/health",
      "http://127.0.0.1:47321/api/agent/v1/tasks?summary=true&activeOnly=true",
      "http://127.0.0.1:47321/api/agent/v1/inbox",
    ]);
    expect(board1.tasks.state).toBe("ready");
    expect(board2.tasks.state).toBe("ready");
    expect(snap1.kind).toBe("ready");
    expect(JSON.stringify(board1)).not.toContain("HUGE-DESCRIPTION-SHOULD-NOT-LEAK");
    expect(JSON.stringify(board1)).not.toContain(TOKEN_A);

    // Within 5s snapshot cache: zero upstream calls.
    await hub.loadBoard({ scope: "active" });
    expect(calls).toHaveLength(3);

    // After 10s (< 30s health TTL): refreshes tasks + inbox, reuses cached /health.
    await vi.advanceTimersByTimeAsync(10_000);
    await hub.getActiveSnapshot({ maxAgeMs: 0 });
    expect(calls.filter((u) => u.endsWith("/health"))).toHaveLength(1);
    expect(calls.filter((u) => u.includes("activeOnly=true"))).toHaveLength(2);

    // After 31s (> 30s health TTL): re-probes /health.
    await vi.advanceTimersByTimeAsync(31_000);
    await hub.getActiveSnapshot({ maxAgeMs: 0 });
    expect(calls.filter((u) => u.endsWith("/health"))).toHaveLength(2);

    // force: true penetrates both /health and snapshot cache.
    await hub.loadBoard({ scope: "active", force: true });
    expect(calls.filter((u) => u.endsWith("/health"))).toHaveLength(3);
    expect(calls.filter((u) => u.includes("activeOnly=true"))).toHaveLength(4);

    hub.stop();
  });

  it("drives debounced refreshes from SSE, ignores : ping, stretches fallback poll to 60s, and stops when idle", async () => {
    vi.useFakeTimers();
    let sseHandle: ReturnType<typeof makeControllableSseResponse> | null = null;
    let sseConnectCount = 0;
    let taskFetchCount = 0;
    let sseAborted = false;

    const fetchImpl: FetchLike = async (url, init) => {
      if (url.endsWith("/health")) return health();
      if (url.includes("/api/agent/v1/task-events/stream")) {
        sseConnectCount += 1;
        sseHandle = makeControllableSseResponse();
        init.signal?.addEventListener("abort", () => {
          sseAborted = true;
          sseHandle?.close();
        });
        return sseHandle.response;
      }
      if (url.includes("/api/agent/v1/tasks?summary=true&activeOnly=true")) {
        taskFetchCount += 1;
        return json(200, makeActiveTasks());
      }
      if (url.endsWith("/api/agent/v1/inbox")) return json(200, makeInbox());
      return json(404, {});
    };

    const hub = createFolioSyncHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN_A },
      }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
      healthyPollIntervalMs: 60_000,
      eventDebounceMs: 400,
    });

    // Zero consumers -> zero requests.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(taskFetchCount).toBe(0);
    expect(sseConnectCount).toBe(0);

    const boardEvents: FolioBoardStateEvent[] = [];
    const changedIds: string[][] = [];
    const unsubBoard = hub.subscribeBoardState("sidebar", (e) => boardEvents.push(e));
    const unsubSnap = hub.subscribeSnapshot((_res, meta) => changedIds.push(meta.changedTaskIds));

    await vi.advanceTimersByTimeAsync(0);
    expect(taskFetchCount).toBe(1);
    expect(sseConnectCount).toBe(1);
    expect(hub.isSseHealthy()).toBe(true);
    expect(boardEvents.at(-1)).toMatchObject({ state: "ready", attentionCount: 1, activeCount: 1 });

    // Heartbeat comment (: ping) must NOT trigger upstream fetches.
    sseHandle!.push(": ping\n\n");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(taskFetchCount).toBe(1);

    // Rapid burst of two SSE events debounces into ONE refresh carrying both taskIds.
    sseHandle!.push('data: {"taskId":"tsk_a"}\n\n');
    await vi.advanceTimersByTimeAsync(100);
    sseHandle!.push('data: {"taskId":"tsk_b"}\n\n');
    await vi.advanceTimersByTimeAsync(399);
    expect(taskFetchCount).toBe(1);
    await vi.advanceTimersByTimeAsync(2);
    expect(taskFetchCount).toBe(2);
    expect(changedIds.at(-1)?.sort()).toEqual(["tsk_a", "tsk_b"]);

    // Healthy SSE stretches fallback poll to 60s (keep : ping arriving every 15s like live Folio).
    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(15_000);
      sseHandle!.push(": ping\n\n");
    }
    await vi.advanceTimersByTimeAsync(14_000);
    expect(taskFetchCount).toBe(2);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(taskFetchCount).toBe(3);

    // Unsubscribing all consumers aborts SSE and stops all polling.
    unsubBoard();
    unsubSnap();
    expect(sseAborted).toBe(true);
    expect(hub.hasActiveConsumers()).toBe(false);
    await vi.advanceTimersByTimeAsync(180_000);
    expect(taskFetchCount).toBe(3);

    hub.stop();
  });

  it("silently degrades on SSE 404 to adaptive polling (board 25s vs background 45s) without hammering stream", async () => {
    vi.useFakeTimers();
    let sseCalls = 0;
    let taskCalls = 0;

    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/health")) return health();
      if (url.includes("/api/agent/v1/task-events/stream")) {
        sseCalls += 1;
        return new Response("not found", { status: 404 });
      }
      if (url.includes("/api/agent/v1/tasks?summary=true&activeOnly=true")) {
        taskCalls += 1;
        return json(200, makeActiveTasks());
      }
      if (url.endsWith("/api/agent/v1/inbox")) return json(200, makeInbox());
      return json(404, {});
    };

    const hub = createFolioSyncHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN_A },
      }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
      boardFallbackPollMs: 25_000,
      backgroundFallbackPollMs: 45_000,
      sseUnsupportedRetryMs: 10 * 60_000,
    });

    const unsubSidebar = hub.subscribeBoardState("sidebar", () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(sseCalls).toBe(1);
    expect(taskCalls).toBe(1);
    expect(hub.isSseHealthy()).toBe(false);

    // Background-only fallback poll is 45s.
    await vi.advanceTimersByTimeAsync(44_000);
    expect(taskCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(taskCalls).toBe(2);
    expect(sseCalls).toBe(1); // Must NOT retry 404 SSE stream!

    // Opening the board switches fallback cadence to 25s.
    const unsubBoard = hub.subscribeBoardState("board", () => {});
    await vi.advanceTimersByTimeAsync(24_000);
    expect(taskCalls).toBe(2);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(taskCalls).toBe(3);
    expect(sseCalls).toBe(1);

    unsubBoard();
    unsubSidebar();
    hub.stop();
  });

  it("clears stale cache on 401/offline, isolates site switches, and invalidates immediately on mutation", async () => {
    vi.useFakeTimers();
    let currentSettings = { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN_A };
    let mode: "ok" | "401" | "offline" = "ok";
    const authHeadersByUrl: Array<{ url: string; auth: string | null }> = [];

    const fetchImpl: FetchLike = async (url, init) => {
      authHeadersByUrl.push({ url, auth: new Headers(init.headers).get("authorization") });
      if (mode === "offline") throw new TypeError("fetch failed");
      if (url.endsWith("/health")) return health();
      if (url.includes("/api/agent/v1/task-events/stream")) return new Response("not found", { status: 404 });
      if (mode === "401") return json(401, { error: { code: "agent_auth" } });
      if (url.includes("/api/agent/v1/tasks")) return json(200, makeActiveTasks());
      if (url.endsWith("/api/agent/v1/inbox")) return json(200, makeInbox());
      return json(404, {});
    };

    const hub = createFolioSyncHub({
      readSettings: async () => ({ status: "ready", values: currentSettings }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
    });

    const boardEvents: FolioBoardStateEvent[] = [];
    const snapEvents: FolioSyncResult[] = [];
    const unsubB = hub.subscribeBoardState("sidebar", (e) => boardEvents.push(e));
    const unsubS = hub.subscribeSnapshot((r) => snapEvents.push(r));
    await vi.advanceTimersByTimeAsync(0);
    expect(boardEvents.at(-1)?.attentionCount).toBe(1);

    // Token becomes unauthorized -> clears cached snapshot & zeroes badge immediately.
    mode = "401";
    hub.notifyMutation({ taskId: "tsk_active" });
    await vi.advanceTimersByTimeAsync(0);
    expect(boardEvents.at(-1)).toMatchObject({ state: "unauthorized", attentionCount: 0, activeCount: 0 });
    expect(snapEvents.at(-1)?.kind).toBe("problem");

    // Switching site & token clears old cache and NEVER sends old TOKEN_A to site B.
    mode = "ok";
    currentSettings = { url: "https://site-b.example", healthUrl: "", token: TOKEN_B };
    authHeadersByUrl.length = 0;
    hub.onSettingsChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(boardEvents.at(-1)).toMatchObject({ state: "ready", siteUrl: "https://site-b.example" });
    for (const call of authHeadersByUrl) {
      if (call.url.startsWith("https://site-b.example")) {
        expect(call.auth).not.toBe(`Bearer ${TOKEN_A}`);
      }
    }

    // Site B goes offline -> clears cached snapshot again.
    mode = "offline";
    await hub.loadBoard({ scope: "all", force: true });
    expect(boardEvents.at(-1)).toMatchObject({ state: "unavailable", attentionCount: 0 });

    unsubB();
    unsubS();
    hub.stop();
  });

  it("loads scope=all via summary=true without overwriting active snapshot cache, and supports old Folio full responses", async () => {
    const calls: string[] = [];
    const fetchImpl: FetchLike = async (url) => {
      calls.push(url);
      if (url.endsWith("/health")) return health();
      if (url.endsWith("/api/agent/v1/tasks?summary=true")) {
        return json(200, {
          tasks: [
            {
              id: "tsk_active",
              title: "活跃",
              projectName: "p",
              status: "in_progress",
              workflowState: "running",
              nextAction: "",
              updatedAt: "2026-12-26T00:00:00.000Z",
              description: "OLD-SERVER-EXTRA-DESC",
            },
            {
              id: "tsk_done",
              title: "已完成",
              projectName: "p",
              status: "done",
              workflowState: "completed",
              nextAction: "",
              updatedAt: "2026-12-25T00:00:00.000Z",
            },
          ],
        });
      }
      if (url.endsWith("/api/agent/v1/tasks?summary=true&activeOnly=true")) {
        // Simulate an older Folio server ignoring activeOnly=true and returning extra description column.
        return json(200, {
          tasks: [
            {
              id: "tsk_active",
              title: "活跃",
              projectName: "p",
              status: "in_progress",
              workflowState: "running",
              nextAction: "",
              updatedAt: "2026-12-26T00:00:00.000Z",
              description: "LEGACY-SUPERSUPERSET",
            },
          ],
        });
      }
      if (url.endsWith("/api/agent/v1/inbox")) return json(200, { items: [] });
      return json(404, {});
    };

    const hub = createFolioSyncHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN_A },
      }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
      disableSse: true,
    });

    const active = await hub.loadBoard({ scope: "active" });
    expect(active.tasks.state === "ready" && active.tasks.items).toHaveLength(1);
    expect(JSON.stringify(active)).not.toContain("LEGACY-SUPERSUPERSET");

    // Concurrent all requests merge into one single upstream call.
    const [all1, all2] = await Promise.all([
      hub.loadBoard({ scope: "all" }),
      hub.loadBoard({ scope: "all" }),
    ]);
    expect(all1.tasks.state === "ready" && all1.tasks.items).toHaveLength(2);
    expect(all2.tasks.state === "ready" && all2.tasks.items).toHaveLength(2);
    expect(calls.filter((u) => u.endsWith("/api/agent/v1/tasks?summary=true"))).toHaveLength(1);
    expect(JSON.stringify(all1)).not.toContain("OLD-SERVER-EXTRA-DESC");

    // Active snapshot cache remained intact (1 item).
    const cachedActive = await hub.loadBoard({ scope: "active" });
    expect(cachedActive.tasks.state === "ready" && cachedActive.tasks.items).toHaveLength(1);
    expect(calls.filter((u) => u.endsWith("/api/agent/v1/tasks?summary=true&activeOnly=true"))).toHaveLength(1);

    hub.stop();
  });

  it("B1: cools down on SSE 403 and 401 when REST /tasks+/inbox still return 200 without tight loops", async () => {
    for (const sseStatus of [403, 401] as const) {
      vi.useFakeTimers();
      let sseCalls = 0;
      let taskCalls = 0;
      const fetchImpl: FetchLike = async (url) => {
        if (url.endsWith("/health")) return health();
        if (url.includes("/api/agent/v1/task-events/stream")) {
          sseCalls += 1;
          return new Response("denied", { status: sseStatus });
        }
        if (url.includes("/api/agent/v1/tasks?summary=true&activeOnly=true")) {
          taskCalls += 1;
          return json(200, makeActiveTasks());
        }
        if (url.endsWith("/api/agent/v1/inbox")) return json(200, makeInbox());
        return json(404, {});
      };

      const hub = createFolioSyncHub({
        readSettings: async () => ({
          status: "ready",
          values: { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN_A },
        }),
        env: {},
        fetchImpl,
        readFile: absentFile(),
        backgroundFallbackPollMs: 45_000,
        sseUnsupportedRetryMs: 10 * 60_000,
      });

      const unsub = hub.subscribeBoardState("sidebar", () => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(sseCalls).toBe(1);
      // 403 degrades immediately after 1 task fetch; 401 runs 1 forced REST verification (2 total) then cools down.
      expect(taskCalls).toBe(sseStatus === 403 ? 1 : 2);
      expect(hub.isSseHealthy()).toBe(false);

      // Over 3 minutes, NO SSE retries and only normal 45s fallback polls occur.
      await vi.advanceTimersByTimeAsync(180_000);
      expect(sseCalls).toBe(1);
      expect(taskCalls).toBe(sseStatus === 403 ? 5 : 6);

      unsub();
      hub.stop();
      vi.useRealTimers();
    }
  });

  it("B1: does not bypass sseRetryTimer backoff when a fallback poll completes", async () => {
    vi.useFakeTimers();
    let sseCalls = 0;
    let taskCalls = 0;
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/health")) return health();
      if (url.includes("/api/agent/v1/task-events/stream")) {
        sseCalls += 1;
        return new Response("boom", { status: 503 });
      }
      if (url.includes("/api/agent/v1/tasks?summary=true&activeOnly=true")) {
        taskCalls += 1;
        return json(200, makeActiveTasks());
      }
      if (url.endsWith("/api/agent/v1/inbox")) return json(200, makeInbox());
      return json(404, {});
    };

    const hub = createFolioSyncHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN_A },
      }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
      boardFallbackPollMs: 5_000,
      sseRetryInitialMs: 30_000,
      sseRetryMaxMs: 60_000,
    });

    const unsub = hub.subscribeBoardState("board", () => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(sseCalls).toBe(1);
    expect(taskCalls).toBe(1);

    // At +5s, +10s, +15s, +20s, +25s fallback polls fire, but SSE MUST NOT bypass its 30s backoff!
    await vi.advanceTimersByTimeAsync(25_000);
    expect(taskCalls).toBe(6);
    expect(sseCalls).toBe(1);

    // At +30s, sseRetryTimer fires and attempts reconnect once.
    await vi.advanceTimersByTimeAsync(5_500);
    expect(sseCalls).toBe(2);

    unsub();
    hub.stop();
  });

  it("B2 & Important: guards getAccessForCurrentSite against site-switch/stop races and clears badge immediately on switch", async () => {
    vi.useFakeTimers();
    let currentSettings = { url: "https://site-a.example", healthUrl: "", token: TOKEN_A };
    let resolveSlowHealthA: ((res: Response) => void) | null = null;
    let holdNextHealthA = false;
    let sseAbortedB = false;

    const fetchImpl: FetchLike = async (url, init) => {
      if (url === "https://site-a.example/health" && holdNextHealthA) {
        holdNextHealthA = false;
        return new Promise<Response>((resolve) => {
          resolveSlowHealthA = resolve;
        });
      }
      if (url.endsWith("/health")) return health();
      if (url.includes("/api/agent/v1/task-events/stream")) {
        const sse = makeControllableSseResponse();
        init.signal?.addEventListener("abort", () => {
          if (url.startsWith("https://site-b.example")) sseAbortedB = true;
          sse.close();
        });
        return sse.response;
      }
      if (url.includes("/api/agent/v1/tasks")) return json(200, makeActiveTasks());
      if (url.endsWith("/api/agent/v1/inbox")) return json(200, makeInbox());
      return json(404, {});
    };

    const hub = createFolioSyncHub({
      readSettings: async () => ({ status: "ready", values: currentSettings }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
    });

    const boardEvents: FolioBoardStateEvent[] = [];
    const unsub = hub.subscribeBoardState("sidebar", (e) => boardEvents.push(e));
    await vi.advanceTimersByTimeAsync(0);
    expect(boardEvents.at(-1)).toMatchObject({ state: "ready", siteUrl: "https://site-a.example" });

    // Start getAccessForCurrentSite() for site A (blocks on slow /health).
    holdNextHealthA = true;
    const staleAccessPromise = hub.getAccessForCurrentSite({ force: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(resolveSlowHealthA).not.toBeNull();

    // Switch to site B while site A /health is still pending -> clears badge immediately!
    currentSettings = { url: "https://site-b.example", healthUrl: "", token: TOKEN_B };
    hub.onSettingsChanged();
    expect(boardEvents.at(-1)).toMatchObject({ state: "unavailable", attentionCount: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(boardEvents.at(-1)).toMatchObject({ state: "ready", siteUrl: "https://site-b.example" });
    expect(hub.isSseHealthy()).toBe(true);

    // Now site A's stale /health resolves (fail or ok) -> must NOT overwrite site B cache or kill site B SSE!
    resolveSlowHealthA!(json(500, {}));
    const staleAccess = await staleAccessPromise;
    expect(staleAccess.ok).toBe(false);
    expect(sseAbortedB).toBe(false);
    expect(hub.isSseHealthy()).toBe(true);

    const activeB = await hub.getActiveSnapshot();
    expect(activeB.kind === "ready" && activeB.site.url).toBe("https://site-b.example");

    unsub();
    hub.stop();

    // After stop(), getAccessForCurrentSite() must fail closed without touching cache.
    expect((await hub.getAccessForCurrentSite()).ok).toBe(false);
  });

  it("Important: does not flush a truncated partial SSE frame on heartbeat timeout", async () => {
    vi.useFakeTimers();
    const frames: SseFrame[] = [];
    let sseHandle: ReturnType<typeof makeControllableSseResponse> | null = null;
    const fetchImpl: FetchLike = async () => {
      sseHandle = makeControllableSseResponse();
      return sseHandle.response;
    };

    const controller = new AbortController();
    const outcomePromise = openTaskEventStream({
      healthUrl: "http://127.0.0.1:47321",
      token: TOKEN_A,
      fetchImpl,
      signal: controller.signal,
      heartbeatTimeoutMs: 5_000,
      onFrame: (frame) => frames.push(frame),
    });

    await vi.advanceTimersByTimeAsync(0);
    // Push an incomplete frame (no trailing blank line) and let watchdog time out.
    sseHandle!.push('data: {"taskId":"tsk_partial"}');
    await vi.advanceTimersByTimeAsync(5_100);
    const outcome = await outcomePromise;
    expect(outcome).toEqual({ kind: "error", reason: "timeout" });
    expect(frames).toHaveLength(0);
  });

  it("invalidates cached access and snapshots when the same URL reports a different /health.siteId", async () => {
    vi.useFakeTimers();
    let siteId = "site_a";
    let taskFetches = 0;
    let healthFetches = 0;
    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/health")) {
        healthFetches += 1;
        return json(200, { ok: true, demo: false, sdk: "0.22.1", siteId });
      }
      if (url.includes("/api/agent/v1/tasks?summary=true&activeOnly=true")) {
        taskFetches += 1;
        return json(
          200,
          makeActiveTasks([
            {
              id: "tsk_same",
              title: `TASK-${siteId}`,
              projectName: "paseo-plugin",
              status: "in_progress",
              workflowState: "running",
              nextAction: "继续",
              updatedAt: "2026-12-26T00:00:00.000Z",
            },
          ]),
        );
      }
      if (url.endsWith("/api/agent/v1/inbox")) return json(200, makeInbox(["tsk_same"]));
      return json(404, {});
    };

    const hub = createFolioSyncHub({
      readSettings: async () => ({
        status: "ready",
        values: { url: "http://127.0.0.1:47321", healthUrl: "", token: TOKEN_A },
      }),
      env: {},
      fetchImpl,
      readFile: absentFile(),
      disableSse: true,
    });

    const first = await hub.getActiveSnapshot({ maxAgeMs: 0 });
    expect(first.kind).toBe("ready");
    if (first.kind !== "ready") throw new Error("expected ready snapshot");
    expect(first.items[0]?.title).toBe("TASK-site_a");
    expect(first.site.siteId).toBe("site_a");

    // Same display URL, same health URL, same token — only the site identity changed.
    siteId = "site_b";
    await vi.advanceTimersByTimeAsync(31_000);
    const second = await hub.getActiveSnapshot({ maxAgeMs: 0 });
    expect(second.kind).toBe("ready");
    if (second.kind !== "ready") throw new Error("expected ready snapshot");
    expect(second.site.siteId).toBe("site_b");
    expect(second.items[0]?.title).toBe("TASK-site_b");
    expect(second.siteKey).not.toBe(first.siteKey);
    expect(healthFetches).toBe(2);
    expect(taskFetches).toBe(2);

    hub.stop();
  });
});
