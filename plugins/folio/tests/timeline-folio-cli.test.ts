import type { ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import { describe, expect, it } from "vitest";
import {
  cardChromeForData,
  resolveSessionGuard,
  shouldTriggerHydrate,
} from "../client/timeline-card-logic.js";
import { transformFolioToolCall } from "../client/timeline-transform.js";
import type { FolioToolCardData } from "../shared/timeline-cards.js";

function makeShellItem(
  command: string,
  output = "",
  overrides: Partial<ToolCallTimelineItem> & { exitCode?: number | null | undefined } = {},
): ToolCallTimelineItem {
  const { exitCode, ...rest } = overrides;
  return {
    type: "tool_call",
    callId: "call_cli_1",
    name: "bash",
    status: "completed",
    error: null,
    detail: {
      type: "shell",
      command,
      output,
      ...(exitCode !== undefined ? { exitCode } : {}),
    },
    ...rest,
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

describe("transformFolioToolCall — folio CLI tool calls", () => {
  it("transforms all 5 write/delivery folio tool call commands with inline JSON args", () => {
    const cases: Array<{
      tool: FolioToolCardData["action"];
      args: Record<string, unknown>;
      stdout: Record<string, unknown>;
      expectedEntityId: string;
    }> = [
      {
        tool: "add_comment",
        args: {
          taskId: "tsk_Cli001",
          kind: "decision",
          scope: "stage",
          body: "## 决策\n\n通过方案。",
          attachmentIds: ["att_img1111"],
        },
        stdout: { comment: { id: "cmt_cli1", taskId: "tsk_Cli001", seq: 3 } },
        expectedEntityId: "cmt_cli1",
      },
      {
        tool: "deliver_stage",
        args: {
          taskId: "tsk_Cli001",
          stageRunId: "run_cli1",
          summary: "已完成 CLI 解析实现",
          nextAction: "进入独立审查",
        },
        stdout: { run: { id: "run_cli1", taskId: "tsk_Cli001", status: "delivered" } },
        expectedEntityId: "run_cli1",
      },
      {
        tool: "submit_review_brief",
        args: {
          taskId: "tsk_Cli001",
          kind: "plan",
          approvalEffect: "complete_stage",
          bottomLine: "复用现有时间线卡片",
          sections: [{ id: "s1", heading: "设计", body: "纯函数解析" }],
        },
        stdout: { brief: { id: "brf_cli1", taskId: "tsk_Cli001" } },
        expectedEntityId: "brf_cli1",
      },
      {
        tool: "reject_stage",
        args: {
          taskId: "tsk_Cli001",
          targetStageId: "tstg_prev",
          reason: "缺少 Windows 路径单测",
        },
        stdout: { run: { id: "run_cli2", taskId: "tsk_Cli001" }, toStageName: "实现与自测" },
        expectedEntityId: "run_cli2",
      },
      {
        tool: "add_evidence",
        args: {
          taskId: "tsk_Cli001",
          kind: "test",
          status: "pass",
          title: "单测全绿",
          command: "npm test",
          commitSha: "abc123456789",
          body: "all tests passed",
        },
        stdout: { evidence: { id: "evd_cli1", taskId: "tsk_Cli001" } },
        expectedEntityId: "evd_cli1",
      },
    ];

    for (const c of cases) {
      const cmd = `folio tool call ${c.tool} '${JSON.stringify(c.args)}'`;
      const data = getCard(
        transformFolioToolCall({
          phase: "complete",
          item: makeShellItem(cmd, JSON.stringify(c.stdout), { exitCode: 0 }),
        }),
      );
      expect(data.action).toBe(c.tool);
      expect(data.status).toBe("completed");
      expect(data.isShellUpload).toBe(false);
      expect(data.taskId).toBe("tsk_Cli001");
      expect(data.entityId).toBe(c.expectedEntityId);
      expect(data.truncated).toBe(false);
      expect(cardChromeForData(data).rawToggleLabel).toBe("原始命令");
    }
  });

  it("isolates add_evidence.command strictly to JSON command and never outer folio CLI command", () => {
    const cmd = `folio tool call add_evidence '{"taskId":"tsk_Evd1","kind":"test","status":"pass","title":"T","command":"npm test","body":"ok"}'`;
    const withCmd = getCard(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(cmd, `{"evidence":{"id":"evd_1","taskId":"tsk_Evd1"}}`, { exitCode: 0 }),
      }),
    );
    expect(withCmd.command).toBe("npm test");
    expect(withCmd.rawPreview).toContain("folio tool call add_evidence");

    const withoutCmdStr = `folio tool call add_evidence '{"taskId":"tsk_Evd1","kind":"note","status":"info","title":"Note","body":"details"}'`;
    const withoutCmd = getCard(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(withoutCmdStr, `{"evidence":{"id":"evd_2","taskId":"tsk_Evd1"}}`, { exitCode: 0 }),
      }),
    );
    expect(withoutCmd.command).toBe("");
    expect(withoutCmd.rawPreview).toContain("folio tool call add_evidence");
  });

  it("supports optional -- separator before toolName or jsonArgs", () => {
    const cmd = `folio tool call -- add_comment '{"taskId":"tsk_Dash1","body":"with dash"}'`;
    const data = getCard(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(cmd, `{"comment":{"id":"cmt_dash1","taskId":"tsk_Dash1"}}`, { exitCode: 0 }),
      }),
    );
    expect(data.action).toBe("add_comment");
    expect(data.taskId).toBe("tsk_Dash1");
    expect(data.body).toBe("with dash");
  });

  it("supports heredoc JSON input including characters like && ; | inside JSON strings", () => {
    const cmd = `folio tool call add_comment <<'EOF'
{"taskId":"tsk_Hdoc1","kind":"note","body":"包含 a && b; c | d 与 folio 字样"}
EOF`;
    const data = getCard(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(cmd, `{"comment":{"id":"cmt_hdoc1","taskId":"tsk_Hdoc1"}}`, { exitCode: 0 }),
      }),
    );
    expect(data.action).toBe("add_comment");
    expect(data.taskId).toBe("tsk_Hdoc1");
    expect(data.entityId).toBe("cmt_hdoc1");
    expect(data.body).toBe("包含 a && b; c | d 与 folio 字样");
    expect(data.truncated).toBe(false);
  });

  it("supports stdin pipelines and triggers hydration when stdout is truncated or missing body/taskId", () => {
    // Pipeline with complete stdout: no truncation, no wasted RPC.
    const completePipe = getCard(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(
          `printf '%s' "$PAYLOAD" | folio tool call add_comment`,
          JSON.stringify({ comment: { id: "cmt_pipe1", taskId: "tsk_Pipe1", kind: "note", body: "完整回显" } }),
          { exitCode: 0 },
        ),
      }),
    );
    expect(completePipe.action).toBe("add_comment");
    expect(completePipe.body).toBe("完整回显");
    expect(completePipe.truncated).toBe(false);

    // Pipeline missing body AND missing taskId in stdout (taskId only lives on session label).
    const missingBodyAndTask = getCard(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(
          `python3 -c 'import json; print(json.dumps({"body":"long"}))' | folio tool call add_comment`,
          JSON.stringify({ comment: { id: "cmt_pipe2" } }),
          { exitCode: 0 },
        ),
      }),
    );
    expect(missingBodyAndTask.taskId).toBe("");
    expect(missingBodyAndTask.entityId).toBe("cmt_pipe2");
    expect(missingBodyAndTask.truncated).toBe(true);

    // In a Folio session, agentTaskId supplies effectiveTaskId and triggers hydrate.
    const inFolio = resolveSessionGuard({ data: missingBodyAndTask, agentTaskId: "tsk_Session1" });
    expect(inFolio.effectiveTaskId).toBe("tsk_Session1");
    expect(shouldTriggerHydrate({ data: missingBodyAndTask, ...inFolio })).toEqual({
      needed: true,
      needContent: true,
    });

    // In an ordinary non-Folio session, zero RPCs fire.
    const outsideFolio = resolveSessionGuard({ data: missingBodyAndTask, agentTaskId: "" });
    expect(outsideFolio.effectiveTaskId).toBe("");
    expect(shouldTriggerHydrate({ data: missingBodyAndTask, ...outsideFolio })).toEqual({
      needed: false,
      needContent: false,
    });
  });

  it("extracts taskId and stageRunId from leading environment variable assignments and env prefix", () => {
    const cmd1 = `FOLIO_TASK_ID=tsk_Env1 FOLIO_STAGE_RUN_ID=run_Env1 folio tool call deliver_stage '{"summary":"env ok"}'`;
    const d1 = getCard(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(cmd1, `{"ok":true}`, { exitCode: 0 }),
      }),
    );
    expect(d1.taskId).toBe("tsk_Env1");
    expect(d1.stageRunId).toBe("run_Env1");
    expect(d1.entityId).toBe("run_Env1");

    const cmd2 = `env FOLIO_TASK_ID="tsk_Env2" FOLIO_STAGE_RUN_ID='run_Env2' folio tool call add_comment '{"body":"via env"}'`;
    const d2 = getCard(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(cmd2, `{"comment":{"id":"cmt_env2"}}`, { exitCode: 0 }),
      }),
    );
    expect(d2.taskId).toBe("tsk_Env2");
    expect(d2.stageRunId).toBe("run_Env2");
  });

  it("maps non-zero exitCode to failed status even when provider reports completed, blocks hydrate, and skips att_ extraction", () => {
    const cmd = `folio tool call deliver_stage '{"taskId":"tsk_Fail1","summary":"声称成功"}'`;
    const data = getCard(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(cmd, `403 forbidden: cannot deliver att_fake9999`, { exitCode: 1 }),
      }),
    );
    expect(data.status).toBe("failed");
    expect(data.exitCode).toBe(1);
    expect(data.truncated).toBe(false);
    expect(data.errorText).toContain("403 forbidden");
    expect(data.attachmentIds).toEqual([]);
    expect(cardChromeForData(data).statusLabel).toBe("失败");
    expect(cardChromeForData(data).statusTone).toBe("danger");

    const guard = resolveSessionGuard({ data, agentTaskId: "tsk_Fail1" });
    expect(shouldTriggerHydrate({ data, ...guard })).toEqual({ needed: false, needContent: false });
  });

  it("supports canceled status guard in shouldTriggerHydrate", () => {
    const data = getCard(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(`folio tool call add_comment '{"taskId":"tsk_Can1"}'`, "", {
          status: "canceled",
        }),
      }),
    );
    expect(data.status).toBe("canceled");
    expect(data.truncated).toBe(false);
    const guard = resolveSessionGuard({ data, agentTaskId: "tsk_Can1" });
    expect(shouldTriggerHydrate({ data, ...guard })).toEqual({ needed: false, needContent: false });
  });

  it("supports Unix paths, Windows paths, executable suffixes, PowerShell &, and leading cd &&", () => {
    const variants = [
      `~/.local/bin/folio tool call add_comment '{"taskId":"tsk_P1","body":"tilde"}'`,
      `"/usr/local/bin/folio" tool call add_comment '{"taskId":"tsk_P1","body":"quoted unix"}'`,
      `C:\\Users\\me\\AppData\\Local\\Folio\\bin\\folio.cmd tool call add_comment '{"taskId":"tsk_P1","body":"win cmd"}'`,
      `"C:\\Program Files\\Folio\\folio.exe" tool call add_comment '{"taskId":"tsk_P1","body":"win exe"}'`,
      `& "C:\\Program Files\\Folio\\folio.ps1" tool call add_comment '{"taskId":"tsk_P1","body":"ps1"}'`,
      `%LOCALAPPDATA%\\Folio\\bin\\folio.bat tool call add_comment '{"taskId":"tsk_P1","body":"bat"}'`,
      `cd /Users/demo/repo && folio tool call add_comment '{"taskId":"tsk_P1","body":"after cd"}'`,
    ];

    for (const cmd of variants) {
      const data = getCard(
        transformFolioToolCall({
          phase: "complete",
          item: makeShellItem(cmd, `{"comment":{"id":"cmt_p1","taskId":"tsk_P1"}}`, { exitCode: 0 }),
        }),
      );
      expect(data.action, cmd).toBe("add_comment");
      expect(data.taskId, cmd).toBe("tsk_P1");
    }
  });
});

describe("transformFolioToolCall — folio attachment upload", () => {
  it("transforms successful folio attachment upload with image and non-image metadata and flexible flag positions", () => {
    const variants = [
      `folio attachment upload tsk_Up1 shot.png --filename design.png --mime image/png`,
      `folio attachment upload --filename design.png --mime image/png tsk_Up1 shot.png`,
      `folio attachment upload tsk_Up1 --filename report.pdf shot.pdf`,
      `C:\\Folio\\folio.cmd attachment upload -- tsk_Up1 shot.png`,
    ];

    for (const [idx, cmd] of variants.entries()) {
      const isPdf = idx === 2;
      const stdout = JSON.stringify({
        attachment: {
          id: isPdf ? "att_pdf2222" : "att_img2222",
          taskId: "tsk_Up1",
          filename: isPdf ? "report.pdf" : "design.png",
          mimeType: isPdf ? "application/pdf" : "image/png",
          sizeBytes: isPdf ? 2048 : 4096,
          sha256: "deadbeef",
        },
      });
      const data = getCard(
        transformFolioToolCall({
          phase: "complete",
          item: makeShellItem(cmd, stdout, { exitCode: 0 }),
        }),
      );
      expect(data.action).toBe("shell_upload");
      expect(data.isShellUpload).toBe(true);
      expect(data.taskId).toBe("tsk_Up1");
      expect(data.attachmentIds).toEqual([isPdf ? "att_pdf2222" : "att_img2222"]);
      expect(data.attachmentsMeta[0]?.filename).toBe(isPdf ? "report.pdf" : "design.png");
      expect(cardChromeForData(data).rawToggleLabel).toBe("原始命令");
    }
  });

  it("falls back taskId from stdout JSON when positional arg is a shell variable like $FOLIO_TASK_ID", () => {
    const cmd = `folio attachment upload "$FOLIO_TASK_ID" shot.png`;
    const stdout = JSON.stringify({
      attachment: {
        id: "att_env3333",
        taskId: "tsk_RealFromOut",
        filename: "shot.png",
        mimeType: "image/png",
        sizeBytes: 1234,
        sha256: "abc",
      },
    });
    const data = getCard(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(cmd, stdout, { exitCode: 0 }),
      }),
    );
    expect(data.action).toBe("shell_upload");
    expect(data.taskId).toBe("tsk_RealFromOut");
    expect(data.attachmentIds).toEqual(["att_env3333"]);
  });

  it("keeps non-Folio session zero-RPC fallback for folio attachment upload", () => {
    const data = getCard(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(
          `folio attachment upload tsk_Up1 shot.png`,
          JSON.stringify({ attachment: { id: "att_guard1", filename: "shot.png", mimeType: "image/png", sizeBytes: 10, sha256: "x" } }),
          { exitCode: 0 },
        ),
      }),
    );
    const guard = resolveSessionGuard({ data, agentTaskId: "" });
    expect(guard.showShellFallbackOnly).toBe(true);
    expect(guard.effectiveTaskId).toBe("");
    expect(shouldTriggerHydrate({ data, ...guard }).needed).toBe(false);
  });

  it("returns undefined for failed upload, non-zero exitCode, running upload, or missing att_ ID", () => {
    expect(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(`folio attachment upload tsk_Up1 a.png`, `{"attachment":{"id":"att_fail1"}}`, { exitCode: 1 }),
      }),
    ).toBeUndefined();

    expect(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(`folio attachment upload tsk_Up1 a.png`, `{"attachment":{"id":"att_fail1"}}`, { status: "failed", exitCode: 0 }),
      }),
    ).toBeUndefined();

    expect(
      transformFolioToolCall({
        phase: "streaming",
        item: makeShellItem(`folio attachment upload tsk_Up1 a.png`, `{"attachment":{"id":"att_run1"}}`, { status: "running" }),
      }),
    ).toBeUndefined();

    expect(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(`folio attachment upload tsk_Up1 a.png`, `{"ok":true}`, { exitCode: 0 }),
      }),
    ).toBeUndefined();
  });
});

describe("transformFolioToolCall — redaction and strict passthrough", () => {
  it("redacts Bearer tokens, FOLIO_*/DESK_TOKEN assignments, and bare desk_/folio_run_ tokens", () => {
    const cmd = `FOLIO_TOKEN="desk_secret_98765432" DESK_TOKEN='folio_run_abcdef1234' folio tool call add_comment '{"taskId":"tsk_Sec1","body":"ok"}'`;
    const output = `error: Authorization: Bearer desk_header_12345678 and FOLIO_PLUGIN_TOKEN=my_plugin_secret and FOLIO_STAGE_TOKEN=stage_secret_1`;
    const data = getCard(
      transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(cmd, output, { exitCode: 1 }),
      }),
    );
    for (const secret of [
      "desk_secret_98765432",
      "folio_run_abcdef1234",
      "desk_header_12345678",
      "my_plugin_secret",
      "stage_secret_1",
    ]) {
      expect(data.rawPreview).not.toContain(secret);
      expect(data.errorText).not.toContain(secret);
      expect(data.command).not.toContain(secret);
    }
    expect(data.rawPreview).toContain("[已脱敏]");
  });

  it("strictly passes through read tools, help/ops subcommands, downloads, mcp-cli, compound commands, and unrelated commands", () => {
    const passthroughCommands = [
      // folio read tools
      `folio tool call get_task_context '{"taskId":"tsk_1","mode":"stage"}'`,
      `folio tool call get_task_comments '{"taskId":"tsk_1"}'`,
      `folio tool call list_tasks '{}'`,
      // folio tool help/list/info & disallowed flags
      `folio tool list`,
      `folio tool list --json`,
      `folio tool info add_comment`,
      `folio tool help`,
      `folio tool --help`,
      `folio tool call add_comment --help`,
      `folio tool call add_comment -h`,
      `folio tool call add_comment --json`,
      // folio attachment download & help
      `folio attachment download tsk_1 att_1234 -o out.png`,
      `folio attachment upload --help`,
      `folio attachment --help`,
      // folio lifecycle/ops
      `folio start`,
      `folio status`,
      `folio stop`,
      `folio passphrase`,
      `folio --version`,
      `folio --help`,
      // mcp-cli
      `mcp-cli call folio add_comment '{"taskId":"tsk_1","body":"hi"}'`,
      // unrelated commands mentioning folio
      `echo "folio tool call add_comment '{\"taskId\":\"tsk_1\",\"body\":\"hi\"}'"`,
      `git commit -m "support folio tool call add_comment"`,
      `grep "folio attachment upload" README.md`,
      `cat README.md | grep folio`,
      // compound commands (conservative boundary)
      `folio tool call add_comment '{"taskId":"tsk_1","body":"a"}' && echo done`,
      `folio tool call add_comment '{"taskId":"tsk_1","body":"a"}'; ls`,
      `false || folio tool call add_comment '{"taskId":"tsk_1","body":"a"}'`,
      `echo before && folio tool call add_comment '{"taskId":"tsk_1","body":"a"}'`,
      // read tool whose JSON string contains curl upload text must NOT fall through to shell upload regex
      `folio tool call get_task_comments '{"taskId":"tsk_1","q":"curl -X POST /api/agent/v1/tasks/tsk_1/attachments -F file=@a.png"}'`,
      // folio piped INTO another command (exitCode no longer belongs to folio without pipefail)
      `folio tool call add_comment '{"taskId":"tsk_1","body":"a"}' | jq .comment.id`,
      // non-folio executable sharing substring
      `myfolio tool call add_comment '{"taskId":"tsk_1","body":"a"}'`,
      `folio.sh tool call add_comment '{"taskId":"tsk_1","body":"a"}'`,
    ];

    for (const cmd of passthroughCommands) {
      const res = transformFolioToolCall({
        phase: "complete",
        item: makeShellItem(cmd, `{"comment":{"id":"cmt_1","taskId":"tsk_1"},"attachment":{"id":"att_12345"}}`, {
          exitCode: 0,
        }),
      });
      expect(res, cmd).toBeUndefined();
    }
  });
});
