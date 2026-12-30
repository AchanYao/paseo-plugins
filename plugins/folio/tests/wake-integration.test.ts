import { describe, expect, it, vi } from "vitest";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { isAgentEligibleForWake, resolvePanelWakeOnComplete } from "../client/create-logic.js";
import { buildFolioTools, buildShortcutTool } from "../server/agent-tools.js";
import { createTaskWithWake } from "../server/create-flow.js";
import { folioCreateTaskInputSchema, folioTaskCardSchema } from "../shared/contract.js";
import { taskCardData, wakeOutcome } from "../shared/create.js";

const SITE = {
  state: "online" as const,
  url: "https://folio.example",
  healthUrl: "https://folio.example",
  siteId: "site_1",
  demo: false,
  sdk: "0.22.1",
  message: "",
  checkedAt: "2026-12-30T00:00:00.000Z",
  urlSource: "settings" as const,
  capabilities: { sessionWatches: 1, sessionWatchHandoff: 1 },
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
    paseo: {
      hosts: { list: async () => ({ self: { serverId: "srv_mac", label: "Mac" } }) },
      agents: {
        ref: (id: string) => ({
          refresh: async () =>
            id === "agt-src"
              ? { agent: { id: "agt-src", archivedAt: null, background: false, labels: {} }, project: null }
              : null,
        }),
      },
    } as never,
    notifications: {} as never,
    signal: new AbortController().signal,
  };
}

describe("createTaskWithWake shared entry", () => {
  it("passes verified creationWatch source for trusted tools by default and skips when wakeOnComplete is false", async () => {
    const seenSources: unknown[] = [];
    const createTask = vi.fn(async (input, _signal, creationWatch) => {
      seenSources.push(creationWatch);
      return {
        site: SITE,
        result: {
          state: "created" as const,
          task: { id: "tsk_w1", title: input.title, projectId: "prj_1", projectName: "paseo-plugin" },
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
    });
    const ctx = toolContext();

    const on = await createTaskWithWake(
      { createTask },
      { title: "默认开启", agentId: "agt-src" },
      { paseo: ctx.paseo, trustedToolCaller: true, trustedCaller: { agentId: "agt-src", background: false } },
    );
    expect(on.result.state).toBe("created");
    if (on.result.state === "created") {
      expect(on.result.wakeRegistered).toBe(true);
      expect(on.result.wakeStatus).toBe("registered");
      expect(on.result.wakeNote).toContain("Folio 登记提醒");
    }

    const off = await createTaskWithWake(
      { createTask },
      { title: "显式关闭", agentId: "agt-src", wakeOnComplete: false },
      { paseo: ctx.paseo, trustedToolCaller: true, trustedCaller: { agentId: "agt-src", background: false } },
    );
    expect(off.result.state).toBe("created");
    if (off.result.state === "created") {
      expect(off.result.wakeRegistered).toBe(false);
      expect(off.result.wakeStatus).toBe("not_registered");
      expect(off.result.wakeNote).toBe("未开启完成后自动唤醒。");
    }
    expect(seenSources).toEqual([{ serverId: "srv_mac", paseoAgentId: "agt-src" }, undefined]);
  });
});

describe("contracts and client wake eligibility", () => {
  it("accepts wakeOnComplete on create input, supports wakeStatus, and keeps legacy timeline cards valid", () => {
    expect(folioCreateTaskInputSchema.parse({ title: "t" }).wakeOnComplete).toBeUndefined();
    expect(folioCreateTaskInputSchema.parse({ title: "t", wakeOnComplete: false }).wakeOnComplete).toBe(false);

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

    const registeredCard = taskCardData({
      task: { id: "tsk_2", title: "新卡片", projectId: "p1", projectName: "p" },
      started: true,
      autoStart: true,
      startError: "",
      folioUrl: "https://folio.example",
      wakeEnabled: true,
      wakeStatus: "registered",
      wakeNote: "已由 Folio 登记提醒。",
    });
    expect(folioTaskCardSchema.parse(registeredCard)).toMatchObject({
      wakeEnabled: true,
      wakeStatus: "registered",
      wakeNote: "已由 Folio 登记提醒。",
    });

    expect(wakeOutcome({ wakeStatus: "registered", wakeEnabled: true })).toMatchObject({
      label: "已登记",
      tone: "success",
    });
    expect(wakeOutcome({ wakeStatus: "not_registered", wakeEnabled: false })).toMatchObject({
      label: "未登记",
      tone: "muted",
    });
    expect(wakeOutcome({ wakeStatus: "unknown", wakeEnabled: false })).toMatchObject({
      label: "结果未知",
      tone: "warning",
    });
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

  it("forwards wakeOnComplete=false and distinguishes registered/not_registered/unknown from folio_create_task tool", async () => {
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
          wakeRegistered: input.title === "默认唤醒",
          wakeStatus:
            input.title === "结果未知"
              ? "unknown"
              : input.wakeOnComplete === false
                ? "not_registered"
                : "registered",
          wakeNote:
            input.title === "结果未知"
              ? "提醒激活超时，登记结果未知。"
              : input.wakeOnComplete === false
                ? "未开启完成后自动唤醒。"
                : "已由 Folio 登记提醒。",
        },
      }),
    });

    const offResult = await createTool!.execute({ title: "不唤醒", wakeOnComplete: false }, toolContext());
    expect(offResult.text).toContain("完成唤醒：未登记");
    expect(offResult.structuredContent).toMatchObject({
      wakeRegistered: false,
      wakeStatus: "not_registered",
      wakeLabel: "未登记",
    });

    const onResult = await createTool!.execute({ title: "默认唤醒" }, toolContext());
    expect(onResult.text).toContain("完成唤醒：已登记");
    expect(onResult.structuredContent).toMatchObject({
      wakeRegistered: true,
      wakeStatus: "registered",
      wakeLabel: "已登记",
    });

    const unknownResult = await createTool!.execute({ title: "结果未知" }, toolContext());
    expect(unknownResult.text).toContain("完成唤醒：结果未知");
    expect(unknownResult.structuredContent).toMatchObject({
      wakeRegistered: false,
      wakeStatus: "unknown",
      wakeLabel: "结果未知",
    });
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
              wakeStatus: input.wakeOnComplete === false ? "not_registered" : "registered",
              wakeNote: input.wakeOnComplete === false ? "未开启完成后自动唤醒。" : "已由 Folio 登记提醒。",
            },
          };
        },
        appendTimelineCard: async () => undefined,
      },
    );

    const onRes = await shortcutTool.execute({ title: "新页面设计" }, toolContext());
    expect(onRes.text).toContain("完成唤醒：已登记");
    expect(onRes.structuredContent).toMatchObject({
      wakeRegistered: true,
      wakeStatus: "registered",
      wakeLabel: "已登记",
    });

    const offRes = await shortcutTool.execute({ title: "不唤醒设计", wakeOnComplete: false }, toolContext());
    expect(offRes.text).toContain("完成唤醒：未登记");
    expect(offRes.structuredContent).toMatchObject({
      wakeRegistered: false,
      wakeStatus: "not_registered",
      wakeLabel: "未登记",
    });
    expect(seen).toEqual([true, false]);
  });
});
