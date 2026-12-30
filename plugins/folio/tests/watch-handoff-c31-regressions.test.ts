import { describe, expect, it } from "vitest";
import { buildFolioTools, buildShortcutTool } from "../server/agent-tools.js";
import { createFolioTask } from "../server/create.js";
import { createTaskWithWake } from "../server/create-flow.js";
import type { FetchLike } from "../server/probe.js";
import type { FolioTemplateShortcut } from "../shared/template-shortcuts.js";

const NOW = () => new Date("2026-12-30T17:30:00.000Z");

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function absentFile(): () => Promise<string> {
  return () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
}

describe("#C31 & #C32 regressions: strict source-to-API pairing, max-1-POST create, and bounded host lookup", () => {
  it("#C31-1A & #C31-1B: refuses personal config display-only token and unpaired FOLIO_PLUGIN_TOKEN against site B (0 bearer requests)", async () => {
    const bearerCalls: Array<{ url: string; auth: string }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const auth = new Headers(init.headers).get("authorization") ?? "";
      if (auth) bearerCalls.push({ url, auth });
      if (url.endsWith("/health")) {
        return json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_B", capabilities: { sessionWatchHandoff: 1 } });
      }
      return json(200, {});
    };

    // #C31-1A: personal config baseUrl=A and savedUrl=A, but FOLIO_PLUGIN_HEALTH_URL redirects API to B.
    const configDisplayMismatch = await createFolioTask({
      savedUrl: "https://site-a.example",
      savedHealthUrl: "",
      savedToken: "",
      env: { FOLIO_PLUGIN_HEALTH_URL: "https://site-b.example" },
      readFile: async () => JSON.stringify({ baseUrl: "https://site-a.example", token: "desk_token_A" }),
      fetchImpl,
      now: NOW,
      input: { title: "禁止跨站配置令牌", projectId: "prj_1" },
      creationWatch: { serverId: "srv_1", paseoAgentId: "ag_1" },
    });
    expect(configDisplayMismatch.result.state).toBe("unavailable");
    expect(bearerCalls).toHaveLength(0);

    // #C31-1B: FOLIO_PLUGIN_TOKEN without paired URL env switched to saved site B (empty savedToken).
    const unpairedEnvNoSaved = await createFolioTask({
      savedUrl: "https://site-b.example",
      savedHealthUrl: "",
      savedToken: "",
      env: { FOLIO_PLUGIN_TOKEN: "desk_plugin_env_A" },
      readFile: absentFile(),
      fetchImpl,
      now: NOW,
      input: { title: "禁止未配对插件环境令牌跨站", projectId: "prj_1" },
      creationWatch: { serverId: "srv_1", paseoAgentId: "ag_1" },
    });
    expect(unpairedEnvNoSaved.result.state).toBe("unavailable");
    expect(bearerCalls).toHaveLength(0);

    // #C31-1B variant: FOLIO_PLUGIN_TOKEN without paired URL env even when saved site B has its own token.
    const unpairedEnvWithSaved = await createFolioTask({
      savedUrl: "https://site-b.example",
      savedHealthUrl: "",
      savedToken: "desk_saved_B",
      env: { FOLIO_PLUGIN_TOKEN: "desk_plugin_env_A" },
      readFile: absentFile(),
      fetchImpl,
      now: NOW,
      input: { title: "禁止未配对环境令牌覆盖保存站点", projectId: "prj_1" },
      creationWatch: { serverId: "srv_1", paseoAgentId: "ag_1" },
    });
    expect(unpairedEnvWithSaved.result.state).toBe("unavailable");
    expect(bearerCalls).toHaveLength(0);
  });

  it("#C31-2 & #C32: strictly max 1 POST /tasks on nested contradictory 400, plain 400, and unknown token permissions", async () => {
    // Case 1: nested contradictory 400 (`error.details.task.id` + `started: true`) -> 1 POST only, returns unexpected.
    let nestedPosts = 0;
    const nestedRes = await createFolioTask({
      savedUrl: "https://folio.example",
      savedHealthUrl: "",
      savedToken: "desk_tok",
      env: {},
      readFile: absentFile(),
      fetchImpl: async (url) => {
        const p = new URL(url).pathname;
        if (p === "/health") {
          return json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_1", capabilities: { sessionWatchHandoff: 1 } });
        }
        if (p === "/api/agent/v1/token") {
          return json(200, { kind: "client", id: "tok_1", permissions: ["tasks:write", "session_watches:write"], expiresAt: null });
        }
        if (p === "/api/agent/v1/tasks") {
          nestedPosts += 1;
          return json(400, {
            error: {
              code: "bad_field",
              message: "creationWatchIntent not allowed",
              details: { task: { id: "tsk_1" }, started: true },
            },
          });
        }
        return json(404, {});
      },
      now: NOW,
      input: { title: "嵌套矛盾回包", projectId: "prj_1" },
      creationWatch: { serverId: "srv_1", paseoAgentId: "ag_1" },
    });
    expect(nestedPosts).toBe(1);
    expect(nestedRes.result.state).toBe("unexpected");
    if (nestedRes.result.state === "unexpected") {
      expect(nestedRes.result.message).toContain("核对");
    }

    // Case 2 (#C32): plain 400 `creationWatchIntent not allowed` without task fields STILL makes only 1 POST (no retry branch).
    let plain400Posts = 0;
    const plain400Res = await createFolioTask({
      savedUrl: "https://folio.example",
      savedHealthUrl: "",
      savedToken: "desk_tok",
      env: {},
      readFile: absentFile(),
      fetchImpl: async (url) => {
        const p = new URL(url).pathname;
        if (p === "/health") {
          return json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_1", capabilities: { sessionWatchHandoff: 1 } });
        }
        if (p === "/api/agent/v1/token") {
          return json(200, { kind: "client", id: "tok_1", permissions: ["tasks:write", "session_watches:write"], expiresAt: null });
        }
        if (p === "/api/agent/v1/tasks") {
          plain400Posts += 1;
          return json(400, {
            error: { code: "bad_field", message: "creationWatchIntent not allowed" },
          });
        }
        return json(404, {});
      },
      now: NOW,
      input: { title: "禁止按错误文案降级重发", projectId: "prj_1" },
      creationWatch: { serverId: "srv_1", paseoAgentId: "ag_1" },
    });
    expect(plain400Posts).toBe(1);
    expect(plain400Res.result.state).toBe("invalid_input");

    // Case 3 (#C32): unknown permission (/api/agent/v1/token returns 500) -> plain create from the start (1 POST, no intent).
    const unknownPermPayloads: Array<Record<string, unknown>> = [];
    const unknownPermRes = await createFolioTask({
      savedUrl: "https://folio.example",
      savedHealthUrl: "",
      savedToken: "desk_tok",
      env: {},
      readFile: absentFile(),
      fetchImpl: async (url, init) => {
        const p = new URL(url).pathname;
        if (p === "/health") {
          return json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_1", capabilities: { sessionWatchHandoff: 1 } });
        }
        if (p === "/api/agent/v1/token") {
          return json(500, { error: { code: "internal", message: "boom" } });
        }
        if (p === "/api/agent/v1/tasks") {
          unknownPermPayloads.push(JSON.parse(String(init.body)));
          return json(201, {
            task: { id: "tsk_plain_1", title: "权限不明普通建单", projectId: "prj_1", projectName: "P" },
            started: true,
          });
        }
        return json(404, {});
      },
      now: NOW,
      input: { title: "权限不明普通建单", projectId: "prj_1" },
      creationWatch: { serverId: "srv_1", paseoAgentId: "ag_1" },
    });
    expect(unknownPermPayloads).toHaveLength(1);
    expect(unknownPermPayloads[0]!.creationWatchIntent).toBeUndefined();
    expect(unknownPermRes.result).toMatchObject({
      state: "created",
      task: { id: "tsk_plain_1" },
      started: true,
      wakeRegistered: false,
      wakeStatus: "not_registered",
    });
  });

  it("#C31 gap: hanging hosts.list() on first call times out boundedly in folio_create_task and shortcut tools and falls back to plain create", async () => {
    let hostCalls = 0;
    const hangingPaseo = {
      hosts: {
        list: () => {
          hostCalls += 1;
          return new Promise<never>(() => {});
        },
      },
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { id: "ag_live", archivedAt: null, background: false, labels: {} } }),
        }),
      },
    };

    const postedBodies: Array<Record<string, unknown>> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const p = new URL(url).pathname;
      if (p === "/health") {
        return json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_1", capabilities: { sessionWatchHandoff: 1 } });
      }
      if (p === "/api/agent/v1/projects") {
        return json(200, { projects: [{ id: "prj_1", name: "Demo", isDefault: true }] });
      }
      if (p === "/api/agent/v1/templates") {
        return json(200, { templates: [{ id: "tpl_1", name: "标准流程" }] });
      }
      if (p === "/api/agent/v1/tasks") {
        postedBodies.push(JSON.parse(String(init.body)));
        return json(201, {
          task: { id: `tsk_hung_${postedBodies.length}`, title: "宿主查询超时建单", projectId: "prj_1", projectName: "Demo" },
          started: true,
        });
      }
      return json(404, {});
    };

    const deps = {
      hostLookupTimeoutMs: 60,
      loadMeta: async () => ({
        site: { state: "online" as const, url: "https://folio.example", healthUrl: "https://folio.example", urlSource: "settings" as const, demo: false, sdk: "0.22.1", message: "", checkedAt: NOW().toISOString() },
        meta: { state: "ready" as const, projects: [], templates: [] },
      }),
      createTask: (
        input: Parameters<typeof createTaskWithWake>[1],
        signal?: AbortSignal,
        paseo?: unknown,
        trustedCaller?: { agentId: string; background?: boolean; hostId?: string; hostLookupAttempted?: boolean },
      ) =>
        createTaskWithWake(
          {
            createTask: (req, reqSignal, creationWatch) =>
              createFolioTask({
                savedUrl: "https://folio.example",
                savedHealthUrl: "",
                savedToken: "desk_tok",
                env: {},
                readFile: absentFile(),
                fetchImpl,
                now: NOW,
                input: req,
                signal: reqSignal,
                creationWatch,
              }),
          },
          input,
          { signal, paseo, trustedToolCaller: true, trustedCaller },
        ),
      appendTimelineCard: async () => undefined,
    };

    const tools = buildFolioTools(deps);
    const createTool = tools.find((t) => t.name === "folio_create_task")!;
    const t0 = Date.now();
    const res1 = await createTool.execute(
      { title: "宿主挂起建单1", projectId: "prj_1" },
      { agent: { id: "ag_live", cwd: "/tmp/ws", background: false }, paseo: hangingPaseo } as never,
    );
    const elapsed1 = Date.now() - t0;

    expect(elapsed1).toBeLessThan(1_000);
    expect(hostCalls).toBe(1); // Called once, NOT waited twice inside verifyTrustedToolCaller!
    expect(res1.isError).not.toBe(true);
    expect(res1.structuredContent).toMatchObject({
      state: "created",
      taskId: "tsk_hung_1",
      started: true,
      wakeRegistered: false,
      wakeStatus: "not_registered",
    });

    const shortcut: FolioTemplateShortcut = {
      id: "sc_1",
      enabled: true,
      toolName: "folio_start_demo",
      templateId: "tpl_1",
      templateName: "标准流程",
      defaultProjectId: "prj_1",
      autoStart: true,
      triggerHint: "",
      slashCommand: "",
    };
    const shortcutTool = buildShortcutTool(shortcut, deps);
    const t1 = Date.now();
    const res2 = await shortcutTool.execute(
      { title: "宿主挂起建单2" },
      { agent: { id: "ag_live", cwd: "/tmp/ws", background: false }, paseo: hangingPaseo } as never,
    );
    const elapsed2 = Date.now() - t1;

    expect(elapsed2).toBeLessThan(1_000);
    expect(hostCalls).toBe(2);
    expect(res2.isError).not.toBe(true);
    expect(res2.structuredContent).toMatchObject({
      state: "created",
      taskId: "tsk_hung_2",
      started: true,
      wakeRegistered: false,
      wakeStatus: "not_registered",
    });
    expect(postedBodies).toHaveLength(2);
    expect(postedBodies[0]!.creationWatchIntent).toBeUndefined();
    expect(postedBodies[1]!.creationWatchIntent).toBeUndefined();
  });
});
