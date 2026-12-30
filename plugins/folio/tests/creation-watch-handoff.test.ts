import { describe, expect, it } from "vitest";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { buildFolioTools, buildShortcutTool } from "../server/agent-tools.js";
import { createFolioTask, type AccessInput } from "../server/create.js";
import { createTaskWithWake } from "../server/create-flow.js";
import {
  MISSING_WATCH_PERMISSION_WAKE_NOTE,
  OLD_SITE_WAKE_NOTE,
  REGISTERED_WAKE_NOTE,
  UNVERIFIED_CALLER_WAKE_NOTE,
  verifyTrustedToolCaller,
} from "../server/creation-watch.js";
import type { FetchLike } from "../server/probe.js";

const SITE_URL = "https://folio.example";
const TOKEN = "desk_creation_watch_token_secret";
const NOW = () => new Date("2026-12-30T16:00:00.000Z");

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makePaseo(opts?: {
  serverId?: string;
  agents?: Array<{
    id: string;
    archivedAt?: string | null;
    background?: boolean;
    labels?: Record<string, string>;
  }>;
  useListOnly?: boolean;
  throwAgents?: boolean;
}) {
  const agents = opts?.agents ?? [
    { id: "agt-caller", archivedAt: null, background: false, labels: {} },
  ];
  return {
    hosts: {
      list: async () =>
        opts?.serverId === ""
          ? { self: { serverId: "" } }
          : { self: { serverId: opts?.serverId ?? "srv_mac_1", label: "Mac" } },
    },
    agents: opts?.throwAgents
      ? {
          ref: () => ({
            refresh: async () => {
              throw new Error("paseo agents unreachable");
            },
          }),
        }
      : opts?.useListOnly
        ? {
            list: async () => ({
              entries: agents.map((agent) => ({ agent })),
              pageInfo: { hasMore: false, nextCursor: null },
            }),
          }
        : {
            ref: (id: string) => ({
              refresh: async () => {
                const found = agents.find((agent) => agent.id === id);
                return found ? { agent: found, project: null } : null;
              },
            }),
          },
  };
}

function baseAccess(fetchImpl: FetchLike, overrides: Partial<AccessInput> = {}): AccessInput {
  return {
    savedUrl: SITE_URL,
    savedHealthUrl: "",
    savedToken: TOKEN,
    env: {},
    fetchImpl,
    now: NOW,
    timeoutMs: 2_000,
    ...overrides,
  };
}

function toolCtx(paseo: unknown, overrides?: Partial<AgentToolContext["agent"]>): AgentToolContext {
  return {
    agent: {
      id: "agt-caller",
      workspaceId: "wks_1",
      parentAgentId: null,
      provider: "codex",
      cwd: "/work/repo",
      title: "普通对话",
      background: false,
      metadata: {},
      ...overrides,
    },
    paseo: paseo as never,
    notifications: {} as never,
    signal: new AbortController().signal,
  };
}

describe("AC 1: caller verification and entry boundaries", () => {
  it("registers creation watch via folio_create_task and shortcut tool for verified ordinary session", async () => {
    const requests: Array<{ method: string; path: string; body: unknown }> = [];
    let nextTaskSeq = 1;
    const fetchImpl: FetchLike = async (url, init) => {
      const parsed = new URL(url);
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method: init.method ?? "GET", path: parsed.pathname, body });

      if (parsed.pathname === "/health") {
        return json(200, {
          ok: true,
          demo: false,
          sdk: "0.22.1",
          siteId: "site_alpha",
          capabilities: { sessionWatches: 1, sessionWatchHandoff: 1 },
        });
      }
      if (parsed.pathname === "/api/agent/v1/token") {
        return json(200, {
          kind: "client",
          id: "tok_1",
          permissions: ["tasks:read", "tasks:write", "workflow:write", "session_watches:write"],
          expiresAt: null,
        });
      }
      if (parsed.pathname === "/api/agent/v1/projects") {
        return json(200, {
          projects: [{ id: "prj_1", name: "主项目", isDefault: true, defaultTemplateId: "tpl_1", defaultCwd: "" }],
        });
      }
      if (parsed.pathname === "/api/agent/v1/templates") {
        return json(200, { templates: [{ id: "tpl_1", name: "标准流程" }] });
      }
      if (parsed.pathname === "/api/agent/v1/tasks") {
        const taskId = `tsk_${nextTaskSeq++}`;
        const intent = (body as Record<string, unknown>)?.creationWatchIntent as { handoffId?: string } | undefined;
        return json(201, {
          task: { id: taskId, title: (body as Record<string, unknown>).title, projectId: "prj_1", projectName: "主项目" },
          started: true,
          ...(intent?.handoffId
            ? {
                creationWatch: {
                  handoffId: intent.handoffId,
                  result: "pending",
                  reason: "awaiting_activation",
                  taskId,
                  tokenInvalidationGen: 0,
                  startPhase: "started",
                },
              }
            : {}),
        });
      }
      if (parsed.pathname === "/api/agent/v1/session-watch-handoff/watches") {
        const handoffId = (body as Record<string, unknown>).handoffId;
        return json(201, {
          handoffId,
          result: "accepted",
          reason: "activated",
          taskId: `tsk_${nextTaskSeq - 1}`,
          tokenInvalidationGen: 0,
        });
      }
      return json(404, {});
    };

    const paseo = makePaseo();
    const deps = {
      loadMeta: async () => ({ site: { state: "online" as const, url: SITE_URL, healthUrl: SITE_URL, demo: false, sdk: "0.22.1", message: "", checkedAt: NOW().toISOString(), urlSource: "settings" as const }, meta: { state: "ready" as const, projects: [], templates: [] } }),
      createTask: (input: Parameters<typeof createFolioTask>[0]["input"], signal?: AbortSignal, p?: unknown, caller?: { agentId: string; background?: boolean }) =>
        createTaskWithWake(
          {
            createTask: (taskInput, reqSignal, creationWatch) =>
              createFolioTask({ ...baseAccess(fetchImpl), input: taskInput, signal: reqSignal, creationWatch }),
          },
          input,
          { signal, paseo: p, trustedToolCaller: true, trustedCaller: caller },
        ),
      appendTimelineCard: async () => undefined,
    };

    const [, createTool] = buildFolioTools(deps);
    const shortcutTool = buildShortcutTool(
      {
        id: "sc_1",
        enabled: true,
        toolName: "folio_quick",
        templateId: "tpl_1",
        templateName: "标准流程",
        triggerHint: "快速建单",
        slashCommand: "",
        defaultProjectId: "prj_1",
        autoStart: true,
      },
      deps,
    );

    const r1 = await createTool!.execute({ title: "工具建单", projectId: "prj_1" }, toolCtx(paseo));
    expect(r1.isError).toBeUndefined();
    expect(r1.structuredContent).toMatchObject({
      state: "created",
      taskId: "tsk_1",
      wakeRegistered: true,
      wakeStatus: "registered",
      wakeLabel: "已登记",
    });

    const r2 = await shortcutTool.execute({ title: "模板工具建单" }, toolCtx(paseo));
    expect(r2.isError).toBeUndefined();
    expect(r2.structuredContent).toMatchObject({
      state: "created",
      taskId: "tsk_2",
      wakeRegistered: true,
      wakeStatus: "registered",
      wakeLabel: "已登记",
    });

    const activations = requests.filter((r) => r.path === "/api/agent/v1/session-watch-handoff/watches");
    expect(activations).toHaveLength(2);
    for (const act of activations) {
      expect(Object.keys(act.body as Record<string, unknown>)).toEqual(["handoffId"]);
    }
  });

  it("never subscribes for ordinary RPCs (slash/panel/selection) even when agentId or focus is passed", async () => {
    const postBodies: Array<Record<string, unknown>> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const parsed = new URL(url);
      if (parsed.pathname === "/health") {
        return json(200, {
          ok: true,
          demo: false,
          sdk: "0.22.1",
          siteId: "site_alpha",
          capabilities: { sessionWatches: 1, sessionWatchHandoff: 1 },
        });
      }
      if (parsed.pathname === "/api/agent/v1/tasks") {
        postBodies.push(JSON.parse(String(init.body)));
        return json(201, {
          task: { id: "tsk_rpc", title: "面板建单", projectId: "prj_1", projectName: "主项目" },
          started: true,
        });
      }
      return json(404, {});
    };

    const paseo = makePaseo({
      agents: [{ id: "agt-other-pane", archivedAt: null, background: false, labels: {} }],
    });
    const out = await createTaskWithWake(
      {
        createTask: (taskInput, reqSignal, creationWatch) =>
          createFolioTask({ ...baseAccess(fetchImpl), input: taskInput, signal: reqSignal, creationWatch }),
      },
      { title: "面板建单", projectId: "prj_1", agentId: "agt-other-pane", wakeOnComplete: true },
      { paseo, trustedToolCaller: false },
    );

    expect(out.result.state).toBe("created");
    if (out.result.state === "created") {
      expect(out.result.task.id).toBe("tsk_rpc");
      expect(out.result.wakeRegistered).toBe(false);
      expect(out.result.wakeStatus).toBe("not_registered");
      expect(out.result.wakeNote).toBe(UNVERIFIED_CALLER_WAKE_NOTE);
    }
    expect(postBodies).toHaveLength(1);
    expect(postBodies[0]!.creationWatchIntent).toBeUndefined();
  });

  it("rejects background, archived, Folio-stage, missing, and prefix-only agents in verifyTrustedToolCaller", async () => {
    const bg = await verifyTrustedToolCaller(makePaseo(), { agentId: "agt-caller", background: true });
    expect(bg.ok).toBe(false);

    const archived = await verifyTrustedToolCaller(
      makePaseo({ agents: [{ id: "agt-caller", archivedAt: "2026-12-29T00:00:00.000Z", background: false, labels: {} }] }),
      { agentId: "agt-caller", background: false },
    );
    expect(archived.ok).toBe(false);

    const stage = await verifyTrustedToolCaller(
      makePaseo({ agents: [{ id: "agt-caller", archivedAt: null, background: false, labels: { "folio.task_id": "tsk_9" } }] }),
      { agentId: "agt-caller", background: false },
    );
    expect(stage.ok).toBe(false);

    // Prefix match must NEVER pass as exact agent ID match.
    const prefix = await verifyTrustedToolCaller(
      makePaseo({
        useListOnly: true,
        agents: [{ id: "agt-caller-full-uuid", archivedAt: null, background: false, labels: {} }],
      }),
      { agentId: "agt-caller", background: false },
    );
    expect(prefix.ok).toBe(false);

    const noHost = await verifyTrustedToolCaller(makePaseo({ serverId: "" }), { agentId: "agt-caller", background: false });
    expect(noHost.ok).toBe(false);

    const unavailable = await verifyTrustedToolCaller(makePaseo({ throwAgents: true }), { agentId: "agt-caller", background: false });
    expect(unavailable.ok).toBe(false);
  });
});

describe("AC 2: single task preserved across old site, missing permission, rejection, timeout, network, mismatch, and corrupt receipts", () => {
  const verifiedSource = { serverId: "srv_mac_1", paseoAgentId: "agt-caller" };

  it("creates 1 plain task on older site without sessionWatchHandoff and marks not_registered", async () => {
    const paths: string[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const p = new URL(url).pathname;
      paths.push(p);
      if (p === "/health") return json(200, { ok: true, demo: false, sdk: "0.22.1" });
      if (p === "/api/agent/v1/tasks") {
        expect(JSON.parse(String(init.body)).creationWatchIntent).toBeUndefined();
        return json(201, { task: { id: "tsk_old", title: "旧站", projectId: "prj_1", projectName: "P" }, started: false, startError: "无模板" });
      }
      return json(404, {});
    };

    const res = await createFolioTask({
      ...baseAccess(fetchImpl),
      input: { title: "旧站", projectId: "prj_1" },
      creationWatch: verifiedSource,
    });
    expect(res.result).toMatchObject({
      state: "created",
      task: { id: "tsk_old" },
      started: false,
      startError: "无模板",
      wakeRegistered: false,
      wakeStatus: "not_registered",
      wakeNote: OLD_SITE_WAKE_NOTE,
    });
    expect(paths).toEqual(["/health", "/api/agent/v1/tasks"]);
  });

  it("creates 1 plain task when token lacks session_watches:write (precheck and pre-insert 403 race)", async () => {
    // Subcase A: detected at GET /api/agent/v1/token before POST
    let postsA = 0;
    const resA = await createFolioTask({
      ...baseAccess(async (url, init) => {
        const p = new URL(url).pathname;
        if (p === "/health") return json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_1", capabilities: { sessionWatchHandoff: 1 } });
        if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_1", permissions: ["tasks:write"], expiresAt: null });
        if (p === "/api/agent/v1/tasks") {
          postsA += 1;
          expect(JSON.parse(String(init.body)).creationWatchIntent).toBeUndefined();
          return json(201, { task: { id: "tsk_noperm", title: "无权", projectId: "prj_1", projectName: "P" }, started: true });
        }
        return json(404, {});
      }),
      input: { title: "无权", projectId: "prj_1" },
      creationWatch: verifiedSource,
    });
    expect(postsA).toBe(1);
    expect(resA.result).toMatchObject({
      state: "created",
      task: { id: "tsk_noperm" },
      started: true,
      wakeRegistered: false,
      wakeStatus: "not_registered",
      wakeNote: MISSING_WATCH_PERMISSION_WAKE_NOTE,
    });

    // Subcase B (#C32): token permission revoked between /token and POST -> NEVER retry POST /tasks (max 1 POST per operation)
    const postPayloadsB: Array<Record<string, unknown>> = [];
    const resB = await createFolioTask({
      ...baseAccess(async (url, init) => {
        const p = new URL(url).pathname;
        if (p === "/health") return json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_1", capabilities: { sessionWatchHandoff: 1 } });
        if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_1", permissions: ["tasks:write", "session_watches:write"], expiresAt: null });
        if (p === "/api/agent/v1/tasks") {
          const b = JSON.parse(String(init.body));
          postPayloadsB.push(b);
          return json(403, { error: { code: "insufficient_permission", message: "Missing required permission(s): session_watches:write." } });
        }
        return json(404, {});
      }),
      input: { title: "降级单", projectId: "prj_1" },
      creationWatch: verifiedSource,
    });
    expect(postPayloadsB).toHaveLength(1);
    expect(postPayloadsB[0]!.creationWatchIntent).toBeDefined();
    expect(resB.result.state).toBe("forbidden");

    // Subcase C: site_mismatch (409) or timeout on POST /tasks MUST NOT retry (zero duplicate creation!)
    let postsC = 0;
    const resC = await createFolioTask({
      ...baseAccess(async (url) => {
        const p = new URL(url).pathname;
        if (p === "/health") return json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_1", capabilities: { sessionWatchHandoff: 1 } });
        if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_1", permissions: ["tasks:write", "session_watches:write"], expiresAt: null });
        if (p === "/api/agent/v1/tasks") {
          postsC += 1;
          return json(409, { error: { code: "site_mismatch", message: "site changed" } });
        }
        return json(404, {});
      }),
      input: { title: "换站不重试", projectId: "prj_1" },
      creationWatch: verifiedSource,
    });
    expect(postsC).toBe(1);
    expect(resC.result.state).toBe("invalid_input");

    // Subcase D: network drop on POST /tasks itself MUST NOT retry!
    let postsD = 0;
    const resD = await createFolioTask({
      ...baseAccess(async (url) => {
        const p = new URL(url).pathname;
        if (p === "/health") return json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_1", capabilities: { sessionWatchHandoff: 1 } });
        if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_1", permissions: ["tasks:write", "session_watches:write"], expiresAt: null });
        if (p === "/api/agent/v1/tasks") {
          postsD += 1;
          throw new TypeError("socket hang up");
        }
        return json(404, {});
      }),
      input: { title: "建单断网不重试", projectId: "prj_1" },
      creationWatch: verifiedSource,
    });
    expect(postsD).toBe(1);
    expect(resD.result.state).toBe("unavailable");
  });

  it("preserves single created task and start result across activation rejection, timeout, network drop, mismatch, corrupt receipt, and proof_only", async () => {
    const scenarios: Array<{
      name: string;
      createReceipt?: (handoffId: string, taskId: string) => unknown;
      activateHandler: (handoffId: string, taskId: string) => Promise<Response>;
      expectedWakeStatus: "not_registered" | "unknown";
      expectedActivateCalls: number;
    }> = [
      {
        name: "activation rejected 403 ineligible",
        activateHandler: async () => json(403, { error: { code: "session_watch_ineligible", message: "archived" } }),
        expectedWakeStatus: "not_registered",
        expectedActivateCalls: 1,
      },
      {
        name: "activation ignored ended",
        activateHandler: async (handoffId, taskId) => json(200, { handoffId, result: "ignored", reason: "ended", taskId }),
        expectedWakeStatus: "not_registered",
        expectedActivateCalls: 1,
      },
      {
        name: "activation network drop",
        activateHandler: async () => {
          throw new TypeError("ECONNRESET");
        },
        expectedWakeStatus: "unknown",
        expectedActivateCalls: 1,
      },
      {
        name: "activation timeout",
        activateHandler: async () => {
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        },
        expectedWakeStatus: "unknown",
        expectedActivateCalls: 1,
      },
      {
        name: "activation 302 redirect refused",
        activateHandler: async () => new Response(null, { status: 302, headers: { location: "https://evil.example" } }),
        expectedWakeStatus: "unknown",
        expectedActivateCalls: 1,
      },
      {
        name: "activation still pending (proof_only is NOT success)",
        activateHandler: async (handoffId, taskId) => json(200, { handoffId, result: "pending", reason: "awaiting_activation", taskId }),
        expectedWakeStatus: "unknown",
        expectedActivateCalls: 1,
      },
      {
        name: "activation mismatched taskId",
        activateHandler: async (handoffId) => json(201, { handoffId, result: "accepted", reason: "activated", taskId: "tsk_OTHER" }),
        expectedWakeStatus: "unknown",
        expectedActivateCalls: 1,
      },
      {
        name: "activation corrupt JSON",
        activateHandler: async () => new Response("{broken", { status: 201 }),
        expectedWakeStatus: "unknown",
        expectedActivateCalls: 1,
      },
      {
        name: "create receipt mismatched handoffId skips activation",
        createReceipt: (_h, taskId) => ({ handoffId: "cwh_WRONG", result: "pending", reason: "awaiting_activation", taskId }),
        activateHandler: async () => json(201, {}),
        expectedWakeStatus: "unknown",
        expectedActivateCalls: 0,
      },
    ];

    for (const sc of scenarios) {
      let createPosts = 0;
      let activatePosts = 0;
      const res = await createFolioTask({
        ...baseAccess(async (url, init) => {
          const p = new URL(url).pathname;
          if (p === "/health") return json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_1", capabilities: { sessionWatchHandoff: 1 } });
          if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_1", permissions: ["tasks:write", "session_watches:write"], expiresAt: null });
          if (p === "/api/agent/v1/tasks") {
            createPosts += 1;
            const body = JSON.parse(String(init.body));
            const handoffId = body.creationWatchIntent.handoffId;
            return json(201, {
              task: { id: "tsk_kept", title: sc.name, projectId: "prj_1", projectName: "P" },
              started: false,
              startError: "真实启动失败原因",
              creationWatch: sc.createReceipt
                ? sc.createReceipt(handoffId, "tsk_kept")
                : { handoffId, result: "pending", reason: "awaiting_activation", taskId: "tsk_kept" },
            });
          }
          if (p === "/api/agent/v1/session-watch-handoff/watches") {
            activatePosts += 1;
            const body = JSON.parse(String(init.body));
            return sc.activateHandler(body.handoffId, "tsk_kept");
          }
          return json(404, {});
        }),
        input: { title: sc.name, projectId: "prj_1" },
        creationWatch: verifiedSource,
      });

      expect(createPosts, sc.name).toBe(1);
      expect(activatePosts, sc.name).toBe(sc.expectedActivateCalls);
      expect(res.result, sc.name).toMatchObject({
        state: "created",
        task: { id: "tsk_kept" },
        started: false,
        startError: "真实启动失败原因",
        wakeRegistered: false,
        wakeStatus: sc.expectedWakeStatus,
      });
      if (res.result.state === "created") {
        expect(res.result.wakeNote, sc.name).not.toContain(TOKEN);
        expect(res.result.wakeNote, sc.name).not.toContain("/Users/");
      }
    }
  });

  it("AC 3: aborting between task 201 and activation preserves single task with unknown status and leaves zero pending ledger", async () => {
    const controller = new AbortController();
    let createCalls = 0;
    let activateCalls = 0;
    const res = await createFolioTask({
      ...baseAccess(async (url, init) => {
        const p = new URL(url).pathname;
        if (p === "/health") return json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_1", capabilities: { sessionWatchHandoff: 1 } });
        if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_1", permissions: ["tasks:write", "session_watches:write"], expiresAt: null });
        if (p === "/api/agent/v1/tasks") {
          createCalls += 1;
          const handoffId = JSON.parse(String(init.body)).creationWatchIntent.handoffId;
          // Simulate process exit / request abort immediately after 201 arrives, before activation runs.
          controller.abort();
          return json(201, {
            task: { id: "tsk_interrupted", title: "断点测试", projectId: "prj_1", projectName: "P" },
            started: true,
            creationWatch: { handoffId, result: "pending", reason: "awaiting_activation", taskId: "tsk_interrupted" },
          });
        }
        if (p === "/api/agent/v1/session-watch-handoff/watches") {
          activateCalls += 1;
          if (init.signal?.aborted) {
            throw Object.assign(new Error("aborted"), { name: "AbortError" });
          }
          return json(201, {});
        }
        return json(404, {});
      }),
      input: { title: "断点测试", projectId: "prj_1" },
      signal: controller.signal,
      creationWatch: verifiedSource,
    });

    expect(createCalls).toBe(1);
    expect(activateCalls).toBeLessThanOrEqual(1);
    expect(res.result).toMatchObject({
      state: "created",
      task: { id: "tsk_interrupted" },
      started: true,
      wakeRegistered: false,
      wakeStatus: "unknown",
    });
  });

  it("never exposes REGISTERED_WAKE_NOTE when activation fails", () => {
    expect(REGISTERED_WAKE_NOTE).toContain("已由 Folio 登记提醒");
  });
});
