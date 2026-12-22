import { describe, expect, it } from "vitest";
import { type AgentToolContext } from "@getpaseo/plugin/server";
import { panelSourceFields, slashSourceFields } from "../client/create-logic.js";
import { buildFolioTools } from "../server/agent-tools.js";
import { createFolioTask, type AccessInput } from "../server/create.js";
import type { FetchLike } from "../server/probe.js";
import {
  composeTaskDescription,
  FOLIO_DESCRIPTION_MAX_LENGTH,
  formatTaskSource,
  type FolioTaskSource,
} from "../shared/source.js";
import type { FolioCreateMeta, FolioCreateTaskInput } from "../shared/contract.js";

const TOKEN = "folio-source-test-token";
const SITE = {
  state: "online" as const,
  url: "https://folio.example",
  healthUrl: "https://folio.example",
  demo: false,
  sdk: "0.17.1",
  message: "",
  checkedAt: "2026-01-02T03:04:05.000Z",
  urlSource: "settings" as const,
};
const META: FolioCreateMeta = {
  site: SITE,
  meta: { state: "ready", projects: [], templates: [] },
};
const SOURCE: FolioTaskSource = {
  agentId: "agent-9",
  agentTitle: "对话",
  hostId: "host-1",
  hostLabel: "Mac",
  workspaceId: "wks-1",
  workspaceName: "repo",
  workspaceBranch: "main",
  workspaceDirectory: "/work/repo",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function access(handler: FetchLike): AccessInput {
  return {
    savedUrl: "https://folio.example",
    savedHealthUrl: "",
    savedToken: TOKEN,
    env: {},
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    timeoutMs: 1_000,
    fetchImpl: handler,
  };
}

function postedTasks(): { bodies: Record<string, unknown>[]; handler: FetchLike } {
  const bodies: Record<string, unknown>[] = [];
  const handler: FetchLike = async (url, init) => {
    if (url.endsWith("/health")) return json(200, { ok: true, demo: false, sdk: "0.17.1" });
    if (url.endsWith("/api/agent/v1/tasks") && init.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(body);
      return json(201, {
        task: { id: `tsk_${bodies.length}`, title: body.title, projectId: body.projectId, projectName: "主项目" },
        started: false,
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  return { bodies, handler };
}

describe("client source fields", () => {
  it("includes the slash command's agent, host and workspace identity", () => {
    expect(
      slashSourceFields({
        agent: { id: "agent-1", hostId: "host-1", title: "聊天" },
        workspace: {
          id: "wks-1",
          hostId: "host-1",
          name: "repo",
          title: null,
          directory: "/work/repo",
          branch: "main",
        },
      }),
    ).toEqual({
      workspacePath: "/work/repo",
      agentId: "agent-1",
      agentTitle: "聊天",
      hostId: "host-1",
      workspaceId: "wks-1",
      workspaceName: "repo",
      workspaceBranch: "main",
    });
  });

  it("includes the active conversation in the panel and omits it when none is open", () => {
    const workspace = {
      id: "wks-1",
      hostId: "host-1",
      name: "repo",
      directory: "/work/repo",
      branch: null,
    };
    expect(
      panelSourceFields({
        host: { id: "host-1", label: "Mac" },
        workspace,
        conversationAgentId: "agent-2",
        agentTitle: "聊天",
      }),
    ).toEqual({
      workspacePath: "/work/repo",
      agentId: "agent-2",
      agentTitle: "聊天",
      hostId: "host-1",
      hostLabel: "Mac",
      workspaceId: "wks-1",
      workspaceName: "repo",
      workspaceBranch: undefined,
    });
    expect(
      panelSourceFields({
        host: { id: "host-1", label: "Mac" },
        workspace,
        conversationAgentId: null,
        agentTitle: "不应出现",
      }),
    ).toEqual({
      workspacePath: "/work/repo",
      agentId: undefined,
      agentTitle: undefined,
      hostId: "host-1",
      hostLabel: "Mac",
      workspaceId: "wks-1",
      workspaceName: "repo",
      workspaceBranch: undefined,
    });
  });
});

describe("creation RPC source composition", () => {
  it("appends the source block to the description without changing the title", async () => {
    const { bodies, handler } = postedTasks();
    const outcome = await createFolioTask({
      ...access(handler),
      input: {
        title: "简洁标题",
        projectId: "prj_1",
        description: "用户手填说明",
        workspacePath: "/work/repo",
        agentId: "agent-9",
        agentTitle: "对话",
        hostId: "host-1",
        hostLabel: "Mac",
        workspaceId: "wks-1",
        workspaceName: "repo",
        workspaceBranch: "main",
      },
    });
    expect(outcome.result.state).toBe("created");
    expect(bodies[0]).toEqual({
      projectId: "prj_1",
      title: "简洁标题",
      autoStart: true,
      description: `用户手填说明\n\n${formatTaskSource(SOURCE)}`,
    });
    expect(JSON.stringify(outcome)).not.toContain(TOKEN);
  });

  it("records host and workspace only when there is no active conversation", async () => {
    const { bodies, handler } = postedTasks();
    await createFolioTask({
      ...access(handler),
      input: {
        title: "仅工作区",
        projectId: "prj_1",
        workspacePath: "/work/repo",
        hostId: "host-1",
        hostLabel: "Mac",
        workspaceId: "wks-1",
      },
    });
    expect(bodies[0]?.description).toBe(
      ["Paseo 来源会话", "主机：Mac（host-1）", "工作区：wks-1", "工作区目录：/work/repo"].join("\n"),
    );
  });

  it("does not duplicate a source block that is already in the description", async () => {
    const { bodies, handler } = postedTasks();
    const existing = `已有说明\n\n${formatTaskSource(SOURCE)}`;
    await createFolioTask({
      ...access(handler),
      input: { title: "去重", projectId: "prj_1", description: existing, agentId: "agent-9", workspacePath: "/work/repo" },
    });
    expect(bodies[0]?.description).toBe(existing);
  });

  it("caps the posted description at the Folio field limit", async () => {
    const { bodies, handler } = postedTasks();
    await createFolioTask({
      ...access(handler),
      input: {
        title: "长说明",
        projectId: "prj_1",
        description: "x".repeat(25_000),
        workspacePath: "/work/repo",
        agentId: "agent-9",
      },
    });
    const description = String(bodies[0]?.description);
    expect(description.length).toBeLessThanOrEqual(FOLIO_DESCRIPTION_MAX_LENGTH);
    expect(description.endsWith(formatTaskSource({ agentId: "agent-9", workspaceDirectory: "/work/repo" }))).toBe(true);
  });
});

function toolContext(paseo: unknown, cwd = "/work/repo"): AgentToolContext {
  return {
    agent: {
      id: "agent-9",
      workspaceId: "wks-1",
      parentAgentId: null,
      provider: "codex",
      cwd,
      title: "对话",
      background: false,
      metadata: {},
    },
    paseo: paseo as never,
    notifications: {} as never,
    signal: new AbortController().signal,
  };
}

describe("agent tool source passthrough", () => {
  function createTool(calls: FolioCreateTaskInput[]) {
    const [, create] = buildFolioTools({
      loadMeta: async () => META,
      createTask: async (input) => {
        calls.push(input);
        return {
          site: SITE,
          result: {
            state: "created",
            task: { id: "tsk_1", title: input.title, projectId: input.projectId ?? "prj_1", projectName: "主项目" },
            started: true,
            startError: "",
            autoStart: input.autoStart ?? true,
            timelineWarning: "",
          },
        };
      },
    });
    return create!;
  }

  it("passes the current agent, workspace and daemon host to creation", async () => {
    const calls: FolioCreateTaskInput[] = [];
    const create = createTool(calls);
    const result = await create.execute(
      { title: "来自 Agent", description: "说明" },
      toolContext({ hosts: { list: async () => ({ self: { serverId: "host-1", label: "Mac" } }) } }),
    );
    expect(result.isError).not.toBe(true);
    expect(calls).toEqual([
      {
        title: "来自 Agent",
        projectId: undefined,
        description: "说明",
        acceptanceCriteria: undefined,
        nextAction: undefined,
        priority: undefined,
        templateId: undefined,
        autoStart: true,
        wakeOnComplete: true,
        workspacePath: "/work/repo",
        agentId: "agent-9",
        agentTitle: "对话",
        workspaceId: "wks-1",
        hostId: "host-1",
        hostLabel: "Mac",
      },
    ]);
  });

  it("still creates the task when the host directory is unavailable", async () => {
    const calls: FolioCreateTaskInput[] = [];
    const create = createTool(calls);
    const result = await create.execute(
      { title: "无主机信息" },
      toolContext({
        hosts: {
          list: async () => {
            throw new Error("daemon offline");
          },
        },
      }),
    );
    expect(result.isError).not.toBe(true);
    expect(calls[0]).toMatchObject({
      agentId: "agent-9",
      workspacePath: "/work/repo",
      workspaceId: "wks-1",
    });
    expect(calls[0]).not.toHaveProperty("hostId");
    expect(calls[0]).not.toHaveProperty("hostLabel");
    expect(composeTaskDescription("说明", { ...SOURCE, agentId: "agent-9" })).toContain("AgentId：agent-9");
  });
});
