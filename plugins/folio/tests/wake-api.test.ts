import { describe, expect, it, vi } from "vitest";
import {
  fetchWakeTaskDetail,
  fetchWakeTaskList,
  parseWakeTaskDetail,
  selectWakeSummary,
} from "../server/wake-api.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("wake-api parsing", () => {
  it("extracts endedStageName from archivedStages, handles attempt >= 10, and sorts comments by tuple", () => {
    const detail = parseWakeTaskDetail({
      task: {
        id: "tsk_x",
        title: "复杂终态",
        projectName: "paseo-plugin",
        status: "in_progress",
        workflowState: "failed",
        closeReason: "人工取消",
      },
      stages: [{ id: "stg_1", name: "立项", position: 0, status: "delivered" }],
      archivedStages: [{ id: "stg_old", name: "旧实现阶段", position: 1, status: "failed" }],
      runs: [
        {
          id: "run_9",
          taskStageId: "stg_1",
          attempt: 9,
          finishedAt: "2026-12-23T01:00:00.000Z",
          error: { message: "旧错误" },
        },
        {
          id: "run_10",
          taskStageId: "stg_old",
          attempt: 10,
          finishedAt: "2026-12-23T01:00:00.000Z",
          error: { message: "最新对象错误" },
        },
      ],
      comments: [
        { seq: 2, createdAt: "2026-12-23T01:00:00.000Z", summary: "较早同毫秒评论" },
        { seq: 3, createdAt: "2026-12-23T01:00:00.000Z", summary: "最新评论摘要" },
      ],
    });
    expect(detail).not.toBeNull();
    if (!detail) return;
    expect(detail.endedStageName).toBe("旧实现阶段");
    expect(detail.errorSummary).toBe("最新对象错误");
    expect(detail.commentSummary).toBe("最新评论摘要");

    expect(selectWakeSummary("failed", detail)).toBe("最新对象错误");
    expect(selectWakeSummary("closed", detail)).toBe("人工取消");
    expect(selectWakeSummary("blocked", { ...detail, deliverySummary: "" })).toBe("最新评论摘要");
  });

  it("enforces manual redirects, omits credentials, and classifies HTTP statuses", async () => {
    const seen: RequestInit[] = [];
    const redirectFetch = vi.fn(async (_url: string, init: RequestInit) => {
      seen.push(init);
      return new Response(null, { status: 302, headers: { location: "https://evil.example" } });
    });
    const redir = await fetchWakeTaskList({ healthUrl: "https://folio.example", token: "tok", fetchImpl: redirectFetch });
    expect(redir).toMatchObject({ ok: false, retryable: false, reason: "redirect" });
    expect(seen[0]?.redirect).toBe("manual");
    expect(seen[0]?.credentials).toBe("omit");

    const list500 = await fetchWakeTaskList({
      healthUrl: "https://folio.example",
      token: "tok",
      fetchImpl: async () => jsonResponse({ error: { message: "boom" } }, 500),
    });
    expect(list500).toMatchObject({ ok: false, retryable: true, reason: "server" });

    const list400 = await fetchWakeTaskList({
      healthUrl: "https://folio.example",
      token: "tok",
      fetchImpl: async () => jsonResponse({ error: { message: "bad request" } }, 400),
    });
    expect(list400).toMatchObject({ ok: false, retryable: false, reason: "unexpected" });

    const detail404 = await fetchWakeTaskDetail({
      healthUrl: "https://folio.example",
      token: "tok",
      taskId: "tsk_missing",
      fetchImpl: async () => jsonResponse({ error: { message: "not found" } }, 404),
    });
    expect(detail404).toMatchObject({ ok: false, reason: "not_found" });
  });
});
