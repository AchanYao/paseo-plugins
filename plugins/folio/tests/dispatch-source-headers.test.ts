import { describe, expect, it } from "vitest";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { createSelectionDraftStore, selectionSourceFields } from "../client/chat-selection.js";
import { panelSourceFields, slashSourceFields } from "../client/create-logic.js";
import { createSlashCommandSync, type SlashCommandContribution } from "../client/template-shortcuts-logic.js";
import { buildFolioTools, buildShortcutTool } from "../server/agent-tools.js";
import {
  buildDispatchSourceHeaders,
  createFolioTask,
  FOLIO_SOURCE_AGENT_HEADER,
  FOLIO_SOURCE_SERVER_HEADER,
  loadFolioCreateMeta,
  type AccessInput,
} from "../server/create.js";
import { createTaskWithWake } from "../server/create-flow.js";
import { applyHostIdentity, readHostIdentity } from "../server/host.js";
import type { FetchLike } from "../server/probe.js";
import type { FolioCreateTaskInput } from "../shared/contract.js";
import { formatTaskSource } from "../shared/source.js";

const NOW = () => new Date("2026-12-25T04:00:00.000Z");
const TOKEN = "folio-dispatch-source-secret-token";

const PROJECTS = [
  {
    id: "prj_default",
    name: "默认项目",
    summary: "",
    isDefault: true,
    defaultTemplateId: "tpl_std",
    defaultCwd: "",
  },
];
const TEMPLATES = [{ id: "tpl_std", name: "标准流程" }];

type RecordedCall = {
  method: string;
  path: string;
  headers: Headers;
  body: Record<string, unknown> | null;
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function createMockSite(postStatus = 201, postBody?: unknown): { calls: RecordedCall[]; fetchImpl: FetchLike } {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const parsedUrl = new URL(url);
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({
      method: init.method ?? "GET",
      path: parsedUrl.pathname,
      headers: new Headers(init.headers),
      body,
    });
    if (parsedUrl.pathname === "/health") {
      return json(200, { ok: true, demo: false, sdk: "0.22.0" });
    }
    if (parsedUrl.pathname === "/api/agent/v1/projects") {
      return json(200, { projects: PROJECTS });
    }
    if (parsedUrl.pathname === "/api/agent/v1/templates") {
      return json(200, { templates: TEMPLATES });
    }
    if (parsedUrl.pathname === "/api/agent/v1/tasks" && init.method === "POST") {
      if (postStatus !== 201) {
        return json(postStatus, postBody ?? { error: { code: "bad_request", message: "invalid" } });
      }
      return json(
        201,
        postBody ?? {
          task: {
            id: `tsk_${calls.length}`,
            title: String(body?.title ?? ""),
            projectId: String(body?.projectId ?? "prj_default"),
            projectName: "默认项目",
          },
          started: true,
        },
      );
    }
    return json(404, { error: { code: "not_found", message: "missing" } });
  };
  return { calls, fetchImpl };
}

function baseAccess(fetchImpl: FetchLike, overrides: Partial<AccessInput> = {}): AccessInput {
  return {
    savedUrl: "https://folio.example",
    savedHealthUrl: "",
    savedToken: TOKEN,
    env: {},
    now: NOW,
    timeoutMs: 1_000,
    fetchImpl,
    ...overrides,
  };
}

function noopWakeService() {
  return {
    registerWatch: async () => ({ registered: false, note: "test" }),
  };
}

function createServerCreateFn(fetchImpl: FetchLike, daemonPaseo: unknown) {
  return async (input: FolioCreateTaskInput, signal?: AbortSignal) => {
    const enriched = applyHostIdentity(input, await readHostIdentity(daemonPaseo));
    return createTaskWithWake(
      {
        createTask: (taskInput, reqSignal) =>
          createFolioTask({ ...baseAccess(fetchImpl), input: taskInput, signal: reqSignal }),
        wakeService: noopWakeService(),
      },
      enriched,
      { signal, paseo: null, trustedToolCaller: false },
    );
  };
}

function toolContext(paseo: unknown, agentId = "agt_tool_1", cwd = "/work/repo"): AgentToolContext {
  return {
    agent: {
      id: agentId,
      workspaceId: "wks_1",
      parentAgentId: null,
      provider: "codex",
      cwd,
      title: "工具对话",
      background: false,
      metadata: {},
    },
    paseo: paseo as never,
    notifications: {} as never,
    signal: new AbortController().signal,
  };
}

describe("buildDispatchSourceHeaders", () => {
  it("exports canonical header names matching Folio server contract", () => {
    expect(FOLIO_SOURCE_SERVER_HEADER).toBe("x-folio-source-server-id");
    expect(FOLIO_SOURCE_AGENT_HEADER).toBe("x-folio-source-agent-id");
  });

  it("keeps trimmed printable non-whitespace ASCII values up to 200 chars", () => {
    const maxHost = "h".repeat(200);
    const maxAgent = "a".repeat(200);
    expect(buildDispatchSourceHeaders({ hostId: `  ${maxHost}  `, agentId: ` ${maxAgent} ` })).toEqual({
      "x-folio-source-server-id": maxHost,
      "x-folio-source-agent-id": maxAgent,
    });
    expect(buildDispatchSourceHeaders({ hostId: "srv_mac-01:abc", agentId: "agt_123-xyz" })).toEqual({
      "x-folio-source-server-id": "srv_mac-01:abc",
      "x-folio-source-agent-id": "agt_123-xyz",
    });
  });

  it("omits missing, blank, internal-whitespace, oversized, control-char and non-ASCII values", () => {
    const invalidValues: Array<string | undefined> = [
      undefined,
      "",
      "   ",
      "\t\n",
      "srv bad",
      "srv\t1",
      "srv\r\n1",
      "srv\u00001",
      "srv\u001f1",
      "srv\u007f1",
      "srv\u00801",
      "主机-1",
      "srv-🚀",
      "srv\u200b1",
      "x".repeat(201),
    ];
    for (const value of invalidValues) {
      expect(buildDispatchSourceHeaders({ hostId: value, agentId: value }), String(value)).toEqual({});
    }
  });

  it("sanitizes hostId and agentId independently", () => {
    expect(buildDispatchSourceHeaders({ hostId: "中文主机", agentId: "agt_ok" })).toEqual({
      "x-folio-source-agent-id": "agt_ok",
    });
    expect(buildDispatchSourceHeaders({ hostId: "srv_ok", agentId: "bad\nagent" })).toEqual({
      "x-folio-source-server-id": "srv_ok",
    });
  });
});

describe("createFolioTask source header scoping and compatibility", () => {
  it("sends source headers only on POST /api/agent/v1/tasks and never on health, projects, or templates", async () => {
    const { calls, fetchImpl } = createMockSite();
    const meta = await loadFolioCreateMeta(baseAccess(fetchImpl));
    expect(meta.meta.state).toBe("ready");

    const outcome = await createFolioTask({
      ...baseAccess(fetchImpl),
      input: {
        title: "默认项目自动落位",
        templateId: "tpl_std",
        verifyTemplateExists: true,
        hostId: "srv_mac",
        hostLabel: "Mac",
        agentId: "agt_mac_1",
        workspaceId: "wks_1",
        workspacePath: "/work/repo",
      },
    });
    expect(outcome.result.state).toBe("created");
    expect(outcome.result.state === "created" && outcome.result.task.projectId).toBe("prj_default");

    const readCalls = calls.filter((call) => call.method === "GET");
    expect(readCalls.map((call) => call.path)).toEqual([
      "/health",
      "/api/agent/v1/projects",
      "/api/agent/v1/templates",
      "/health",
      "/api/agent/v1/projects",
      "/api/agent/v1/templates",
    ]);
    for (const readCall of readCalls) {
      expect(readCall.headers.has(FOLIO_SOURCE_SERVER_HEADER), readCall.path).toBe(false);
      expect(readCall.headers.has(FOLIO_SOURCE_AGENT_HEADER), readCall.path).toBe(false);
    }

    const postCalls = calls.filter((call) => call.method === "POST" && call.path === "/api/agent/v1/tasks");
    expect(postCalls).toHaveLength(1);
    const post = postCalls[0]!;
    expect(post.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(post.headers.get("accept")).toBe("application/json");
    expect(post.headers.get("content-type")).toBe("application/json");
    expect(post.headers.get(FOLIO_SOURCE_SERVER_HEADER)).toBe("srv_mac");
    expect(post.headers.get(FOLIO_SOURCE_AGENT_HEADER)).toBe("agt_mac_1");
    expect(post.body?.projectId).toBe("prj_default");
    expect(post.body?.description).toBe(
      formatTaskSource({
        agentId: "agt_mac_1",
        hostId: "srv_mac",
        hostLabel: "Mac",
        workspaceId: "wks_1",
        workspaceDirectory: "/work/repo",
      }),
    );
    expect(JSON.stringify(outcome)).not.toContain(TOKEN);
  });

  it("omits invalid or non-ASCII headers without throwing or blocking legacy server creation", async () => {
    const { calls, fetchImpl } = createMockSite(201, {
      task: { id: "tsk_legacy", title: "旧版兼容", projectId: "prj_default", projectName: "默认项目" },
      started: false,
      startError: "",
    });
    const outcome = await createFolioTask({
      ...baseAccess(fetchImpl),
      input: {
        title: "旧版兼容",
        projectId: "prj_default",
        hostId: "主机 🚀",
        agentId: "bad agent\nid",
      },
    });
    expect(outcome.result.state).toBe("created");
    const post = calls.find((call) => call.method === "POST")!;
    expect(post.headers.has(FOLIO_SOURCE_SERVER_HEADER)).toBe(false);
    expect(post.headers.has(FOLIO_SOURCE_AGENT_HEADER)).toBe(false);
    expect(JSON.stringify(outcome)).not.toContain(TOKEN);
  });

  it("does not leak the token in error responses when POST fails", async () => {
    const { fetchImpl } = createMockSite(500, { error: { code: "internal", message: "boom" } });
    const outcome = await createFolioTask({
      ...baseAccess(fetchImpl),
      input: { title: "错误检查", projectId: "prj_default", hostId: "srv_mac", agentId: "agt_1" },
    });
    expect(outcome.result.state).toBe("unavailable");
    expect(JSON.stringify(outcome)).not.toContain(TOKEN);
  });
});

describe("all 5 creation entry points propagate source headers end-to-end", () => {
  const macDaemon = { hosts: { list: async () => ({ self: { serverId: "srv_mac", label: "Mac" } }) } };
  const winDaemon = { hosts: { list: async () => ({ self: { serverId: "srv_win", label: "Windows" } }) } };

  it("1. /folio slash command propagates hostId and agentId (falling back to daemon self.serverId)", async () => {
    const { calls, fetchImpl } = createMockSite();
    const createViaRpc = createServerCreateFn(fetchImpl, macDaemon);
    await createViaRpc({
      title: "斜杠建单",
      autoStart: true,
      wakeOnComplete: true,
      ...slashSourceFields({
        agent: { id: "agt_slash", title: "会话" },
        workspace: { id: "wks_1", directory: "/work/repo" },
      }),
    });
    const post = calls.find((call) => call.method === "POST")!;
    expect(post.headers.get(FOLIO_SOURCE_SERVER_HEADER)).toBe("srv_mac");
    expect(post.headers.get(FOLIO_SOURCE_AGENT_HEADER)).toBe("agt_slash");
  });

  it("2. template shortcut slash command propagates hostId and agentId", async () => {
    const { calls, fetchImpl } = createMockSite();
    const createViaRpc = createServerCreateFn(fetchImpl, winDaemon);
    const registered: SlashCommandContribution[] = [];
    const sync = createSlashCommandSync({
      addSlashCommand: (cmd) => {
        registered.push(cmd);
        return () => {};
      },
    });
    sync.apply([
      {
        id: "sc_1",
        toolName: "folio_design",
        slashCommand: "design-page",
        templateId: "tpl_std",
        templateName: "标准流程",
        triggerHint: "设计",
        defaultProjectId: "",
        autoStart: true,
      },
    ]);
    await registered[0]!.onSubmit({
      args: "快捷模板建单",
      agent: { id: "agt_shortcut", hostId: "srv_win", title: "Win 会话" },
      workspace: { id: "wks_w", hostId: "srv_win", directory: "C:\\work\\repo" },
      workspaceLayout: { open: () => {} },
      rpc: async (_def: unknown, payload: unknown) => createViaRpc(payload as FolioCreateTaskInput),
    } as never);
    const post = calls.find((call) => call.method === "POST")!;
    expect(post.headers.get(FOLIO_SOURCE_SERVER_HEADER)).toBe("srv_win");
    expect(post.headers.get(FOLIO_SOURCE_AGENT_HEADER)).toBe("agt_shortcut");
    const reads = calls.filter((call) => call.method === "GET");
    for (const read of reads) {
      expect(read.headers.has(FOLIO_SOURCE_SERVER_HEADER)).toBe(false);
      expect(read.headers.has(FOLIO_SOURCE_AGENT_HEADER)).toBe(false);
    }
  });

  it("3. create side panel sends hostId+agentId with active chat and hostId-only without one", async () => {
    const { calls, fetchImpl } = createMockSite();
    const createViaRpc = createServerCreateFn(fetchImpl, macDaemon);
    const workspace = { id: "wks_1", hostId: "srv_mac", name: "repo", directory: "/work/repo" };

    await createViaRpc({
      title: "侧栏有会话",
      projectId: "prj_default",
      ...panelSourceFields({
        host: { id: "srv_mac", label: "Mac" },
        workspace,
        conversationAgentId: "agt_panel",
        agentTitle: "侧栏对话",
      }),
    });
    await createViaRpc({
      title: "侧栏无会话",
      projectId: "prj_default",
      ...panelSourceFields({
        host: { id: "srv_mac", label: "Mac" },
        workspace,
        conversationAgentId: null,
        agentTitle: null,
      }),
    });

    const posts = calls.filter((call) => call.method === "POST");
    expect(posts).toHaveLength(2);
    expect(posts[0]!.headers.get(FOLIO_SOURCE_SERVER_HEADER)).toBe("srv_mac");
    expect(posts[0]!.headers.get(FOLIO_SOURCE_AGENT_HEADER)).toBe("agt_panel");
    expect(posts[1]!.headers.get(FOLIO_SOURCE_SERVER_HEADER)).toBe("srv_mac");
    expect(posts[1]!.headers.has(FOLIO_SOURCE_AGENT_HEADER)).toBe(false);
  });

  it("4. chat selection Add Folio preserves locked cross-host source headers", async () => {
    const { calls, fetchImpl } = createMockSite();
    const createViaRpc = createServerCreateFn(fetchImpl, macDaemon);
    const store = createSelectionDraftStore();
    const draft = store.save({
      host: { id: "srv_win_locked", label: "Windows" },
      workspaceId: "wks_win",
      workspace: { id: "wks_win", hostId: "srv_win_locked", name: "app", directory: "D:\\app", branch: "main" },
      agentId: "agt_sel",
      agent: { id: "agt_sel", title: "划词会话" },
      selection: {
        text: "修复多宿主机默认分发落位",
        role: "assistant",
        messageId: "msg_1",
        streamMessageId: null,
        rowId: null,
      },
    });
    await createViaRpc({
      title: draft.title,
      description: draft.description,
      projectId: "prj_default",
      ...selectionSourceFields(draft.source, { id: "wks_mac_other", directory: "/other" }),
    });
    const post = calls.find((call) => call.method === "POST")!;
    expect(post.headers.get(FOLIO_SOURCE_SERVER_HEADER)).toBe("srv_win_locked");
    expect(post.headers.get(FOLIO_SOURCE_AGENT_HEADER)).toBe("agt_sel");
  });

  it("5. folio_create_task and buildShortcutTool send hostId+agentId and fall back cleanly when hosts.list fails", async () => {
    const { calls, fetchImpl } = createMockSite();
    const deps = {
      loadMeta: () => loadFolioCreateMeta(baseAccess(fetchImpl)),
      createTask: (input: FolioCreateTaskInput, signal?: AbortSignal) =>
        createTaskWithWake(
          {
            createTask: (taskInput, reqSignal) =>
              createFolioTask({ ...baseAccess(fetchImpl), input: taskInput, signal: reqSignal }),
            wakeService: noopWakeService(),
          },
          input,
          { signal, paseo: null, trustedToolCaller: true },
        ),
    };
    const [, createTool] = buildFolioTools(deps);
    const shortcutTool = buildShortcutTool(
      {
        id: "sc_tool",
        enabled: true,
        toolName: "folio_page_design",
        templateId: "tpl_std",
        templateName: "标准流程",
        triggerHint: "页面设计",
        slashCommand: "",
        defaultProjectId: "",
        autoStart: true,
      },
      deps,
    );

    await createTool!.execute({ title: "工具建单" }, toolContext(macDaemon, "agt_create_tool"));
    await shortcutTool.execute({ title: "快捷工具建单" }, toolContext(winDaemon, "agt_shortcut_tool"));
    await createTool!.execute(
      { title: "宿主机查询失败兜底" },
      toolContext(
        {
          hosts: {
            list: async () => {
              throw new Error("daemon unavailable");
            },
          },
        },
        "agt_fallback_tool",
      ),
    );

    const posts = calls.filter((call) => call.method === "POST");
    expect(posts).toHaveLength(3);
    expect(posts[0]!.headers.get(FOLIO_SOURCE_SERVER_HEADER)).toBe("srv_mac");
    expect(posts[0]!.headers.get(FOLIO_SOURCE_AGENT_HEADER)).toBe("agt_create_tool");
    expect(posts[1]!.headers.get(FOLIO_SOURCE_SERVER_HEADER)).toBe("srv_win");
    expect(posts[1]!.headers.get(FOLIO_SOURCE_AGENT_HEADER)).toBe("agt_shortcut_tool");
    expect(posts[2]!.headers.has(FOLIO_SOURCE_SERVER_HEADER)).toBe(false);
    expect(posts[2]!.headers.get(FOLIO_SOURCE_AGENT_HEADER)).toBe("agt_fallback_tool");
  });
});
