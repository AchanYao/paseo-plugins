import { describe, expect, it } from "vitest";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import {
  buildAttachSessionPayload,
  isSelfAttach,
  mapAttachSessionError,
  MISSING_RUN_MESSAGE,
  SELF_ATTACH_WAKE_NOTE,
  UPGRADE_REQUIRED_MESSAGE,
  validateAttachPrecheck,
} from "../server/attach-session.js";
import { buildFolioTools, buildShortcutTool } from "../server/agent-tools.js";
import { createFolioTask, loadFolioCreateMeta, type AccessInput } from "../server/create.js";
import { createTaskWithWake } from "../server/create-flow.js";
import type { FetchLike } from "../server/probe.js";
import type { FolioCreateMeta, FolioStageSummary } from "../shared/contract.js";
import { attachOutcome, taskCardData } from "../shared/create.js";
import type { FolioTemplateShortcut } from "../shared/template-shortcuts.js";

const NOW = () => new Date("2026-12-24T08:00:00.000Z");
const TOKEN = "folio-attach-test-token";

const SITE = {
  state: "online" as const,
  url: "https://folio.example",
  healthUrl: "https://folio.example",
  demo: false,
  sdk: "0.22.1",
  message: "",
  checkedAt: "2026-12-24T08:00:00.000Z",
  urlSource: "settings" as const,
};

const STAGES: FolioStageSummary[] = [
  { id: "stg_dispatch", position: 0, name: "分发", kind: "agent", isolateWorkspace: false, autoAdvance: true, allowAgentDispatch: true },
  { id: "stg_scope", position: 1, name: "立项与定稿", kind: "agent", isolateWorkspace: false, autoAdvance: true, allowAgentDispatch: false },
  { id: "stg_impl", position: 2, name: "实现与自测", kind: "agent", isolateWorkspace: true, autoAdvance: true, allowAgentDispatch: false },
  { id: "stg_review", position: 3, name: "人工审查", kind: "human", isolateWorkspace: false, autoAdvance: false, allowAgentDispatch: false },
];

const UPGRADED_PROJECTS = [
  {
    id: "prj_main",
    name: "主项目",
    summary: "主要工作",
    isDefault: true,
    defaultTemplateId: "tpl_std",
    defaultCwd: "/work/main",
    defaultTemplateStages: STAGES.map(({ allowAgentDispatch: _ignored, ...rest }) => rest),
  },
  {
    id: "prj_empty",
    name: "空模板项目",
    summary: "",
    isDefault: false,
    defaultTemplateId: null,
    defaultCwd: "/work/empty",
    defaultTemplateStages: [],
  },
];

const UPGRADED_TEMPLATES = [
  {
    id: "tpl_std",
    name: "标准研发流程",
    stages: STAGES.map((stage) => ({
      ...stage,
      promptTemplate: "VERY LONG PROMPT THAT MUST NOT LEAK",
      rejectLimitPrompt: "REJECT PROMPT THAT MUST NOT LEAK",
    })),
  },
  {
    id: "tpl_human_only",
    name: "纯人工流程",
    stages: [
      { id: "stg_h1", position: 0, name: "人工拍板", kind: "human", isolateWorkspace: false, autoAdvance: false, allowAgentDispatch: false },
    ],
  },
];

const OLD_PROJECTS = [
  {
    id: "prj_main",
    name: "主项目",
    summary: "主要工作",
    isDefault: true,
    defaultTemplateId: "tpl_std",
    defaultCwd: "/work/main",
  },
];

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function health(): Response {
  return json(200, { ok: true, demo: false, sdk: "0.22.1" });
}

function access(fetchImpl: FetchLike, overrides: Partial<AccessInput> = {}): AccessInput {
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

function toolContext(overrides: Partial<AgentToolContext["agent"]> = {}): AgentToolContext {
  return {
    agent: {
      id: "agt-parent",
      workspaceId: "wks-empty",
      parentAgentId: null,
      provider: "antigravity",
      cwd: "/empty",
      title: "Parent Chat",
      background: false,
      metadata: {},
      ...overrides,
    },
    paseo: {
      hosts: {
        list: async () => ({ self: { serverId: "srv_mac", label: "Mac 本机" } }),
      },
      agents: {
        ref: () => ({
          timeline: {
            append: async () => {},
          },
        }),
      },
    } as never,
    notifications: {} as never,
    signal: new AbortController().signal,
  };
}

describe("attach session pure helpers", () => {
  it("isolates workspaceId so attaching a subagent never inherits the parent workspaceId", () => {
    const self = buildAttachSessionPayload({
      title: "t",
      agentId: "agt-parent",
      workspaceId: "wks-parent",
      hostId: "srv_mac",
      attachSession: { templateStageId: "stg_impl", mode: "deliver", summary: "done" },
    });
    expect(self).toEqual({
      ok: true,
      effectiveAgentId: "agt-parent",
      mode: "deliver",
      payload: {
        agentId: "agt-parent",
        serverId: "srv_mac",
        workspaceId: "wks-parent",
        templateStageId: "stg_impl",
        mode: "deliver",
        summary: "done",
      },
    });
    expect(isSelfAttach({ agentId: "agt-parent", attachSession: {} })).toBe(true);

    const sub = buildAttachSessionPayload({
      title: "t",
      agentId: "agt-parent",
      workspaceId: "wks-empty",
      hostId: "srv_mac",
      attachSession: { agentId: "agt-child", templateStageId: "stg_impl", mode: "adopt" },
    });
    expect(sub).toEqual({
      ok: true,
      effectiveAgentId: "agt-child",
      mode: "adopt",
      payload: {
        agentId: "agt-child",
        serverId: "srv_mac",
        templateStageId: "stg_impl",
        mode: "adopt",
      },
    });
    expect(isSelfAttach({ agentId: "agt-parent", attachSession: { agentId: "agt-child" } })).toBe(false);

    const explicitSubWorkspace = buildAttachSessionPayload({
      title: "t",
      agentId: "agt-parent",
      workspaceId: "wks-empty",
      attachSession: { agentId: "agt-child", workspaceId: "wks-worktree", mode: "adopt" },
    });
    expect(explicitSubWorkspace.ok).toBe(true);
    if (explicitSubWorkspace.ok) {
      expect(explicitSubWorkspace.payload.workspaceId).toBe("wks-worktree");
    }
  });

  it("rejects non-empty summary in adopt mode and missing target agentId", () => {
    expect(
      buildAttachSessionPayload({
        title: "t",
        agentId: "agt-1",
        attachSession: { mode: "adopt", summary: "should fail" },
      }),
    ).toMatchObject({ ok: false });

    expect(
      buildAttachSessionPayload({
        title: "t",
        attachSession: { mode: "adopt" },
      }),
    ).toMatchObject({ ok: false });

    expect(
      buildAttachSessionPayload({
        title: "t",
        agentId: "agt-1",
        attachSession: { mode: "deliver", summary: "x".repeat(20_001) },
      }),
    ).toMatchObject({ ok: false });

    expect(
      buildAttachSessionPayload({
        title: "t",
        agentId: "agt-1",
        attachSession: { mode: "adopt", nextAction: "y".repeat(501) },
      }),
    ).toMatchObject({ ok: false });
  });

  it("prechecks upgrade capability, template presence, autoStart, and eligible stage kinds", () => {
    const cleanStages = STAGES;
    const readyMeta = {
      supportsAttachSession: true,
      projects: [{ id: "prj_main", name: "主项目", summary: "", isDefault: true, defaultTemplateId: "tpl_std", defaultCwd: "" }],
      templates: [
        { id: "tpl_std", name: "标准研发流程", stages: cleanStages },
        { id: "tpl_human_only", name: "纯人工流程", stages: [{ id: "stg_h1", position: 0, name: "人工", kind: "human", isolateWorkspace: false, autoAdvance: false, allowAgentDispatch: false }] },
      ],
    };

    expect(
      validateAttachPrecheck({
        meta: { ...readyMeta, supportsAttachSession: false },
        projectId: "prj_main",
        templateId: "tpl_std",
        autoStart: true,
        attach: { templateStageId: "stg_impl" },
      }),
    ).toEqual({ ok: false, message: UPGRADE_REQUIRED_MESSAGE });

    expect(
      validateAttachPrecheck({
        meta: readyMeta,
        projectId: "prj_main",
        templateId: "tpl_std",
        autoStart: false,
        attach: { templateStageId: "stg_impl" },
      }).ok,
    ).toBe(false);

    expect(
      validateAttachPrecheck({
        meta: readyMeta,
        projectId: "prj_main",
        templateId: "",
        autoStart: true,
        attach: {},
      }).ok,
    ).toBe(false);

    expect(
      validateAttachPrecheck({
        meta: readyMeta,
        projectId: "prj_main",
        templateId: "tpl_std",
        autoStart: true,
        attach: { templateStageId: "stg_dispatch" },
      }),
    ).toMatchObject({ ok: false, message: expect.stringContaining("分发阶段") });

    expect(
      validateAttachPrecheck({
        meta: readyMeta,
        projectId: "prj_main",
        templateId: "tpl_std",
        autoStart: true,
        attach: { templateStageId: "stg_review" },
      }),
    ).toMatchObject({ ok: false, message: expect.stringContaining("Agent 阶段") });

    expect(
      validateAttachPrecheck({
        meta: readyMeta,
        projectId: "prj_main",
        templateId: "tpl_std",
        autoStart: true,
        attach: { templateStageId: "stg_impl" },
      }),
    ).toMatchObject({ ok: true, targetStage: { id: "stg_impl", name: "实现与自测" } });
  });

  it("maps upstream English attachSession error codes to clear Chinese messages preserving details", () => {
    const codes = [
      "session_already_bound",
      "session_owned_by_folio",
      "session_has_permissions",
      "session_not_eligible",
      "workspace_mismatch",
      "invalid_stage_kind",
      "bad_stage",
      "no_template",
      "agent_missing",
      "paseo_unreachable",
      "ambiguous_connection",
      "send_prompt_unsupported",
      "bad_field",
      "workflow_busy",
      "stage_run_open",
      "waiting_human",
      "not_found",
    ];
    for (const code of codes) {
      const text = mapAttachSessionError(code, `raw detail for ${code}`, 409);
      expect(text, code).toMatch(/[\u4e00-\u9fff]/);
      expect(text, code).toContain(`raw detail for ${code}`);
    }

    const hostMismatch = mapAttachSessionError("workspace_mismatch", "session.server_id_mismatch: wrong host", 409);
    expect(hostMismatch).toContain("宿主机");
    expect(hostMismatch).toContain("session.server_id_mismatch");
  });
});

describe("metadata and createFolioTask with attachSession", () => {
  it("requests templates?includePrompts=false and strips prompt fields while exposing supportsAttachSession", async () => {
    const requestedUrls: string[] = [];
    const loaded = await loadFolioCreateMeta(
      access(async (url) => {
        requestedUrls.push(url);
        if (url.endsWith("/health")) return health();
        if (url.endsWith("/api/agent/v1/projects")) return json(200, { projects: UPGRADED_PROJECTS });
        if (url.includes("/api/agent/v1/templates")) return json(200, { templates: UPGRADED_TEMPLATES });
        return json(404, {});
      }),
    );
    expect(requestedUrls.some((u) => u.endsWith("/api/agent/v1/templates?includePrompts=false"))).toBe(true);
    expect(loaded.meta.state).toBe("ready");
    if (loaded.meta.state !== "ready") return;
    expect(loaded.meta.supportsAttachSession).toBe(true);
    expect(loaded.meta.projects[0]?.defaultTemplateStages).toHaveLength(4);
    expect(loaded.meta.templates[0]?.stages).toHaveLength(4);
    expect(JSON.stringify(loaded.meta)).not.toContain("MUST NOT LEAK");
  });

  it("blocks attachSession before POST on old Folio sites lacking defaultTemplateStages", async () => {
    let posted = false;
    const outcome = await createFolioTask({
      ...access(async (url, init) => {
        if (url.endsWith("/health")) return health();
        if (url.endsWith("/api/agent/v1/projects")) return json(200, { projects: OLD_PROJECTS });
        if (url.includes("/api/agent/v1/templates")) return json(200, { templates: [{ id: "tpl_std", name: "标准" }] });
        if (url.endsWith("/api/agent/v1/tasks") && init.method === "POST") {
          posted = true;
          return json(201, { task: { id: "tsk_orphan" }, started: true });
        }
        return json(404, {});
      }),
      input: {
        title: "补单关联",
        projectId: "prj_main",
        templateId: "tpl_std",
        autoStart: true,
        agentId: "agt-1",
        workspaceId: "wks-1",
        attachSession: { mode: "adopt" },
      },
    });
    expect(posted).toBe(false);
    expect(outcome.result).toEqual({ state: "invalid_input", message: UPGRADE_REQUIRED_MESSAGE });
  });

  it("posts attachSession, checks run presence, and returns attach outcome + labelSyncWarning", async () => {
    const bodies: Record<string, unknown>[] = [];
    const okOutcome = await createFolioTask({
      ...access(async (url, init) => {
        if (url.endsWith("/health")) return health();
        if (url.endsWith("/api/agent/v1/projects")) return json(200, { projects: UPGRADED_PROJECTS });
        if (url.includes("/api/agent/v1/templates")) return json(200, { templates: UPGRADED_TEMPLATES });
        if (url.endsWith("/api/agent/v1/tasks") && init.method === "POST") {
          bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return json(201, {
            task: {
              id: "tsk_attached",
              title: "实现完成补单",
              projectId: "prj_main",
              projectName: "主项目",
              status: "in_progress",
              workflowState: "running",
              currentStageId: "tstg_next",
            },
            started: true,
            run: { id: "run_1", taskStageId: "tstg_impl", status: "delivered", paseoAgentId: "agt-child" },
            skippedStageIds: ["tstg_0", "tstg_1"],
            labelSync: { synced: false, error: "paseo offline" },
          });
        }
        return json(404, {});
      }),
      input: {
        title: "实现完成补单",
        projectId: "prj_main",
        templateId: "tpl_std",
        autoStart: true,
        agentId: "agt-parent",
        workspaceId: "wks-empty",
        hostId: "srv_mac",
        attachSession: {
          agentId: "agt-child",
          templateStageId: "stg_impl",
          mode: "deliver",
          summary: "已完成代码与单测",
          nextAction: "进入审查",
        },
      },
    });
    expect(bodies[0]?.attachSession).toEqual({
      agentId: "agt-child",
      serverId: "srv_mac",
      templateStageId: "stg_impl",
      mode: "deliver",
      summary: "已完成代码与单测",
      nextAction: "进入审查",
    });
    expect(okOutcome.result).toMatchObject({
      state: "created",
      task: { id: "tsk_attached" },
      attachedStageId: "stg_impl",
      attachedStageName: "实现与自测",
      attachMode: "deliver",
      attachedAgentId: "agt-child",
      skippedStageCount: 2,
      workflowState: "running",
      labelSyncWarning: "paseo offline",
    });

    const missingRun = await createFolioTask({
      ...access(async (url, init) => {
        if (url.endsWith("/health")) return health();
        if (url.endsWith("/api/agent/v1/projects")) return json(200, { projects: UPGRADED_PROJECTS });
        if (url.includes("/api/agent/v1/templates")) return json(200, { templates: UPGRADED_TEMPLATES });
        if (url.endsWith("/api/agent/v1/tasks") && init.method === "POST") {
          return json(201, {
            task: { id: "tsk_norun", title: "x", projectId: "prj_main", projectName: "主项目" },
            started: true,
          });
        }
        return json(404, {});
      }),
      input: {
        title: "x",
        projectId: "prj_main",
        templateId: "tpl_std",
        agentId: "agt-1",
        attachSession: { templateStageId: "stg_impl", mode: "adopt" },
      },
    });
    expect(missingRun.result.state).toBe("unexpected");
    if (missingRun.result.state === "unexpected") {
      expect(missingRun.result.message).toContain("tsk_norun");
      expect(missingRun.result.message).toContain(MISSING_RUN_MESSAGE);
    }
  });

  it("maps HTTP 502 paseo_unreachable and 409 session_already_bound to Chinese errors", async () => {
    const conflict = await createFolioTask({
      ...access(async (url, init) => {
        if (url.endsWith("/health")) return health();
        if (url.endsWith("/api/agent/v1/projects")) return json(200, { projects: UPGRADED_PROJECTS });
        if (url.includes("/api/agent/v1/templates")) return json(200, { templates: UPGRADED_TEMPLATES });
        if (url.endsWith("/api/agent/v1/tasks") && init.method === "POST") {
          return json(409, { error: { code: "session_already_bound", message: "already bound to tsk_old" } });
        }
        return json(404, {});
      }),
      input: {
        title: "conflict",
        projectId: "prj_main",
        templateId: "tpl_std",
        agentId: "agt-1",
        attachSession: { templateStageId: "stg_impl", mode: "adopt" },
      },
    });
    expect(conflict.result.state).toBe("invalid_input");
    if (conflict.result.state === "invalid_input") {
      expect(conflict.result.message).toContain("已被其他 Folio 任务或阶段绑定");
      expect(conflict.result.message).toContain("tsk_old");
    }

    const unreachable = await createFolioTask({
      ...access(async (url, init) => {
        if (url.endsWith("/health")) return health();
        if (url.endsWith("/api/agent/v1/projects")) return json(200, { projects: UPGRADED_PROJECTS });
        if (url.includes("/api/agent/v1/templates")) return json(200, { templates: UPGRADED_TEMPLATES });
        if (url.endsWith("/api/agent/v1/tasks") && init.method === "POST") {
          return json(502, { error: { code: "paseo_unreachable", message: "connection timeout" } });
        }
        return json(404, {});
      }),
      input: {
        title: "unreachable",
        projectId: "prj_main",
        templateId: "tpl_std",
        agentId: "agt-1",
        attachSession: { templateStageId: "stg_impl", mode: "adopt" },
      },
    });
    expect(unreachable.result.state).toBe("unavailable");
    if (unreachable.result.state === "unavailable") {
      expect(unreachable.result.message).toContain("无法连接");
    }

    const badCapability = await createFolioTask({
      ...access(async (url, init) => {
        if (url.endsWith("/health")) return health();
        if (url.endsWith("/api/agent/v1/projects")) return json(200, { projects: UPGRADED_PROJECTS });
        if (url.includes("/api/agent/v1/templates")) return json(200, { templates: UPGRADED_TEMPLATES });
        if (url.endsWith("/api/agent/v1/tasks") && init.method === "POST") {
          return json(400, { error: { code: "send_prompt_unsupported", message: "unsupported on host" } });
        }
        return json(404, {});
      }),
      input: {
        title: "cap",
        projectId: "prj_main",
        templateId: "tpl_std",
        agentId: "agt-1",
        attachSession: { templateStageId: "stg_impl", mode: "adopt" },
      },
    });
    expect(badCapability.result.state).toBe("invalid_input");
    if (badCapability.result.state === "invalid_input") {
      expect(badCapability.result.message).toContain("暂不支持");
    }

    const rateLimited = await createFolioTask({
      ...access(async (url, init) => {
        if (url.endsWith("/health")) return health();
        if (url.endsWith("/api/agent/v1/projects")) return json(200, { projects: UPGRADED_PROJECTS });
        if (url.includes("/api/agent/v1/templates")) return json(200, { templates: UPGRADED_TEMPLATES });
        if (url.endsWith("/api/agent/v1/tasks") && init.method === "POST") {
          return json(429, { error: { code: "rate_limited", message: "too many requests" } });
        }
        return json(404, {});
      }),
      input: {
        title: "rl",
        projectId: "prj_main",
        templateId: "tpl_std",
        agentId: "agt-1",
        attachSession: { templateStageId: "stg_impl", mode: "adopt" },
      },
    });
    expect(rateLimited.result.state).toBe("unavailable");

    const deliveredCompleted = await createFolioTask({
      ...access(async (url, init) => {
        if (url.endsWith("/health")) return health();
        if (url.endsWith("/api/agent/v1/projects")) return json(200, { projects: UPGRADED_PROJECTS });
        if (url.includes("/api/agent/v1/templates")) return json(200, { templates: UPGRADED_TEMPLATES });
        if (url.endsWith("/api/agent/v1/tasks") && init.method === "POST") {
          return json(201, {
            task: {
              id: "tsk_done",
              title: "末阶段交付完成",
              projectId: "prj_main",
              projectName: "主项目",
              workflowState: "completed",
            },
            started: true,
            run: { id: "run_done", taskStageId: "tstg_impl", status: "delivered", paseoAgentId: "agt-1" },
          });
        }
        return json(404, {});
      }),
      input: {
        title: "末阶段交付完成",
        projectId: "prj_main",
        templateId: "tpl_std",
        agentId: "agt-1",
        attachSession: { templateStageId: "stg_impl", mode: "deliver", summary: "done" },
      },
    });
    expect(deliveredCompleted.result.state).toBe("created");
    if (deliveredCompleted.result.state === "created") {
      expect(deliveredCompleted.result.currentStageName).toBeUndefined();
      expect(attachOutcome(deliveredCompleted.result)?.workflowText).toBe("已完成");
    }
  });
});

describe("wakeOnComplete coordination and agent tools", () => {
  it("skips creation watch for self-attach and preserves parent creation watch when parent attaches a subagent", async () => {
    const receivedWatches: unknown[] = [];
    const createTask = async (
      input: { title: string; projectId?: string },
      _signal?: AbortSignal,
      creationWatch?: unknown,
    ) => {
      if (creationWatch) receivedWatches.push(creationWatch);
      return {
        site: SITE,
        result: {
          state: "created" as const,
          task: { id: "tsk_w", title: input.title, projectId: input.projectId ?? "prj_main", projectName: "主项目" },
          started: true,
          startError: "",
          autoStart: true,
          timelineWarning: "",
          ...(creationWatch
            ? {
                wakeRegistered: true,
                wakeStatus: "registered" as const,
                wakeNote: "已由 Folio 登记提醒：需要人工处理或到达终态后排队通知原对话。",
              }
            : {}),
        },
      };
    };
    const mockPaseo = {
      hosts: { list: async () => ({ self: { serverId: "srv_parent", label: "Mac" } }) },
      agents: {
        ref: (id: string) => ({
          refresh: async () =>
            id === "agt-parent"
              ? { agent: { id: "agt-parent", archivedAt: null, background: false, labels: {} }, project: null }
              : null,
        }),
      },
    };

    const selfRes = await createTaskWithWake(
      { createTask },
      {
        title: "自关联",
        agentId: "agt-parent",
        wakeOnComplete: true,
        attachSession: { mode: "adopt" },
      },
      {
        paseo: mockPaseo,
        trustedToolCaller: true,
        trustedCaller: { agentId: "agt-parent", background: false },
      },
    );
    expect(receivedWatches).toHaveLength(0);
    expect(selfRes.result).toMatchObject({
      wakeRegistered: false,
      wakeStatus: "not_registered",
      wakeNote: SELF_ATTACH_WAKE_NOTE,
    });

    const subRes = await createTaskWithWake(
      { createTask },
      {
        title: "父关联子代理",
        agentId: "agt-parent",
        workspaceId: "wks-parent",
        wakeOnComplete: true,
        attachSession: { agentId: "agt-child", mode: "deliver", summary: "done" },
      },
      {
        paseo: mockPaseo,
        trustedToolCaller: true,
        trustedCaller: { agentId: "agt-parent", background: false },
      },
    );
    expect(receivedWatches).toEqual([{ serverId: "srv_parent", paseoAgentId: "agt-parent" }]);
    expect(subRes.result).toMatchObject({ wakeRegistered: true, wakeStatus: "registered" });
  });

  it("exposes stage metadata in folio_list_projects and attach fields in create/shortcut tools", async () => {
    const meta: FolioCreateMeta = {
      site: SITE,
      meta: {
        state: "ready",
        supportsAttachSession: true,
        projects: UPGRADED_PROJECTS.map((p) => ({ ...p })),
        templates: [{ id: "tpl_std", name: "标准研发流程", stages: STAGES }],
      },
    };
    const seen: unknown[] = [];
    const deps = {
      loadMeta: async () => meta,
      createTask: async (input: unknown) => {
        seen.push(input);
        return {
          site: SITE,
          result: {
            state: "created" as const,
            task: { id: "tsk_tool", title: "关联任务", projectId: "prj_main", projectName: "主项目" },
            started: true,
            startError: "",
            autoStart: true,
            timelineWarning: "",
            attachedStageId: "stg_impl",
            attachedStageName: "实现与自测",
            attachMode: "deliver" as const,
            attachedAgentId: "agt-child",
            skippedStageCount: 2,
            workflowState: "running",
            currentStageName: "人工审查",
            labelSyncWarning: "标签写入失败",
            wakeRegistered: true,
            wakeNote: "到达终态后排队唤醒原对话。",
          },
        };
      },
    };
    const [listTool, createTool] = buildFolioTools(deps);
    const listed = await listTool!.execute({}, toolContext());
    expect(listed.structuredContent).toMatchObject({
      supportsAttachSession: true,
      projects: [
        expect.objectContaining({ id: "prj_main", defaultTemplateStages: expect.any(Array) }),
        expect.objectContaining({ id: "prj_empty", defaultTemplateStages: [] }),
      ],
      templates: [expect.objectContaining({ id: "tpl_std", stages: expect.any(Array) })],
    });

    const created = await createTool!.execute(
      {
        title: "关联任务",
        projectId: "prj_main",
        templateId: "tpl_std",
        attachSession: {
          agentId: "agt-child",
          templateStageId: "stg_impl",
          mode: "deliver",
          summary: "已实现",
        },
      },
      toolContext(),
    );
    expect(seen[0]).toMatchObject({
      attachSession: {
        agentId: "agt-child",
        templateStageId: "stg_impl",
        mode: "deliver",
        summary: "已实现",
      },
      hostId: "srv_mac",
    });
    expect(created.text).toContain("实现与自测");
    expect(created.text).toContain("已交付推进");
    expect(created.text).toContain("已跳过前 2 个阶段");
    expect(created.text).toContain("标签写入失败");

    const shortcut: FolioTemplateShortcut = {
      id: "sc_1",
      enabled: true,
      templateId: "tpl_std",
      templateName: "标准研发流程",
      defaultProjectId: "prj_main",
      autoStart: true,
      toolName: "folio_std",
      slashCommand: "std",
      triggerHint: "标准流程",
    };
    const shortcutTool = buildShortcutTool(shortcut, deps);
    const scResult = await shortcutTool.execute(
      {
        title: "快捷关联",
        attachSession: { templateStageId: "stg_impl", mode: "deliver", summary: "ok" },
      },
      toolContext(),
    );
    expect(scResult.structuredContent).toMatchObject({
      attachedStageName: "实现与自测",
      attachMode: "deliver",
      skippedStageCount: 2,
      labelSyncWarning: "标签写入失败",
    });
  });

  it("preserves attachSession validation errors in buildShortcutTool without rewriting them to missing template", async () => {
    const shortcut: FolioTemplateShortcut = {
      id: "sc_err",
      enabled: true,
      templateId: "tpl_std",
      templateName: "标准研发流程",
      defaultProjectId: "prj_main",
      autoStart: true,
      toolName: "folio_std",
      slashCommand: "std",
      triggerHint: "标准流程",
    };
    const cases = [
      "所选流程模板「标准研发流程」中不存在阶段 stg_missing，请重新选择目标阶段。",
      "模板「标准研发流程」的首阶段「分发」是分发阶段，不支持关联已有会话，请显式指定一个普通 Agent 阶段。",
      "指定的目标阶段不存在或不属于当前流程模板：bad_stage detail",
      "所选项目没有可用的流程模板，无法关联已有会话：no_template detail",
      "阶段关联参数校验失败：session.attach_create_template_id_forbidden (templateId forbidden)",
    ];
    for (const expectedMessage of cases) {
      const tool = buildShortcutTool(shortcut, {
        loadMeta: async () => ({
          site: SITE,
          meta: { state: "ready", supportsAttachSession: true, projects: [], templates: [] },
        }),
        createTask: async () => ({
          site: SITE,
          result: { state: "invalid_input", message: expectedMessage },
        }),
      });
      const res = await tool.execute(
        { title: "错误透传", attachSession: { templateStageId: "stg_missing", mode: "adopt" } },
        toolContext(),
      );
      expect(res.isError).toBe(true);
      expect(res.text).toBe(expectedMessage);
      expect(res.text).not.toContain("快捷映射");
      expect(res.structuredContent).toEqual({ state: "invalid_input", message: expectedMessage });
    }
  });

  it("formats attach outcome and preserves backward compatibility in taskCardData", () => {
    const plainCard = taskCardData({
      task: { id: "tsk_0", title: "普通", projectId: "prj_1", projectName: "P1" },
      started: true,
      autoStart: true,
      startError: "",
      folioUrl: "https://folio.example",
    });
    expect(attachOutcome(plainCard)).toBeNull();

    const attachedCard = taskCardData({
      task: { id: "tsk_1", title: "关联", projectId: "prj_1", projectName: "P1" },
      started: true,
      autoStart: true,
      startError: "",
      folioUrl: "https://folio.example",
      attachedStageId: "stg_impl",
      attachedStageName: "实现与自测",
      attachMode: "deliver",
      skippedStageCount: 2,
      workflowState: "running",
      currentStageName: "人工审查",
      labelSyncWarning: "sync error",
    });
    expect(attachOutcome(attachedCard)).toEqual({
      modeLabel: "已交付推进",
      stageText: "实现与自测",
      skippedText: "已跳过前 2 个阶段",
      workflowText: "进行中 · 人工审查",
      warningText: "sync error",
    });
  });
});
