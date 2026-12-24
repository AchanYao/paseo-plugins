import { SAFE_ENTITY_ID_RE } from "../shared/timeline-cards.js";

export const FOLIO_CLI_WRITE_ACTIONS = [
  "add_comment",
  "deliver_stage",
  "submit_review_brief",
  "reject_stage",
  "add_evidence",
] as const;

export type FolioCliWriteAction = (typeof FOLIO_CLI_WRITE_ACTIONS)[number];

const WRITE_ACTION_SET = new Set<string>(FOLIO_CLI_WRITE_ACTIONS);
const FOLIO_BIN_RE = /^folio(?:\.(?:cmd|exe|bat|ps1))?$/i;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const BEARER_TOKEN_RE = /(Authorization\s*:\s*Bearer\s+)[^\s"'`]+/gi;
const SECRET_ENV_ASSIGN_RE =
  /\b(FOLIO_TOKEN|FOLIO_PLUGIN_TOKEN|FOLIO_STAGE_TOKEN|DESK_TOKEN)\s*=\s*(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s;|&)"'`]+)/gi;
const BARE_TOKEN_RE = /\b(?:desk|folio_run)_[A-Za-z0-9_-]{8,}\b/g;
const REDIRECT_FD_ONLY_RE = /^\d*>&\d+$/;
const REDIRECT_OP_RE = /^\d*(?:>>?|<<?-?|<)$/;

export function redactSecrets(text: string): string {
  return text
    .replace(BEARER_TOKEN_RE, "$1[已脱敏]")
    .replace(SECRET_ENV_ASSIGN_RE, "$1=[已脱敏]")
    .replace(BARE_TOKEN_RE, "[已脱敏]");
}

interface ShellToken {
  value: string;
  quoted: boolean;
  /** True if the token opened with a quote (or quoted before an unquoted `=`). */
  keyQuoted?: boolean;
  /** Redirection operator token (e.g. `>`, `2>`, `2>&1`, `<<`). */
  isRedirect?: boolean;
  /** Heredoc body captured for this redirection, if any. */
  heredocBody?: string;
}

interface HeredocSpec {
  delimiter: string;
  stripTabs: boolean;
  token: ShellToken;
}

interface ShellPipelineStage {
  tokens: ShellToken[];
  heredocs: string[];
}

interface ShellSegment {
  separatorAfter: "&&" | "||" | ";" | "\n" | null;
  stages: ShellPipelineStage[];
}

function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\r";
}

function isRedirectTargetToken(token: ShellToken): boolean {
  return Boolean(token.isRedirect) && !REDIRECT_FD_ONLY_RE.test(token.value);
}

/**
 * Quote- and heredoc-aware lightweight shell lexer.
 * Splits top-level segments (`&&`, `||`, `;`, newline) and pipeline stages (`|`),
 * capturing heredoc bodies strictly out-of-band so delimiters/operators inside JSON
 * payloads never break segmentation.
 */
function parseShellSegments(command: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let stages: ShellPipelineStage[] = [];
  let tokens: ShellToken[] = [];
  let heredocs: string[] = [];
  let pendingHeredocs: HeredocSpec[] = [];

  let currentValue = "";
  let currentQuoted = false;
  let currentKeyQuoted = false;
  let hasToken = false;

  const flushToken = (isRedirect = false): ShellToken | null => {
    if (!hasToken) return null;
    const tok: ShellToken = {
      value: currentValue,
      quoted: currentQuoted,
      ...(currentKeyQuoted ? { keyQuoted: true } : {}),
      ...(isRedirect ? { isRedirect: true } : {}),
    };
    tokens.push(tok);
    currentValue = "";
    currentQuoted = false;
    currentKeyQuoted = false;
    hasToken = false;
    return tok;
  };

  const flushStage = () => {
    flushToken();
    stages.push({ tokens, heredocs });
    tokens = [];
    heredocs = [];
  };

  const flushSegment = (separatorAfter: ShellSegment["separatorAfter"]) => {
    flushStage();
    const hasContent = stages.some((st) => st.tokens.length > 0);
    if (hasContent) {
      segments.push({ separatorAfter, stages });
    }
    stages = [];
  };

  const len = command.length;
  let i = 0;

  const readHeredocDelimiter = (): { delimiter: string; stripTabs: boolean } | null => {
    let stripTabs = false;
    if (command[i] === "-") {
      stripTabs = true;
      i += 1;
    }
    while (i < len && isWhitespace(command[i]!)) i += 1;
    let delimiter = "";
    while (i < len) {
      const c = command[i]!;
      if (isWhitespace(c) || c === "\n" || c === "|" || c === "&" || c === ";" || c === "<" || c === ">") {
        break;
      }
      if (c === "'" || c === '"') {
        const quote = c;
        i += 1;
        while (i < len && command[i] !== quote && command[i] !== "\n") {
          delimiter += command[i]!;
          i += 1;
        }
        if (i < len && command[i] === quote) i += 1;
      } else if (c === "\\" && i + 1 < len && command[i + 1] !== "\n") {
        delimiter += command[i + 1]!;
        i += 2;
      } else {
        delimiter += c;
        i += 1;
      }
    }
    return delimiter ? { delimiter, stripTabs } : null;
  };

  const consumePendingHeredocs = () => {
    while (pendingHeredocs.length > 0 && i < len) {
      const spec = pendingHeredocs.shift()!;
      const bodyLines: string[] = [];
      while (i < len) {
        const nl = command.indexOf("\n", i);
        const rawLine = nl === -1 ? command.slice(i) : command.slice(i, nl);
        i = nl === -1 ? len : nl + 1;
        const withoutCr = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        const compare = spec.stripTabs ? withoutCr.replace(/^\t+/, "") : withoutCr;
        if (compare === spec.delimiter) {
          break;
        }
        bodyLines.push(spec.stripTabs ? withoutCr.replace(/^\t+/, "") : withoutCr);
      }
      const body = bodyLines.join("\n");
      spec.token.heredocBody = body;
      heredocs.push(body);
    }
  };

  while (i < len) {
    const ch = command[i]!;

    // Whitespace (space/tab/CR)
    if (isWhitespace(ch)) {
      flushToken();
      i += 1;
      continue;
    }

    // Line continuation outside quotes
    if (ch === "\\" && i + 1 < len) {
      const next = command[i + 1]!;
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next === "\r" && i + 2 < len && command[i + 2] === "\n") {
        i += 3;
        continue;
      }
      // Preserve backslashes in Windows paths (e.g. C:\Users\me\folio.cmd).
      const isShellMeta =
        isWhitespace(next) ||
        next === "'" ||
        next === '"' ||
        next === "\\" ||
        next === "|" ||
        next === "&" ||
        next === ";" ||
        next === "<" ||
        next === ">" ||
        next === "(" ||
        next === ")" ||
        next === "`" ||
        next === "$";
      hasToken = true;
      if (isShellMeta) {
        currentValue += next;
      } else {
        currentValue += `\\${next}`;
      }
      i += 2;
      continue;
    }

    // Newline terminates segment (and consumes any pending heredoc bodies first).
    if (ch === "\n") {
      flushToken();
      i += 1;
      if (pendingHeredocs.length > 0) {
        consumePendingHeredocs();
      }
      flushSegment("\n");
      continue;
    }

    // Single-quoted literal
    if (ch === "'") {
      if (!currentValue.includes("=")) currentKeyQuoted = true;
      hasToken = true;
      currentQuoted = true;
      i += 1;
      while (i < len && command[i] !== "'") {
        currentValue += command[i]!;
        i += 1;
      }
      if (i < len && command[i] === "'") i += 1;
      continue;
    }

    // Double-quoted string (POSIX escapes + preserve Windows backslashes before ordinary chars)
    if (ch === '"') {
      if (!currentValue.includes("=")) currentKeyQuoted = true;
      hasToken = true;
      currentQuoted = true;
      i += 1;
      while (i < len && command[i] !== '"') {
        const c = command[i]!;
        if (c === "\\" && i + 1 < len) {
          const next = command[i + 1]!;
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            currentValue += next;
            i += 2;
            continue;
          }
          if (next === "\n") {
            i += 2;
            continue;
          }
          if (next === "\r" && i + 2 < len && command[i + 2] === "\n") {
            i += 3;
            continue;
          }
        }
        currentValue += c;
        i += 1;
      }
      if (i < len && command[i] === '"') i += 1;
      continue;
    }

    // Comments (only at token start)
    if (ch === "#" && !hasToken) {
      while (i < len && command[i] !== "\n") i += 1;
      continue;
    }

    // Operators: &&, ||, |, ;, &
    if (ch === "&" && command[i + 1] === "&") {
      i += 2;
      flushSegment("&&");
      continue;
    }
    if (ch === "|" && command[i + 1] === "|") {
      i += 2;
      flushSegment("||");
      continue;
    }
    if (ch === "|") {
      i += 1;
      flushStage();
      continue;
    }
    if (ch === ";") {
      i += 1;
      flushSegment(";");
      continue;
    }
    if (ch === "&") {
      // Treat standalone `&` (e.g. PowerShell call operator `& "C:\...\folio.ps1"`) as its own token.
      flushToken();
      tokens.push({ value: "&", quoted: false });
      i += 1;
      continue;
    }

    // Redirections & heredocs
    if (ch === "<" || ch === ">") {
      // Numeric fd prefix glued directly before `<` or `>` (e.g. `2>&1`, `2>/dev/null`).
      let fdPrefix = "";
      if (hasToken && !currentQuoted && /^\d+$/.test(currentValue)) {
        fdPrefix = currentValue;
        currentValue = "";
        hasToken = false;
      } else {
        flushToken();
      }

      if (ch === "<" && command[i + 1] === "<") {
        // Heredoc `<<` / `<<-` (not herestring `<<<`).
        if (command[i + 2] === "<") {
          tokens.push({ value: `${fdPrefix}<<<`, quoted: false, isRedirect: true });
          i += 3;
          continue;
        }
        i += 2;
        const spec = readHeredocDelimiter();
        const tok: ShellToken = { value: `${fdPrefix}<<`, quoted: false, isRedirect: true };
        tokens.push(tok);
        if (spec) {
          pendingHeredocs.push({ ...spec, token: tok });
        }
        continue;
      }

      if (ch === ">" && command[i + 1] === "&" && i + 2 < len && /\d/.test(command[i + 2]!)) {
        let targetFd = "";
        i += 2;
        while (i < len && /\d/.test(command[i]!)) {
          targetFd += command[i]!;
          i += 1;
        }
        tokens.push({ value: `${fdPrefix}>&${targetFd}`, quoted: false, isRedirect: true });
        continue;
      }

      if (ch === ">" && command[i + 1] === ">") {
        tokens.push({ value: `${fdPrefix}>>`, quoted: false, isRedirect: true });
        i += 2;
        continue;
      }

      tokens.push({ value: `${fdPrefix}${ch}`, quoted: false, isRedirect: true });
      i += 1;
      continue;
    }

    hasToken = true;
    currentValue += ch;
    i += 1;
  }

  flushToken();
  if (stages.length > 0 || tokens.length > 0) {
    flushSegment(null);
  }
  return segments;
}

function stripRedirections(tokens: ShellToken[]): { args: ShellToken[]; heredocBodies: string[] } {
  const args: ShellToken[] = [];
  const heredocBodies: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.isRedirect) {
      if (tok.heredocBody !== undefined) {
        heredocBodies.push(tok.heredocBody);
      } else if (isRedirectTargetToken(tok) && REDIRECT_OP_RE.test(tok.value) && i + 1 < tokens.length) {
        // Skip redirection target operand (e.g. `/dev/null` in `2>/dev/null`).
        i += 1;
      }
      continue;
    }
    args.push(tok);
  }
  return { args, heredocBodies };
}

function isPureCdSegment(seg: ShellSegment): boolean {
  if (seg.separatorAfter !== "&&") return false;
  if (seg.stages.length !== 1) return false;
  const stage = seg.stages[0]!;
  if (stage.heredocs.length > 0) return false;
  const { args } = stripRedirections(stage.tokens);
  if (args.length === 0) return false;
  const cmd = args[0]!.value.toLowerCase();
  if (cmd !== "cd") return false;
  if (args.length === 1 || args.length === 2) return true;
  if (args.length === 3 && args[1]!.value.toLowerCase() === "/d") return true;
  return false;
}

function commandBasename(exe: string): string {
  const parts = exe.split(/[\\/]/);
  return parts[parts.length - 1] ?? exe;
}

function safeEnvId(value: string | undefined): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed || trimmed.includes("$") || trimmed.includes("%")) return "";
  return SAFE_ENTITY_ID_RE.test(trimmed) ? trimmed : "";
}

function parseLeadingEnvAndExe(rawTokens: ShellToken[]): {
  envVars: Record<string, string>;
  exe: string;
  rest: string[];
} | null {
  const envVars: Record<string, string> = {};
  let idx = 0;

  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!;
    if (!tok.quoted && tok.value === "&") {
      idx += 1;
      continue;
    }
    const assign = ENV_ASSIGN_RE.exec(tok.value);
    if (assign && assign[1] && ENV_NAME_RE.test(assign[1]) && !tok.keyQuoted) {
      envVars[assign[1]] = assign[2] ?? "";
      idx += 1;
      continue;
    }
    if (!tok.quoted && tok.value === "env") {
      idx += 1;
      while (idx < rawTokens.length) {
        const next = rawTokens[idx]!;
        const innerAssign = ENV_ASSIGN_RE.exec(next.value);
        if (innerAssign && innerAssign[1] && ENV_NAME_RE.test(innerAssign[1]) && !next.keyQuoted) {
          envVars[innerAssign[1]] = innerAssign[2] ?? "";
          idx += 1;
          continue;
        }
        break;
      }
      continue;
    }
    break;
  }

  if (idx >= rawTokens.length) return null;
  const exe = rawTokens[idx]!.value;
  return {
    envVars,
    exe,
    rest: rawTokens.slice(idx + 1).map((t) => t.value),
  };
}

function parseToolCallArgs(argv: string[]): { toolName: string; inlineArgs?: string } | null {
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const part = argv[i] ?? "";
    if (part === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (part === "--help" || part === "-h" || part === "--json") {
      return null;
    }
    if (part.startsWith("-")) {
      return null;
    }
    positionals.push(part);
  }
  const toolName = positionals[0]?.trim() ?? "";
  if (!toolName || positionals.length > 2) return null;
  if (!WRITE_ACTION_SET.has(toolName)) return null;
  return {
    toolName,
    ...(positionals[1] !== undefined ? { inlineArgs: positionals[1] } : {}),
  };
}

function parseAttachmentUploadArgs(argv: string[]): { taskId: string; filePath: string } | null {
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const part = argv[i] ?? "";
    if (part === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (part === "--help" || part === "-h") {
      return null;
    }
    if (part === "--filename" || part === "--mime") {
      if (i + 1 >= argv.length) return null;
      i += 1;
      continue;
    }
    if (part.startsWith("-")) {
      return null;
    }
    positionals.push(part);
  }
  if (positionals.length !== 2) return null;
  const taskId = positionals[0]?.trim() ?? "";
  const filePath = positionals[1]?.trim() ?? "";
  if (!taskId || !filePath) return null;
  return { taskId, filePath };
}

export type ParsedFolioCliCommand =
  | {
      kind: "tool_call";
      action: FolioCliWriteAction;
      /** Inline JSON arg string (priority 1), else heredoc body (priority 2), else undefined (piped stdin). */
      rawInput: string | undefined;
      envTaskId: string;
      envStageRunId: string;
    }
  | {
      kind: "attachment_upload";
      /** Safe literal taskId from positional arg, or "" if shell variable/unsafe. */
      taskId: string;
      envTaskId: string;
    }
  | {
      /** Command is a recognized folio CLI call that must pass through untouched (never fall through to curl upload regex). */
      kind: "passthrough";
    };

/**
 * Inspects a shell command string and identifies `folio tool call <writeAction>`
 * and `folio attachment upload <taskId> <filePath>` invocations.
 *
 * Returns `null` when the command is not a standalone/piped-stdin `folio` invocation
 * (e.g. compound commands, unrelated tools, `mcp-cli`, or `folio` piped into another command).
 */
export function parseFolioCliCommand(command: string): ParsedFolioCliCommand | null {
  if (!command || !/folio/i.test(command)) return null;

  const segments = parseShellSegments(command);
  while (segments.length > 1 && isPureCdSegment(segments[0]!)) {
    segments.shift();
  }
  // Conservative boundary: compound commands (anything beyond leading `cd <dir> &&`) stay raw.
  if (segments.length !== 1) return null;

  const seg = segments[0]!;
  if (seg.stages.length === 0) return null;

  // Match only when `folio` is the final stage of the pipeline so exitCode and stdout belong to `folio`.
  const targetStage = seg.stages[seg.stages.length - 1]!;
  const { args, heredocBodies } = stripRedirections(targetStage.tokens);
  const parsed = parseLeadingEnvAndExe(args);
  if (!parsed) return null;

  const base = commandBasename(parsed.exe);
  if (!FOLIO_BIN_RE.test(base)) return null;

  const envTaskId = safeEnvId(parsed.envVars.FOLIO_TASK_ID);
  const envStageRunId = safeEnvId(parsed.envVars.FOLIO_STAGE_RUN_ID);
  const [group, sub, ...tail] = parsed.rest;

  if (group === "tool" && sub === "call") {
    const toolCall = parseToolCallArgs(tail);
    if (!toolCall) return { kind: "passthrough" };
    // Priority: inline <jsonArgs> -> heredoc on folio stage -> upstream `cat <<EOF` heredoc -> undefined.
    let rawInput = toolCall.inlineArgs;
    if (rawInput === undefined && heredocBodies.length > 0) {
      rawInput = heredocBodies[0];
    } else if (rawInput === undefined && seg.stages.length === 2) {
      const upstream = seg.stages[0]!;
      const upstreamStripped = stripRedirections(upstream.tokens);
      const upCmd = upstreamStripped.args[0]?.value.toLowerCase();
      if (upCmd === "cat" && upstreamStripped.args.length === 1 && upstreamStripped.heredocBodies.length > 0) {
        rawInput = upstreamStripped.heredocBodies[0];
      }
    }
    return {
      kind: "tool_call",
      action: toolCall.toolName as FolioCliWriteAction,
      rawInput,
      envTaskId,
      envStageRunId,
    };
  }

  if (group === "attachment" && sub === "upload") {
    const upload = parseAttachmentUploadArgs(tail);
    if (!upload) return { kind: "passthrough" };
    return {
      kind: "attachment_upload",
      taskId: safeEnvId(upload.taskId),
      envTaskId,
    };
  }

  return { kind: "passthrough" };
}
