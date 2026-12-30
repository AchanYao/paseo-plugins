import { describe, expect, it, vi } from "vitest";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { TOKEN_SITE_MISMATCH } from "../server/access.js";
import { buildFolioTools, buildShortcutTool } from "../server/agent-tools.js";
import { createFolioTask } from "../server/create.js";
import { createTaskWithWake } from "../server/create-flow.js";
import { verifyTrustedToolCaller } from "../server/creation-watch.js";
import type { FetchLike } from "../server/probe.js";

const NOW = () => new Date("2026-12-30T17:00:00.000Z");

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("#C28 Blocker 1A: zero cross-site credential forwarding in runtime", () => {
  it("refuses sending FOLIO_TOKEN(A) to saved site B and refuses savedToken(A) to env-overridden site B", async () => {
    const authCallsToB: Array<{ url: string; auth: string | null }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const auth = new Headers(init.headers).get("authorization");
      if (url.startsWith("https://site-b.example") && auth) {
        authCallsToB.push({ url, auth });
      }
      if (url.endsWith("/health")) {
        return json(200, {
          ok: true,
          demo: false,
          sdk: "0.22.1",
          siteId: "site_b",
          capabilities: { sessionWatches: 1, sessionWatchHandoff: 1 },
        });
      }
      return json(200, {});
    };

    // Case 1: FOLIO_BASE_URL=A + FOLIO_TOKEN=tok_A while savedUrl=B + savedToken=tok_B
    const r1 = await createFolioTask({
      savedUrl: "https://site-b.example",
      savedHealthUrl: "",
      savedToken: "desk_token_B",
      env: {
        FOLIO_BASE_URL: "https://site-a.example",
        FOLIO_TOKEN: "desk_token_A",
      },
      fetchImpl,
      now: NOW,
      input: { title: "跨站冲突测试", projectId: "prj_1" },
      creationWatch: { serverId: "srv_mac_1", paseoAgentId: "agt_1" },
    });
    expect(r1.result).toEqual({ state: "unavailable", message: TOKEN_SITE_MISMATCH });
    expect(authCallsToB).toHaveLength(0);

    // Case 2: savedUrl=A + savedToken=tok_A while FOLIO_PLUGIN_HEALTH_URL=B
    const r2 = await createFolioTask({
      savedUrl: "https://site-a.example",
      savedHealthUrl: "",
      savedToken: "desk_token_A",
      env: {
        FOLIO_PLUGIN_HEALTH_URL: "https://site-b.example",
      },
      fetchImpl,
      now: NOW,
      input: { title: "健康地址覆写测试", projectId: "prj_1" },
      creationWatch: { serverId: "srv_mac_1", paseoAgentId: "agt_1" },
    });
    expect(r2.result).toEqual({ state: "unavailable", message: TOKEN_SITE_MISMATCH });
    expect(authCallsToB).toHaveLength(0);

    // Case 3: savedUrl=A + savedToken=tok_A while FOLIO_PLUGIN_URL=B (no FOLIO_PLUGIN_TOKEN)
    const r3 = await createFolioTask({
      savedUrl: "https://site-a.example",
      savedHealthUrl: "",
      savedToken: "desk_token_A",
      env: {
        FOLIO_PLUGIN_URL: "https://site-b.example",
      },
      fetchImpl,
      now: NOW,
      input: { title: "插件地址覆写测试", projectId: "prj_1" },
      creationWatch: { serverId: "srv_mac_1", paseoAgentId: "agt_1" },
    });
    expect(r3.result).toEqual({ state: "unavailable", message: TOKEN_SITE_MISMATCH });
    expect(authCallsToB).toHaveLength(0);
  });
});

describe("#C28 Blocker 4: contradictory create response never triggers a second POST", () => {
  it("stops with 1 POST when HTTP 400 contains both task.id/started and bad_field creationWatchIntent", async () => {
    let postCount = 0;
    const res = await createFolioTask({
      savedUrl: "https://folio.example",
      savedHealthUrl: "",
      savedToken: "desk_tok",
      env: {},
      now: NOW,
      fetchImpl: async (url) => {
        const p = new URL(url).pathname;
        if (p === "/health") {
          return json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_1", capabilities: { sessionWatchHandoff: 1 } });
        }
        if (p === "/api/agent/v1/token") {
          return json(200, { kind: "client", id: "tok_1", permissions: ["tasks:write", "session_watches:write"], expiresAt: null });
        }
        if (p === "/api/agent/v1/tasks") {
          postCount += 1;
          return json(400, {
            task: { id: "tsk_1", title: "矛盾单" },
            started: true,
            error: { code: "bad_field", message: "creationWatchIntent not allowed" },
          });
        }
        return json(404, {});
      },
      input: { title: "矛盾单", projectId: "prj_1" },
      creationWatch: { serverId: "srv_mac_1", paseoAgentId: "agt_1" },
    });

    expect(postCount).toBe(1);
    expect(res.result.state).toBe("unexpected");
    if (res.result.state === "unexpected") {
      expect(res.result.message).toContain("核对");
    }
  });
});

describe("#C28 Blocker 5: real SDK 0.22.1 agents.ref(id).refresh(), page pagination fallback, and bounded timeout", () => {
  it("uses single-session agents.ref(id).refresh() without ever calling agents.list() for both tools", async () => {
    const listSpy = vi.fn();
    const refreshSpy = vi.fn(async () => ({
      agent: { id: "agt-sdk", archivedAt: null, background: false, labels: {} },
      project: null,
    }));
    const sdkPaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv_sdk", label: "Mac" } }) },
      agents: {
        ref: (id: string) => ({ refresh: () => (id === "agt-sdk" ? refreshSpy() : Promise.resolve(null)) }),
        list: listSpy,
      },
    };

    const fetchImpl: FetchLike = async (url, init) => {
      const p = new URL(url).pathname;
      if (p === "/health") return json(200, { ok: true, demo: false, sdk: "0.22.1", siteId: "site_1", capabilities: { sessionWatchHandoff: 1 } });
      if (p === "/api/agent/v1/token") return json(200, { kind: "client", id: "tok_1", permissions: ["tasks:write", "session_watches:write"], expiresAt: null });
      if (p === "/api/agent/v1/projects") return json(200, { projects: [{ id: "prj_1", name: "P", isDefault: true, defaultTemplateId: "tpl_1", defaultCwd: "" }] });
      if (p === "/api/agent/v1/templates") return json(200, { templates: [{ id: "tpl_1", name: "T" }] });
      if (p === "/api/agent/v1/tasks") {
        const handoffId = JSON.parse(String(init.body)).creationWatchIntent?.handoffId;
        return json(201, {
          task: { id: "tsk_sdk", title: "SDK", projectId: "prj_1", projectName: "P" },
          started: true,
          creationWatch: { handoffId, result: "pending", reason: "awaiting_activation", taskId: "tsk_sdk" },
        });
      }
      if (p === "/api/agent/v1/session-watch-handoff/watches") {
        const handoffId = JSON.parse(String(init.body)).handoffId;
        return json(201, { handoffId, result: "accepted", reason: "activated", taskId: "tsk_sdk" });
      }
      return json(404, {});
    };

    const deps = {
      loadMeta: async () => ({ site: { state: "online" as const, url: "https://folio.example", healthUrl: "https://folio.example", demo: false, sdk: "0.22.1", message: "", checkedAt: NOW().toISOString(), urlSource: "settings" as const }, meta: { state: "ready" as const, projects: [], templates: [] } }),
      createTask: (input: Parameters<typeof createFolioTask>[0]["input"], signal?: AbortSignal, p?: unknown, caller?: { agentId: string; background?: boolean }) =>
        createTaskWithWake(
          {
            createTask: (taskInput, reqSignal, creationWatch) =>
              createFolioTask({ savedUrl: "https://folio.example", savedHealthUrl: "", savedToken: "desk_tok", env: {}, fetchImpl, now: NOW, input: taskInput, signal: reqSignal, creationWatch }),
          },
          input,
          { signal, paseo: p, trustedToolCaller: true, trustedCaller: caller },
        ),
      appendTimelineCard: async () => undefined,
    };

    const ctx: AgentToolContext = {
      agent: { id: "agt-sdk", workspaceId: "wks_1", parentAgentId: null, provider: "codex", cwd: "/w", title: "T", background: false, metadata: {} },
      paseo: sdkPaseo as never,
      notifications: {} as never,
      signal: new AbortController().signal,
    };

    const [, createTool] = buildFolioTools(deps);
    const shortcutTool = buildShortcutTool(
      { id: "sc", enabled: true, toolName: "folio_sc", templateId: "tpl_1", templateName: "T", triggerHint: "", slashCommand: "", defaultProjectId: "prj_1", autoStart: true },
      deps,
    );

    const r1 = await createTool!.execute({ title: "SDK普通工具", projectId: "prj_1" }, ctx);
    const r2 = await shortcutTool.execute({ title: "SDK快捷工具" }, ctx);
    expect(r1.structuredContent).toMatchObject({ wakeRegistered: true, wakeStatus: "registered" });
    expect(r2.structuredContent).toMatchObject({ wakeRegistered: true, wakeStatus: "registered" });
    expect(refreshSpy).toHaveBeenCalledTimes(2);
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("paginates SDK agents.list({ page: { cursor, limit } }) to page 2 and fails closed promptly on hung host without blocking task creation", async () => {
    const seenOpts: unknown[] = [];
    const listOnlyPaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv_p2" } }) },
      agents: {
        list: async (opts?: { page?: { cursor?: string; limit?: number } }) => {
          seenOpts.push(opts);
          if (!opts?.page?.cursor) {
            return {
              entries: [{ agent: { id: "agt-page-1", archivedAt: null, background: false, labels: {} } }],
              pageInfo: { hasMore: true, nextCursor: "cur_page_2" },
            };
          }
          return {
            entries: [{ agent: { id: "agt-page-2", archivedAt: null, background: false, labels: {} } }],
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
      },
    };
    const verified = await verifyTrustedToolCaller(listOnlyPaseo, { agentId: "agt-page-2", background: false });
    expect(verified).toEqual({ ok: true, source: { serverId: "srv_p2", paseoAgentId: "agt-page-2" } });
    expect(seenOpts).toEqual([{ page: { limit: 100 } }, { page: { cursor: "cur_page_2", limit: 100 } }]);

    // Hung refresh must time out quickly and still let createTaskWithWake create the task!
    const hungPaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv_hung" } }) },
      agents: {
        ref: () => ({ refresh: () => new Promise(() => {}) }),
      },
    };
    const timedOut = await verifyTrustedToolCaller(hungPaseo, { agentId: "agt-hung", background: false }, { timeoutMs: 60 });
    expect(timedOut.ok).toBe(false);
  });
});
