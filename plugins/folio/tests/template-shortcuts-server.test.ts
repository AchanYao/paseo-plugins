import { describe, expect, it, vi } from "vitest";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import contribute from "../index.server.js";
import { buildShortcutTool, sessionInjectionForOpen, type FolioToolDeps, type SessionOpenLike } from "../server/agent-tools.js";
import { createFolioTask } from "../server/create.js";
import { TIMELINE_WRITE_WARNING } from "../server/timeline.js";
import { folioTemplateShortcutsSub, type FolioCreateMeta } from "../shared/contract.js";
import type { FolioTemplateShortcut } from "../shared/template-shortcuts.js";

const SITE = {
  state: "online" as const,
  url: "https://folio.example",
  healthUrl: "https://folio.example",
  demo: false,
  sdk: "0.22.1",
  message: "",
  checkedAt: "2026-12-22T00:00:00.000Z",
  urlSource: "settings" as const,
};

const SHORTCUT: FolioTemplateShortcut = {
  id: "sc_design",
  enabled: true,
  toolName: "folio_page_design",
  templateId: "tpl_design",
  templateName: "页面高上限设计流程",
  triggerHint: "新建独立页面或整页改版时直接调用。",
  slashCommand: "design-page",
  defaultProjectId: "prj_1",
  autoStart: true,
};

const META: FolioCreateMeta = {
  site: SITE,
  meta: {
    state: "ready",
    projects: [
      { id: "prj_1", name: "主项目", summary: "", isDefault: true, defaultTemplateId: "tpl_std", defaultCwd: "/repo" },
    ],
    templates: [{ id: "tpl_design", name: "页面高上限设计流程" }],
  },
};

function makeDeps(overrides: Partial<FolioToolDeps> = {}): FolioToolDeps {
  return {
    loadMeta: async () => META,
    createTask: async (input) => ({
      site: SITE,
      result: {
        state: "created",
        task: { id: "tsk_new", title: input.title, projectId: input.projectId ?? "prj_1", projectName: "主项目" },
        started: input.autoStart !== false,
        startError: "",
        autoStart: input.autoStart ?? true,
        timelineWarning: "",
      },
    }),
    ...overrides,
  };
}

function makeToolContext(append: (item: unknown) => Promise<unknown> = async () => undefined): AgentToolContext {
  return {
    agent: {
      id: "agt_1",
      workspaceId: "wks_1",
      parentAgentId: null,
      provider: "codex",
      cwd: "/repo",
      title: "页面改版讨论",
      background: false,
      metadata: {},
    },
    paseo: {
      hosts: {
        list: async () => ({ self: { serverId: "srv_1", label: "Mac 本机" } }),
      },
      agents: {
        ref: (id: string) => ({
          timeline: {
            append: async (item: unknown) => append({ agentId: id, item }),
          },
        }),
      },
    } as never,
    notifications: {} as never,
    signal: new AbortController().signal,
  };
}

describe("sessionInjectionForOpen", () => {
  it("isolates Folio stage, background, and history opens without reading settings", async () => {
    let reads = 0;
    const readSettings = async () => {
      reads += 1;
      return { enabled: true, shortcuts: [SHORTCUT] };
    };
    const cases: SessionOpenLike[] = [
      { purpose: "interactive", background: false, labels: { "folio.task_id": "tsk_1" } },
      { purpose: "interactive", background: false, labels: { "folio.run_id": "run_1" } },
      { purpose: "interactive", background: false, labels: { "folio.stage_id": "stg_1" } },
      { purpose: "interactive", background: false, labels: { "folio.spawn_nonce": "nonce" } },
      { purpose: "interactive", background: true, labels: {} },
      { purpose: "history", background: false, labels: {} },
    ];
    for (const request of cases) {
      expect(await sessionInjectionForOpen({ request, readSettings, deps: makeDeps() })).toBeNull();
    }
    expect(reads).toBe(0);
  });

  it("respects master switch and provider capabilities (tools, disabledTools, appendSystemPrompt)", async () => {
    const deps = makeDeps();
    expect(
      await sessionInjectionForOpen({
        request: { purpose: "interactive", background: false, labels: {} },
        readSettings: async () => ({ enabled: false, shortcuts: [SHORTCUT] }),
        deps,
      }),
    ).toBeNull();

    expect(
      await sessionInjectionForOpen({
        request: { purpose: "interactive", background: false, labels: {}, capabilities: { tools: false } },
        readSettings: async () => ({ enabled: true, shortcuts: [SHORTCUT] }),
        deps,
      }),
    ).toBeNull();

    // When shortcut tool is blocked by disabledTools, omit it from both tools and prompt
    const blocked = await sessionInjectionForOpen({
      request: {
        purpose: "interactive",
        background: false,
        labels: {},
        capabilities: { tools: true, disabledTools: ["folio_page_design"], appendSystemPrompt: true },
      },
      readSettings: async () => ({ enabled: true, shortcuts: [SHORTCUT] }),
      deps,
    });
    expect(blocked?.tools.map((t) => t.name)).toEqual(["folio_list_projects", "folio_create_task"]);
    expect(blocked?.systemPrompt).toBeNull();

    // When appendSystemPrompt is false, still mount tools without system prompt
    const noPrompt = await sessionInjectionForOpen({
      request: {
        purpose: "interactive",
        background: false,
        labels: {},
        capabilities: { tools: true, appendSystemPrompt: false },
      },
      readSettings: async () => ({ enabled: true, shortcuts: [SHORTCUT] }),
      deps,
    });
    expect(noPrompt?.tools.map((t) => t.name)).toEqual([
      "folio_list_projects",
      "folio_create_task",
      "folio_page_design",
    ]);
    expect(noPrompt?.systemPrompt).toBeNull();

    // Happy path: mounts base tools + shortcut tool + compact trigger prompt
    const full = await sessionInjectionForOpen({
      request: {
        purpose: "interactive",
        background: false,
        labels: {},
        capabilities: { tools: true, appendSystemPrompt: true },
      },
      readSettings: async () => ({ enabled: true, shortcuts: [SHORTCUT] }),
      deps,
    });
    expect(full?.tools.map((t) => t.name)).toEqual([
      "folio_list_projects",
      "folio_create_task",
      "folio_page_design",
    ]);
    expect(full?.systemPrompt).toContain("folio_page_design");
    expect(full?.systemPrompt).toContain("页面高上限设计流程");
  });
});

describe("buildShortcutTool", () => {
  it("binds templateId, appends timeline card, includes source info, and does not expose templateId in input", async () => {
    const createCalls: unknown[] = [];
    const appended: unknown[] = [];
    const tool = buildShortcutTool(
      SHORTCUT,
      makeDeps({
        createTask: async (input) => {
          createCalls.push(input);
          return {
            site: SITE,
            result: {
              state: "created",
              task: { id: "tsk_card", title: input.title, projectId: "prj_1", projectName: "主项目" },
              started: true,
              startError: "",
              autoStart: true,
              timelineWarning: "",
            },
          };
        },
      }),
    );

    const shape = (tool.input as unknown as { shape: Record<string, unknown> }).shape;
    expect(shape).not.toHaveProperty("templateId");

    const result = await tool.execute(
      { title: "落地页改版", description: "重做视觉层级" },
      makeToolContext(async (entry) => {
        appended.push(entry);
      }),
    );
    expect(result.isError).not.toBe(true);
    expect(createCalls[0]).toMatchObject({
      title: "落地页改版",
      description: "重做视觉层级",
      templateId: "tpl_design",
      projectId: "prj_1",
      autoStart: true,
      verifyTemplateExists: true,
      shortcutLabel: "folio_page_design",
      agentId: "agt_1",
      agentTitle: "页面改版讨论",
      hostId: "srv_1",
      hostLabel: "Mac 本机",
      workspaceId: "wks_1",
      workspacePath: "/repo",
    });
    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      agentId: "agt_1",
      item: {
        type: "plugin",
        id: "folio-task-tsk_card",
        kind: "folio-task-created",
        version: 1,
        data: { taskId: "tsk_card", title: "落地页改版", projectName: "主项目", started: true, folioUrl: SITE.url },
      },
    });
    expect(result.text).toContain("tsk_card");
    expect(result.structuredContent).toMatchObject({ timelineWarning: "", templateId: "tpl_design" });
  });

  it("degrades timeline append errors to a non-blocking warning", async () => {
    const tool = buildShortcutTool(SHORTCUT, makeDeps());
    const result = await tool.execute(
      { title: "卡片写失败场景" },
      makeToolContext(async () => {
        throw new Error("timeline down");
      }),
    );
    expect(result.isError).not.toBe(true);
    expect(result.text).toContain("tsk_new");
    expect(result.text).toContain(TIMELINE_WRITE_WARNING);
    expect(result.structuredContent).toMatchObject({ timelineWarning: TIMELINE_WRITE_WARNING });
  });

  it("returns a clear Chinese error when the bound template is missing", async () => {
    const tool = buildShortcutTool(
      SHORTCUT,
      makeDeps({
        createTask: async () => ({
          site: SITE,
          result: { state: "invalid_input", message: "template not found" },
        }),
      }),
    );
    const result = await tool.execute({ title: "缺失模板测试" }, makeToolContext());
    expect(result.isError).toBe(true);
    expect(result.text).toContain("folio_page_design");
    expect(result.text).toContain("tpl_design");
    expect(result.text).toContain("插件设置");
  });
});

describe("createFolioTask verifyTemplateExists", () => {
  it("checks template existence before posting even when projectId is specified", async () => {
    let posted = false;
    const outcome = await createFolioTask({
      savedUrl: "https://folio.example",
      savedHealthUrl: "",
      savedToken: "tok",
      env: {},
      fetchImpl: async (url, init) => {
        if (url.endsWith("/health")) {
          return new Response(JSON.stringify({ ok: true, demo: false, sdk: "0.22.1" }), { status: 200 });
        }
        if (url.endsWith("/api/agent/v1/projects")) {
          return new Response(JSON.stringify({ projects: [{ id: "prj_1", name: "主项目" }] }), { status: 200 });
        }
        if (url.startsWith("https://folio.example/api/agent/v1/templates")) {
          return new Response(JSON.stringify({ templates: [{ id: "tpl_other", name: "其他模板" }] }), { status: 200 });
        }
        if (init.method === "POST") posted = true;
        throw new Error(`unexpected ${url}`);
      },
      input: {
        title: "校验模板存在性",
        projectId: "prj_1",
        templateId: "tpl_deleted",
        verifyTemplateExists: true,
        shortcutLabel: "/design-page",
        autoStart: true,
      },
    });
    expect(posted).toBe(false);
    expect(outcome.result.state).toBe("invalid_input");
    if (outcome.result.state === "invalid_input") {
      expect(outcome.result.message).toContain("/design-page");
      expect(outcome.result.message).toContain("tpl_deleted");
    }
  });
});

describe("server contribute integration", () => {
  it("streams shortcut updates over subscription and injects tools/prompt in agent.open.before", async () => {
    let settingsValues = {
      url: "https://folio.example",
      healthUrl: "",
      token: "tok",
      enableAgentTools: true,
      templateShortcuts: [SHORTCUT],
      canvas: { enabled: true, enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" },
    };
    const listeners = new Set<(state: unknown) => void>();
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const hooks = new Map<string, (...args: unknown[]) => unknown>();

    const stop = contribute({
      registerSettings: ({ schema }: { schema: { parse(value: unknown): unknown } }) => ({
        read: async () => ({ status: "ready", revision: "1", values: schema.parse(settingsValues) }),
        subscribe: (listener: (state: unknown) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      }),
      handle: (contract: { name: string }, handler: (...args: unknown[]) => unknown) => {
        handlers.set(contract.name, handler);
      },
      addHook: (name: string, handler: (...args: unknown[]) => unknown) => {
        hooks.set(name, handler);
        return () => hooks.delete(name);
      },
    } as never);

    // Subscription emits initial snapshot, updates on change, deduplicates identical, and cleans up
    const pushes: unknown[] = [];
    const controller = new AbortController();
    const subHandler = handlers.get(folioTemplateShortcutsSub.name)!;
    const subCleanup = (await subHandler(
      {},
      {
        paseo: {},
        signal: controller.signal,
        push: async (event: unknown) => {
          pushes.push(event);
        },
      },
    )) as () => void;

    expect(typeof subCleanup).toBe("function");
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({
      shortcuts: [{ slashCommand: "design-page", templateId: "tpl_design" }],
    });

    // Duplicate update ignored
    for (const listener of listeners) {
      listener({ status: "ready", revision: "2", values: { ...settingsValues } });
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pushes).toHaveLength(1);

    // Removing shortcut emits empty list
    settingsValues = { ...settingsValues, templateShortcuts: [] };
    for (const listener of listeners) {
      listener({ status: "ready", revision: "3", values: settingsValues });
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pushes).toHaveLength(2);
    expect(pushes[1]).toEqual({ shortcuts: [] });

    subCleanup();
    expect(listeners.size).toBe(1);

    // Restore shortcut and verify agent.open.before
    settingsValues = { ...settingsValues, templateShortcuts: [SHORTCUT] };
    const openHook = hooks.get("agent.open.before")!;
    const interactive = (await openHook({
      request: {
        purpose: "interactive",
        background: false,
        labels: {},
        tools: [],
        appendSystemPrompt: ["existing"],
        capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
      },
    })) as { tools: { name: string }[]; appendSystemPrompt: string[] };
    expect(interactive.tools.map((t) => t.name)).toEqual([
      "folio_list_projects",
      "folio_create_task",
      "folio_page_design",
    ]);
    expect(interactive.appendSystemPrompt).toHaveLength(2);
    expect(interactive.appendSystemPrompt[1]).toContain("folio_page_design");

    const stageAgent = await openHook({
      request: {
        purpose: "interactive",
        background: false,
        labels: { "folio.task_id": "tsk_1" },
        tools: [],
        appendSystemPrompt: [],
        capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
      },
    });
    expect(stageAgent).toBeUndefined();

    void stop();
    expect(listeners.size).toBe(0);
    vi.restoreAllMocks();
  });
});
