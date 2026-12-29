import type { PluginTimelineData, PluginTimelineTransformResult } from "@getpaseo/plugin";
import type { PluginTimelineTransformerContribution } from "@getpaseo/plugin/client";

export type ToolCallTimelineItem = Parameters<
  PluginTimelineTransformerContribution<"tool_call">["transform"]
>[0]["item"];
import {
  CANVAS_TOOL_CALL_TIMELINE_KIND,
  CANVAS_TOOL_CALL_TIMELINE_VERSION,
  CANVAS_TOOL_NAMES,
  canvasToolCallTimelineDataSchema,
  type CanvasToolCallSummaryField,
  type CanvasToolCallTimelineData,
  type CanvasToolName,
} from "../../shared/canvas/contract.js";

const CANVAS_TOOL_NAME_SET: ReadonlySet<string> = new Set(CANVAS_TOOL_NAMES);

const CANVAS_TOOL_ACTION_LABELS: Readonly<Record<CanvasToolName, string>> = {
  canvas_create: "创建画布",
  canvas_create_review: "创建审阅卡",
  canvas_read: "读取画布",
  canvas_patch: "更新画布",
  canvas_get_annotations: "读取批注",
  canvas_export_folio_attachment: "入库 Folio 附件",
};

const ANNOTATION_STATUS_LABELS: Readonly<Record<string, string>> = {
  open: "待处理",
  resolved: "已处理",
  all: "全部",
};

const ALLOWED_SERVER_RE = /^(?:paseo(?:[_:-][a-z0-9_-]+)?|canvas|folio|plugin[_:-](?:canvas|folio))$/;
const MCP_DOUBLE_UNDERSCORE_RE = /^mcp__([A-Za-z0-9._:-]+)__(canvas_(?:create_review|export_folio_attachment|create|read|patch|get_annotations))$/;
const DOUBLE_UNDERSCORE_RE = /^([A-Za-z0-9._:-]+)__(canvas_(?:create_review|export_folio_attachment|create|read|patch|get_annotations))$/;
const MCP_SINGLE_UNDERSCORE_RE = /^mcp_([A-Za-z0-9._-]+)_(canvas_(?:create_review|export_folio_attachment|create|read|patch|get_annotations))$/;
const SEPARATOR_PREFIX_RE = /^([A-Za-z0-9_-]+)[.:/](canvas_(?:create_review|export_folio_attachment|create|read|patch|get_annotations))$/;
const BEARER_REDACT_RE = /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const FOLIO_TOKEN_REDACT_RE = /(?:folio_run_|desk_)[A-Za-z0-9._-]+/gi;

function redactPreviewSecrets(text: string): string {
  return text
    .replace(BEARER_REDACT_RE, "Bearer [已脱敏]")
    .replace(FOLIO_TOKEN_REDACT_RE, "[已脱敏]");
}
const HTML_START_RE = /(?:<!doctype\s+html|<html\b|<head\b|<body\b|<style\b|<script\b|<div\b|<section\b|<svg\b)/i;
const DATA_IMAGE_URI_RE = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]*)$/i;

const MAX_CALL_ID_CHARS = 200;
const MAX_RAW_NAME_CHARS = 240;
const MAX_SERVER_CHARS = 120;
const MAX_SUMMARY_CHARS = 200;
const MAX_PREVIEW_CHARS = 1200;
const MAX_FIELD_VALUE_CHARS = 160;
const MAX_DETAIL_FIELDS = 12;
const MAX_STRING_LEAF_CHARS = 240;
const MAX_OBJECT_KEYS = 20;
const MAX_ARRAY_ITEMS = 10;
const MAX_SANITIZE_DEPTH = 4;

const sharedEncoder = typeof TextEncoder === "function" ? new TextEncoder() : null;

export interface MatchedCanvasToolCall {
  toolName: CanvasToolName;
  server?: string;
}

function isCanvasToolName(value: string): value is CanvasToolName {
  return CANVAS_TOOL_NAME_SET.has(value);
}

function isAllowedCanvasServer(server: string): boolean {
  const normalized = server.trim().toLowerCase();
  if (!normalized) return true;
  return ALLOWED_SERVER_RE.test(normalized);
}

/**
 * Matches a Paseo timeline tool_call item strictly against the 5 canvas tools.
 * Prefers `item.mcp` when present and rejects unrelated servers or substring lookalikes.
 */
export function matchCanvasToolCall(item: ToolCallTimelineItem): MatchedCanvasToolCall | null {
  if (!item || item.type !== "tool_call") return null;

  const detailType = item.detail?.type;
  if (detailType !== "unknown" && detailType !== "plain_text") {
    return null;
  }

  if (item.mcp) {
    const mcpTool = typeof item.mcp.tool === "string" ? item.mcp.tool.trim() : "";
    const mcpServer = typeof item.mcp.server === "string" ? item.mcp.server.trim() : "";
    if (!isCanvasToolName(mcpTool)) return null;
    if (mcpServer && !isAllowedCanvasServer(mcpServer)) return null;
    return mcpServer
      ? { toolName: mcpTool, server: truncateText(mcpServer, MAX_SERVER_CHARS) }
      : { toolName: mcpTool };
  }

  const name = typeof item.name === "string" ? item.name.trim() : "";
  if (!name) return null;

  if (isCanvasToolName(name)) {
    return { toolName: name };
  }

  const patterns = [
    MCP_DOUBLE_UNDERSCORE_RE,
    DOUBLE_UNDERSCORE_RE,
    MCP_SINGLE_UNDERSCORE_RE,
    SEPARATOR_PREFIX_RE,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(name);
    if (!match) continue;
    const server = match[1]?.trim() ?? "";
    const tool = match[2]?.trim() ?? "";
    if (server && isCanvasToolName(tool) && isAllowedCanvasServer(server)) {
      return {
        toolName: tool,
        server: truncateText(server, MAX_SERVER_CHARS),
      };
    }
  }

  return null;
}

function utf8ByteLength(text: string): number {
  if (sharedEncoder) {
    return sharedEncoder.encode(text).byteLength;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatHtmlPlaceholder(html: string): string {
  return `[HTML ${formatByteSize(utf8ByteLength(html))}]`;
}

function sliceWithoutBrokenSurrogate(value: string, end: number): string {
  if (end <= 0) return "";
  if (end >= value.length) return value;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    return value.slice(0, end - 1);
  }
  return value.slice(0, end);
}

function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const suffix = `…（共 ${value.length} 字符）`;
  if (maxChars <= suffix.length) {
    return sliceWithoutBrokenSurrogate(value, Math.max(0, maxChars - 1)) + (maxChars > 0 ? "…" : "");
  }
  const keep = maxChars - suffix.length;
  return `${sliceWithoutBrokenSurrogate(value, keep)}${suffix}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown> | null, key: string): string | undefined {
  if (!record) return undefined;
  const val = record[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : undefined;
}

function readFiniteNumber(record: Record<string, unknown> | null, key: string): number | undefined {
  if (!record) return undefined;
  const val = record[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function readArray(record: Record<string, unknown> | null, key: string): unknown[] | undefined {
  if (!record) return undefined;
  const val = record[key];
  return Array.isArray(val) ? val : undefined;
}

function summarizeEditsArray(edits: readonly unknown[]): string {
  let bytes = 0;
  for (const edit of edits) {
    if (!isPlainRecord(edit)) continue;
    if (typeof edit.search === "string") bytes += utf8ByteLength(edit.search);
    if (typeof edit.replace === "string") bytes += utf8ByteLength(edit.replace);
  }
  return bytes > 0 ? `[${edits.length} edits, ${formatByteSize(bytes)}]` : `[${edits.length} edits]`;
}

function sanitizeTextWithHtml(text: string, maxChars: number): string {
  const match = HTML_START_RE.exec(text);
  if (match && match.index !== undefined) {
    const htmlCandidate = text.slice(match.index);
    const looksSubstantial =
      /<!doctype\s+html|<html\b/i.test(htmlCandidate) || htmlCandidate.length >= 200;
    if (looksSubstantial) {
      const prefix = text.slice(0, match.index).trim();
      const placeholder = formatHtmlPlaceholder(htmlCandidate);
      if (!prefix) {
        return placeholder.length <= maxChars ? placeholder : truncateText(placeholder, maxChars);
      }
      const sep = "\n";
      const budget = maxChars - sep.length - placeholder.length;
      if (budget <= 0) {
        return truncateText(`${prefix}${sep}${placeholder}`, maxChars);
      }
      return `${truncateText(prefix, budget)}${sep}${placeholder}`;
    }
  }
  return truncateText(text, maxChars);
}

function formatDataImagePlaceholder(value: string): string | null {
  const match = DATA_IMAGE_URI_RE.exec(value.trim());
  if (!match) return null;
  const mime = (match[1] ?? "image/*").toLowerCase();
  const base64 = match[2] ?? "";
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const estimatedBytes = Math.max(0, Math.floor((base64.length * 3) / 4) - padding);
  return `[Image ${mime}, ${formatByteSize(estimatedBytes)}]`;
}

function sanitizeJsonValue(
  value: unknown,
  keyHint: string | undefined,
  depth: number,
  seen: WeakSet<object>,
): PluginTimelineData {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "string") {
    if (keyHint && keyHint.toLowerCase() === "html") {
      return formatHtmlPlaceholder(value);
    }
    if (value.length > MAX_STRING_LEAF_CHARS || value.toLowerCase().startsWith("data:image/")) {
      const imgPlaceholder = formatDataImagePlaceholder(value);
      if (imgPlaceholder) return imgPlaceholder;
    }
    return value.length > MAX_STRING_LEAF_CHARS
      ? sanitizeTextWithHtml(value, MAX_STRING_LEAF_CHARS)
      : value;
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return String(value);

  if (value instanceof Error) {
    return truncateText(value.message || value.name || "Error", MAX_STRING_LEAF_CHARS);
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  if (depth >= MAX_SANITIZE_DEPTH) {
    return Array.isArray(value) ? `[Array(${value.length})]` : "[Object]";
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (keyHint && keyHint.toLowerCase() === "edits") {
        return summarizeEditsArray(value);
      }
      const slice = value.slice(0, MAX_ARRAY_ITEMS).map((entry) => sanitizeJsonValue(entry, undefined, depth + 1, seen));
      if (value.length > MAX_ARRAY_ITEMS) {
        slice.push(`…(+${value.length - MAX_ARRAY_ITEMS} 项)`);
      }
      return slice;
    }

    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    const out: Record<string, PluginTimelineData> = {};
    for (const key of keys.slice(0, MAX_OBJECT_KEYS)) {
      Object.defineProperty(out, key, {
        value: sanitizeJsonValue(record[key], key, depth + 1, seen),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    if (keys.length > MAX_OBJECT_KEYS) {
      out["…"] = `+${keys.length - MAX_OBJECT_KEYS} fields`;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function buildPreview(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return sanitizeTextWithHtml(trimmed, MAX_PREVIEW_CHARS);
  }
  const sanitized = sanitizeJsonValue(value, undefined, 0, new WeakSet<object>());
  try {
    const serialized = JSON.stringify(sanitized);
    if (!serialized || serialized === "{}") return undefined;
    return truncateText(serialized, MAX_PREVIEW_CHARS);
  } catch {
    return undefined;
  }
}

function extractOutputParts(output: unknown): {
  structured: Record<string, unknown> | null;
  text: string | null;
} {
  if (output === undefined || output === null) {
    return { structured: null, text: null };
  }
  if (typeof output === "string") {
    return { structured: null, text: output };
  }
  if (!isPlainRecord(output)) {
    return { structured: null, text: null };
  }

  const structured = isPlainRecord(output.structuredContent)
    ? output.structuredContent
    : typeof output.cardId === "string"
      ? output
      : null;

  let text: string | null = typeof output.text === "string" ? output.text : null;
  if (!text && Array.isArray(output.content)) {
    const chunks: string[] = [];
    for (const entry of output.content) {
      if (isPlainRecord(entry) && entry.type === "text" && typeof entry.text === "string") {
        chunks.push(entry.text);
      }
    }
    if (chunks.length > 0) text = chunks.join("\n");
  }
  return { structured, text };
}

function extractErrorMessage(error: unknown): string | undefined {
  if (error === undefined || error === null) return undefined;
  if (typeof error === "string") {
    const trimmed = error.trim();
    return trimmed ? truncateText(trimmed, MAX_PREVIEW_CHARS) : undefined;
  }
  if (error instanceof Error) {
    const msg = (error.message || error.name || "未知错误").trim();
    return truncateText(msg, MAX_PREVIEW_CHARS);
  }
  if (isPlainRecord(error)) {
    const msg = readString(error, "message") ?? readString(error, "error");
    if (msg) return truncateText(msg, MAX_PREVIEW_CHARS);
  }
  return buildPreview(error);
}

function pushField(fields: CanvasToolCallSummaryField[], label: string, value: string | undefined) {
  if (!value || fields.length >= MAX_DETAIL_FIELDS) return;
  const trimmed = value.trim();
  if (!trimmed) return;
  fields.push({
    label: truncateText(label, 40),
    value: truncateText(trimmed, MAX_FIELD_VALUE_CHARS),
  });
}

function buildTargetSummaryAndFields(input: {
  toolName: CanvasToolName;
  server?: string;
  inputObj: Record<string, unknown> | null;
  outputObj: Record<string, unknown> | null;
}): {
  targetSummary?: string;
  detailFields: CanvasToolCallSummaryField[];
} {
  const { toolName, server, inputObj, outputObj } = input;
  const cardId = readString(outputObj, "cardId") ?? readString(inputObj, "cardId");
  const title =
    readString(outputObj, "title") ??
    readString(outputObj, "cardTitle") ??
    readString(inputObj, "title");
  const summaryParts: string[] = [];
  const fields: CanvasToolCallSummaryField[] = [];

  pushField(fields, "工具", toolName);
  if (server) pushField(fields, "服务", server);
  if (title) {
    summaryParts.push(`「${title}」`);
    pushField(fields, "标题", title);
  }
  if (cardId) {
    if (!title || toolName !== "canvas_get_annotations") {
      summaryParts.push(cardId);
    }
    pushField(fields, "画布", cardId);
  }

  const inputHtml = typeof inputObj?.html === "string" ? inputObj.html : undefined;
  const outputHtml = typeof outputObj?.html === "string" ? outputObj.html : undefined;
  const byteLength = readFiniteNumber(outputObj, "byteLength");

  if (toolName === "canvas_create") {
    const version = readFiniteNumber(outputObj, "version");
    if (version !== undefined) {
      summaryParts.push(`v${version}`);
      pushField(fields, "版本", `v${version}`);
    }
    const htmlSize =
      byteLength !== undefined
        ? `[HTML ${formatByteSize(byteLength)}]`
        : inputHtml
          ? formatHtmlPlaceholder(inputHtml)
          : undefined;
    if (htmlSize) pushField(fields, "HTML 大小", htmlSize);
    pushField(fields, "说明", readString(inputObj, "summary"));
  } else if (toolName === "canvas_create_review") {
    const version = readFiniteNumber(outputObj, "version");
    if (version !== undefined) {
      summaryParts.push(`v${version}`);
      pushField(fields, "版本", `v${version}`);
    }
    const mediaCount =
      readFiniteNumber(outputObj, "mediaCount") ?? readArray(inputObj, "media")?.length;
    if (mediaCount !== undefined && mediaCount > 0) {
      summaryParts.push(`${mediaCount} 项媒体`);
      pushField(fields, "媒体项", `${mediaCount} 项`);
    }
    const decisionCount =
      readFiniteNumber(outputObj, "decisionCount") ?? readArray(inputObj, "decisions")?.length;
    if (decisionCount !== undefined && decisionCount > 0) {
      summaryParts.push(`${decisionCount} 个方案`);
      pushField(fields, "决策方案", `${decisionCount} 个`);
    }
    const assetCount = readFiniteNumber(outputObj, "assetCount");
    if (assetCount !== undefined && assetCount > 0) {
      pushField(fields, "托管图片", `${assetCount} 张`);
    }
    const totalAssetBytes = readFiniteNumber(outputObj, "totalAssetBytes");
    if (totalAssetBytes !== undefined && totalAssetBytes > 0) {
      pushField(fields, "图片体积", formatByteSize(totalAssetBytes));
    }
    if (byteLength !== undefined) pushField(fields, "HTML 大小", `[HTML ${formatByteSize(byteLength)}]`);
    pushField(fields, "说明", readString(inputObj, "summary"));
  } else if (toolName === "canvas_read") {
    const activeVer = readFiniteNumber(outputObj, "activeVersion") ?? readFiniteNumber(inputObj, "version");
    const latestVer = readFiniteNumber(outputObj, "latestVersion");
    if (activeVer !== undefined && latestVer !== undefined) {
      summaryParts.push(`v${activeVer}/${latestVer}`);
      pushField(fields, "版本", `v${activeVer}/${latestVer}`);
    } else if (activeVer !== undefined) {
      summaryParts.push(`v${activeVer}`);
      pushField(fields, "版本", `v${activeVer}`);
    }
    const htmlSize = outputHtml ? formatHtmlPlaceholder(outputHtml) : undefined;
    if (htmlSize) pushField(fields, "HTML 大小", htmlSize);
    const openCount = readFiniteNumber(outputObj, "openAnnotationCount");
    if (openCount !== undefined) pushField(fields, "待处理批注", `${openCount} 条`);
  } else if (toolName === "canvas_patch") {
    const prevVer = readFiniteNumber(outputObj, "previousVersion");
    const nextVer = readFiniteNumber(outputObj, "version");
    if (prevVer !== undefined && nextVer !== undefined) {
      summaryParts.push(`v${prevVer} → v${nextVer}`);
      pushField(fields, "版本", `v${prevVer} → v${nextVer}`);
    } else if (nextVer !== undefined) {
      summaryParts.push(`v${nextVer}`);
      pushField(fields, "版本", `v${nextVer}`);
    }
    const edits = readArray(inputObj, "edits");
    if (edits) {
      summaryParts.push(`${edits.length} 处修改`);
      pushField(fields, "修改数", `${edits.length} 处局部替换`);
    } else if (inputHtml) {
      pushField(fields, "更新方式", `全量替换 ${formatHtmlPlaceholder(inputHtml)}`);
    }
    const resolvedIds =
      readArray(outputObj, "resolvedIds") ?? readArray(inputObj, "resolvedAnnotationIds");
    if (resolvedIds && resolvedIds.length > 0) {
      summaryParts.push(`核销 ${resolvedIds.length} 条`);
      pushField(fields, "核销批注", `${resolvedIds.length} 条`);
    }
    const remainingOpen = readFiniteNumber(outputObj, "remainingOpenAnnotations");
    if (remainingOpen !== undefined) pushField(fields, "剩余待处理", `${remainingOpen} 条`);
    if (byteLength !== undefined) pushField(fields, "HTML 大小", `[HTML ${formatByteSize(byteLength)}]`);
    pushField(fields, "说明", readString(inputObj, "summary"));
  } else if (toolName === "canvas_get_annotations") {
    const statusKey = readString(outputObj, "status") ?? readString(inputObj, "status") ?? "open";
    const statusLabel = ANNOTATION_STATUS_LABELS[statusKey] ?? statusKey;
    summaryParts.push(statusLabel);
    pushField(fields, "筛选状态", statusLabel);
    const annotations = readArray(outputObj, "annotations");
    if (annotations) {
      summaryParts.push(`${annotations.length} 条`);
      pushField(fields, "批注数量", `${annotations.length} 条`);
    }
    const latestVer = readFiniteNumber(outputObj, "latestVersion");
    if (latestVer !== undefined) pushField(fields, "最新版本", `v${latestVer}`);
  } else if (toolName === "canvas_export_folio_attachment") {
    const taskId = readString(outputObj, "taskId");
    const attachmentId = readString(outputObj, "attachmentId");
    const filename = readString(outputObj, "filename") ?? readString(inputObj, "filename");
    const kind = readString(outputObj, "kind");
    const version = readFiniteNumber(outputObj, "version") ?? readFiniteNumber(inputObj, "version");
    const assetId = readString(outputObj, "assetId") ?? readString(inputObj, "assetId");
    const inlinedCount = readFiniteNumber(outputObj, "inlinedAssetCount");

    if (filename) {
      summaryParts.push(redactPreviewSecrets(filename));
      pushField(fields, "文件名", redactPreviewSecrets(filename));
    }
    if (attachmentId) {
      summaryParts.push(redactPreviewSecrets(attachmentId));
      pushField(fields, "附件编号", redactPreviewSecrets(attachmentId));
    }
    if (taskId) {
      pushField(fields, "目标任务", redactPreviewSecrets(taskId));
    }
    if (kind === "image" || assetId) {
      pushField(fields, "导出类型", "托管图像");
      if (assetId) pushField(fields, "资产编号", assetId);
    } else {
      pushField(fields, "导出类型", "HTML 草稿");
      if (version !== undefined) pushField(fields, "版本", `v${version}`);
    }
    if (byteLength !== undefined) {
      pushField(fields, "文件大小", formatByteSize(byteLength));
    }
    if (inlinedCount !== undefined && inlinedCount > 0) {
      pushField(fields, "内联图片", `${inlinedCount} 张`);
    }
  }

  const targetSummary =
    summaryParts.length > 0 ? truncateText(summaryParts.join(" · "), MAX_SUMMARY_CHARS) : undefined;
  return { targetSummary, detailFields: fields };
}

/**
 * Pure, synchronous, exception-safe timeline transformer that turns the 5 canvas tool calls
 * into standalone compact plugin timeline items so they are not folded into Paseo's
 * "other tools" group.
 */
export function transformCanvasToolCall(input: {
  item: ToolCallTimelineItem;
  phase: "streaming" | "complete";
}): PluginTimelineTransformResult | undefined {
  try {
    const { item, phase } = input;
    const matched = matchCanvasToolCall(item);
    if (!matched) return undefined;

    const rawName = truncateText(typeof item.name === "string" ? item.name : matched.toolName, MAX_RAW_NAME_CHARS);
    const rawCallId = typeof item.callId === "string" ? item.callId.trim() : "";
    const callId = truncateText(rawCallId || `${matched.toolName}:${rawName}`, MAX_CALL_ID_CHARS);

    const detailInput = item.detail?.type === "unknown" ? item.detail.input : undefined;
    const detailOutput =
      item.detail?.type === "unknown"
        ? item.detail.output
        : item.detail?.type === "plain_text"
          ? item.detail.text
          : undefined;
    const inputObj = isPlainRecord(detailInput) ? detailInput : null;
    const { structured: outputObj, text: outputText } = extractOutputParts(detailOutput);

    const { targetSummary, detailFields } = buildTargetSummaryAndFields({
      toolName: matched.toolName,
      server: matched.server,
      inputObj,
      outputObj,
    });
    if (item.detail?.type === "plain_text" && typeof item.detail.label === "string") {
      pushField(detailFields, "说明", item.detail.label);
    }

    const rawInputPreview = buildPreview(detailInput);
    const rawOutputPreview = outputObj ? buildPreview(outputObj) : buildPreview(outputText ?? detailOutput);
    const inputPreview =
      matched.toolName === "canvas_export_folio_attachment" && rawInputPreview
        ? redactPreviewSecrets(rawInputPreview)
        : rawInputPreview;
    const outputPreview =
      matched.toolName === "canvas_export_folio_attachment" && rawOutputPreview
        ? redactPreviewSecrets(rawOutputPreview)
        : rawOutputPreview;
    const rawError: unknown = item.error;
    const isMcpError = isPlainRecord(detailOutput) && detailOutput.isError === true;
    const status = isMcpError && item.status === "completed" ? "failed" : item.status;
    const explicitError =
      item.status === "failed" || (rawError !== null && rawError !== undefined)
        ? extractErrorMessage(rawError)
        : undefined;
    const rawErrorMessage =
      explicitError ?? (isMcpError ? extractErrorMessage(outputText ?? detailOutput) : undefined);
    const errorMessage =
      matched.toolName === "canvas_export_folio_attachment" && rawErrorMessage
        ? redactPreviewSecrets(rawErrorMessage)
        : rawErrorMessage;

    const payload: CanvasToolCallTimelineData = {
      callId,
      toolName: matched.toolName,
      actionLabel: CANVAS_TOOL_ACTION_LABELS[matched.toolName],
      rawName,
      ...(matched.server ? { server: matched.server } : {}),
      status,
      phase,
      ...(targetSummary ? { targetSummary } : {}),
      ...(detailFields.length > 0 ? { detailFields } : {}),
      ...(inputPreview ? { inputPreview } : {}),
      ...(outputPreview ? { outputPreview } : {}),
      ...(errorMessage ? { errorMessage } : {}),
    };

    const parsed = canvasToolCallTimelineDataSchema.safeParse(payload);
    if (!parsed.success) return undefined;

    return {
      items: [
        {
          type: "plugin",
          id: `canvas-tool:${callId}`,
          kind: CANVAS_TOOL_CALL_TIMELINE_KIND,
          version: CANVAS_TOOL_CALL_TIMELINE_VERSION,
          data: parsed.data,
        },
      ],
    };
  } catch {
    return undefined;
  }
}
