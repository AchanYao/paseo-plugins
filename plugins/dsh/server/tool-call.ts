import type { AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import type { ProviderToolCallDetail } from "@getpaseo/plugin/server/provider";

type ToolInput = Record<string, unknown>;

/**
 * DSH reports every built-in call as ACP `kind: "other"` with the tool name as
 * the title and its snake_case arguments as the raw input, so Paseo's standard
 * card would show raw JSON. These builders turn the arguments into the row
 * Paseo draws for each tool. A call that does not parse keeps the standard card.
 */
const DSH_TOOL_DETAILS: Readonly<
  Record<string, (input: ToolInput, call: AcpToolCallSnapshot) => ProviderToolCallDetail | null>
> = {
  read: (input, call) => {
    const filePath = text(input.file_path);
    if (!filePath) return null;
    return {
      type: "read",
      filePath,
      ...optionalNumber("offset", input.offset),
      ...optionalNumber("limit", input.limit),
      ...optionalText("content", callOutput(call)),
    };
  },
  read_image: (input) => {
    const filePath = text(input.file_path);
    return filePath ? { type: "read", filePath } : null;
  },
  write: (input) => {
    const filePath = text(input.file_path);
    if (!filePath) return null;
    return { type: "write", filePath, ...optionalString("content", input.content) };
  },
  edit: (input) => {
    const filePath = text(input.file_path);
    if (!filePath) return null;
    return {
      type: "edit",
      filePath,
      ...optionalString("oldString", input.old_string),
      ...optionalString("newString", input.new_string),
    };
  },
  bash: (input, call) => shellDetail(input, call),
  pwsh: (input, call) => shellDetail(input, call),
  glob: (input) => searchDetail(input, "glob"),
  grep: (input) => searchDetail(input, "grep"),
  web_search: (input) => {
    const queries = Array.isArray(input.queries) ? input.queries.filter((query) => typeof query === "string") : [];
    if (queries.length === 0) return null;
    return { type: "search", query: queries.join(", "), toolName: "web_search" };
  },
  web_fetch: (input) => {
    const url = text(input.url);
    return url ? { type: "fetch", url } : null;
  },
};

export function dshToolCall(call: AcpToolCallSnapshot): AcpToolCallSnapshot {
  if (call.kind !== undefined && call.kind !== "other") return call;
  const build = DSH_TOOL_DETAILS[call.name ?? call.title];
  const input = record(call.input);
  if (!build || !input) return call;
  const detail = build(input, call);
  return detail ? { ...call, detail } : call;
}

function shellDetail(input: ToolInput, call: AcpToolCallSnapshot): ProviderToolCallDetail | null {
  const command = text(input.command);
  if (!command) return null;
  return {
    type: "shell",
    command,
    ...optionalText("cwd", input.workdir),
    ...optionalText("output", callOutput(call)),
  };
}

/**
 * DSH finishes a call with ACP `content` blocks holding the model-facing
 * result. It is the only place the result appears, since DSH sends no
 * `rawOutput`, so join the text blocks for completed and failed calls.
 */
function callOutput(call: AcpToolCallSnapshot): string | undefined {
  if (call.status !== "completed" && call.status !== "failed") return undefined;
  if (typeof call.output === "string" && call.output.length > 0) return call.output;
  if (!Array.isArray(call.content)) return undefined;
  const parts: string[] = [];
  for (const block of call.content) {
    if (typeof block !== "object" || block === null || Array.isArray(block)) continue;
    if ((block as { type?: unknown }).type !== "content") continue;
    const reply = (block as { content?: unknown }).content;
    if (typeof reply !== "object" || reply === null) continue;
    if ((reply as { type?: unknown }).type !== "text") continue;
    const text = (reply as { text?: unknown }).text;
    if (typeof text === "string") parts.push(text);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function searchDetail(input: ToolInput, toolName: "glob" | "grep"): ProviderToolCallDetail | null {
  const query = text(input.pattern);
  if (!query) return null;
  const path = text(input.path);
  return { type: "search", query, toolName, ...(path ? { filePaths: [path] } : {}) };
}

function record(value: unknown): ToolInput | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as ToolInput) : null;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalText(key: string, value: unknown): Record<string, string> {
  const parsed = text(value);
  return parsed === undefined ? {} : { [key]: parsed };
}

/** Same as `optionalText`, but an empty string is a real value for tool content. */
function optionalString(key: string, value: unknown): Record<string, string> {
  return typeof value === "string" ? { [key]: value } : {};
}

function optionalNumber(key: string, value: unknown): Record<string, number> {
  return typeof value === "number" && Number.isFinite(value) ? { [key]: value } : {};
}