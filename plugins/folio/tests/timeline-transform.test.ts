import type { ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import { transformFolioToolCall } from "../client/timeline-transform.js";
import type { FolioToolCardData } from "../shared/timeline-cards.js";

function makeToolItem(overrides: Partial<ToolCallTimelineItem> & { detail: ToolCallTimelineItem["detail"] }): ToolCallTimelineItem {
  return {
    type: "tool_call",
    callId: "call_1",
    name: "add_comment",
    status: "completed",
    error: null,
    ...overrides,
  } as ToolCallTimelineItem;
}

function getCard(result: ReturnType<typeof transformFolioToolCall>): FolioToolCardData {
  expect(result).toBeDefined();
  expect(result!.items).toHaveLength(1);
  const item = result!.items[0]!;
  expect(item.type).toBe("plugin");
  expect(item.kind).toBe("folio-tool-card");
  expect(item.version).toBe(1);
  return item.data as FolioToolCardData;
}

describe("transformFolioToolCall — Layer 1 matching", () => {
  it("transforms all 5 Folio MCP write/delivery tools via structured item.mcp", () => {
    const cases: Array<{ tool: string; input: Record<string, unknown>; output: Record<string, unknown>; action: string }> = [
      {
        tool: "add_comment",
        input: { taskId: "tsk_AzvMhsffmBy7", kind: "decision", body: "## 定稿结论\n\n完成评审。", attachmentIds: ["att_abc12345"] },
        output: { id: "cmt_001", seq: 1 },
        action: "add_comment",
      },
      {
        tool: "deliver_stage",
        input: { taskId: "tsk_AzvMhsffmBy7", stageRunId: "run_001", summary: "已完成开发与单测", nextAction: "进入审查" },
        output: { status: "delivered" },
        action: "deliver_stage",
      },
      {
        tool: "submit_review_brief",
        input: {
          taskId: "tsk_AzvMhsffmBy7",
          kind: "plan",
          approvalEffect: "complete_stage",
          bottomLine: "采用二进制代理方案",
          sections: [{ id: "s1", heading: "方案对比", body: "对比内容" }],
        },
        output: { id: "brf_001" },
        action: "submit_review_brief",
      },
      {
        tool: "reject_stage",
        input: { taskId: "tsk_AzvMhsffmBy7", stageId: "tstg_2", targetStageId: "tstg_1", reason: "缺少边界测试" },
        output: { status: "rejected" },
        action: "reject_stage",
      },
      {
        tool: "add_evidence",
        input: { taskId: "tsk_AzvMhsffmBy7", kind: "test", status: "pass", title: "Vitest 全绿", command: "npm test", body: "34 passed" },
        output: { id: "evd_001" },
        action: "add_evidence",
      },
    ];

    for (const c of cases) {
      const res = transformFolioToolCall({
        phase: "complete",
        item: makeToolItem({
          callId: `call_${c.tool}`,
          name: c.tool,
          mcp: { server: "folio", tool: c.tool },
          detail: { type: "unknown", input: c.input, output: c.output },
        }),
      });
      const data = getCard(res);
      expect(data.action).toBe(c.action);
      expect(data.taskId).toBe("tsk_AzvMhsffmBy7");
      expect(data.truncated).toBe(false);
    }
  });

  it("matches prefixed names like mcp__folio__add_comment and folio.deliver_stage", () => {
    const res1 = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "mcp__folio__add_comment",
        detail: { type: "unknown", input: { taskId: "tsk_abc123", body: "hello" }, output: { id: "cmt_xyz" } },
      }),
    });
    expect(getCard(res1).action).toBe("add_comment");

    const res2 = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "folio.deliver_stage",
        detail: { type: "unknown", input: { taskId: "tsk_abc123", summary: "done" }, output: {} },
      }),
    });
    expect(getCard(res2).action).toBe("deliver_stage");
  });

  it("rejects bare tool names from GitHub/Linear without Folio entity features", () => {
    const github = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "add_comment",
        mcp: { server: "github", tool: "add_comment" },
        detail: { type: "unknown", input: { issueNumber: 42, body: "LGTM" }, output: { id: 12345 } },
      }),
    });
    expect(github).toBeUndefined();

    const linear = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "add_comment",
        detail: { type: "unknown", input: { issueId: "ENG-123", body: "LGTM" }, output: { ok: true } },
      }),
    });
    expect(linear).toBeUndefined();

    const bareWithTaskId = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "add_comment",
        detail: { type: "unknown", input: { taskId: "tsk_Valid123", body: "OK" }, output: { id: "cmt_1" } },
      }),
    });
    expect(getCard(bareWithTaskId).action).toBe("add_comment");
  });

  it("strictly passes through Folio read tools, mcp-cli commands, and unrelated tools", () => {
    const readTools = [
      "get_task_context",
      "get_task_comments",
      "get_stage_runs",
      "get_review_brief",
      "get_linked_task",
      "list_tasks",
      "list_projects",
    ];
    for (const tool of readTools) {
      const res = transformFolioToolCall({
        phase: "complete",
        item: makeToolItem({
          name: tool,
          mcp: { server: "folio", tool },
          detail: { type: "unknown", input: { taskId: "tsk_123" }, output: {} },
        }),
      });
      expect(res).toBeUndefined();
    }

    const mcpCli = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "bash",
        detail: {
          type: "shell",
          command: `mcp-cli call folio add_comment '{"taskId":"tsk_123","body":"hi"}'`,
          output: `{"id":"cmt_1"}`,
          exitCode: 0,
        },
      }),
    });
    expect(mcpCli).toBeUndefined();
  });

  it("transforms completed shell attachment uploads returning att_* IDs and excludes GET downloads", () => {
    const upload = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "bash",
        detail: {
          type: "shell",
          command: "curl -sS -X POST http://127.0.0.1:47321/api/agent/v1/tasks/tsk_AzvMhsffmBy7/attachments -F file=@design.png",
          output: JSON.stringify({
            attachment: {
              id: "att_9K2mPqR7xL",
              filename: "design.png",
              mimeType: "image/png",
              sizeBytes: 418204,
            },
          }),
          exitCode: 0,
        },
      }),
    });
    const data = getCard(upload);
    expect(data.action).toBe("shell_upload");
    expect(data.isShellUpload).toBe(true);
    expect(data.taskId).toBe("tsk_AzvMhsffmBy7");
    expect(data.attachmentIds).toEqual(["att_9K2mPqR7xL"]);
    expect(data.attachmentsMeta[0]?.filename).toBe("design.png");

    // Pure GET download must NOT be transformed.
    const download = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "bash",
        detail: {
          type: "shell",
          command: "curl -sS -X GET http://127.0.0.1:47321/api/agent/v1/tasks/tsk_AzvMhsffmBy7/attachments/att_9K2mPqR7xL -o out.png",
          output: "att_9K2mPqR7xL",
          exitCode: 0,
        },
      }),
    });
    expect(download).toBeUndefined();

    // Non-zero exit code must NOT be transformed.
    const failedUpload = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "bash",
        detail: {
          type: "shell",
          command: "curl -X POST http://127.0.0.1:47321/api/agent/v1/tasks/tsk_123/attachments -F file=@a.png",
          output: "att_9K2mPqR7xL",
          exitCode: 1,
        },
      }),
    });
    expect(failedUpload).toBeUndefined();
  });

  it("detects Provider truncation and flags truncated=true while leaving complete calls truncated=false", () => {
    const truncated = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "add_comment",
        mcp: { server: "folio", tool: "add_comment" },
        detail: {
          type: "unknown",
          input: `{"taskId":"tsk_AzvMhsffmBy7","kind":"decision","body":"## 立项结论\\n确认 plugins/folio 可基于 Paseo 0.22.1+...[truncated]`,
          output: { id: "cmt_trunc1" },
        },
      }),
    });
    const tData = getCard(truncated);
    expect(tData.truncated).toBe(true);
    expect(tData.taskId).toBe("tsk_AzvMhsffmBy7");
    expect(tData.entityId).toBe("cmt_trunc1");
    expect(tData.body).toContain("立项结论");

    const complete = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "add_comment",
        mcp: { server: "folio", tool: "add_comment" },
        detail: {
          type: "unknown",
          input: { taskId: "tsk_AzvMhsffmBy7", kind: "note", body: "完整正文无需补全" },
          output: { id: "cmt_full1" },
        },
      }),
    });
    expect(getCard(complete).truncated).toBe(false);
  });

  it("deduplicates attachment IDs across input, output, and refs", () => {
    const res = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "add_comment",
        mcp: { server: "folio", tool: "add_comment" },
        detail: {
          type: "unknown",
          input: {
            taskId: "tsk_1",
            body: "见附图",
            attachmentIds: ["att_aaaa1111", "att_bbbb2222", "att_aaaa1111"],
            refs: [{ kind: "attachment", id: "att_bbbb2222" }, { kind: "attachment", id: "att_cccc3333" }],
          },
          output: { id: "cmt_1", attachments: [{ id: "att_aaaa1111", filename: "a.png", mimeType: "image/png", sizeBytes: 100 }] },
        },
      }),
    });
    const data = getCard(res);
    expect(data.attachmentIds).toEqual(["att_aaaa1111", "att_bbbb2222", "att_cccc3333"]);
    expect(data.attachmentsMeta).toHaveLength(1);
    expect(data.attachmentsMeta[0]?.filename).toBe("a.png");
  });

  it("unwraps MCP text content envelopes, constrains entityId prefix, avoids false ellipsis truncation, and redacts Bearer tokens [I2]", () => {
    const wrapped = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "add_comment",
        mcp: { server: "folio", tool: "add_comment" },
        detail: {
          type: "unknown",
          input: { taskId: "tsk_1", body: "正在处理..." },
          output: { content: [{ type: "text", text: JSON.stringify({ comment: { id: "cmt_unwrap1", taskId: "tsk_1" } }) }] },
        },
      }),
    });
    const wData = getCard(wrapped);
    expect(wData.entityId).toBe("cmt_unwrap1");
    expect(wData.truncated).toBe(false);

    // Truncated output whose first "id" is taskId must NOT capture tsk_ as comment entityId.
    const truncWithTaskIdFirst = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "add_comment",
        mcp: { server: "folio", tool: "add_comment" },
        detail: {
          type: "unknown",
          input: { taskId: "tsk_999", body: "abc" },
          output: `{"id":"tsk_999","comment":{"id":"cmt_real2","body":"partial...[truncated]`,
        },
      }),
    });
    expect(getCard(truncWithTaskIdFirst).entityId).toBe("cmt_real2");
    expect(getCard(truncWithTaskIdFirst).truncated).toBe(true);

    // Shell upload rawPreview redacts Authorization: Bearer tokens.
    const secretUpload = transformFolioToolCall({
      phase: "complete",
      item: makeToolItem({
        name: "bash",
        detail: {
          type: "shell",
          command: `curl -X POST -H "Authorization: Bearer desk_leak_123" http://127.0.0.1:47321/api/agent/v1/tasks/tsk_1/attachments -F file=@a.png`,
          output: `{"attachment":{"id":"att_secret1"}}`,
          exitCode: 0,
        },
      }),
    });
    const sData = getCard(secretUpload);
    expect(sData.rawPreview).not.toContain("desk_leak_123");
    expect(sData.command).not.toContain("desk_leak_123");
  });
});
