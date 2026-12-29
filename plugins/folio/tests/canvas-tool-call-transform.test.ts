import { describe, expect, it } from "vitest";
import {
  CANVAS_TOOL_CALL_TIMELINE_KIND,
  CANVAS_TOOL_CALL_TIMELINE_VERSION,
  canvasToolCallTimelineDataSchema,
} from "../shared/canvas/contract.js";
import {
  matchCanvasToolCall,
  transformCanvasToolCall,
  type ToolCallTimelineItem,
} from "../client/canvas/tool-call-transform.js";

function makeToolCall(overrides: Partial<ToolCallTimelineItem> & { status?: ToolCallTimelineItem["status"] }): ToolCallTimelineItem {
  const status = overrides.status ?? "completed";
  const base = {
    type: "tool_call" as const,
    callId: "call_123",
    name: "canvas_create",
    detail: { type: "unknown" as const, input: {}, output: undefined },
    ...overrides,
  };
  if (status === "failed") {
    return { ...base, status: "failed", error: overrides.error ?? "模拟失败" };
  }
  if (status === "running") {
    return { ...base, status: "running", error: null };
  }
  if (status === "canceled") {
    return { ...base, status: "canceled", error: null };
  }
  return { ...base, status: "completed", error: null };
}

describe("matchCanvasToolCall", () => {
  it("matches all 4 canonical canvas tools", () => {
    expect(matchCanvasToolCall(makeToolCall({ name: "canvas_create" }))).toEqual({
      toolName: "canvas_create",
    });
    expect(matchCanvasToolCall(makeToolCall({ name: "canvas_read" }))).toEqual({
      toolName: "canvas_read",
    });
    expect(matchCanvasToolCall(makeToolCall({ name: "canvas_patch" }))).toEqual({
      toolName: "canvas_patch",
    });
    expect(matchCanvasToolCall(makeToolCall({ name: "canvas_get_annotations" }))).toEqual({
      toolName: "canvas_get_annotations",
    });
  });

  it("prefers item.mcp when present and enforces conservative server filtering", () => {
    expect(
      matchCanvasToolCall(
        makeToolCall({
          name: "arbitrary_display_name",
          mcp: { server: "paseo", tool: "canvas_create" },
        }),
      ),
    ).toEqual({ toolName: "canvas_create", server: "paseo" });

    expect(
      matchCanvasToolCall(
        makeToolCall({
          name: "mcp__paseo_plugins__canvas_patch",
          mcp: { server: "paseo_plugins", tool: "canvas_patch" },
        }),
      ),
    ).toEqual({ toolName: "canvas_patch", server: "paseo_plugins" });

    expect(
      matchCanvasToolCall(
        makeToolCall({
          name: "canvas_read",
          mcp: { server: "canvas", tool: "canvas_read" },
        }),
      ),
    ).toEqual({ toolName: "canvas_read", server: "canvas" });

    expect(
      matchCanvasToolCall(
        makeToolCall({
          name: "canvas_get_annotations",
          mcp: { server: "plugin-canvas", tool: "canvas_get_annotations" },
        }),
      ),
    ).toEqual({ toolName: "canvas_get_annotations", server: "plugin-canvas" });

    expect(
      matchCanvasToolCall(
        makeToolCall({
          name: "canvas_create",
          mcp: { server: "", tool: "canvas_create" },
        }),
      ),
    ).toEqual({ toolName: "canvas_create" });

    // Unrelated third-party servers must pass through
    expect(
      matchCanvasToolCall(
        makeToolCall({
          name: "mcp__github__canvas_create",
          mcp: { server: "github", tool: "canvas_create" },
        }),
      ),
    ).toBeNull();
    expect(
      matchCanvasToolCall(
        makeToolCall({
          name: "figma.canvas_read",
          mcp: { server: "figma", tool: "canvas_read" },
        }),
      ),
    ).toBeNull();

    // If mcp.tool does not match whitelist, do NOT fall back to item.name
    expect(
      matchCanvasToolCall(
        makeToolCall({
          name: "canvas_create",
          mcp: { server: "paseo", tool: "canvas_create_draft" },
        }),
      ),
    ).toBeNull();
  });

  it("matches common boundary-delimited provider prefixes when item.mcp is absent", () => {
    const cases: Array<[string, string, string]> = [
      ["mcp__paseo__canvas_create", "canvas_create", "paseo"],
      ["mcp__paseo_canvas__canvas_read", "canvas_read", "paseo_canvas"],
      ["mcp_paseo_canvas_patch", "canvas_patch", "paseo"],
      ["mcp_paseo_canvas_canvas_create", "canvas_create", "paseo_canvas"],
      ["mcp_paseo_plugins_canvas_patch", "canvas_patch", "paseo_plugins"],
      ["paseo.canvas_get_annotations", "canvas_get_annotations", "paseo"],
      ["paseo:canvas_create", "canvas_create", "paseo"],
      ["paseo/canvas_read", "canvas_read", "paseo"],
      ["canvas.canvas_patch", "canvas_patch", "canvas"],
      ["plugin_canvas__canvas_get_annotations", "canvas_get_annotations", "plugin_canvas"],
    ];
    for (const [name, expectedTool, expectedServer] of cases) {
      expect(matchCanvasToolCall(makeToolCall({ name })), name).toEqual({
        toolName: expectedTool,
        server: expectedServer,
      });
    }

    // Trims surrounding whitespace on exact tool names
    expect(matchCanvasToolCall(makeToolCall({ name: "canvas_create " }))).toEqual({
      toolName: "canvas_create",
    });
  });

  it("rejects substrings, lookalikes, unrelated servers, and non-canvas native tool details", () => {
    const rejectedNames = [
      "my_canvas_create",
      "canvas_create_draft",
      "get_canvas_read",
      "canvas_patch_v2",
      "canvas_get_annotations_all",
      "mcp__excalidraw__canvas_create",
      "mcp_figma_canvas_read",
      "mcp_acme_canvas_canvas_create",
      "notion.canvas_patch",
      "read_file",
      "bash",
      "shell",
      "foo canvas_create",
      "",
    ];
    for (const name of rejectedNames) {
      expect(matchCanvasToolCall(makeToolCall({ name })), name).toBeNull();
    }

    // Native tool call details should never be hijacked
    expect(
      matchCanvasToolCall(
        makeToolCall({
          name: "canvas_read",
          detail: { type: "read", filePath: "/tmp/canvas_read.ts" },
        }),
      ),
    ).toBeNull();
    expect(
      matchCanvasToolCall(
        makeToolCall({
          name: "canvas_create",
          detail: { type: "shell", command: "canvas_create" },
        }),
      ),
    ).toBeNull();
    expect(
      matchCanvasToolCall(
        makeToolCall({
          name: "canvas_patch",
          detail: { type: "edit", filePath: "/tmp/a.html" },
        }),
      ),
    ).toBeNull();
  });
});

describe("transformCanvasToolCall", () => {
  it("returns undefined for non-canvas tool calls", () => {
    const res = transformCanvasToolCall({
      item: makeToolCall({ name: "Read", detail: { type: "read", filePath: "/tmp/index.ts" } }),
      phase: "complete",
    });
    expect(res).toBeUndefined();
  });

  it("keeps stable id across streaming -> complete and validates schema", () => {
    const streaming = transformCanvasToolCall({
      item: makeToolCall({
        callId: "call_stream_1",
        name: "canvas_create",
        status: "running",
        detail: {
          type: "unknown",
          input: { title: "SaaS 定价方案", html: "<div>hello</div>" },
          output: undefined,
        },
      }),
      phase: "streaming",
    });

    const complete = transformCanvasToolCall({
      item: makeToolCall({
        callId: "call_stream_1",
        name: "canvas_create",
        status: "completed",
        detail: {
          type: "unknown",
          input: { title: "SaaS 定价方案", html: "<div>hello</div>" },
          output: {
            structuredContent: {
              cardId: "crd_price01",
              title: "SaaS 定价方案",
              version: 1,
              byteLength: 16,
            },
          },
        },
      }),
      phase: "complete",
    });

    expect(streaming?.items).toHaveLength(1);
    expect(complete?.items).toHaveLength(1);
    const sItem = streaming!.items[0]!;
    const cItem = complete!.items[0]!;
    expect(sItem.kind).toBe(CANVAS_TOOL_CALL_TIMELINE_KIND);
    expect(sItem.version).toBe(CANVAS_TOOL_CALL_TIMELINE_VERSION);
    expect(sItem.id).toBe("canvas-tool:call_stream_1");
    expect(cItem.id).toBe(sItem.id);

    const parsedStreaming = canvasToolCallTimelineDataSchema.parse(sItem.data);
    const parsedComplete = canvasToolCallTimelineDataSchema.parse(cItem.data);
    expect(parsedStreaming.status).toBe("running");
    expect(parsedStreaming.phase).toBe("streaming");
    expect(parsedStreaming.actionLabel).toBe("创建画布");
    expect(parsedStreaming.targetSummary).toContain("SaaS 定价方案");

    expect(parsedComplete.status).toBe("completed");
    expect(parsedComplete.phase).toBe("complete");
    expect(parsedComplete.targetSummary).toContain("SaaS 定价方案");
    expect(parsedComplete.targetSummary).toContain("v1");
  });

  it("summarizes canvas_patch edits, versions, and resolved annotations without copying large HTML", () => {
    const bigSearch = "<div>" + "a".repeat(20_000) + "</div>";
    const bigReplace = "<div>" + "b".repeat(25_000) + "</div>";
    const res = transformCanvasToolCall({
      item: makeToolCall({
        callId: "call_patch_1",
        name: "mcp__paseo__canvas_patch",
        status: "completed",
        detail: {
          type: "unknown",
          input: {
            cardId: "crd_price01",
            edits: [
              { search: bigSearch, replace: bigReplace },
              { search: "旧文案", replace: "新文案" },
            ],
            resolvedAnnotationIds: ["ann_1", "ann_2"],
            summary: "调整定价按钮配色",
          },
          output: {
            structuredContent: {
              cardId: "crd_price01",
              title: "SaaS 定价方案",
              previousVersion: 1,
              version: 2,
              resolvedIds: ["ann_1", "ann_2"],
              remainingOpenAnnotations: 0,
              byteLength: 26000,
            },
          },
        },
      }),
      phase: "complete",
    });

    const data = canvasToolCallTimelineDataSchema.parse(res!.items[0]!.data);
    expect(data.actionLabel).toBe("更新画布");
    expect(data.targetSummary).toContain("SaaS 定价方案");
    expect(data.targetSummary).toContain("v1 → v2");
    expect(data.targetSummary).toContain("2 处修改");
    expect(data.targetSummary).toContain("核销 2 条");
    expect(data.inputPreview).toContain("2 edits");
    expect(data.inputPreview).not.toContain("a".repeat(200));
    expect(data.inputPreview).not.toContain("b".repeat(200));
    expect(data.inputPreview!.length).toBeLessThanOrEqual(1200);
  });

  it("replaces oversized html fields and raw html output strings with bounded placeholders", () => {
    const hugeHtml = "<!DOCTYPE html><html><body>" + "中文内容".repeat(5_000) + "</body></html>";
    const createRes = transformCanvasToolCall({
      item: makeToolCall({
        callId: "call_big_html",
        name: "canvas_create",
        status: "completed",
        detail: {
          type: "unknown",
          input: { title: "超大画布", html: hugeHtml },
          output: undefined,
        },
      }),
      phase: "complete",
    });
    const createData = canvasToolCallTimelineDataSchema.parse(createRes!.items[0]!.data);
    expect(createData.inputPreview).toMatch(/\[HTML \d+(?:\.\d+)? (?:B|KB|MB)\]/);
    expect(createData.inputPreview).not.toContain("中文内容中文内容中文内容中文内容中文内容");
    expect(createData.detailFields?.some((f) => f.label === "HTML 大小")).toBe(true);

    const readRes = transformCanvasToolCall({
      item: makeToolCall({
        callId: "call_read_big",
        name: "canvas_read",
        status: "completed",
        detail: {
          type: "unknown",
          input: { cardId: "crd_big01", version: 2 },
          output: {
            text: `画布「超大画布」(crd_big01) v2/3，待处理批注 1 条。\n\n${hugeHtml}`,
            structuredContent: {
              cardId: "crd_big01",
              title: "超大画布",
              activeVersion: 2,
              latestVersion: 3,
              openAnnotationCount: 1,
              html: hugeHtml,
            },
          },
        },
      }),
      phase: "complete",
    });
    const readData = canvasToolCallTimelineDataSchema.parse(readRes!.items[0]!.data);
    expect(readData.actionLabel).toBe("读取画布");
    expect(readData.targetSummary).toContain("超大画布");
    expect(readData.targetSummary).toContain("v2/3");
    expect(readData.outputPreview).toMatch(/\[HTML \d+(?:\.\d+)? (?:B|KB|MB)\]/);
    expect(readData.outputPreview!.length).toBeLessThanOrEqual(1200);
    expect(readData.outputPreview).not.toContain("中文内容中文内容中文内容中文内容中文内容");
  });

  it("handles canvas_get_annotations summaries", () => {
    const res = transformCanvasToolCall({
      item: makeToolCall({
        callId: "call_ann_1",
        name: "canvas_get_annotations",
        status: "completed",
        detail: {
          type: "unknown",
          input: { cardId: "crd_ann01", status: "open" },
          output: {
            structuredContent: {
              cardId: "crd_ann01",
              cardTitle: "仪表盘",
              latestVersion: 3,
              status: "open",
              annotations: [{ id: "a1" }, { id: "a2" }, { id: "a3" }],
            },
          },
        },
      }),
      phase: "complete",
    });

    const data = canvasToolCallTimelineDataSchema.parse(res!.items[0]!.data);
    expect(data.actionLabel).toBe("读取批注");
    expect(data.targetSummary).toContain("仪表盘");
    expect(data.targetSummary).toContain("待处理");
    expect(data.targetSummary).toContain("3 条");
  });

  it("captures failed errors and canceled state, and never throws on circular values", () => {
    const circular: Record<string, unknown> = { title: "循环引用测试" };
    circular.self = circular;

    const failed = transformCanvasToolCall({
      item: makeToolCall({
        callId: "call_fail_1",
        name: "canvas_patch",
        status: "failed",
        error: new Error("未找到精确匹配片段"),
        detail: {
          type: "unknown",
          input: circular,
          output: undefined,
        },
      }),
      phase: "complete",
    });
    const failedData = canvasToolCallTimelineDataSchema.parse(failed!.items[0]!.data);
    expect(failedData.status).toBe("failed");
    expect(failedData.errorMessage).toContain("未找到精确匹配片段");
    expect(failedData.inputPreview).toContain("[Circular]");

    const canceled = transformCanvasToolCall({
      item: makeToolCall({
        callId: "call_cancel_1",
        name: "canvas_create",
        status: "canceled",
        detail: { type: "unknown", input: { title: "取消的任务" }, output: undefined },
      }),
      phase: "complete",
    });
    const canceledData = canvasToolCallTimelineDataSchema.parse(canceled!.items[0]!.data);
    expect(canceledData.status).toBe("canceled");
    expect(canceledData.errorMessage).toBeUndefined();
  });

  it("preserves HTML placeholder and truncation notice on long string leaves", () => {
    const longPrefix = "说明前缀".repeat(80); // 320 chars > MAX_STRING_LEAF_CHARS (240)
    const embeddedHtml = "<html><body>" + "x".repeat(500) + "</body></html>";
    const plainLong = "普通文本".repeat(90); // 360 chars

    const res = transformCanvasToolCall({
      item: makeToolCall({
        callId: "call_leaf_trunc",
        name: "canvas_create",
        detail: {
          type: "unknown",
          input: {
            note: `${longPrefix}\n${embeddedHtml}`,
            summary: plainLong,
          },
          output: undefined,
        },
      }),
      phase: "complete",
    });

    const data = canvasToolCallTimelineDataSchema.parse(res!.items[0]!.data);
    expect(data.inputPreview).toMatch(/\[HTML \d+(?:\.\d+)? B\]/);
    expect(data.inputPreview).toContain("…（共 ");
  });

  it("bounds deep/wide objects, handles full-html patch, plain_text detail, MCP content output, object errors, empty/long callId, and throwing getters", () => {
    const wideObj: Record<string, unknown> = {};
    for (let i = 0; i < 25; i += 1) wideObj[`k${i}`] = i;
    const nested = { l1: { l2: { l3: { l4: { l5: "too-deep" } } } } };
    const longArray = Array.from({ length: 15 }, (_, i) => i);

    const patchFull = transformCanvasToolCall({
      item: makeToolCall({
        callId: "",
        name: "canvas_patch",
        status: "failed",
        error: { message: "写入冲突" },
        detail: {
          type: "unknown",
          input: {
            cardId: "crd_full01",
            html: "<div>" + "z".repeat(400) + "</div>",
            extra: wideObj,
            nested,
            items: longArray,
          },
          output: {
            content: [{ type: "text", text: "第一行输出\n第二行输出" }],
          },
        },
      }),
      phase: "complete",
    });

    const patchItem = patchFull!.items[0]!;
    expect(patchItem.id).toBe("canvas-tool:canvas_patch:canvas_patch");
    const patchData = canvasToolCallTimelineDataSchema.parse(patchItem.data);
    expect(patchData.detailFields?.some((f) => f.label === "更新方式" && f.value.includes("全量替换"))).toBe(true);
    expect(patchData.inputPreview).toContain("+5 fields");
    expect(patchData.inputPreview).toContain("+5 项");
    expect(patchData.inputPreview).toContain("[Object]");
    expect(patchData.outputPreview).toContain("第一行输出");
    expect(patchData.errorMessage).toBe("写入冲突");

    // Raw string output & overlong callId
    const rawOut = transformCanvasToolCall({
      item: makeToolCall({
        callId: "c".repeat(260),
        name: "canvas_read",
        detail: {
          type: "unknown",
          input: { cardId: "crd_raw01" },
          output: "原始摘要\n<html>" + "m".repeat(500) + "</html>",
        },
      }),
      phase: "complete",
    });
    expect(rawOut!.items[0]!.id!.length).toBeLessThanOrEqual("canvas-tool:".length + 200);
    const rawData = canvasToolCallTimelineDataSchema.parse(rawOut!.items[0]!.data);
    expect(rawData.outputPreview).toContain("原始摘要");
    expect(rawData.outputPreview).toMatch(/\[HTML \d+(?:\.\d+)? B\]/);

    // plain_text detail projection
    const plainTextRes = transformCanvasToolCall({
      item: makeToolCall({
        callId: "call_pt",
        name: "canvas_read",
        detail: {
          type: "plain_text",
          label: "读取卡片元数据",
          text: "完成读取 crd_pt01",
        },
      }),
      phase: "complete",
    });
    const plainData = canvasToolCallTimelineDataSchema.parse(plainTextRes!.items[0]!.data);
    expect(plainData.detailFields?.some((f) => f.label === "说明" && f.value === "读取卡片元数据")).toBe(true);
    expect(plainData.outputPreview).toBe("完成读取 crd_pt01");

    // Throwing getter must never escape transformCanvasToolCall
    const throwingItem = makeToolCall({ name: "canvas_create" });
    Object.defineProperty(throwingItem, "detail", {
      get() {
        throw new Error("boom");
      },
    });
    expect(transformCanvasToolCall({ item: throwingItem, phase: "complete" })).toBeUndefined();
  });

  it("promotes MCP soft errors (detail.output.isError === true) to failed status with errorMessage", () => {
    const textSoftError = transformCanvasToolCall({
      item: makeToolCall({
        callId: "call_mcp_err_text",
        name: "canvas_read",
        status: "completed",
        detail: {
          type: "unknown",
          input: { cardId: "crd_missing01" },
          output: {
            isError: true,
            text: "未找到画布 crd_missing01。",
          },
        },
      }),
      phase: "complete",
    });
    const textData = canvasToolCallTimelineDataSchema.parse(textSoftError!.items[0]!.data);
    expect(textData.status).toBe("failed");
    expect(textData.errorMessage).toContain("未找到画布 crd_missing01。");

    const contentSoftError = transformCanvasToolCall({
      item: makeToolCall({
        callId: "call_mcp_err_content",
        name: "canvas_patch",
        status: "completed",
        detail: {
          type: "unknown",
          input: { cardId: "crd_patch01" },
          output: {
            isError: true,
            content: [{ type: "text", text: "更新画布失败：片段不唯一" }],
          },
        },
      }),
      phase: "complete",
    });
    const contentData = canvasToolCallTimelineDataSchema.parse(contentSoftError!.items[0]!.data);
    expect(contentData.status).toBe("failed");
    expect(contentData.errorMessage).toContain("更新画布失败：片段不唯一");

    // Explicit item.error takes precedence over soft-error text when both are present
    const explicitError = transformCanvasToolCall({
      item: makeToolCall({
        callId: "call_mcp_err_explicit",
        name: "canvas_create",
        status: "failed",
        error: "显式错误消息",
        detail: {
          type: "unknown",
          input: { title: "测试" },
          output: {
            isError: true,
            text: "软错误消息",
          },
        },
      }),
      phase: "complete",
    });
    const explicitData = canvasToolCallTimelineDataSchema.parse(explicitError!.items[0]!.data);
    expect(explicitData.status).toBe("failed");
    expect(explicitData.errorMessage).toBe("显式错误消息");
  });
});
