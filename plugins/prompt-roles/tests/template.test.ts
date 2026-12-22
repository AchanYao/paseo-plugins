import { describe, expect, it } from "vitest";
import { BUILTIN_PROMPTS, BUILTIN_ROLES } from "../shared/defaults.js";
import {
  buildPromptAttachmentItem,
  buildRoleAttachmentItem,
  extractTemplateVariables,
  filterPrompts,
  findPromptByQuery,
  findRoleByQuery,
  parsePromptSlashArgs,
  renderPromptTemplate,
  validateStorageDir,
} from "../shared/template.js";

describe("template variable extraction and interpolation", () => {
  it("extracts unique {{variable}} placeholders in order with optional inline defaults", () => {
    const vars = extractTemplateVariables(
      "审查 {{file}}，目标 {{goal|保证安全}}，再次确认 {{file}} 与 {{模块_1}}。",
    );
    expect(vars).toEqual([
      { name: "file" },
      { name: "goal", inlineDefault: "保证安全" },
      { name: "模块_1" },
    ]);
  });

  it("renders variables with precedence: explicit > template default > inline default", () => {
    const body = "主题：{{topic|内置默认}}；文件：{{file}}；目标：{{goal|默认目标}}；未填：{{extra}}";
    const result = renderPromptTemplate(
      body,
      { topic: "状态机重构", file: "server/storage.ts" },
      { defaultValues: { topic: "模板默认", goal: "模板目标" } },
    );

    expect(result.text).toBe(
      "主题：状态机重构；文件：server/storage.ts；目标：模板目标；未填：{{extra}}",
    );
    expect(result.missingVariables).toEqual(["extra"]);
  });

  it("does not interpret replacement special sequences ($&, $$, $1) in user values", () => {
    const result = renderPromptTemplate("输出 {{val}}", { val: "$$100 and $& literal" });
    expect(result.text).toBe("输出 $$100 and $& literal");
  });

  it("supports stripping unresolved placeholders when keepUnresolved is false", () => {
    const result = renderPromptTemplate("A={{a}}, B={{b}}", { a: "1" }, { keepUnresolved: false });
    expect(result.text).toBe("A=1, B=");
    expect(result.missingVariables).toEqual(["b"]);
  });

  it("parses /prompt slash args with quoted key=value pairs", () => {
    const parsed = parsePromptSlashArgs(
      'review file=server/storage.ts goal="核查并发锁与原子写入" extra=\'line 1\'',
    );
    expect(parsed.query).toBe("review");
    expect(parsed.variables).toEqual({
      file: "server/storage.ts",
      goal: "核查并发锁与原子写入",
      extra: "line 1",
    });
  });

  it("filters prompts by tag, pinned state, and keyword search while keeping pinned first", () => {
    const archPrompts = filterPrompts(BUILTIN_PROMPTS, { tag: "架构拍板" });
    expect(archPrompts.length).toBeGreaterThanOrEqual(2);
    expect(archPrompts[0]?.pinned).toBe(true);

    const searchRes = filterPrompts(BUILTIN_PROMPTS, { query: "redteam-nomatch" });
    expect(searchRes).toEqual([]);

    expect(findPromptByQuery(BUILTIN_PROMPTS, "rca")?.id).toBe("builtin-root-cause");
    expect(findRoleByQuery(BUILTIN_ROLES, "redteam")?.id).toBe("red-team-auditor");
  });

  it("builds valid attachment items for prompts and roles", () => {
    const promptItem = buildPromptAttachmentItem(BUILTIN_PROMPTS[0]!);
    expect(promptItem.id).toBe(`prompt:${BUILTIN_PROMPTS[0]!.id}`);
    expect(promptItem.resourceType).toBe("prompt-template");
    expect(promptItem.url.startsWith("https://")).toBe(true);

    const roleItem = buildRoleAttachmentItem(BUILTIN_ROLES[0]!);
    expect(roleItem.id).toBe(`role:${BUILTIN_ROLES[0]!.id}`);
    expect(roleItem.text).toContain("<active-role");
    expect(roleItem.text).toContain("</active-role>");
  });

  it("validates custom storage directories strictly across platforms", () => {
    expect(validateStorageDir("", "posix")).toEqual({ ok: true, normalized: "", isCustom: false });
    expect(validateStorageDir("/var/lib/paseo/prompt-roles/", "posix")).toEqual({
      ok: true,
      normalized: "/var/lib/paseo/prompt-roles",
      isCustom: true,
    });
    expect(validateStorageDir("relative/path", "posix").ok).toBe(false);
    expect(validateStorageDir("/var/lib/../etc", "posix").ok).toBe(false);
    expect(validateStorageDir("/", "posix").ok).toBe(false);
    expect(validateStorageDir("\\\\server\\share\\dir", "win32").ok).toBe(false);
    expect(validateStorageDir("C:\\paseo\\data", "win32")).toEqual({
      ok: true,
      normalized: "C:\\paseo\\data",
      isCustom: true,
    });
  });
});
