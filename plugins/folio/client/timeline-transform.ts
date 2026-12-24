import type { PluginTimelineTransformResult } from "@getpaseo/plugin";
import type { ToolCallTimelineItem } from "@getpaseo/protocol/agent-types";
import {
  ATTACHMENT_ID_RE,
  FOLIO_TOOL_CARD_KIND,
  FOLIO_TOOL_CARD_VERSION,
  MAX_TIMELINE_ATTACHMENTS,
  MAX_TIMELINE_BODY_CHARS,
  MAX_TIMELINE_RAW_CHARS,
  SAFE_ENTITY_ID_RE,
  TASK_ID_RE,
  type FolioBriefDecision,
  type FolioBriefSection,
  type FolioTimelineAttachmentMeta,
  type FolioToolCardData,
} from "../shared/timeline-cards.js";

import { parseFolioCliCommand, redactSecrets } from "./folio-cli-parse.js";

const MCP_ACTIONS = [
  "add_comment",
  "deliver_stage",
  "submit_review_brief",
  "reject_stage",
  "add_evidence",
] as const;

type McpFolioAction = (typeof MCP_ACTIONS)[number];

const MCP_ACTION_SET = new Set<string>(MCP_ACTIONS);
const FOLIO_SERVER_RE = /^(?:folio(?:[_:-][a-z0-9_-]+)?|plugin[_:-]folio)$/i;
const PREFIXED_TOOL_RE = /^(?:mcp__)?(folio(?:[_:-][a-z0-9_-]+)?|plugin[_:-]folio)(?:__|[\.:/])([a-z_]+)$/i;
const FOLIO_ENTITY_ID_RE = /^(?:cmt|brf|evd|run)_[A-Za-z0-9_-]+$/;
const SHELL_UPLOAD_URL_RE = /\/api\/agent\/v1\/tasks\/([A-Za-z0-9_-]{1,128})\/attachments(?:\b|\/|\?|"|'|\s|$)/i;
const SHELL_UPLOAD_METHOD_RE = /(?:^|[\s"'])(?:-X|--request)\s*=?\s*["']?POST\b|(?:\bcurl\b|\bfetch\b|\bhttp\b|\bpython3?\b|\bnode\b).*(?:(?:-F|--form|--data-binary|--upload-file)\b|multipart\/form-data|\bPOST\b)/is;
const SHELL_GET_ONLY_RE = /(?:^|[\s"'])(?:-X|--request)\s*=?\s*["']?GET\b/i;
const SHELL_UPLOAD_FLAG_RE = /(?:^|\s)(?:-F|--form|--data-binary|--upload-file|--data-raw|-d)\b|multipart\/form-data/i;
const GLOBAL_ATT_ID_RE = /\batt_[A-Za-z0-9_-]{4,}\b/g;
const EXPLICIT_TRUNCATION_MARKER_RE = /\[\s*truncated\s*\]|<\s*truncated[^>]*>|\btruncated\s+output\b/i;
const TRAILING_ELLIPSIS_RE = /(?:…|\.\.\.)\s*["']?\s*[}\]]?\s*$/;

function clamp(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asTrimmed(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function tryParseJson(value: unknown): { record: Record<string, unknown> | null; truncatedJson: boolean } {
  if (value === undefined || value === null) return { record: null, truncatedJson: false };
  const direct = asRecord(value);
  if (direct) return { record: direct, truncatedJson: false };
  if (typeof value !== "string") return { record: null, truncatedJson: false };
  const trimmed = value.trim();
  if (!trimmed) return { record: null, truncatedJson: false };
  try {
    const parsed = JSON.parse(trimmed);
    const rec = asRecord(parsed);
    if (rec) return { record: rec, truncatedJson: false };
    return { record: null, truncatedJson: false };
  } catch {
    const looksLikeJson = trimmed.startsWith("{") || trimmed.startsWith("[");
    return { record: null, truncatedJson: looksLikeJson };
  }
}

function regexExtractJsonString(raw: string, key: string): string {
  const re = new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)(?:"|$)`);
  const match = re.exec(raw);
  if (!match || match[1] === undefined) return "";
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return match[1].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
}

function unwrapMcpOutput(value: unknown): unknown {
  const rec = asRecord(value);
  if (!rec || !Array.isArray(rec.content)) return value;
  const textParts: string[] = [];
  for (const part of rec.content) {
    const prec = asRecord(part);
    if (prec && prec.type === "text" && typeof prec.text === "string") {
      textParts.push(prec.text);
    }
  }
  if (textParts.length === 0) return value;
  const joined = textParts.join("\n").trim();
  return joined || value;
}

function regexExtractPrefixedId(raw: string, prefix: string): string {
  const re = new RegExp(`\\b${prefix}_[A-Za-z0-9_-]{2,}\\b`);
  const match = re.exec(raw);
  return match ? match[0] : "";
}

function regexExtractIds(raw: string, re: RegExp): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const global = new RegExp(re.source, "g");
  for (const match of raw.matchAll(global)) {
    const id = match[0];
    if (!seen.has(id)) {
      seen.add(id);
      found.push(id);
      if (found.length >= MAX_TIMELINE_ATTACHMENTS) break;
    }
  }
  return found;
}

function hasFolioEntityFeature(inputRec: Record<string, unknown> | null, outputRec: Record<string, unknown> | null, rawText: string): boolean {
  const candidateTaskIds = [
    asTrimmed(inputRec?.taskId),
    asTrimmed(outputRec?.taskId),
    asTrimmed(asRecord(outputRec?.task)?.id),
    asTrimmed(asRecord(outputRec?.comment)?.taskId),
    asTrimmed(asRecord(outputRec?.brief)?.taskId),
    asTrimmed(asRecord(outputRec?.evidence)?.taskId),
    asTrimmed(asRecord(outputRec?.run)?.taskId),
  ];
  if (candidateTaskIds.some((id) => TASK_ID_RE.test(id))) return true;

  const candidateRunIds = [
    asTrimmed(inputRec?.stageRunId),
    asTrimmed(outputRec?.stageRunId),
    asTrimmed(asRecord(outputRec?.run)?.id),
  ];
  if (candidateRunIds.some((id) => FOLIO_ENTITY_ID_RE.test(id))) return true;

  const candidateEntityIds = [
    asTrimmed(outputRec?.id),
    asTrimmed(outputRec?.commentId),
    asTrimmed(outputRec?.briefId),
    asTrimmed(outputRec?.evidenceId),
    asTrimmed(asRecord(outputRec?.comment)?.id),
    asTrimmed(asRecord(outputRec?.brief)?.id),
    asTrimmed(asRecord(outputRec?.evidence)?.id),
  ];
  if (candidateEntityIds.some((id) => FOLIO_ENTITY_ID_RE.test(id))) return true;

  // Fallback for truncated JSON strings containing Folio taskId/entity IDs.
  if (/"taskId"\s*:\s*"tsk_[A-Za-z0-9_-]+/.test(rawText)) return true;
  if (/"stageRunId"\s*:\s*"run_[A-Za-z0-9_-]+/.test(rawText)) return true;
  return false;
}

function matchMcpFolioAction(
  item: ToolCallTimelineItem,
  inputRec: Record<string, unknown> | null,
  outputRec: Record<string, unknown> | null,
  rawText: string,
): McpFolioAction | null {
  if (item.detail.type !== "unknown" && item.detail.type !== "plain_text") {
    return null;
  }

  // 1. Structured MCP identity takes highest priority.
  if (item.mcp && typeof item.mcp.tool === "string") {
    const mcpTool = item.mcp.tool.trim();
    if (MCP_ACTION_SET.has(mcpTool)) {
      const server = typeof item.mcp.server === "string" ? item.mcp.server.trim() : "";
      if (server && FOLIO_SERVER_RE.test(server)) {
        return mcpTool as McpFolioAction;
      }
      if (!server && hasFolioEntityFeature(inputRec, outputRec, rawText)) {
        return mcpTool as McpFolioAction;
      }
      if (server && !FOLIO_SERVER_RE.test(server)) {
        return null;
      }
    }
  }

  // 2. Prefixed provider tool name (e.g. mcp__folio__add_comment, folio.deliver_stage).
  const rawName = (item.name || "").trim();
  const prefixed = PREFIXED_TOOL_RE.exec(rawName);
  if (prefixed && prefixed[2] && MCP_ACTION_SET.has(prefixed[2])) {
    return prefixed[2] as McpFolioAction;
  }

  // 3. Bare tool name requires unmistakable Folio entity features.
  if (MCP_ACTION_SET.has(rawName) && hasFolioEntityFeature(inputRec, outputRec, rawText)) {
    return rawName as McpFolioAction;
  }

  return null;
}

function formatRawPreview(input: unknown, output: unknown, error: unknown): string {
  const obj: Record<string, unknown> = {};
  if (input !== undefined && input !== null) obj.input = input;
  if (output !== undefined && output !== null) obj.output = output;
  if (error !== undefined && error !== null) obj.error = error;
  try {
    return clamp(JSON.stringify(obj, null, 2), MAX_TIMELINE_RAW_CHARS);
  } catch {
    return clamp(String(output ?? input ?? ""), MAX_TIMELINE_RAW_CHARS);
  }
}

function extractAttachmentsFromSources(
  sources: readonly (Record<string, unknown> | null)[],
  rawText: string,
): { ids: string[]; meta: FolioTimelineAttachmentMeta[] } {
  const metaById = new Map<string, FolioTimelineAttachmentMeta>();
  const orderedIds: string[] = [];
  const addId = (id: string) => {
    const clean = id.trim();
    if (!ATTACHMENT_ID_RE.test(clean) || orderedIds.includes(clean)) return;
    if (orderedIds.length >= MAX_TIMELINE_ATTACHMENTS) return;
    orderedIds.push(clean);
  };

  const addMeta = (rec: Record<string, unknown>) => {
    const id = asTrimmed(rec.id) || asTrimmed(rec.attachmentId);
    if (!ATTACHMENT_ID_RE.test(id)) return;
    addId(id);
    if (metaById.has(id)) return;
    const sizeRaw = rec.sizeBytes ?? rec.size;
    metaById.set(id, {
      id,
      filename: asTrimmed(rec.filename) || asTrimmed(rec.name) || id,
      mimeType: asTrimmed(rec.mimeType) || asTrimmed(rec.contentType) || "",
      sizeBytes: typeof sizeRaw === "number" && Number.isFinite(sizeRaw) && sizeRaw >= 0 ? sizeRaw : null,
    });
  };

  for (const src of sources) {
    if (!src) continue;
    const directAtt = asRecord(src.attachment);
    if (directAtt) addMeta(directAtt);
    if (Array.isArray(src.attachments)) {
      for (const entry of src.attachments) {
        const rec = asRecord(entry);
        if (rec) addMeta(rec);
        else if (typeof entry === "string") addId(entry);
      }
    }
    if (Array.isArray(src.attachmentIds)) {
      for (const id of src.attachmentIds) {
        if (typeof id === "string") addId(id);
      }
    }
    const refs = Array.isArray(src.refs) ? src.refs : [];
    for (const ref of refs) {
      const rrec = asRecord(ref);
      if (rrec && rrec.kind === "attachment" && typeof rrec.id === "string") {
        addId(rrec.id);
      }
    }
  }

  for (const id of regexExtractIds(rawText, GLOBAL_ATT_ID_RE)) {
    addId(id);
  }

  return {
    ids: orderedIds,
    meta: orderedIds.map((id) => metaById.get(id)).filter((m): m is FolioTimelineAttachmentMeta => Boolean(m)),
  };
}

function parseBriefSections(raw: unknown): FolioBriefSection[] {
  if (!Array.isArray(raw)) return [];
  const out: FolioBriefSection[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const rec = asRecord(raw[i]);
    if (!rec) continue;
    out.push({
      id: asTrimmed(rec.id) || `s${i + 1}`,
      heading: asTrimmed(rec.heading) || asTrimmed(rec.title) || `分节 ${i + 1}`,
      summary: asTrimmed(rec.summary),
      body: clamp(asString(rec.body), MAX_TIMELINE_BODY_CHARS),
      ...(typeof rec.collapsedByDefault === "boolean"
        ? { collapsedByDefault: rec.collapsedByDefault }
        : {}),
    });
  }
  return out;
}

function parseBriefDecisions(raw: unknown): FolioBriefDecision[] {
  if (!Array.isArray(raw)) return [];
  const out: FolioBriefDecision[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const rec = asRecord(raw[i]);
    if (!rec) continue;
    const optionsRaw = Array.isArray(rec.options) ? rec.options : [];
    const options: string[] = [];
    for (const opt of optionsRaw) {
      if (typeof opt === "string" && opt.trim()) options.push(opt.trim());
      else {
        const orec = asRecord(opt);
        const label = orec ? asTrimmed(orec.label) || asTrimmed(orec.title) || asTrimmed(orec.id) : "";
        if (label) options.push(label);
      }
    }
    const prompt = asTrimmed(rec.prompt) || asTrimmed(rec.question) || asTrimmed(rec.title) || asTrimmed(rec.label);
    if (!prompt && options.length === 0) continue;
    out.push({
      id: asTrimmed(rec.id) || `d${i + 1}`,
      prompt: prompt || "待拍板项",
      options,
    });
  }
  return out;
}

function hasTruncationSignal(raw: unknown, rec: Record<string, unknown> | null, truncatedJson: boolean): boolean {
  if (truncatedJson) return true;
  if (rec?.truncated === true) return true;
  if (typeof raw === "string") {
    if (EXPLICIT_TRUNCATION_MARKER_RE.test(raw)) return true;
    // Only treat trailing "..."/"…" as truncation when JSON did NOT parse cleanly into an object.
    if (!rec && TRAILING_ELLIPSIS_RE.test(raw.trim())) return true;
  }
  return false;
}

function buildShellUploadCard(input: {
  item: ToolCallTimelineItem;
  command: string;
  output: string;
  taskId: string;
  exitCode: number | null | undefined;
}): PluginTimelineTransformResult | undefined {
  if (input.item.status !== "completed") return undefined;
  if (input.exitCode !== undefined && input.exitCode !== null && input.exitCode !== 0) {
    return undefined;
  }

  const parsedOut = tryParseJson(input.output);
  const { ids, meta } = extractAttachmentsFromSources([parsedOut.record], input.output);
  if (ids.length === 0) return undefined;

  const outTaskId =
    asTrimmed(asRecord(parsedOut.record?.attachment)?.taskId) || asTrimmed(parsedOut.record?.taskId);
  const resolvedTaskId =
    (SAFE_ENTITY_ID_RE.test(input.taskId) ? input.taskId : "") ||
    (SAFE_ENTITY_ID_RE.test(outTaskId) ? outTaskId : "");

  const data: FolioToolCardData = {
    action: "shell_upload",
    status: "completed",
    toolName: input.item.name || "shell",
    callId: input.item.callId,
    taskId: resolvedTaskId,
    entityId: ids[0]!,
    stageRunId: "",
    commentKind: "",
    commentStatus: "",
    scopeLabel: "",
    title: "上传任务附件",
    body: "",
    summary: "",
    nextAction: "",
    fromStage: "",
    toStage: "",
    briefKind: "",
    briefApprovalEffect: "",
    briefBottomLine: "",
    briefSections: [],
    briefDecisions: [],
    evidenceKind: "",
    evidenceStatus: "",
    command: clamp(redactSecrets(input.command), 2000),
    commitSha: "",
    exitCode: input.exitCode ?? 0,
    attachmentIds: ids,
    attachmentsMeta: meta,
    errorText: "",
    rawPreview: clamp(redactSecrets(`$ ${input.command}\n\n${input.output}`), MAX_TIMELINE_RAW_CHARS),
    truncated: hasTruncationSignal(input.output, parsedOut.record, parsedOut.truncatedJson),
    isShellUpload: true,
  };

  return {
    items: [
      {
        type: "plugin",
        id: `folio-tool-${input.item.callId}`,
        kind: FOLIO_TOOL_CARD_KIND,
        version: FOLIO_TOOL_CARD_VERSION,
        data,
      },
    ],
  };
}

function transformShellUpload(item: ToolCallTimelineItem): PluginTimelineTransformResult | undefined {
  if (item.detail.type !== "shell") return undefined;
  if (item.status !== "completed") return undefined;
  if (item.detail.exitCode !== undefined && item.detail.exitCode !== null && item.detail.exitCode !== 0) {
    return undefined;
  }

  const command = item.detail.command || "";
  if (/\bmcp-cli\b/i.test(command)) return undefined;

  const urlMatch = SHELL_UPLOAD_URL_RE.exec(command);
  if (!urlMatch || !urlMatch[1]) return undefined;

  // Exclude pure GET downloads.
  if (SHELL_GET_ONLY_RE.test(command) && !SHELL_UPLOAD_FLAG_RE.test(command)) {
    return undefined;
  }
  if (!SHELL_UPLOAD_METHOD_RE.test(command)) {
    return undefined;
  }

  return buildShellUploadCard({
    item,
    command,
    output: item.detail.output || "",
    taskId: urlMatch[1],
    exitCode: item.detail.exitCode,
  });
}

function buildErrorText(error: unknown): string {
  if (!error) return "";
  if (typeof error === "string") return clamp(redactSecrets(error), 1000);
  const rec = asRecord(error);
  if (rec && typeof rec.message === "string") return clamp(redactSecrets(rec.message), 1000);
  try {
    return clamp(redactSecrets(JSON.stringify(error)), 1000);
  } catch {
    return clamp(redactSecrets(String(error)), 1000);
  }
}

function buildActionCardResult(input: {
  item: ToolCallTimelineItem;
  action: McpFolioAction;
  toolName: string;
  rawInput: unknown;
  rawOutput: unknown;
  shellCommand?: string;
  shellExitCode?: number | null | undefined;
  envTaskId?: string;
  envStageRunId?: string;
}): PluginTimelineTransformResult {
  const { item, action, toolName, rawInput, rawOutput, shellCommand, shellExitCode, envTaskId, envStageRunId } = input;
  const isShellCall = shellCommand !== undefined;
  const normalizedExitCode = typeof shellExitCode === "number" ? shellExitCode : null;
  const hasNonZeroExit = normalizedExitCode !== null && normalizedExitCode !== 0;
  const effectiveStatus: FolioToolCardData["status"] =
    item.status === "failed" || hasNonZeroExit ? "failed" : item.status;
  const isFailed = effectiveStatus === "failed";

  const parsedInput = tryParseJson(rawInput);
  const parsedOutput = tryParseJson(rawOutput);
  const rawInputStr = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput ?? "");
  const rawOutputStr = typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput ?? "");
  const combinedRaw = `${rawInputStr}\n${rawOutputStr}`;

  const inp = parsedInput.record;
  const out = isFailed && isShellCall ? null : parsedOutput.record;
  const commentOut = asRecord(out?.comment);
  const briefOut = asRecord(out?.brief);
  const evidenceOut = asRecord(out?.evidence);
  const runOut = asRecord(out?.run);
  const taskOut = asRecord(out?.task);
  const inputBrief = asRecord(inp?.brief);

  const taskIdCandidate =
    asTrimmed(inp?.taskId) ||
    asTrimmed(out?.taskId) ||
    asTrimmed(taskOut?.id) ||
    asTrimmed(commentOut?.taskId) ||
    asTrimmed(briefOut?.taskId) ||
    asTrimmed(evidenceOut?.taskId) ||
    asTrimmed(runOut?.taskId) ||
    (envTaskId ?? "") ||
    regexExtractJsonString(isFailed && isShellCall ? rawInputStr : combinedRaw, "taskId");
  const taskId = SAFE_ENTITY_ID_RE.test(taskIdCandidate) ? taskIdCandidate : "";

  const stageRunId =
    asTrimmed(inp?.stageRunId) ||
    asTrimmed(out?.stageRunId) ||
    asTrimmed(runOut?.id) ||
    asTrimmed(commentOut?.stageRunId) ||
    (envStageRunId ?? "") ||
    regexExtractJsonString(isFailed && isShellCall ? rawInputStr : combinedRaw, "stageRunId");

  const entityRawOutput = isFailed && isShellCall ? "" : rawOutputStr;
  const entityId =
    (action === "add_comment"
      ? asTrimmed(commentOut?.id) || asTrimmed(out?.commentId) || (asTrimmed(out?.id).startsWith("cmt_") ? asTrimmed(out?.id) : "") || regexExtractPrefixedId(entityRawOutput, "cmt")
      : action === "submit_review_brief"
        ? asTrimmed(briefOut?.id) || asTrimmed(out?.briefId) || (asTrimmed(out?.id).startsWith("brf_") ? asTrimmed(out?.id) : "") || regexExtractPrefixedId(entityRawOutput, "brf")
        : action === "add_evidence"
          ? asTrimmed(evidenceOut?.id) || asTrimmed(out?.evidenceId) || (asTrimmed(out?.id).startsWith("evd_") ? asTrimmed(out?.id) : "") || regexExtractPrefixedId(entityRawOutput, "evd")
          : stageRunId || (asTrimmed(out?.id).startsWith("run_") ? asTrimmed(out?.id) : "") || regexExtractPrefixedId(entityRawOutput, "run")) || "";

  // Never extract att_* IDs from failed CLI output.
  const { ids: attachmentIds, meta: attachmentsMeta } = isFailed && isShellCall
    ? { ids: [], meta: [] }
    : extractAttachmentsFromSources(
        [inp, out, commentOut, briefOut, evidenceOut, inputBrief],
        combinedRaw,
      );

  const commentKind = asTrimmed(inp?.kind) || asTrimmed(commentOut?.kind);
  const commentStatus = asTrimmed(inp?.status) || asTrimmed(commentOut?.status);
  const scopeRaw = asTrimmed(inp?.scope) || asTrimmed(commentOut?.scope);
  const scopeLabel = scopeRaw === "stage" ? "本阶段" : scopeRaw === "task" ? "任务" : "";

  let title = "";
  let body = "";
  let summary = "";
  let nextAction = asTrimmed(inp?.nextAction) || asTrimmed(out?.nextAction) || asTrimmed(runOut?.nextAction);
  let fromStage = asTrimmed(out?.fromStageName) || asTrimmed(out?.stageName) || asTrimmed(runOut?.stageName);
  let toStage = asTrimmed(out?.toStageName) || asTrimmed(out?.targetStageName) || asTrimmed(inp?.targetStageId);
  let briefKind = "";
  let briefApprovalEffect = "";
  let briefBottomLine = "";
  let briefRev: number | null = null;
  let briefSections: FolioBriefSection[] = [];
  let briefDecisions: FolioBriefDecision[] = [];
  let evidenceKind = "";
  let evidenceStatus = "";
  let command = "";
  let commitSha = "";

  if (action === "add_comment") {
    body = clamp(
      asString(inp?.body) || asString(commentOut?.body) || regexExtractJsonString(rawInputStr, "body"),
      MAX_TIMELINE_BODY_CHARS,
    );
    summary = asTrimmed(inp?.summary) || asTrimmed(commentOut?.summary) || regexExtractJsonString(rawInputStr, "summary");
    if (!body && summary) body = summary;
  } else if (action === "deliver_stage") {
    summary = clamp(
      asString(inp?.summary) || asString(out?.summary) || asString(runOut?.deliverySummary) || regexExtractJsonString(rawInputStr, "summary"),
      MAX_TIMELINE_BODY_CHARS,
    );
    body = summary;
    const deliveryBrief = inputBrief ?? briefOut;
    if (deliveryBrief) {
      briefKind = asTrimmed(deliveryBrief.kind);
      briefBottomLine = asTrimmed(deliveryBrief.bottomLine);
      briefSections = parseBriefSections(deliveryBrief.sections);
      title = asTrimmed(deliveryBrief.title);
    }
  } else if (action === "submit_review_brief") {
    const src = inp ?? briefOut ?? {};
    title = asTrimmed(src.title) || asTrimmed(briefOut?.title);
    briefKind = asTrimmed(src.kind) || asTrimmed(briefOut?.kind);
    briefApprovalEffect = asTrimmed(src.approvalEffect) || asTrimmed(briefOut?.approvalEffect);
    briefBottomLine = clamp(
      asString(src.bottomLine) || asString(briefOut?.bottomLine) || regexExtractJsonString(rawInputStr, "bottomLine"),
      1000,
    );
    const revOutRecord = asRecord(briefOut?.revision);
    const revCandidates = [
      briefOut?.rev,
      briefOut?.latestRev,
      revOutRecord?.rev,
      out?.rev,
      out?.latestRev,
    ];
    for (const candidate of revCandidates) {
      if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 1) {
        briefRev = candidate;
        break;
      }
    }
    if (briefRev === null && entityRawOutput) {
      const revMatch = /"(?:rev|latestRev)"\s*:\s*([1-9]\d*)/.exec(entityRawOutput);
      if (revMatch?.[1]) {
        const parsedRev = Number(revMatch[1]);
        if (Number.isSafeInteger(parsedRev) && parsedRev >= 1) briefRev = parsedRev;
      }
    }
    briefSections = parseBriefSections(src.sections ?? briefOut?.sections);
    briefDecisions = parseBriefDecisions(src.decisions ?? src.decisionItems ?? briefOut?.decisions);
    body = briefBottomLine;
  } else if (action === "reject_stage") {
    body = clamp(
      asString(inp?.reason) || asString(out?.reason) || regexExtractJsonString(rawInputStr, "reason"),
      MAX_TIMELINE_BODY_CHARS,
    );
    summary = body;
  } else if (action === "add_evidence") {
    const src = inp ?? evidenceOut ?? {};
    title = asTrimmed(src.title) || asTrimmed(evidenceOut?.title) || regexExtractJsonString(rawInputStr, "title");
    evidenceKind = asTrimmed(src.kind) || asTrimmed(evidenceOut?.kind);
    evidenceStatus = asTrimmed(src.status) || asTrimmed(evidenceOut?.status);
    // Strictly isolate evidence.command to the verified command from JSON, never the outer folio CLI command.
    command = clamp(redactSecrets(asTrimmed(src.command) || asTrimmed(evidenceOut?.command)), 1000);
    commitSha = asTrimmed(src.commitSha) || asTrimmed(src.commit) || asTrimmed(evidenceOut?.commitSha);
    body = clamp(
      asString(src.body) ||
        asString(src.output) ||
        asString(src.notes) ||
        asString(evidenceOut?.body) ||
        regexExtractJsonString(rawInputStr, "body"),
      MAX_TIMELINE_BODY_CHARS,
    );
    summary = asTrimmed(src.summary) || asTrimmed(evidenceOut?.summary);
    if (!body && summary) body = summary;
  }

  const inputTruncated = hasTruncationSignal(rawInput, inp, parsedInput.truncatedJson);
  const outputTruncated = hasTruncationSignal(rawOutput, out, parsedOutput.truncatedJson);
  const missingCoreContent =
    effectiveStatus === "completed" &&
    ((action === "add_comment" && !body) ||
      (action === "submit_review_brief" && (!briefBottomLine || briefSections.length === 0)) ||
      (action === "reject_stage" && !body) ||
      (action === "deliver_stage" && !summary) ||
      (action === "add_evidence" && !body && !title));

  const truncated =
    effectiveStatus === "failed" || effectiveStatus === "canceled"
      ? false
      : inputTruncated || outputTruncated || missingCoreContent;

  const errorText = isFailed
    ? buildErrorText(item.error) || (isShellCall ? clamp(redactSecrets(rawOutputStr.trim()), 1000) : "")
    : buildErrorText(item.error);

  const rawPreview = isShellCall
    ? clamp(redactSecrets(`$ ${shellCommand}\n\n${rawOutputStr}`), MAX_TIMELINE_RAW_CHARS)
    : redactSecrets(formatRawPreview(rawInput, rawOutput, item.error));

  const exitCode = isShellCall
    ? normalizedExitCode ?? (effectiveStatus === "completed" ? 0 : null)
    : null;

  const data: FolioToolCardData = {
    action,
    status: effectiveStatus,
    toolName,
    callId: item.callId,
    taskId,
    entityId,
    stageRunId,
    commentKind,
    commentStatus,
    scopeLabel,
    title,
    body,
    summary,
    nextAction,
    fromStage,
    toStage,
    briefKind,
    briefApprovalEffect,
    briefBottomLine,
    ...(briefRev !== null ? { briefRev } : {}),
    briefSections,
    briefDecisions,
    evidenceKind,
    evidenceStatus,
    command,
    commitSha,
    exitCode,
    attachmentIds,
    attachmentsMeta,
    errorText,
    rawPreview,
    truncated,
    isShellUpload: false,
  };

  return {
    items: [
      {
        type: "plugin",
        id: `folio-tool-${item.callId}`,
        kind: FOLIO_TOOL_CARD_KIND,
        version: FOLIO_TOOL_CARD_VERSION,
        data,
      },
    ],
  };
}

/**
 * Pure Layer 1 timeline transformer.
 * Transforms Folio's 5 write/delivery actions (MCP or `folio tool call`) and successful
 * attachment uploads (`folio attachment upload` or direct HTTP POST upload).
 * Read-only Folio tools, help/ops subcommands, downloads, mcp-cli, compound commands,
 * and unrelated tools strictly return `undefined`.
 */
export function transformFolioToolCall(input: {
  item: ToolCallTimelineItem;
  phase: "streaming" | "complete";
}): PluginTimelineTransformResult | undefined {
  const { item } = input;
  if (item.detail.type === "shell") {
    const command = item.detail.command || "";
    const cli = parseFolioCliCommand(command);
    if (cli) {
      if (cli.kind === "passthrough") return undefined;
      if (cli.kind === "attachment_upload") {
        return buildShellUploadCard({
          item,
          command,
          output: item.detail.output || "",
          taskId: cli.taskId || cli.envTaskId,
          exitCode: item.detail.exitCode,
        });
      }
      return buildActionCardResult({
        item,
        action: cli.action,
        toolName: cli.action,
        rawInput: cli.rawInput,
        rawOutput: item.detail.output || "",
        shellCommand: command,
        shellExitCode: item.detail.exitCode,
        envTaskId: cli.envTaskId,
        envStageRunId: cli.envStageRunId,
      });
    }
    return transformShellUpload(item);
  }
  if (item.detail.type !== "unknown" && item.detail.type !== "plain_text") {
    return undefined;
  }

  const rawInput = item.detail.type === "unknown" ? item.detail.input : item.detail.text;
  const rawOutput = item.detail.type === "unknown" ? unwrapMcpOutput(item.detail.output) : undefined;
  const parsedInput = tryParseJson(rawInput);
  const parsedOutput = tryParseJson(rawOutput);
  const rawInputStr = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput ?? "");
  const rawOutputStr = typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput ?? "");
  const combinedRaw = `${rawInputStr}\n${rawOutputStr}`;

  const action = matchMcpFolioAction(item, parsedInput.record, parsedOutput.record, combinedRaw);
  if (!action) return undefined;

  return buildActionCardResult({
    item,
    action,
    toolName: item.mcp?.tool || item.name || action,
    rawInput,
    rawOutput,
  });
}
