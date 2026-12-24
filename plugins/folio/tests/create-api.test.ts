import { describe, expect, it } from "vitest";
import { createFolioTask, loadFolioCreateMeta, type AccessInput } from "../server/create.js";
import type { FetchLike } from "../server/probe.js";
import type { FolioCreateTaskInput } from "../shared/contract.js";

const NOW = () => new Date("2026-01-02T03:04:05.000Z");
const TOKEN = "folio-create-test-token";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function health(): Response {
  return json(200, { ok: true, demo: false, sdk: "0.17.1" });
}

function input(handler: FetchLike, overrides: Partial<AccessInput> = {}): AccessInput {
  return {
    savedUrl: "https://folio.example",
    savedHealthUrl: "",
    savedToken: TOKEN,
    env: {},
    now: NOW,
    timeoutMs: 1_000,
    fetchImpl: handler,
    ...overrides,
  };
}

function header(init: RequestInit, name: string): string | null {
  return new Headers(init.headers).get(name);
}

const PROJECTS = [
  {
    id: "prj_main",
    name: "主项目",
    summary: "主要工作",
    isDefault: true,
    defaultTemplateId: "tpl_standard",
    defaultCwd: "/work/main",
  },
  { id: "prj_other", name: "其他", defaultCwd: "" },
];
const TEMPLATES = [{ id: "tpl_standard", name: "标准流程" }];

describe("loadFolioCreateMeta", () => {
  it("reads projects and templates with the bearer token and manual redirects", async () => {
    const calls: { url: string; method: string; headers: Headers; redirect: string | undefined; credentials: string | undefined }[] = [];
    const handler: FetchLike = async (url, init) => {
      calls.push({
        url,
        method: init.method ?? "GET",
        headers: new Headers(init.headers),
        redirect: init.redirect as string | undefined,
        credentials: init.credentials as string | undefined,
      });
      if (url.endsWith("/health")) return health();
      if (url.endsWith("/api/agent/v1/projects")) return json(200, { projects: PROJECTS });
      if (url.endsWith("/api/agent/v1/templates?includePrompts=false")) return json(200, { templates: TEMPLATES });
      return json(404, { error: { code: "not_found", message: "missing" } });
    };
    const loaded = await loadFolioCreateMeta(input(handler));
    expect(loaded.site).toMatchObject({ state: "online", url: "https://folio.example" });
    expect(loaded.meta).toEqual({
      state: "ready",
      supportsAttachSession: false,
      projects: [
        {
          id: "prj_main",
          name: "主项目",
          summary: "主要工作",
          isDefault: true,
          defaultTemplateId: "tpl_standard",
          defaultCwd: "/work/main",
        },
        {
          id: "prj_other",
          name: "其他",
          summary: "",
          isDefault: false,
          defaultTemplateId: null,
          defaultCwd: "",
        },
      ],
      templates: TEMPLATES,
    });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/health",
      "/api/agent/v1/projects",
      "/api/agent/v1/templates",
    ]);
    for (const call of calls.slice(1)) {
      expect(call.method).toBe("GET");
      expect(header({ headers: call.headers }, "authorization")).toBe(`Bearer ${TOKEN}`);
      expect(call.redirect).toBe("manual");
      expect(call.credentials).toBe("omit");
    }
    expect(header({ headers: calls[0]!.headers }, "authorization")).toBeNull();
    expect(JSON.stringify(loaded)).not.toContain(TOKEN);
  });

  it("reports a missing token when the personal config belongs to another site", async () => {
    const loaded = await loadFolioCreateMeta(
      input(
        async (url) => {
          if (url.endsWith("/health")) return health();
          throw new Error("unexpected request");
        },
        {
          savedToken: "",
          readFile: async () => JSON.stringify({ baseUrl: "https://other.example", token: "other-token" }),
        },
      ),
    );
    expect(loaded.meta.state).toBe("missing_token");
    if (loaded.meta.state === "missing_token") expect(loaded.meta.message).toContain("还没有可用的 Folio 访问令牌");
  });

  it("maps 401, 403, redirects, malformed data, network and timeout to clear states", async () => {
    const cases: { name: string; handler: FetchLike; state: string; text?: string }[] = [
      {
        name: "unauthorized",
        handler: async (url) => {
          if (url.endsWith("/health")) return health();
          return json(401, { error: { code: "agent_auth", message: "令牌无效或已吊销。" } });
        },
        state: "unauthorized",
      },
      {
        name: "admin required",
        handler: async (url) => {
          if (url.endsWith("/health")) return health();
          return json(403, { error: { code: "admin_required", message: "这个接口只对 admin 令牌开放。" } });
        },
        state: "forbidden",
        text: "admin",
      },
      {
        name: "loopback only",
        handler: async (url) => {
          if (url.endsWith("/health")) return health();
          return json(403, { error: { code: "loopback_only", message: "loopback" } });
        },
        state: "forbidden",
        text: "loopback_only",
      },
      {
        name: "redirect",
        handler: async (url) => {
          if (url.endsWith("/health")) return health();
          return new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } });
        },
        state: "unexpected",
        text: "重定向",
      },
      {
        name: "malformed projects",
        handler: async (url) => {
          if (url.endsWith("/health")) return health();
          if (url.endsWith("/projects")) return json(200, { projects: [{ id: "prj_1" }] });
          return json(200, { templates: [] });
        },
        state: "unexpected",
      },
      {
        name: "network",
        handler: async (url) => {
          if (url.endsWith("/health")) return health();
          throw new TypeError("connection refused");
        },
        state: "unavailable",
        text: "连不上",
      },
    ];
    for (const item of cases) {
      const loaded = await loadFolioCreateMeta(input(item.handler));
      expect(loaded.meta.state, item.name).toBe(item.state);
      if (item.text && "message" in loaded.meta) expect(loaded.meta.message, item.name).toContain(item.text);
    }

    const timedOut = await loadFolioCreateMeta(
      input(
        async (url, init) => {
          if (url.endsWith("/health")) return health();
          return await new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        },
        { timeoutMs: 20 },
      ),
    );
    expect(timedOut.meta.state).toBe("unavailable");
    if (timedOut.meta.state === "unavailable") expect(timedOut.meta.message).toContain("超时");
  });
});

function taskInput(overrides: Partial<FolioCreateTaskInput> = {}): FolioCreateTaskInput {
  return { title: "整理对话为新任务", autoStart: true, ...overrides };
}

describe("createFolioTask", () => {
  it("posts the full task payload and keeps a successful start", async () => {
    const calls: { url: string; method: string; body: unknown; auth: string | null }[] = [];
    const handler: FetchLike = async (url, init) => {
      if (url.endsWith("/health")) return health();
      if (url.endsWith("/api/agent/v1/tasks") && init.method === "POST") {
        calls.push({
          url,
          method: init.method,
          body: JSON.parse(String(init.body)),
          auth: header(init, "authorization"),
        });
        return json(201, {
          task: { id: "tsk_1", title: "整理对话为新任务", projectId: "prj_main", projectName: "主项目" },
          started: true,
        });
      }
      throw new Error(`unexpected ${url}`);
    };
    const outcome = await createFolioTask({
      ...input(handler),
      input: taskInput({
        projectId: "prj_main",
        description: " 背景 ",
        acceptanceCriteria: " 验收 ",
        nextAction: " 下一步 ",
        priority: "high",
        templateId: "tpl_standard",
      }),
    });
    expect(outcome.result).toEqual({
      state: "created",
      task: { id: "tsk_1", title: "整理对话为新任务", projectId: "prj_main", projectName: "主项目" },
      started: true,
      startError: "",
      autoStart: true,
      timelineWarning: "",
    });
    expect(calls).toEqual([
      {
        url: "https://folio.example/api/agent/v1/tasks",
        method: "POST",
        body: {
          projectId: "prj_main",
          title: "整理对话为新任务",
          autoStart: true,
          description: "背景",
          acceptanceCriteria: "验收",
          nextAction: "下一步",
          priority: "high",
          templateId: "tpl_standard",
        },
        auth: `Bearer ${TOKEN}`,
      },
    ]);
    expect(JSON.stringify(outcome)).not.toContain(TOKEN);
  });

  it("keeps a created task id when the workflow start fails", async () => {
    const handler: FetchLike = async (url, init) => {
      if (url.endsWith("/health")) return health();
      expect(init.method).toBe("POST");
      return json(201, {
        task: { id: "tsk_start_fail", title: "标题", projectId: "prj_main", projectName: "主项目" },
        started: false,
        startError: "模型不可用",
      });
    };
    const outcome = await createFolioTask({
      ...input(handler),
      input: taskInput({ projectId: "prj_main" }),
    });
    expect(outcome.result).toMatchObject({
      state: "created",
      task: { id: "tsk_start_fail" },
      started: false,
      startError: "模型不可用",
      autoStart: true,
    });
  });

  it("records autoStart=false and a task with no template", async () => {
    const bodies: unknown[] = [];
    const handler: FetchLike = async (url, init) => {
      if (url.endsWith("/health")) return health();
      bodies.push(JSON.parse(String(init.body)));
      return json(201, {
        task: { id: "tsk_todo", title: "仅记待办", projectId: "prj_main", projectName: "主项目" },
        started: false,
      });
    };
    const outcome = await createFolioTask({
      ...input(handler),
      input: taskInput({ projectId: "prj_main", title: "仅记待办", autoStart: false, templateId: "" }),
    });
    expect(bodies).toEqual([{ projectId: "prj_main", title: "仅记待办", autoStart: false, templateId: "" }]);
    expect(outcome.result).toMatchObject({ state: "created", started: false, startError: "", autoStart: false });
  });

  it("routes omitted projectId strictly to the unique default project before posting", async () => {
    const posted: Record<string, unknown>[] = [];
    const handler: FetchLike = async (url, init) => {
      if (url.endsWith("/health")) return health();
      if (url.endsWith("/api/agent/v1/projects")) return json(200, { projects: PROJECTS });
      if (url.endsWith("/api/agent/v1/templates?includePrompts=false")) return json(200, { templates: TEMPLATES });
      if (url.endsWith("/api/agent/v1/tasks") && init.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posted.push(body);
        return json(201, {
          task: { id: `tsk_${posted.length}`, title: body.title, projectId: body.projectId },
          started: false,
        });
      }
      throw new Error(`unexpected ${url}`);
    };
    const matched = await createFolioTask({
      ...input(handler),
      input: taskInput({ title: "落入唯一默认", workspacePath: "/work/main/sub/dir" }),
    });
    expect(posted[0]).toMatchObject({ projectId: "prj_main", autoStart: true });
    expect(matched.result).toMatchObject({
      state: "created",
      task: { projectId: "prj_main", projectName: "主项目" },
    });

    const fallback = await createFolioTask({
      ...input(handler),
      input: taskInput({ title: "其他目录仍落默认", workspacePath: "/elsewhere" }),
    });
    expect(posted[1]).toMatchObject({ projectId: "prj_main" });
    expect(fallback.result).toMatchObject({ state: "created", task: { projectId: "prj_main", projectName: "主项目" } });
  });

  it("treats an empty project list and blank title as invalid input", async () => {
    const noProjects = await createFolioTask({
      ...input(async (url) => {
        if (url.endsWith("/health")) return health();
        if (url.endsWith("/projects")) return json(200, { projects: [] });
        if (url.includes("/templates")) return json(200, { templates: [] });
        throw new Error("unexpected task post");
      }),
      input: taskInput({ workspacePath: "/work/main" }),
    });
    expect(noProjects.result).toMatchObject({ state: "invalid_input" });

    let called = false;
    const blank = await createFolioTask({
      ...input(async () => {
        called = true;
        return health();
      }),
      input: taskInput({ title: "   ", projectId: "prj_main" }),
    });
    expect(blank.result).toEqual({ state: "invalid_input", message: "标题不能为空。" });
    expect(called).toBe(false);
  });

  it("maps server validation, auth, forbidden, redirect, timeout and malformed responses", async () => {
    const cases: { name: string; response: (url: string, init: RequestInit) => Response | Promise<Response>; state: string; text?: string }[] = [
      {
        name: "bad field",
        response: (url) => {
          if (url.endsWith("/health")) return health();
          return json(400, { error: { code: "bad_field", message: "标题太长。" } });
        },
        state: "invalid_input",
        text: "标题太长。",
      },
      {
        name: "unauthorized",
        response: (url) => {
          if (url.endsWith("/health")) return health();
          return json(401, { error: { code: "agent_auth", message: "令牌无效或已吊销。" } });
        },
        state: "unauthorized",
      },
      {
        name: "non admin",
        response: (url) => {
          if (url.endsWith("/health")) return health();
          return json(403, { error: { code: "admin_required", message: "admin only" } });
        },
        state: "forbidden",
        text: "admin",
      },
      {
        name: "redirect",
        response: (url) => {
          if (url.endsWith("/health")) return health();
          return new Response(null, { status: 307, headers: { location: "https://elsewhere.example" } });
        },
        state: "unexpected",
        text: "重定向",
      },
      {
        name: "malformed 201",
        response: (url) => {
          if (url.endsWith("/health")) return health();
          return json(201, { task: { id: "tsk_x" }, started: "yes" });
        },
        state: "unexpected",
      },
      {
        name: "network",
        response: (url) => {
          if (url.endsWith("/health")) return health();
          throw new TypeError("connection refused");
        },
        state: "unavailable",
      },
      {
        name: "timeout",
        response: (url, init) => {
          if (url.endsWith("/health")) return health();
          return new Promise<Response>((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
          });
        },
        state: "unavailable",
        text: "超时",
      },
    ];
    for (const item of cases) {
      const outcome = await createFolioTask({
        ...input(async (url, init) => await item.response(url, init), { timeoutMs: 20 }),
        input: taskInput({ projectId: "prj_main" }),
      });
      expect(outcome.result.state, item.name).toBe(item.state);
      if (item.text && "message" in outcome.result) expect(outcome.result.message, item.name).toContain(item.text);
    }
  });
});
