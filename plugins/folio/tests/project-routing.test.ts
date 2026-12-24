import { describe, expect, it } from "vitest";
import { resolveCreateSelection } from "../client/create-logic.js";
import { buildFolioTools, buildShortcutTool } from "../server/agent-tools.js";
import { createFolioTask } from "../server/create.js";
import type { FetchLike } from "../server/probe.js";
import type { FolioProject } from "../shared/contract.js";
import {
  MISSING_DEFAULT_PROJECT_MESSAGE,
  MULTIPLE_DEFAULT_PROJECTS_MESSAGE,
  resolveDefaultProject,
} from "../shared/create.js";

function project(id: string, overrides: Partial<FolioProject> = {}): FolioProject {
  return {
    id,
    name: id,
    summary: "",
    isDefault: false,
    defaultTemplateId: null,
    defaultCwd: "",
    ...overrides,
  };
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

describe("simplified default project routing", () => {
  it("ignores workspace path matching and routes strictly to the unique default project", async () => {
    const projects = [
      project("prj_other", { name: "其他项目", defaultCwd: "/work/repo" }),
      project("prj_default", { name: "默认项目", isDefault: true, defaultCwd: "/somewhere/else" }),
    ];
    expect(resolveDefaultProject(projects)).toEqual({ ok: true, project: projects[1] });

    const posted: Array<Record<string, unknown>> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      if (url.endsWith("/health")) return health();
      if (url.endsWith("/api/agent/v1/projects")) return json(200, { projects });
      if (url.includes("/api/agent/v1/templates")) return json(200, { templates: [] });
      if (url.endsWith("/api/agent/v1/tasks") && init.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posted.push(body);
        return json(201, {
          task: { id: "tsk_routed", title: body.title, projectId: body.projectId, projectName: "默认项目" },
          started: true,
        });
      }
      return json(404, {});
    };

    const outcome = await createFolioTask({
      savedUrl: "https://folio.example",
      savedHealthUrl: "",
      savedToken: "tok",
      env: {},
      fetchImpl,
      input: { title: "测试默认路由", workspacePath: "/work/repo/sub" },
    });

    expect(outcome.result.state).toBe("created");
    expect(posted).toHaveLength(1);
    expect(posted[0]?.projectId).toBe("prj_default");
  });

  it("blocks creation with clear Chinese messages when default project is missing or duplicated", async () => {
    const noDefault = [project("prj_a", { defaultCwd: "/work/repo" }), project("prj_b")];
    const multiDefault = [
      project("prj_a", { isDefault: true }),
      project("prj_b", { isDefault: true }),
    ];

    expect(resolveDefaultProject(noDefault)).toEqual({
      ok: false,
      reason: "none",
      message: MISSING_DEFAULT_PROJECT_MESSAGE,
    });
    expect(resolveDefaultProject(multiDefault)).toEqual({
      ok: false,
      reason: "multiple",
      message: MULTIPLE_DEFAULT_PROJECTS_MESSAGE,
    });

    const missingOutcome = await createFolioTask({
      savedUrl: "https://folio.example",
      savedHealthUrl: "",
      savedToken: "tok",
      env: {},
      fetchImpl: async (url) => {
        if (url.endsWith("/health")) return health();
        if (url.endsWith("/api/agent/v1/projects")) return json(200, { projects: noDefault });
        if (url.includes("/api/agent/v1/templates")) return json(200, { templates: [] });
        throw new Error("should not post task");
      },
      input: { title: "无默认", workspacePath: "/work/repo" },
    });
    expect(missingOutcome.result).toEqual({
      state: "invalid_input",
      message: MISSING_DEFAULT_PROJECT_MESSAGE,
    });

    const multiOutcome = await createFolioTask({
      savedUrl: "https://folio.example",
      savedHealthUrl: "",
      savedToken: "tok",
      env: {},
      fetchImpl: async (url) => {
        if (url.endsWith("/health")) return health();
        if (url.endsWith("/api/agent/v1/projects")) return json(200, { projects: multiDefault });
        if (url.includes("/api/agent/v1/templates")) return json(200, { templates: [] });
        throw new Error("should not post task");
      },
      input: { title: "多默认" },
    });
    expect(multiOutcome.result).toEqual({
      state: "invalid_input",
      message: MULTIPLE_DEFAULT_PROJECTS_MESSAGE,
    });

    // Explicit projectId still succeeds even when no default project exists.
    const explicitOutcome = await createFolioTask({
      savedUrl: "https://folio.example",
      savedHealthUrl: "",
      savedToken: "tok",
      env: {},
      fetchImpl: async (url, init) => {
        if (url.endsWith("/health")) return health();
        if (url.endsWith("/api/agent/v1/tasks") && init.method === "POST") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          return json(201, {
            task: { id: "tsk_explicit", title: body.title, projectId: body.projectId, projectName: "prj_a" },
            started: false,
          });
        }
        throw new Error(`unexpected ${url}`);
      },
      input: { title: "显式项目", projectId: "prj_a" },
    });
    expect(explicitOutcome.result.state).toBe("created");
  });

  it("leaves create panel selection empty when default is missing or ambiguous, while honoring manual picks", () => {
    const noDefault = [project("prj_a", { defaultCwd: "/work/repo" }), project("prj_b")];
    expect(
      resolveCreateSelection({
        projects: noDefault,
        templates: [],
        workspacePath: "/work/repo",
        projectIdDraft: "",
        templateChoiceDraft: null,
      }).selectedProjectId,
    ).toBe("");

    expect(
      resolveCreateSelection({
        projects: noDefault,
        templates: [],
        workspacePath: "/work/repo",
        projectIdDraft: "prj_b",
        templateChoiceDraft: null,
      }).selectedProjectId,
    ).toBe("prj_b");

    const multiDefault = [
      project("prj_a", { isDefault: true }),
      project("prj_b", { isDefault: true }),
    ];
    expect(
      resolveCreateSelection({
        projects: multiDefault,
        templates: [],
        workspacePath: "/work/repo",
        projectIdDraft: "",
        templateChoiceDraft: null,
      }).selectedProjectId,
    ).toBe("");
  });

  it("exposes only read/create tools and updates projectId description without workspace guessing", () => {
    const deps = {
      loadMeta: async () => {
        throw new Error("unused");
      },
      createTask: async () => {
        throw new Error("unused");
      },
    };
    const tools = buildFolioTools(deps);
    expect(tools.map((t) => t.name)).toEqual(["folio_list_projects", "folio_create_task"]);

    const createTool = tools.find((t) => t.name === "folio_create_task")!;
    const createShape = (createTool.input as unknown as { shape: Record<string, { description?: string }> }).shape;
    expect(createShape.projectId?.description).toContain("站点默认项目");
    expect(createShape.projectId?.description).not.toContain("按当前工作区目录匹配");

    const shortcutTool = buildShortcutTool(
      {
        id: "sc_1",
        templateId: "tpl_1",
        templateName: "模板",
        toolName: "folio_sc_test",
        slashCommand: "",
        triggerHint: "",
        defaultProjectId: "",
        autoStart: true,
        enabled: true,
      },
      deps,
    );
    const shortcutShape = (shortcutTool.input as unknown as { shape: Record<string, { description?: string }> }).shape;
    expect(shortcutShape.projectId?.description).toContain("站点默认项目");
    expect(shortcutShape.projectId?.description).not.toContain("按工作区目录匹配");
  });
});
