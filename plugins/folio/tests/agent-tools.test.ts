import { describe, expect, it } from "vitest";
import { type AgentToolContext, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { buildFolioTools, shouldAttachFolioTools, toolsForSession } from "../server/agent-tools.js";
import { folioSettings, type FolioCreateMeta } from "../shared/contract.js";
import { DEFAULT_FOLIO_CANVAS_SETTINGS } from "../shared/canvas-settings.js";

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

function context(signal: AbortSignal = new AbortController().signal, cwd = "C:\\work\\repo"): AgentToolContext {
  return {
    agent: {
      id: "agent-1",
      workspaceId: "wks-1",
      parentAgentId: null,
      provider: "codex",
      cwd,
      title: "Chat",
      background: false,
      metadata: {},
    },
    paseo: {} as never,
    notifications: {} as never,
    signal,
  };
}

const META: FolioCreateMeta = {
  site: SITE,
  meta: {
    state: "ready",
    projects: [
      {
        id: "prj_1",
        name: "主项目",
        summary: "主要工作",
        isDefault: true,
        defaultTemplateId: "tpl_1",
        defaultCwd: "/work/main",
      },
    ],
    templates: [{ id: "tpl_1", name: "标准流程" }],
  },
};

describe("Folio agent tool isolation", () => {
  it("allows only ordinary interactive sessions without Folio stage labels", () => {
    expect(shouldAttachFolioTools({ purpose: "interactive", background: false, labels: {} })).toBe(true);
    expect(shouldAttachFolioTools({ purpose: "interactive", background: false, labels: { "other.label": "yes" } })).toBe(true);
    expect(shouldAttachFolioTools({ purpose: "interactive", background: false, labels: { "folio.task_id": "  " } })).toBe(true);
    expect(shouldAttachFolioTools({ purpose: "interactive", background: true, labels: {} })).toBe(false);
    expect(shouldAttachFolioTools({ purpose: "history", background: false, labels: {} })).toBe(false);
    for (const label of ["folio.task_id", "folio.run_id", "folio.stage_id", "folio.spawn_nonce"]) {
      expect(shouldAttachFolioTools({ purpose: "interactive", background: false, labels: { [label]: "value" } }), label).toBe(false);
    }
  });

  it("reads the settings switch only when the session is eligible", async () => {
    const tools: AgentToolDefinition[] = [];
    let reads = 0;
    const readEnabled = async () => {
      reads += 1;
      return true;
    };
    expect(
      await toolsForSession({
        request: { purpose: "interactive", background: false, labels: { "folio.task_id": "tsk_1" } },
        readEnabled,
        tools,
      }),
    ).toBeNull();
    expect(reads).toBe(0);

    expect(
      await toolsForSession({
        request: { purpose: "interactive", background: false, labels: {} },
        readEnabled: async () => false,
        tools,
      }),
    ).toBeNull();
    expect(
      await toolsForSession({
        request: { purpose: "interactive", background: false, labels: {} },
        readEnabled,
        tools,
      }),
    ).toEqual([]);
    expect(reads).toBe(1);
  });

  it("defaults enableAgentTools to true for saved version 1 settings", () => {
    const parsed = folioSettings.schema.parse({ url: "https://folio.example", healthUrl: "", token: "saved", canvas: DEFAULT_FOLIO_CANVAS_SETTINGS });
    expect(parsed.enableAgentTools).toBe(true);
    expect(folioSettings.schema.parse({ ...parsed, enableAgentTools: false }).enableAgentTools).toBe(false);
  });
});

describe("buildFolioTools", () => {
  const tools = buildFolioTools({
    loadMeta: async () => META,
    createTask: async (input) => ({
      site: SITE,
      result: {
        state: "created",
        task: {
          id: "tsk_created",
          title: input.title,
          projectId: input.projectId ?? "prj_1",
          projectName: "主项目",
        },
        started: input.autoStart !== false,
        startError: "",
        autoStart: input.autoStart ?? true,
        timelineWarning: "",
      },
    }),
  });

  it("exposes project listing and task creation with the folio_ prefix", () => {
    expect(tools.map((tool) => tool.name)).toEqual(["folio_list_projects", "folio_create_task"]);
  });

  it("lists projects and templates without exposing a token", async () => {
    const [list] = tools;
    const result = await list!.execute({}, context());
    expect(result.isError).not.toBe(true);
    expect(result.text).toContain("主项目");
    expect(result.text).toContain("标准流程");
    expect(result.structuredContent).toMatchObject({ siteUrl: SITE.url });
    expect(JSON.stringify(result)).not.toContain("token");
  });

  it("returns a clear error when project lookup fails", async () => {
    const [list] = buildFolioTools({
      loadMeta: async () => ({ site: SITE, meta: { state: "missing_token", message: "还没有可用的 Folio 访问令牌。" } }),
      createTask: async () => ({ site: SITE, result: { state: "unavailable", message: "x" } }),
    });
    const result = await list!.execute({}, context());
    expect(result.isError).toBe(true);
    expect(result.text).toBe("还没有可用的 Folio 访问令牌。");
    expect(result.structuredContent).toEqual({ state: "missing_token", message: "还没有可用的 Folio 访问令牌。" });
  });

  it("defaults autoStart to true and reports the created task and start result", async () => {
    const calls: unknown[] = [];
    let seenSignal: AbortSignal | undefined;
    const controller = new AbortController();
    const [, create] = buildFolioTools({
      loadMeta: async () => META,
      createTask: async (input, signal) => {
        calls.push(input);
        seenSignal = signal;
        return {
          site: SITE,
          result: {
            state: "created",
            task: { id: "tsk_1", title: input.title, projectId: "prj_1", projectName: "主项目" },
            started: true,
            startError: "",
            autoStart: input.autoStart ?? true,
            timelineWarning: "",
          },
        };
      },
    });
    const result = await create!.execute(
      {
        title: "总结对话并建任务",
        description: "说明",
        acceptanceCriteria: "验收",
        projectId: "prj_1",
        priority: "high",
      },
      context(controller.signal),
    );
    expect(calls).toEqual([
      {
        title: "总结对话并建任务",
        projectId: "prj_1",
        description: "说明",
        acceptanceCriteria: "验收",
        nextAction: undefined,
        priority: "high",
        templateId: undefined,
        autoStart: true,
        wakeOnComplete: true,
        workspacePath: "C:\\work\\repo",
        agentId: "agent-1",
        agentTitle: "Chat",
        workspaceId: "wks-1",
      },
    ]);
    expect(seenSignal).toBe(controller.signal);
    expect(result.isError).not.toBe(true);
    expect(result.text).toContain("tsk_1");
    expect(result.text).toContain("已启动");
    expect(result.structuredContent).toMatchObject({
      state: "created",
      taskId: "tsk_1",
      started: true,
      startLabel: "已启动",
      folioUrl: SITE.url,
    });
  });

  it("respects autoStart=false for a backlog item", async () => {
    const [, create] = buildFolioTools({
      loadMeta: async () => META,
      createTask: async (input) => ({
        site: SITE,
        result: {
          state: "created",
          task: { id: "tsk_todo", title: input.title, projectId: "prj_1", projectName: "主项目" },
          started: false,
          startError: "",
          autoStart: input.autoStart ?? true,
          timelineWarning: "",
        },
      }),
    });
    const result = await create!.execute({ title: "仅记待办", autoStart: false }, context());
    expect(result.text).toContain("tsk_todo");
    expect(result.text).toContain("未启动");
    expect(result.text).toContain("仅记待办");
    expect(result.structuredContent).toMatchObject({ started: false, autoStart: false });
  });

  it("shows both the created task id and the start error when start fails", async () => {
    const [, create] = buildFolioTools({
      loadMeta: async () => META,
      createTask: async () => ({
        site: SITE,
        result: {
          state: "created",
          task: { id: "tsk_start_fail", title: "标题", projectId: "prj_1", projectName: "主项目" },
          started: false,
          startError: "模型不可用",
          autoStart: true,
          timelineWarning: "",
        },
      }),
    });
    const result = await create!.execute({ title: "标题" }, context());
    expect(result.isError).not.toBe(true);
    expect(result.text).toContain("tsk_start_fail");
    expect(result.text).toContain("启动失败：模型不可用");
    expect(result.structuredContent).toMatchObject({ taskId: "tsk_start_fail", started: false, startError: "模型不可用" });
  });

  it("returns an error when creation fails", async () => {
    const [, create] = buildFolioTools({
      loadMeta: async () => META,
      createTask: async () => ({ site: SITE, result: { state: "forbidden", message: "需要 admin 令牌。" } }),
    });
    const result = await create!.execute({ title: "标题" }, context());
    expect(result.isError).toBe(true);
    expect(result.text).toBe("需要 admin 令牌。");
    expect(result.structuredContent).toEqual({ state: "forbidden", message: "需要 admin 令牌。" });
  });
});
