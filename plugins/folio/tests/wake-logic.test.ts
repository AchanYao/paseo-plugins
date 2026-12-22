import { describe, expect, it } from "vitest";
import { wakeOutcome } from "../shared/create.js";
import {
  WAKE_MESSAGE_MAX_CHARS,
  classifyFolioTaskTerminal,
  formatWakeMessage,
  hasFolioStageLabel,
  siteOriginOf,
  wakeBackoffMs,
  wakeMessageId,
} from "../shared/wake.js";

describe("classifyFolioTaskTerminal", () => {
  it("recognizes completed, closed, failed, and blocked terminal states", () => {
    expect(classifyFolioTaskTerminal({ status: "done", workflowState: "running" })).toBe("completed");
    expect(classifyFolioTaskTerminal({ status: "in_progress", workflowState: "completed" })).toBe("completed");
    expect(classifyFolioTaskTerminal({ status: "in_progress", completedAt: "2026-12-23T01:00:00.000Z" })).toBe("completed");

    expect(classifyFolioTaskTerminal({ status: "closed", workflowState: "idle" })).toBe("closed");
    expect(classifyFolioTaskTerminal({ status: "done", workflowState: "closed" })).toBe("closed");
    expect(classifyFolioTaskTerminal({ status: "in_progress", closedAt: "2026-12-23T01:00:00.000Z" })).toBe("closed");

    expect(classifyFolioTaskTerminal({ status: "in_progress", workflowState: "failed" })).toBe("failed");
    expect(classifyFolioTaskTerminal({ status: "blocked", workflowState: "running" })).toBe("blocked");
    expect(classifyFolioTaskTerminal({ status: "in_progress", workflowState: "blocked" })).toBe("blocked");
  });

  it("keeps waiting on non-terminal and human-attention states", () => {
    const waiting = [
      { status: "backlog", workflowState: "idle" },
      { status: "ready", workflowState: "idle" },
      { status: "in_progress", workflowState: "running" },
      { status: "awaiting_review", workflowState: "waiting_human" },
      { status: "in_progress", workflowState: "waiting_dependencies" },
      { status: "in_progress", workflowState: "waiting_slot" },
      { status: "in_progress", workflowState: "waiting_timer" },
      { status: "in_progress", workflowState: "awaiting_delivery" },
      { status: "in_progress", workflowState: "waiting_human" },
      { status: "", workflowState: "" },
    ];
    for (const item of waiting) {
      expect(classifyFolioTaskTerminal(item), JSON.stringify(item)).toBeNull();
    }
  });
});

describe("formatWakeMessage", () => {
  it("includes title, task id, project, final state, ended stage, summary, safe URL, and guard notice", () => {
    const message = formatWakeMessage({
      kind: "completed",
      taskId: "tsk_abc",
      title: "实现自动唤醒",
      projectName: "paseo-plugin",
      status: "done",
      workflowState: "completed",
      endedStageName: "归档与复盘",
      summary: "所有单测与双端验证通过。",
      siteUrl: "https://folio.example.com",
    });
    expect(message).toContain("[Folio 任务已完成] 实现自动唤醒 (tsk_abc)");
    expect(message).toContain("项目：paseo-plugin");
    expect(message).toContain("最终状态：done / completed");
    expect(message).toContain("结束阶段：归档与复盘");
    expect(message).toContain("关键摘要：所有单测与双端验证通过。");
    expect(message).toContain("站点：https://folio.example.com");
    expect(message).toContain("切勿越权自动审批");
  });

  it("omits unsafe non-http URLs and truncates summaries to <= 1500 chars", () => {
    const message = formatWakeMessage({
      kind: "failed",
      taskId: "tsk_long",
      title: "长摘要任务",
      summary: "长".repeat(3000),
      siteUrl: "javascript:alert(1)",
    });
    expect(message).toContain("[Folio 任务已失败]");
    expect(message).not.toContain("javascript:");
    expect(message.length).toBeLessThanOrEqual(WAKE_MESSAGE_MAX_CHARS);
    expect(message).toContain("…");
  });
});

describe("wake helpers", () => {
  it("checks Folio stage labels strictly", () => {
    expect(hasFolioStageLabel({})).toBe(false);
    expect(hasFolioStageLabel({ "folio.task_id": "   " })).toBe(false);
    expect(hasFolioStageLabel({ "other.label": "1" })).toBe(false);
    expect(hasFolioStageLabel({ "folio.task_id": "tsk_1" })).toBe(true);
    expect(hasFolioStageLabel({ "folio.run_id": "run_1" })).toBe(true);
    expect(hasFolioStageLabel({ "folio.stage_id": "stg_1" })).toBe(true);
    expect(hasFolioStageLabel({ "folio.spawn_nonce": "nonce_1" })).toBe(true);
  });

  it("computes deterministic message ID, normalized site origin, and backoff steps", () => {
    expect(wakeMessageId(" tsk_1 ", " agt_1 ")).toBe("folio-wake:tsk_1:agt_1");
    expect(siteOriginOf("https://Folio.Example.com:8443/tasks/tsk_1")).toBe("https://folio.example.com:8443");
    expect(siteOriginOf("ftp://example.com")).toBe("");
    expect(siteOriginOf("not-a-url")).toBe("");
    expect(wakeBackoffMs(1)).toBe(15_000);
    expect(wakeBackoffMs(2)).toBe(30_000);
    expect(wakeBackoffMs(3)).toBe(60_000);
    expect(wakeBackoffMs(4)).toBe(120_000);
    expect(wakeBackoffMs(10)).toBe(120_000);
  });

  it("formats wake outcome labels for card and tool display", () => {
    expect(wakeOutcome({ wakeEnabled: true })).toEqual({
      label: "已开启",
      detail: "到达终态后排队唤醒原对话。",
      tone: "success",
    });
    expect(wakeOutcome({ wakeEnabled: false, wakeNote: "已关闭" })).toEqual({
      label: "未开启",
      detail: "已关闭",
      tone: "muted",
    });
  });
});
