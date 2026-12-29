import { MAX_EDITS_PER_PATCH, MAX_HTML_BYTES } from "../../shared/canvas/contract.js";

export interface CanvasPatchEdit {
  search: string;
  replace: string;
  replaceAll?: boolean;
}

export type CanvasPatchResult =
  | {
      ok: true;
      html: string;
      byteLength: number;
      mode: "edits" | "replace";
      appliedEdits: number;
    }
  | {
      ok: false;
      message: string;
    };

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found === -1) break;
    count += 1;
    index = found + needle.length;
  }
  return count;
}

function previewSnippet(snippet: string): string {
  const compact = snippet.replace(/\s+/g, " ").trim();
  return compact.length > 60 ? `${compact.slice(0, 60)}…` : compact;
}

export function applyCanvasPatch(input: {
  currentHtml: string;
  edits?: readonly CanvasPatchEdit[];
  html?: string;
}): CanvasPatchResult {
  const editsProvided = input.edits !== undefined;
  const hasEdits = Array.isArray(input.edits) && input.edits.length > 0;
  const hasHtml = typeof input.html === "string";

  if (editsProvided && hasHtml) {
    return {
      ok: false,
      message: "canvas_patch 不能同时传入 edits 与 html，请优先使用 edits 做局部修改。",
    };
  }
  if (!hasEdits && !hasHtml) {
    return {
      ok: false,
      message: "canvas_patch 必须提供非空 edits（局部替换补丁）或 html（全量替换源码）其中之一。",
    };
  }

  let nextHtml = input.currentHtml;
  let currentBytes = Buffer.byteLength(nextHtml, "utf8");
  let mode: "edits" | "replace" = "edits";
  let appliedEdits = 0;

  if (hasHtml) {
    if (!input.html!.trim()) {
      return { ok: false, message: "替换后的 HTML 不能为空。" };
    }
    const candidateBytes = Buffer.byteLength(input.html!, "utf8");
    if (candidateBytes > MAX_HTML_BYTES) {
      return {
        ok: false,
        message: `画布 HTML 大小 (${candidateBytes} 字节) 超出上限 (${MAX_HTML_BYTES} 字节)。`,
      };
    }
    nextHtml = input.html!;
    currentBytes = candidateBytes;
    mode = "replace";
  } else {
    if (input.edits!.length > MAX_EDITS_PER_PATCH) {
      return {
        ok: false,
        message: `单次 canvas_patch 最多支持 ${MAX_EDITS_PER_PATCH} 条局部编辑。`,
      };
    }
    for (let i = 0; i < input.edits!.length; i += 1) {
      const edit = input.edits![i]!;
      if (!edit.search) {
        return { ok: false, message: `第 ${i + 1} 条 edit 的 search 不能为空。` };
      }
      const matches = countOccurrences(nextHtml, edit.search);
      if (matches === 0) {
        return {
          ok: false,
          message: `第 ${i + 1} 条 edit 在当前版本源码中未找到匹配片段：「${previewSnippet(edit.search)}」。请先调用 canvas_read 核对最新源码。`,
        };
      }
      if (matches > 1 && !edit.replaceAll) {
        return {
          ok: false,
          message: `第 ${i + 1} 条 edit 匹配到 ${matches} 处「${previewSnippet(edit.search)}」，请补充更精确上下文或设置 replaceAll: true。`,
        };
      }

      // Pre-check projected byte size BEFORE allocating the replaced string to prevent OOM on
      // multiplicative replaceAll / repeated-doubling patches.
      const replaceCount = edit.replaceAll ? matches : 1;
      const searchBytes = Buffer.byteLength(edit.search, "utf8");
      const replaceBytes = Buffer.byteLength(edit.replace, "utf8");
      const projectedBytes = currentBytes + (replaceBytes - searchBytes) * replaceCount;
      if (projectedBytes > MAX_HTML_BYTES) {
        return {
          ok: false,
          message: `第 ${i + 1} 条 edit 将使画布 HTML 达到 ${projectedBytes} 字节，超出上限 (${MAX_HTML_BYTES} 字节)。`,
        };
      }

      nextHtml = edit.replaceAll
        ? nextHtml.split(edit.search).join(edit.replace)
        : nextHtml.replace(edit.search, () => edit.replace);
      currentBytes = projectedBytes;
      appliedEdits += 1;
    }
  }

  return { ok: true, html: nextHtml, byteLength: currentBytes, mode, appliedEdits };
}
