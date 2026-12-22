import { describe, expect, it } from "vitest";
import {
  buildHunkReviewAttachment,
  decodeGitDiffPath,
  extractDiffFromTimelineItems,
  formatHunkLineRange,
  parseUnifiedDiff,
  synthesizeUnifiedDiffFromEdit,
} from "../shared/diff-parser.js";

describe("shared/diff-parser", () => {
  it("parses multi-file git diffs with accurate +add/-del counts, hunk headers, and line numbers", () => {
    const raw = [
      "diff --git a/src/service.ts b/src/service.ts",
      "index 1111111..2222222 100644",
      "--- a/src/service.ts",
      "+++ b/src/service.ts",
      "@@ -10,5 +10,6 @@ export function runService() {",
      "   const ready = true;",
      "-  const retries = 1;",
      "+  const retries = 3;",
      "+  const timeoutMs = 5000;",
      "   return { ready, retries };",
      " }",
      "\\ No newline at end of file",
      "diff --git a/src/added.ts b/src/added.ts",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/src/added.ts",
      "@@ -0,0 +1,2 @@",
      "+export const VERSION = 1;",
      "+export const NAME = 'lens';",
      "diff --git a/assets/logo.png b/assets/logo.png",
      "Binary files a/assets/logo.png and b/assets/logo.png differ",
    ].join("\n");

    const parsed = parseUnifiedDiff(raw);
    expect(parsed.totalFiles).toBe(3);
    expect(parsed.totalAdditions).toBe(4);
    expect(parsed.totalDeletions).toBe(1);
    expect(parsed.truncated).toBe(false);

    const first = parsed.files[0]!;
    expect(first.displayPath).toBe("src/service.ts");
    expect(first.status).toBe("modified");
    expect(first.additions).toBe(2);
    expect(first.deletions).toBe(1);
    expect(first.hunks).toHaveLength(1);

    const hunk = first.hunks[0]!;
    expect(hunk.contextLabel).toBe("export function runService() {");
    expect(hunk.lines.map((l) => [l.kind, l.oldLineNumber, l.newLineNumber])).toEqual([
      ["context", 10, 10],
      ["del", 11, null],
      ["add", null, 11],
      ["add", null, 12],
      ["context", 12, 13],
      ["context", 13, 14],
      ["meta", null, null],
    ]);

    expect(parsed.files[1]?.status).toBe("added");
    expect(parsed.files[1]?.additions).toBe(2);
    expect(parsed.files[2]?.status).toBe("binary");
    expect(parsed.files[2]?.isBinary).toBe(true);
  });

  it("decodes quoted git paths including spaces and octal UTF-8 Chinese characters", () => {
    // Octal UTF-8 for "透视" (\351\200\217\350\247\206)
    const encoded = '"a/client/\\351\\200\\217\\350\\247\\206 panel.tsx"';
    expect(decodeGitDiffPath(encoded)).toBe("client/透视 panel.tsx");

    const rawDiff = [
      'diff --git "a/client/\\351\\200\\217\\350\\247\\206 panel.tsx" "b/client/\\351\\200\\217\\350\\247\\206 panel.tsx"',
      '--- "a/client/\\351\\200\\217\\350\\247\\206 panel.tsx"',
      '+++ "b/client/\\351\\200\\217\\350\\247\\206 panel.tsx"',
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ].join("\n");

    const parsed = parseUnifiedDiff(rawDiff);
    expect(parsed.files[0]?.displayPath).toBe("client/透视 panel.tsx");
    expect(parsed.files[0]?.hunks[0]?.oldLines).toBe(1);
    expect(parsed.files[0]?.hunks[0]?.newLines).toBe(1);
  });

  it("parses plain unified diffs without diff --git headers and handles renamed/deleted files", () => {
    const plain = [
      "--- a/legacy.ts",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-line1",
      "-line2",
      "diff --git a/old-name.ts b/new-name.ts",
      "similarity index 100%",
      "rename from old-name.ts",
      "rename to new-name.ts",
    ].join("\n");

    const parsed = parseUnifiedDiff(plain);
    expect(parsed.totalFiles).toBe(2);
    expect(parsed.files[0]?.status).toBe("deleted");
    expect(parsed.files[0]?.displayPath).toBe("legacy.ts");
    expect(parsed.files[0]?.deletions).toBe(2);
    expect(parsed.files[1]?.status).toBe("renamed");
    expect(parsed.files[1]?.oldPath).toBe("old-name.ts");
    expect(parsed.files[1]?.newPath).toBe("new-name.ts");
  });

  it("enforces bounded file, hunk, and line limits while keeping accurate total counts", () => {
    const raw = [
      "diff --git a/one.ts b/one.ts",
      "--- a/one.ts",
      "+++ b/one.ts",
      "@@ -1,4 +1,4 @@",
      "-a1",
      "-a2",
      "+b1",
      "+b2",
      " c3",
      " c4",
      "diff --git a/two.ts b/two.ts",
      "--- a/two.ts",
      "+++ b/two.ts",
      "@@ -1,1 +1,2 @@",
      " x",
      "+y",
    ].join("\n");

    const parsed = parseUnifiedDiff(raw, { maxFiles: 1, maxLinesPerHunk: 3 });
    expect(parsed.truncated).toBe(true);
    expect(parsed.totalFiles).toBe(2);
    expect(parsed.files).toHaveLength(1);
    expect(parsed.totalAdditions).toBe(3);
    expect(parsed.totalDeletions).toBe(2);
    expect(parsed.files[0]?.hunks[0]?.lines).toHaveLength(3);
    expect(parsed.files[0]?.hunks[0]?.truncatedLines).toBe(3);
  });

  it("synthesizes unified diffs and extracts patches from timeline messages and edit/write tool calls", () => {
    const synth = synthesizeUnifiedDiffFromEdit({
      filePath: "/workspace/app/src/math.ts",
      oldString: "const a = 1;\nconst b = 2;\nreturn a + b;",
      newString: "const a = 1;\nconst b = 10;\nreturn a + b;",
      workspaceDir: "/workspace/app",
    });
    expect(synth).toContain("diff --git a/src/math.ts b/src/math.ts");

    const extracted = extractDiffFromTimelineItems(
      [
        {
          type: "assistant_message",
          text: "Here is the patch:\n```diff\n--- a/README.md\n+++ b/README.md\n@@ -1,1 +1,2 @@\n # Title\n+Added description\n```",
        },
        {
          type: "tool_call",
          name: "edit",
          detail: {
            type: "edit",
            filePath: "/workspace/app/src/index.ts",
            oldString: "export const flag = false;",
            newString: "export const flag = true;",
          },
        },
        {
          type: "tool_call",
          name: "write",
          detail: {
            type: "write",
            filePath: "/workspace/app/src/constants.ts",
            content: "export const LIMIT = 50;\n",
          },
        },
      ],
      "/workspace/app",
    );

    const parsed = parseUnifiedDiff(extracted);
    expect(parsed.files.map((f) => f.displayPath)).toEqual([
      "README.md",
      "src/index.ts",
      "src/constants.ts",
    ]);
    expect(parsed.totalAdditions).toBe(3);
    expect(parsed.totalDeletions).toBe(1);

    // Under-counted LLM hunk followed by `--- sql comment` without `+++ ` must not start a bogus new file
    const underCounted = parseUnifiedDiff(
      [
        "--- a/query.sql",
        "+++ b/query.sql",
        "@@ -1,1 +1,1 @@",
        "-SELECT 1;",
        "+SELECT 2;",
        "--- trailing deleted comment without plus header",
      ].join("\n"),
    );
    expect(underCounted.totalFiles).toBe(1);
  });

  it("builds composer hunk review attachment with exact file path, hunk header, and line range", () => {
    const parsed = parseUnifiedDiff(
      [
        "diff --git a/client/panel.tsx b/client/panel.tsx",
        "--- a/client/panel.tsx",
        "+++ b/client/panel.tsx",
        "@@ -42,3 +42,5 @@ export function Panel() {",
        "   const x = 1;",
        "+  const y = 2;",
        "+  const z = 3;",
        "   return x;",
      ].join("\n"),
    );
    const file = parsed.files[0]!;
    const hunk = file.hunks[0]!;
    expect(formatHunkLineRange(hunk)).toBe("L42-L46");

    const attachment = buildHunkReviewAttachment({ file, hunk });
    expect(attachment.title).toBe("client/panel.tsx (L42-L46)");
    expect(attachment.identifier).toBe("client/panel.tsx:L42-L46");
    expect(attachment.text).toContain("`client/panel.tsx`");
    expect(attachment.text).toContain("L42-L46（+2 / -0）");
    expect(attachment.text).toContain("@@ -42,3 +42,5 @@ export function Panel() {");
    expect(attachment.text).toContain("+  const y = 2;");
  });
});
