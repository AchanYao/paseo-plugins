import { describe, expect, it } from "vitest";
import {
  transformNoisyRawToolCall,
  type RawToolCallTimelineItem,
} from "../client/logic.js";
import {
  analyzeToolLens,
  classifyToolCall,
  formatDurationBadge,
  type TimelineToolCarrier,
} from "../shared/tool-lens.js";

describe("shared/tool-lens & raw tool timeline transformer", () => {
  it("collapses noisy timeline tool calls into crisp executive Chinese pills", () => {
    const items: TimelineToolCarrier[] = [
      ...[1, 2, 3, 4, 5, 6].map((n) => ({
        type: "tool_call",
        callId: `read-${n}`,
        name: "read",
        status: "completed",
        detail: { type: "read", filePath: `/workspace/repo/src/file-${n}.ts` },
      })),
      // Reading file-1 again should keep uniqueFilesRead === 6
      {
        type: "tool_call",
        callId: "read-dup",
        name: "read",
        status: "completed",
        detail: { type: "read", filePath: "/workspace/repo/src/file-1.ts" },
      },
      {
        type: "tool_call",
        callId: "edit-1",
        name: "edit",
        status: "completed",
        detail: {
          type: "edit",
          filePath: "/workspace/repo/src/a.ts",
          unifiedDiff: "@@ -1,2 +1,4 @@\n-old1\n-old2\n+new1\n+new2\n+new3\n+new4",
        },
      },
      {
        type: "tool_call",
        callId: "edit-2",
        name: "write",
        status: "completed",
        detail: {
          type: "write",
          filePath: "/workspace/repo/src/b.ts",
          content: "line1\nline2\nline3",
        },
      },
      {
        type: "tool_call",
        callId: "edit-3",
        name: "edit_file",
        status: "completed",
        detail: {
          type: "unknown",
          input: {
            Path: "/workspace/repo/src/c.ts",
            Target: "const x = 1;",
            Replacement: "const x = 2;\nconst y = 3;",
          },
          output: "Updated",
        },
      },
      {
        type: "tool_call",
        callId: "test-1",
        name: "bash",
        status: "completed",
        detail: {
          type: "shell",
          command: "npm test",
          exitCode: 0,
          output: "24 passed",
        },
      },
      ...[1, 2, 3, 4].map((n) => ({
        type: "tool_call",
        callId: `search-${n}`,
        name: "grep",
        status: "completed",
        detail: { type: "search", query: `symbol_${n}`, numMatches: 2 },
      })),
    ];

    const summary = analyzeToolLens(items, { workspaceDir: "/workspace/repo" });
    expect(summary.totalCalls).toBe(15);
    expect(summary.uniqueFilesRead).toBe(6);
    expect(summary.uniqueFilesModified).toBe(3);

    const labels = summary.pills.map((p) => p.label);
    expect(labels).toContain("读取 6 文件");
    expect(labels).toContain("修改 3 文件 (+9 / -3)");
    expect(labels).toContain("运行测试 · 通过");
    expect(labels).toContain("搜索 4 次");
  });

  it("highlights failed test exits, MCP isError responses, and slow tool call latencies (>= 5s)", () => {
    const summary = analyzeToolLens([
      {
        type: "tool_call",
        callId: "slow-test",
        name: "bash",
        status: "completed",
        metadata: { durationMs: 6420 },
        detail: {
          type: "shell",
          command: "vitest run",
          exitCode: 1,
          output: "FAIL tests/app.test.ts > expected 1 to be 2",
        },
      },
      {
        type: "tool_call",
        callId: "mcp-err",
        name: "mcp__custom__query",
        status: "completed",
        mcp: { server: "custom", tool: "query" },
        metadata: { startedAt: "2026-12-22T00:00:00.000Z", completedAt: "2026-12-22T00:00:05.500Z" },
        detail: {
          type: "unknown",
          input: { sql: "SELECT 1" },
          output: { isError: true, text: "Connection refused" },
        },
      },
    ]);

    expect(summary.failedCalls).toBe(2);
    expect(summary.slowCalls).toBe(2);
    expect(formatDurationBadge(6420)).toBe("6.4s");
    expect(formatDurationBadge(320)).toBe("320ms");

    const testPill = summary.pills.find((p) => p.category === "test")!;
    expect(testPill.label).toBe("运行测试 · 失败");
    expect(testPill.tone).toBe("danger");

    const mcpCall = summary.calls.find((c) => c.callId === "mcp-err")!;
    expect(mcpCall.status).toBe("failed");
    expect(mcpCall.isSlow).toBe(true);
    expect(mcpCall.errorMessage).toContain("Connection refused");
  });

  it("classifies MultiEdit unknown payloads accurately", () => {
    const call = classifyToolCall(
      {
        type: "tool_call",
        callId: "multi-1",
        name: "edit_file",
        status: "completed",
        detail: {
          type: "unknown",
          input: {
            Path: "/workspace/repo/client/ui.tsx",
            Edits: [
              { Target: "a", Replacement: "b\nc" },
              { Target: "x\ny", Replacement: "z" },
            ],
          },
          output: "Applied 2 edits",
        },
      },
      { workspaceDir: "/workspace/repo" },
    );

    expect(call.category).toBe("edit");
    expect(call.targetPath).toBe("client/ui.tsx");
    expect(call.additions).toBe(3);
    expect(call.deletions).toBe(3);
  });

  it("transforms noisy unknown JSON tool calls while leaving typed built-in, canvas_*, and folio_* tools untouched", () => {
    const customUnknown = {
      type: "tool_call",
      callId: "call_custom_1",
      name: "mcp__db__inspect_schema",
      mcp: { server: "db", tool: "inspect_schema" },
      status: "completed",
      error: null,
      metadata: { durationMs: 5300 },
      detail: {
        type: "unknown",
        input: { table: "orders" },
        output: { columns: ["id", "total"] },
      },
    } as unknown as RawToolCallTimelineItem;

    const transformed = transformNoisyRawToolCall({ item: customUnknown, phase: "complete" });
    expect(transformed?.items).toHaveLength(1);
    expect(transformed?.items[0]?.kind).toBe("visual-lens-tool-call");

    // Must NOT claim canvas_* or folio_* tools owned by sibling plugins
    const canvasTool = {
      ...customUnknown,
      name: "mcp__paseo__canvas_create",
      mcp: { server: "paseo", tool: "canvas_create" },
    } as unknown as RawToolCallTimelineItem;
    expect(transformNoisyRawToolCall({ item: canvasTool, phase: "complete" })).toBeUndefined();

    const folioTool = {
      ...customUnknown,
      name: "folio_create_task",
      mcp: undefined,
    } as unknown as RawToolCallTimelineItem;
    expect(transformNoisyRawToolCall({ item: folioTool, phase: "complete" })).toBeUndefined();

    // Must NOT claim built-in typed read/edit/shell tools
    const typedRead = {
      type: "tool_call",
      callId: "r1",
      name: "Read",
      status: "completed",
      error: null,
      detail: { type: "read", filePath: "src/a.ts" },
    } as unknown as RawToolCallTimelineItem;
    expect(transformNoisyRawToolCall({ item: typedRead, phase: "complete" })).toBeUndefined();
  });
});
