import { describe, expect, it } from "vitest";
import { findConversationAgentId, parseSlashArgs, validateCreateDraft } from "../client/create-logic.js";
import { resolveDefaultProject, startOutcome, taskCardData } from "../shared/create.js";
import type { FolioProject } from "../shared/contract.js";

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

describe("slash arguments", () => {
  it("opens the panel when empty and creates with a trimmed title otherwise", () => {
    expect(parseSlashArgs("")).toEqual({ kind: "open-panel" });
    expect(parseSlashArgs("   ")).toEqual({ kind: "open-panel" });
    expect(parseSlashArgs("  新任务标题  ")).toEqual({ kind: "create", title: "新任务标题" });
  });
});

describe("draft validation", () => {
  const base = {
    title: " 标题 ",
    projectId: " prj_1 ",
    description: " 说明 ",
    acceptanceCriteria: " 验收 ",
    priority: " high ",
    templateId: " tpl_1 ",
    autoStart: false,
  };
  it("trims the fields and keeps autoStart=false", () => {
    expect(validateCreateDraft(base)).toEqual({
      ok: true,
      values: {
        title: "标题",
        projectId: "prj_1",
        description: "说明",
        acceptanceCriteria: "验收",
        priority: "high",
        templateId: "tpl_1",
        autoStart: false,
      },
    });
  });

  it("rejects blank or too-long titles and missing projects", () => {
    expect(validateCreateDraft({ ...base, title: "  " })).toEqual({ ok: false, message: "请填写任务标题。" });
    expect(validateCreateDraft({ ...base, title: "x".repeat(161) })).toEqual({ ok: false, message: "标题不能超过 160 字。" });
    expect(validateCreateDraft({ ...base, projectId: "" })).toEqual({ ok: false, message: "请选择一个项目。" });
  });
});

describe("start presentation", () => {
  it("names started, backlog, missing-template and failed starts distinctly", () => {
    expect(startOutcome({ started: true, startError: "", autoStart: true })).toEqual({
      label: "已启动",
      detail: "流程已启动。",
      tone: "success",
    });
    expect(startOutcome({ started: false, startError: "", autoStart: false })).toMatchObject({
      label: "未启动",
      detail: "已选择仅记待办，未启动流程。",
      tone: "warning",
    });
    expect(startOutcome({ started: false, startError: "", autoStart: true })).toMatchObject({
      label: "未启动",
      detail: "没有可用的流程模板，流程未启动。",
      tone: "warning",
    });
    expect(startOutcome({ started: false, startError: " 模型不可用 ", autoStart: true })).toEqual({
      label: "未启动",
      detail: "启动失败：模型不可用",
      tone: "danger",
    });
  });

  it("builds a card that falls back to the project id", () => {
    expect(
      taskCardData({
        task: { id: "tsk_1", title: "标题", projectId: "prj_1", projectName: "" },
        started: false,
        autoStart: true,
        startError: "失败",
        folioUrl: "https://folio.example",
      }),
    ).toEqual({
      taskId: "tsk_1",
      title: "标题",
      projectName: "prj_1",
      started: false,
      autoStart: true,
      startError: "失败",
      folioUrl: "https://folio.example",
    });
  });
});

describe("default project resolution", () => {
  const projects = [
    project("root", { defaultCwd: "/work", isDefault: true }),
    project("deep", { defaultCwd: "/work/main" }),
    project("win", { defaultCwd: "C:\\Repo" }),
    project("blank", { defaultCwd: "" }),
  ];

  it("selects only the unique default project without matching workspace paths or first project", () => {
    expect(resolveDefaultProject(projects)).toEqual({ ok: true, project: projects[0] });
    expect(resolveDefaultProject([project("first"), project("second")])).toMatchObject({ ok: false, reason: "none" });
    expect(
      resolveDefaultProject([
        project("a", { isDefault: true }),
        project("b", { isDefault: true }),
      ]),
    ).toMatchObject({ ok: false, reason: "multiple" });
    expect(resolveDefaultProject([])).toMatchObject({ ok: false, reason: "none" });
  });
});

describe("conversation agent lookup", () => {
  it("prefers an active agent tab in a pane, then any agent tab, and ignores empty ids", () => {
    const tabs: { id: string; panelId: string; params: Record<string, string | number> }[] = [
      { id: "t1", panelId: "paseo/agent", params: { agentId: "agent-a" } },
      { id: "t2", panelId: "folio/create-task", params: {} },
      { id: "t3", panelId: "paseo/agent", params: { agentId: "agent-b" } },
    ];
    expect(findConversationAgentId({ tabs, panes: [{ activeTabId: "t2" }, { activeTabId: "t3" }] })).toBe("agent-b");
    expect(findConversationAgentId({ tabs, panes: [{ activeTabId: "t2" }] })).toBe("agent-a");
    expect(
      findConversationAgentId({
        tabs: [{ id: "t4", panelId: "paseo/agent", params: { agentId: "   " } }],
        panes: [],
      }),
    ).toBeNull();
  });
});
