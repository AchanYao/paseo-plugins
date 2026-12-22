import { normalizeDisplayRelativePath, parseUnifiedDiff } from "./diff-parser.js";

export type ToolLensCategory =
  | "read"
  | "edit"
  | "test"
  | "shell"
  | "search"
  | "fetch"
  | "subagent"
  | "mcp";

export type ToolLensTone = "neutral" | "accent" | "success" | "warning" | "danger";
export type ToolCallStatus = "running" | "completed" | "failed" | "canceled";

export interface ToolLensCallEntry {
  callId: string;
  category: ToolLensCategory;
  rawName: string;
  title: string;
  targetPath?: string;
  additions: number;
  deletions: number;
  status: ToolCallStatus;
  durationMs?: number;
  isSlow: boolean;
  errorMessage?: string;
  rawInputPreview?: string;
  rawOutputPreview?: string;
}

export interface ToolLensPill {
  id: string;
  category: ToolLensCategory;
  label: string;
  tone: ToolLensTone;
  count: number;
  failedCount: number;
  runningCount: number;
  slowCount: number;
  totalDurationMs: number;
  maxDurationMs: number;
  callIds: string[];
}

export interface ToolLensSummary {
  pills: ToolLensPill[];
  calls: ToolLensCallEntry[];
  totalCalls: number;
  failedCalls: number;
  runningCalls: number;
  slowCalls: number;
  totalDurationMs: number;
  uniqueFilesRead: number;
  uniqueFilesModified: number;
  totalAdditions: number;
  totalDeletions: number;
}

export interface TimelineToolCarrier {
  type: string;
  callId?: string;
  name?: string;
  status?: string;
  error?: unknown;
  mcp?: { server?: string; tool?: string };
  metadata?: Record<string, unknown>;
  detail?: Record<string, unknown>;
}

export const SLOW_TOOL_THRESHOLD_MS = 5_000;
const MAX_PREVIEW_CHARS = 900;
const MAX_STORED_CALLS = 120;

const TEST_COMMAND_RE =
  /(?:^|\s|&&|;|\|\|)(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|typecheck|check|lint)(?::[\w-]+)?|npx\s+(?:vitest|jest|tsc|playwright|eslint|oxlint)|vitest\b|jest\b|pytest\b|cargo\s+(?:test|check)\b|go\s+test\b|tsc\s+--noEmit\b)/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateText(text: string, maxChars: number): string {
  const cleaned = text.replace(/\0/g, "").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1)}…`;
}

function safePreview(value: unknown, maxChars = MAX_PREVIEW_CHARS): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? truncateText(trimmed, maxChars) : undefined;
  }
  try {
    const serialized = JSON.stringify(value, null, 2);
    if (!serialized || serialized === "{}" || serialized === "[]") return undefined;
    return truncateText(serialized, maxChars);
  } catch {
    return truncateText(String(value), maxChars);
  }
}

function extractErrorText(error: unknown): string | undefined {
  if (error === null || error === undefined) return undefined;
  if (typeof error === "string") {
    const t = error.trim();
    return t ? truncateText(t, 400) : undefined;
  }
  if (error instanceof Error) {
    return truncateText(error.message || error.name, 400);
  }
  if (isPlainRecord(error)) {
    const msg =
      (typeof error.message === "string" && error.message) ||
      (typeof error.error === "string" && error.error) ||
      undefined;
    if (msg) return truncateText(msg, 400);
  }
  return safePreview(error, 400);
}

function splitNormalizedContentLines(content: string): string[] {
  if (!content) return [];
  const stripped = content.replace(/\r\n/g, "\n").replace(/\n$/, "");
  return stripped.length > 0 ? stripped.split("\n") : [];
}

function countEditLineStats(oldStr?: string, newStr?: string): { additions: number; deletions: number } {
  const oldLines = oldStr ? splitNormalizedContentLines(oldStr) : [];
  const newLines = newStr ? splitNormalizedContentLines(newStr) : [];
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return {
    deletions: Math.max(0, oldLines.length - prefix - suffix),
    additions: Math.max(0, newLines.length - prefix - suffix),
  };
}

function extractDurationMs(
  detail: Record<string, unknown> | undefined,
  metadata: Record<string, unknown> | undefined,
): number | undefined {
  const candidates: unknown[] = [
    detail?.durationMs,
    typeof detail?.durationSeconds === "number" ? detail.durationSeconds * 1000 : undefined,
    metadata?.durationMs,
    metadata?.latencyMs,
    metadata?.elapsedMs,
  ];
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c) && c >= 0) {
      return Math.round(c);
    }
  }
  if (typeof metadata?.startedAt === "string" && typeof metadata?.completedAt === "string") {
    const start = Date.parse(metadata.startedAt);
    const end = Date.parse(metadata.completedAt);
    if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
      return Math.round(end - start);
    }
  }
  if (typeof metadata?.startedAt === "number" && typeof metadata?.completedAt === "number") {
    const delta = metadata.completedAt - metadata.startedAt;
    if (Number.isFinite(delta) && delta >= 0) return Math.round(delta);
  }
  return undefined;
}

export function formatDurationBadge(durationMs?: number): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return "";
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function normalizeStatus(raw: string | undefined): ToolCallStatus {
  if (raw === "running" || raw === "completed" || raw === "failed" || raw === "canceled") {
    return raw;
  }
  return "completed";
}

function readInputFilePath(input: Record<string, unknown>): string | undefined {
  for (const key of ["filePath", "file_path", "Path", "path", "target_file", "filename"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

/**
 * Classifies a single Paseo / ACP / MCP tool_call timeline item into a rich, human-readable entry.
 */
export function classifyToolCall(
  item: TimelineToolCarrier,
  options: { workspaceDir?: string | null; fallbackIndex?: number } = {},
): ToolLensCallEntry {
  const rawName = (typeof item.name === "string" && item.name.trim()) || "tool";
  const lowerName = rawName.toLowerCase();
  const callId =
    (typeof item.callId === "string" && item.callId.trim()) ||
    `call-${options.fallbackIndex ?? 0}-${rawName}`;
  const detail = isPlainRecord(item.detail) ? item.detail : undefined;
  const detailType = typeof detail?.type === "string" ? detail.type : "unknown";
  const durationMs = extractDurationMs(detail, item.metadata);
  let status = normalizeStatus(item.status);
  let errorMessage = extractErrorText(item.error);

  let category: ToolLensCategory = "mcp";
  let title = rawName;
  let targetPath: string | undefined;
  let additions = 0;
  let deletions = 0;
  let rawInputPreview: string | undefined;
  let rawOutputPreview: string | undefined;

  if (detailType === "read") {
    category = "read";
    const fp = typeof detail?.filePath === "string" ? detail.filePath : "";
    targetPath = fp ? normalizeDisplayRelativePath(fp, options.workspaceDir) : undefined;
    title = targetPath ? `读取 ${targetPath}` : "读取文件";
    rawInputPreview = targetPath;
    rawOutputPreview = safePreview(detail?.content, 500);
  } else if (detailType === "edit") {
    category = "edit";
    const fp = typeof detail?.filePath === "string" ? detail.filePath : "";
    targetPath = fp ? normalizeDisplayRelativePath(fp, options.workspaceDir) : undefined;
    if (typeof detail?.unifiedDiff === "string" && detail.unifiedDiff.trim()) {
      const parsed = parseUnifiedDiff(detail.unifiedDiff);
      additions = parsed.totalAdditions;
      deletions = parsed.totalDeletions;
      rawOutputPreview = safePreview(detail.unifiedDiff, 700);
    } else {
      const counts = countEditLineStats(
        typeof detail?.oldString === "string" ? detail.oldString : undefined,
        typeof detail?.newString === "string" ? detail.newString : undefined,
      );
      additions = counts.additions;
      deletions = counts.deletions;
      rawInputPreview = safePreview(detail?.oldString, 400);
      rawOutputPreview = safePreview(detail?.newString, 400);
    }
    const statTag = additions > 0 || deletions > 0 ? ` (+${additions} / -${deletions})` : "";
    title = targetPath ? `修改 ${targetPath}${statTag}` : `修改文件${statTag}`;
  } else if (detailType === "write") {
    category = "edit";
    const fp = typeof detail?.filePath === "string" ? detail.filePath : "";
    targetPath = fp ? normalizeDisplayRelativePath(fp, options.workspaceDir) : undefined;
    const content = typeof detail?.content === "string" ? detail.content : "";
    additions = splitNormalizedContentLines(content).length;
    const statTag = additions > 0 ? ` (+${additions} / -0)` : "";
    title = targetPath ? `写入 ${targetPath}${statTag}` : `写入文件${statTag}`;
    rawOutputPreview = safePreview(content, 500);
  } else if (detailType === "shell") {
    const command = typeof detail?.command === "string" ? detail.command.trim() : "";
    const exitCode = typeof detail?.exitCode === "number" ? detail.exitCode : null;
    if (exitCode !== null && exitCode !== 0 && status === "completed") {
      status = "failed";
      if (!errorMessage) {
        errorMessage = `退出码 ${exitCode}`;
      }
    }
    const isTest = TEST_COMMAND_RE.test(command);
    category = isTest ? "test" : "shell";
    const shortCmd = truncateText(command.split("\n")[0] ?? command, 64);
    title = isTest ? `运行测试 · ${shortCmd || "test"}` : `执行命令 · ${shortCmd || rawName}`;
    rawInputPreview = safePreview(command, 500);
    rawOutputPreview = safePreview(detail?.output, 700);
    if (status === "failed" && !errorMessage && rawOutputPreview) {
      errorMessage = truncateText(rawOutputPreview, 240);
    }
  } else if (detailType === "search") {
    category = "search";
    const query = typeof detail?.query === "string" ? detail.query.trim() : "";
    const numMatches = typeof detail?.numMatches === "number" ? detail.numMatches : undefined;
    title = query
      ? `搜索 "${truncateText(query, 44)}"${numMatches !== undefined ? ` (${numMatches} 处)` : ""}`
      : "搜索代码";
    rawInputPreview = safePreview(query, 300);
    rawOutputPreview = safePreview(detail?.content ?? detail?.filePaths, 600);
  } else if (detailType === "fetch") {
    category = "fetch";
    const url = typeof detail?.url === "string" ? detail.url.trim() : "";
    title = url ? `请求 ${truncateText(url, 56)}` : "网络请求";
    rawInputPreview = url || undefined;
    rawOutputPreview = safePreview(detail?.result, 600);
  } else if (detailType === "sub_agent") {
    category = "subagent";
    const desc =
      (typeof detail?.description === "string" && detail.description.trim()) ||
      (typeof detail?.subAgentType === "string" && detail.subAgentType.trim()) ||
      "子 Agent";
    title = `子任务 · ${truncateText(desc, 56)}`;
    rawOutputPreview = safePreview(detail?.log, 600);
  } else {
    // Unknown / MCP / raw JSON tool call
    const rawIn = detail?.input;
    const rawOut = detail?.output;
    const inObj = isPlainRecord(rawIn) ? rawIn : null;
    const outObj = isPlainRecord(rawOut) ? rawOut : null;

    if (outObj?.isError === true && status === "completed") {
      status = "failed";
      if (!errorMessage) {
        errorMessage = extractErrorText(outObj.text ?? outObj.content ?? outObj);
      }
    }

    rawInputPreview = safePreview(rawIn);
    rawOutputPreview = safePreview(rawOut);

    const filePath = inObj ? readInputFilePath(inObj) : undefined;
    const cmdText =
      (inObj && typeof inObj.CommandLine === "string" && inObj.CommandLine) ||
      (inObj && typeof inObj.command === "string" && inObj.command) ||
      "";

    if (/^(?:read_file|view_file|read|cat)$/i.test(lowerName) || (lowerName.includes("read") && filePath)) {
      category = "read";
      targetPath = filePath ? normalizeDisplayRelativePath(filePath, options.workspaceDir) : undefined;
      title = targetPath ? `读取 ${targetPath}` : `读取 (${rawName})`;
    } else if (
      /^(?:edit_file|write_file|multi_edit|multiedit|apply_patch|replace_in_file)$/i.test(lowerName) ||
      ((lowerName.includes("edit") || lowerName.includes("write")) && filePath)
    ) {
      category = "edit";
      targetPath = filePath ? normalizeDisplayRelativePath(filePath, options.workspaceDir) : undefined;
      if (inObj && (typeof inObj.Target === "string" || typeof inObj.Replacement === "string")) {
        const counts = countEditLineStats(
          typeof inObj.Target === "string" ? inObj.Target : "",
          typeof inObj.Replacement === "string" ? inObj.Replacement : "",
        );
        additions = counts.additions;
        deletions = counts.deletions;
      } else if (inObj && Array.isArray(inObj.Edits)) {
        for (const ed of inObj.Edits) {
          if (isPlainRecord(ed)) {
            const counts = countEditLineStats(
              typeof ed.Target === "string" ? ed.Target : "",
              typeof ed.Replacement === "string" ? ed.Replacement : "",
            );
            additions += counts.additions;
            deletions += counts.deletions;
          }
        }
      } else if (inObj && typeof inObj.Content === "string") {
        additions = splitNormalizedContentLines(inObj.Content).length;
      }
      const statTag = additions > 0 || deletions > 0 ? ` (+${additions} / -${deletions})` : "";
      title = targetPath ? `修改 ${targetPath}${statTag}` : `修改 (${rawName})${statTag}`;
    } else if (cmdText || /^(?:run_command|bash|exec_command|shell)$/i.test(lowerName)) {
      const isTest = TEST_COMMAND_RE.test(cmdText);
      category = isTest ? "test" : "shell";
      const shortCmd = truncateText(cmdText.split("\n")[0] ?? rawName, 60);
      title = isTest ? `运行测试 · ${shortCmd}` : `执行命令 · ${shortCmd}`;
    } else if (/grep|glob|search|find_by_name/i.test(lowerName)) {
      category = "search";
      const q =
        (inObj && typeof inObj.query === "string" && inObj.query) ||
        (inObj && typeof inObj.Query === "string" && inObj.Query) ||
        (inObj && typeof inObj.pattern === "string" && inObj.pattern) ||
        "";
      title = q ? `搜索 "${truncateText(q, 44)}"` : `搜索 (${rawName})`;
    } else if (/subagent|create_agent|task/i.test(lowerName) && !lowerName.includes("manage_task")) {
      category = "subagent";
      title = `子任务 · ${rawName}`;
    } else {
      category = "mcp";
      const mcpLabel =
        item.mcp?.server && item.mcp?.tool
          ? `${item.mcp.server} · ${item.mcp.tool}`
          : rawName;
      title = `调用 ${truncateText(mcpLabel, 56)}`;
    }
  }

  const isSlow = durationMs !== undefined && durationMs >= SLOW_TOOL_THRESHOLD_MS;

  return {
    callId,
    category,
    rawName,
    title,
    ...(targetPath ? { targetPath } : {}),
    additions,
    deletions,
    status,
    ...(durationMs !== undefined ? { durationMs } : {}),
    isSlow,
    ...(errorMessage ? { errorMessage } : {}),
    ...(rawInputPreview ? { rawInputPreview } : {}),
    ...(rawOutputPreview ? { rawOutputPreview } : {}),
  };
}

function determinePillTone(
  category: ToolLensCategory,
  failedCount: number,
  runningCount: number,
  slowCount: number,
): ToolLensTone {
  if (failedCount > 0) return "danger";
  if (runningCount > 0) return "accent";
  if (slowCount > 0) return "warning";
  if (category === "test" || category === "edit") return "success";
  return "neutral";
}

/**
 * Collapses recent agent tool calls into crisp human-readable executive pills
 * (`读取 6 文件`, `修改 3 文件 (+142 / -18)`, `运行测试 · 通过`, `搜索 4 次`, etc.)
 * with latency/error highlighting and expandable raw details.
 */
export function analyzeToolLens(
  items: readonly TimelineToolCarrier[],
  options: { workspaceDir?: string | null } = {},
): ToolLensSummary {
  const allCalls: ToolLensCallEntry[] = [];
  let idx = 0;

  for (const item of items) {
    if (!item || item.type !== "tool_call") continue;
    idx += 1;
    allCalls.push(classifyToolCall(item, { workspaceDir: options.workspaceDir, fallbackIndex: idx }));
  }

  const readFiles = new Set<string>();
  const modifiedFiles = new Set<string>();
  let totalAdditions = 0;
  let totalDeletions = 0;
  let failedCalls = 0;
  let runningCalls = 0;
  let slowCalls = 0;
  let totalDurationMs = 0;

  const grouped = new Map<ToolLensCategory, ToolLensCallEntry[]>();

  for (const call of allCalls) {
    if (call.category === "read" && call.targetPath) readFiles.add(call.targetPath);
    if (call.category === "edit") {
      if (call.targetPath) modifiedFiles.add(call.targetPath);
      totalAdditions += call.additions;
      totalDeletions += call.deletions;
    }
    if (call.status === "failed") failedCalls += 1;
    if (call.status === "running") runningCalls += 1;
    if (call.isSlow) slowCalls += 1;
    if (call.durationMs !== undefined) totalDurationMs += call.durationMs;

    const bucket = grouped.get(call.category) ?? [];
    bucket.push(call);
    grouped.set(call.category, bucket);
  }

  const categoryOrder: ToolLensCategory[] = [
    "edit",
    "test",
    "read",
    "search",
    "shell",
    "subagent",
    "fetch",
    "mcp",
  ];

  const pills: ToolLensPill[] = [];

  for (const category of categoryOrder) {
    const calls = grouped.get(category);
    if (!calls || calls.length === 0) continue;

    const catFailed = calls.filter((c) => c.status === "failed").length;
    const catRunning = calls.filter((c) => c.status === "running").length;
    const catSlow = calls.filter((c) => c.isSlow).length;
    let catDuration = 0;
    let catMaxDuration = 0;
    for (const c of calls) {
      if (c.durationMs !== undefined) {
        catDuration += c.durationMs;
        if (c.durationMs > catMaxDuration) catMaxDuration = c.durationMs;
      }
    }

    let label = "";
    switch (category) {
      case "read": {
        const fileCount = readFiles.size;
        label = fileCount > 0 ? `读取 ${fileCount} 文件` : `读取 ${calls.length} 次`;
        break;
      }
      case "edit": {
        const fileCount = modifiedFiles.size > 0 ? modifiedFiles.size : calls.length;
        const diffPart =
          totalAdditions > 0 || totalDeletions > 0
            ? ` (+${totalAdditions} / -${totalDeletions})`
            : "";
        label = `修改 ${fileCount} 文件${diffPart}`;
        break;
      }
      case "test": {
        const outcome =
          catFailed > 0 ? "失败" : catRunning > 0 ? "运行中" : "通过";
        label =
          calls.length > 1
            ? `运行测试 ${calls.length} 次 · ${outcome}`
            : `运行测试 · ${outcome}`;
        break;
      }
      case "search":
        label = `搜索 ${calls.length} 次`;
        break;
      case "shell":
        label =
          catFailed > 0
            ? `执行命令 ${calls.length} 次 · ${catFailed} 失败`
            : `执行命令 ${calls.length} 次`;
        break;
      case "fetch":
        label = `网络请求 ${calls.length} 次`;
        break;
      case "subagent":
        label = `委派子任务 ${calls.length} 个`;
        break;
      case "mcp":
        label =
          catFailed > 0
            ? `扩展工具 ${calls.length} 次 · ${catFailed} 失败`
            : `扩展工具 ${calls.length} 次`;
        break;
    }

    pills.push({
      id: `pill-${category}`,
      category,
      label,
      tone: determinePillTone(category, catFailed, catRunning, catSlow),
      count: calls.length,
      failedCount: catFailed,
      runningCount: catRunning,
      slowCount: catSlow,
      totalDurationMs: catDuration,
      maxDurationMs: catMaxDuration,
      callIds: calls.slice(-MAX_STORED_CALLS).map((c) => c.callId),
    });
  }

  return {
    pills,
    calls: allCalls.slice(-MAX_STORED_CALLS).reverse(),
    totalCalls: allCalls.length,
    failedCalls,
    runningCalls,
    slowCalls,
    totalDurationMs,
    uniqueFilesRead: readFiles.size,
    uniqueFilesModified: modifiedFiles.size,
    totalAdditions,
    totalDeletions,
  };
}
