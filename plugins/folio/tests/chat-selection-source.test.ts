import { describe, expect, it } from "vitest";
import { createFolioTask, type AccessInput } from "../server/create.js";
import type { FetchLike } from "../server/probe.js";
import { parseSourceAgentId } from "../server/task-agents.js";
import { extractDescriptionSummary } from "../server/task-detail.js";
import {
  folioCreatePanelParamsSchema,
  folioCreateTaskInputSchema,
} from "../shared/contract.js";
import {
  composeTaskDescription,
  FOLIO_DESCRIPTION_MAX_LENGTH,
  formatTaskSource,
  sourceFromCreateInput,
  type FolioTaskSource,
} from "../shared/source.js";

const SELECTION_SOURCE: FolioTaskSource = {
  agentId: "agt-sel-1",
  agentTitle: "副窗格对话",
  hostId: "host-mac",
  hostLabel: "Mac",
  workspaceId: "wks-1",
  workspaceName: "paseo-plugins",
  workspaceBranch: "feat/add-folio",
  workspaceDirectory: "/work/paseo-plugins",
  selectionRole: "assistant",
  selectionMessageId: "msg_abc_123",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function access(handler: FetchLike): AccessInput {
  return {
    savedUrl: "https://folio.example",
    savedHealthUrl: "",
    savedToken: "folio-sel-test-token",
    env: {},
    now: () => new Date("2026-12-25T00:00:00.000Z"),
    timeoutMs: 1_000,
    fetchImpl: handler,
  };
}

describe("chat selection contracts and source formatting", () => {
  it("accepts optional draftId in panel params while staying open to empty params", () => {
    expect(folioCreatePanelParamsSchema.parse({})).toEqual({});
    expect(folioCreatePanelParamsSchema.parse({ draftId: "draft_1" })).toEqual({ draftId: "draft_1" });
    expect(
      folioCreatePanelParamsSchema.parse({ templateId: "tpl_1", projectId: "prj_1", draftId: "draft_2" }),
    ).toEqual({
      templateId: "tpl_1",
      projectId: "prj_1",
      draftId: "draft_2",
    });
  });

  it("validates optional selectionRole and selectionMessageId on create input", () => {
    const parsed = folioCreateTaskInputSchema.parse({
      title: "划词建单",
      selectionRole: "user",
      selectionMessageId: "msg_1",
    });
    expect(parsed.selectionRole).toBe("user");
    expect(parsed.selectionMessageId).toBe("msg_1");
    expect(() =>
      folioCreateTaskInputSchema.parse({
        title: "非法角色",
        selectionRole: "system",
      }),
    ).toThrow();
  });

  it("appends selection role and message id only when provided and keeps non-selection output unchanged", () => {
    const plainBlock = formatTaskSource({
      agentId: "agt-plain",
      agentTitle: "普通会话",
      hostId: "host-1",
      hostLabel: "Mac",
      workspaceId: "wks-1",
      workspaceName: "repo",
      workspaceBranch: "main",
      workspaceDirectory: "/work/repo",
    });
    expect(plainBlock).toBe(
      [
        "Paseo 来源会话",
        "AgentId：agt-plain",
        "会话标题：普通会话",
        "主机：Mac（host-1）",
        "工作区：repo（wks-1）",
        "分支：main",
        "工作区目录：/work/repo",
      ].join("\n"),
    );

    const selectionBlock = formatTaskSource(SELECTION_SOURCE);
    expect(selectionBlock).toBe(
      [
        "Paseo 来源会话",
        "AgentId：agt-sel-1",
        "会话标题：副窗格对话",
        "主机：Mac（host-mac）",
        "工作区：paseo-plugins（wks-1）",
        "分支：feat/add-folio",
        "工作区目录：/work/paseo-plugins",
        "消息来源：助手消息",
        "消息ID：msg_abc_123",
      ].join("\n"),
    );

    const userBlock = formatTaskSource({ agentId: "agt-u", selectionRole: "user" });
    expect(userBlock).toBe(
      ["Paseo 来源会话", "AgentId：agt-u", "消息来源：用户消息"].join("\n"),
    );
  });

  it("stays compatible with deduplication, length cap, parseSourceAgentId, and extractDescriptionSummary", () => {
    const composed = composeTaskDescription("划选的原文内容", SELECTION_SOURCE);
    expect(composeTaskDescription(composed, SELECTION_SOURCE)).toBe(composed);
    expect(parseSourceAgentId(composed)).toBe("agt-sel-1");
    expect(extractDescriptionSummary(composed)).toBe("划选的原文内容");

    const capped = composeTaskDescription("x".repeat(25_000), SELECTION_SOURCE);
    expect(capped.length).toBeLessThanOrEqual(FOLIO_DESCRIPTION_MAX_LENGTH);
    expect(capped.endsWith(formatTaskSource(SELECTION_SOURCE))).toBe(true);
  });

  it("passes selection provenance through sourceFromCreateInput and createFolioTask POST body", async () => {
    const posted: Record<string, unknown>[] = [];
    const handler: FetchLike = async (url, init) => {
      if (url.endsWith("/health")) return json(200, { ok: true, demo: false, sdk: "0.22.3" });
      if (url.endsWith("/api/agent/v1/tasks") && init.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posted.push(body);
        return json(201, {
          task: { id: "tsk_sel_1", title: body.title, projectId: body.projectId, projectName: "paseo-plugin" },
          started: true,
        });
      }
      throw new Error(`unexpected ${url}`);
    };

    const input = {
      title: "修复划词错绑",
      projectId: "prj_1",
      description: "选中的原话\n第二行",
      agentId: "agt-sel-1",
      agentTitle: "副窗格对话",
      hostId: "host-mac",
      hostLabel: "Mac",
      workspaceId: "wks-1",
      workspaceName: "paseo-plugins",
      workspaceBranch: "feat/add-folio",
      workspacePath: "/work/paseo-plugins",
      selectionRole: "assistant" as const,
      selectionMessageId: "msg_abc_123",
    };
    expect(sourceFromCreateInput(input)).toEqual(SELECTION_SOURCE);

    const outcome = await createFolioTask({ ...access(handler), input });
    expect(outcome.result.state).toBe("created");
    expect(posted[0]?.description).toBe(`选中的原话\n第二行\n\n${formatTaskSource(SELECTION_SOURCE)}`);
  });
});
