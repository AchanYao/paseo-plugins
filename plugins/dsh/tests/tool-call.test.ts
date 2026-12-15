import { describe, expect, it } from "vitest";
import type { AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import { dshToolCall } from "../server/tool-call.js";

function call(name: string, input: AcpToolCallSnapshot["input"], overrides: Partial<AcpToolCallSnapshot> = {}): AcpToolCallSnapshot {
  return {
    id: `call-${name}`,
    name,
    title: name,
    kind: "other",
    status: "in_progress",
    input,
    output: null,
    locations: [],
    ...overrides,
  };
}

describe("DSH tool call rows", () => {
  it("maps DSH's generic write calls to the detail Paseo draws", () => {
    expect(dshToolCall(call("write", { file_path: "/work/a.txt", content: "hello" })).detail).toEqual({
      type: "write",
      filePath: "/work/a.txt",
      content: "hello",
    });
    expect(
      dshToolCall(call("edit", { file_path: "/work/a.txt", old_string: "a", new_string: "b" })).detail,
    ).toEqual({ type: "edit", filePath: "/work/a.txt", oldString: "a", newString: "b" });
    expect(dshToolCall(call("read", { file_path: "/work/a.txt", offset: 2, limit: 10 })).detail).toEqual({
      type: "read",
      filePath: "/work/a.txt",
      offset: 2,
      limit: 10,
    });
    expect(dshToolCall(call("read_image", { file_path: "/work/a.png" })).detail).toEqual({
      type: "read",
      filePath: "/work/a.png",
    });
  });

  it("maps shell, search, and fetch calls with their arguments", () => {
    expect(dshToolCall(call("pwsh", { description: "List", command: "Get-ChildItem", workdir: "C:\\w" })).detail).toEqual(
      { type: "shell", command: "Get-ChildItem", cwd: "C:\\w" },
    );
    expect(dshToolCall(call("grep", { pattern: "TODO", path: "src" })).detail).toEqual({
      type: "search",
      query: "TODO",
      toolName: "grep",
      filePaths: ["src"],
    });
    expect(dshToolCall(call("glob", { pattern: "**/*.ts" })).detail).toEqual({
      type: "search",
      query: "**/*.ts",
      toolName: "glob",
    });
    expect(dshToolCall(call("web_search", { queries: ["acp", "dsh"] })).detail).toEqual({
      type: "search",
      query: "acp, dsh",
      toolName: "web_search",
    });
    expect(dshToolCall(call("web_fetch", { url: "https://example.com" })).detail).toEqual({
      type: "fetch",
      url: "https://example.com",
    });
  });

  it("joins the model-facing result into the row for finished calls", () => {
    const finished = call("bash", { command: "ls" }, {
      status: "completed",
      content: [
        { type: "content", content: { type: "text", text: "a.txt" } },
        { type: "content", content: { type: "text", text: "b.txt" } },
      ],
    });
    expect(dshToolCall(finished).detail).toEqual({
      type: "shell",
      command: "ls",
      output: "a.txt\nb.txt",
    });
    expect(dshToolCall(call("bash", { command: "ls" })).detail).not.toHaveProperty("output");
  });

  it("keeps empty file content that DSH legitimately sends", () => {
    expect(dshToolCall(call("write", { file_path: "/work/empty.txt", content: "" })).detail).toEqual({
      type: "write",
      filePath: "/work/empty.txt",
      content: "",
    });
    expect(
      dshToolCall(call("edit", { file_path: "/work/a.txt", old_string: "", new_string: "x" })).detail,
    ).toEqual({ type: "edit", filePath: "/work/a.txt", oldString: "", newString: "x" });
  });

  it("keeps the standard card for unknown or malformed calls and for an explicit kind", () => {
    expect(dshToolCall(call("mcp__other__tool", { q: 1 })).detail).toBeUndefined();
    expect(dshToolCall(call("write", { content: "missing path" })).detail).toBeUndefined();
    expect(dshToolCall(call("bash", "not an object")).detail).toBeUndefined();
    expect(dshToolCall(call("bash", { command: "ls" }, { kind: "execute" })).detail).toBeUndefined();
  });
});