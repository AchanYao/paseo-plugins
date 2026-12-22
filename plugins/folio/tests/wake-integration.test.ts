import { describe, expect, it, vi } from "vitest";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { isAgentEligibleForWake, resolvePanelWakeOnComplete } from "../client/create-logic.js";
import { buildFolioTools, buildShortcutTool } from "../server/agent-tools.js";
import { createTaskWithWake } from "../server/create-flow.js";
import { folioCreateTaskInputSchema, folioTaskCardSchema, folioWakeAttachRpc } from "../shared/contract.js";
import { taskCardData } from "../shared/create.js";

const SITE = {
  state: "online" as const,
  url: "https://folio.example",
  healthUrl: "https://folio.example",
  demo: false,
  sdk: "0.17.1",
  message: "",
  checkedAt: "2026-12-23T00:00:00.000Z",
  urlSource: "settings" as const,
};

function toolContext(): AgentToolContext {
  return {
    agent: {
      id: "agt-src",
      workspaceId: "wks-1",
      parentAgentId: null,
      provider: "codex",
      cwd: "/work/repo",
      title: "讨论",
      background: false,
      metadata: {},
    },
    paseo: {} as never,
    notifications: {} as never,
    signal: new AbortController().signal,
  };
}

describe("createTaskWithWake shared entry", () => {
  it("registers wake watch by default and skips when wakeOnComplete is false", async () => {
    const registerWatch = vi.fn(async () => ({ registered: true, note: "到达终态后将排队唤醒当前对话。" }));
    const createTask = vi.fn(async (input) => ({
      site: SITE,
      result: {
        state: "created" as const,
        task: { id: "tsk_w1", title: input.title, projectId: "prj_1", projectName: "paseo-plugin" },
        started: true,
        startError: "",
        autoStart: true,
        timelineWarning: "",
      },
    }));

    const on = await createTaskWithWake(
      { createTask, wakeService: { registerWatch } },
      { title: "默认开启", agentId: "agt-src" },
    );
    expect(on.result.state).toBe("created");
    if (on.result.state === "created") {
      expect(on.result.wakeRegistered).toBe(true);
      expect(on.result.wakeNote).toContain("排队唤醒");
    }
    expect(registerWatch).toHaveBeenCalledTimes(1);

    const off = await createTaskWithWake(
      { createTask, wakeService: { registerWatch } },
      { title: "显式关闭", agentId: "agt-src", wakeOnComplete: false },
    );
    expect(off.result.state).toBe("created");
    if (off.result.state === "created") {
      expect(off.result.wakeRegistered).toBe(false);
      expect(off.result.wakeNote).toBe("未开启完成后自动唤醒。");
    }
    expect(registerWatch).toHaveBeenCalledTimes(1);
  });
});

describe("contracts and client wake eligibility", () => {
  it("accepts wakeOnComplete on create input and keeps legacy timeline cards valid", () => {
    expect(folioCreateTaskInputSchema.parse({ title: "t" }).wakeOnComplete).toBeUndefined();
    expect(folioCreateTaskInputSchema.parse({ title: "t", wakeOnComplete: false }).wakeOnComplete).toBe(false);
    expect(folioWakeAttachRpc.name).toBe("folio.wake_attach");

    const legacyCard = {
      taskId: "tsk_1",
      title: "旧卡片",
      projectName: "p",
      started: true,
      autoStart: true,
      startError: "",
      folioUrl: "https://folio.example",
    };
    expect(folioTaskCardSchema.parse(legacyCard)).toEqual(legacyCard);

    const newCard = taskCardData({
      task: { id: "tsk_2", title: "新卡片", projectId: "p1", projectName: "p" },
      started: true,
      autoStart: true,
      startError: "",
      folioUrl: "https://folio.example",
      wakeEnabled: true,
      wakeNote: "已注册",
    });
    expect(folioTaskCardSchema.parse(newCard)).toMatchObject({ wakeEnabled: true, wakeNote: "已注册" });
  });

  it("gates panel wake checkbox eligibility to standalone active agents", () => {
    expect(isAgentEligibleForWake(null)).toBe(false);
    expect(isAgentEligibleForWake({ id: "a", background: true })).toBe(false);
    expect(isAgentEligibleForWake({ id: "a", archivedAt: "2026-12-23T00:00:00.000Z" })).toBe(false);
    expect(isAgentEligibleForWake({ id: "a", labels: { "folio.task_id": "tsk_1" } })).toBe(false);
    expect(isAgentEligibleForWake({ id: "a", labels: { "other.k": "v" } })).toBe(true);

    expect(resolvePanelWakeOnComplete({ eligible: true, userChoice: null })).toBe(true);
    expect(resolvePanelWakeOnComplete({ eligible: true, userChoice: false })).toBe(false);
    expect(resolvePanelWakeOnComplete({ eligible: false, userChoice: true })).toBe(false);
  });

  it("forwards wakeOnComplete=false and wake status from folio_create_task tool", async () => {
    const [, createTool] = buildFolioTools({
      loadMeta: async () => ({ site: SITE, meta: { state: "ready", projects: [], templates: [] } }),
      createTask: async (input) => ({
        site: SITE,
        result: {
          state: "created",
          task: { id: "tsk_t", title: input.title, projectId: "p", projectName: "p" },
          started: true,
          startError: "",
          autoStart: true,
          timelineWarning: "",
          wakeRegistered: input.wakeOnComplete !== false,
          wakeNote: input.wakeOnComplete === false ? "未开启完成后自动唤醒。" : "到达终态后将排队唤醒当前对话。",
        },
      }),
    });

    const offResult = await createTool!.execute({ title: "不唤醒", wakeOnComplete: false }, toolContext());
    expect(offResult.text).toContain("完成唤醒：未开启");
    expect(offResult.structuredContent).toMatchObject({ wakeRegistered: false, wakeLabel: "未开启" });

    const onResult = await createTool!.execute({ title: "默认唤醒" }, toolContext());
    expect(onResult.text).toContain("完成唤醒：已开启");
    expect(onResult.structuredContent).toMatchObject({ wakeRegistered: true, wakeLabel: "已开启" });
  });

  it("forwards wakeOnComplete through buildShortcutTool and reports wake status", async () => {
    const seen: Array<boolean | undefined> = [];
    const shortcutTool = buildShortcutTool(
      {
        id: "sc_1",
        enabled: true,
        toolName: "folio_page_design",
        templateId: "tpl_design",
        templateName: "页面高上限设计流程",
        triggerHint: "页面设计",
        slashCommand: "design-page",
        defaultProjectId: "",
        autoStart: true,
      },
      {
        loadMeta: async () => ({ site: SITE, meta: { state: "ready", projects: [], templates: [] } }),
        createTask: async (input) => {
          seen.push(input.wakeOnComplete);
          return {
            site: SITE,
            result: {
              state: "created",
              task: { id: "tsk_sc", title: input.title, projectId: "p", projectName: "p" },
              started: true,
              startError: "",
              autoStart: true,
              timelineWarning: "",
              wakeRegistered: input.wakeOnComplete !== false,
              wakeNote: input.wakeOnComplete === false ? "未开启完成后自动唤醒。" : "到达终态后将排队唤醒当前对话。",
            },
          };
        },
        appendTimelineCard: async () => undefined,
      },
    );

    const onRes = await shortcutTool.execute({ title: "新页面设计" }, toolContext());
    expect(onRes.text).toContain("完成唤醒：已开启");
    expect(onRes.structuredContent).toMatchObject({ wakeRegistered: true, wakeLabel: "已开启" });

    const offRes = await shortcutTool.execute({ title: "不唤醒设计", wakeOnComplete: false }, toolContext());
    expect(offRes.text).toContain("完成唤醒：未开启");
    expect(offRes.structuredContent).toMatchObject({ wakeRegistered: false, wakeLabel: "未开启" });
    expect(seen).toEqual([true, false]);
  });
});
