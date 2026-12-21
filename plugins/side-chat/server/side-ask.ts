import { spawn } from "node:child_process";
import {
  MAX_MESSAGE_TEXT_CHARS,
  type SideChatAnchor,
  type SideChatExecutionMeta,
  type SideChatMessage,
  type SideChatMessageRole,
  type SideChatSettingsValues,
} from "../shared/contract.js";
import { sideAskModeLabel, validateEndpointUrl } from "../shared/format.js";

export const SIDE_CHAT_SYSTEM_PROMPT = [
  "This is a context-isolated side conversation anchored to an active Paseo coding session.",
  "Messages here do not enter the main conversation unless the human explicitly marks a takeaway as a conclusion.",
  "Answer the user's side question concisely and directly using read-only reasoning; end with a brief actionable takeaway.",
].join("\n");

const MAX_COMMAND_OUTPUT_BYTES = 512 * 1024;

export interface SideAskResult {
  replyRole: Extract<SideChatMessageRole, "assistant" | "draft">;
  replyText: string;
  executionMeta: SideChatExecutionMeta;
}

export type CommandRunner = (input: {
  executable: string;
  args: string[];
  stdinText: string;
  timeoutMs: number;
}) => Promise<string>;

export function tokenizeCommandArgv(commandLine: string): string[] {
  const trimmed = commandLine.trim();
  if (!trimmed) return [];
  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }

  if (escaping) {
    current += "\\";
  }
  if (quote) {
    throw new Error("本地命令行配置存在未闭合的引号。");
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function formatAnchorContextBlock(anchor?: SideChatAnchor): string {
  if (!anchor || anchor.kind === "session") return "";
  const lines: string[] = ["Anchored context from the main session:"];
  if (anchor.filePath?.trim()) lines.push(`- File: ${anchor.filePath.trim()}`);
  if (anchor.turnId?.trim()) lines.push(`- Turn: ${anchor.turnId.trim()}`);
  if (anchor.excerpt?.trim()) {
    lines.push("- Quoted excerpt:");
    for (const line of anchor.excerpt.trim().split("\n")) {
      lines.push(`  > ${line}`);
    }
  }
  return lines.join("\n");
}

export function buildScratchpadDraft(input: {
  question: string;
  anchor?: SideChatAnchor;
  fallbackReason?: string;
}): string {
  const lines: string[] = [
    "【草稿推演 · 未消耗主会话上下文】",
    `待厘清问题：${input.question.trim()}`,
  ];

  if (input.anchor && input.anchor.kind !== "session") {
    const refs: string[] = [];
    if (input.anchor.filePath?.trim()) refs.push(`文件 ${input.anchor.filePath.trim()}`);
    if (input.anchor.turnId?.trim()) refs.push(`回合 ${input.anchor.turnId.trim()}`);
    if (refs.length > 0) {
      lines.push(`关联定位：${refs.join(" · ")}`);
    }
    if (input.anchor.excerpt?.trim()) {
      const compactExcerpt = input.anchor.excerpt.trim().replace(/\s+/g, " ").slice(0, 180);
      lines.push(`引用摘录：「${compactExcerpt}${input.anchor.excerpt.trim().length > 180 ? "…" : ""}」`);
    }
  }

  lines.push("");
  lines.push("结论草稿（可直接编辑本条或补充下方笔记，并点击「标为结论」一键回注主输入框）：");
  lines.push(`- 针对「${input.question.trim().slice(0, 80)}」的决策/要点：`);

  if (input.fallbackReason?.trim()) {
    lines.push("");
    lines.push(`（已自动降级为本地草稿模式：${input.fallbackReason.trim()}）`);
  }

  return lines.join("\n").slice(0, MAX_MESSAGE_TEXT_CHARS);
}

function buildPlainTextPrompt(input: {
  question: string;
  priorMessages: readonly SideChatMessage[];
  anchor?: SideChatAnchor;
}): string {
  const sections: string[] = [SIDE_CHAT_SYSTEM_PROMPT];
  const anchorBlock = formatAnchorContextBlock(input.anchor);
  if (anchorBlock) sections.push(anchorBlock);

  if (input.priorMessages.length > 0) {
    const historyLines = ["Prior side-thread messages:"];
    for (const msg of input.priorMessages.slice(-8)) {
      const speaker =
        msg.role === "assistant"
          ? "Assistant"
          : msg.role === "question"
            ? "User"
            : "Note";
      historyLines.push(`[${speaker}] ${msg.text.trim()}`);
    }
    sections.push(historyLines.join("\n"));
  }

  sections.push(`Question:\n${input.question.trim()}`);
  return sections.join("\n\n");
}

function extractReplyFromCompletionJson(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;

  if (Array.isArray(record.choices) && record.choices.length > 0) {
    const first = record.choices[0];
    if (first && typeof first === "object") {
      const choice = first as Record<string, unknown>;
      const message = choice.message;
      if (message && typeof message === "object") {
        const content = (message as Record<string, unknown>).content;
        if (typeof content === "string" && content.trim()) {
          return content.trim();
        }
        if (Array.isArray(content)) {
          const joined = content
            .map((part) => {
              if (typeof part === "string") return part;
              if (part && typeof part === "object" && typeof (part as Record<string, unknown>).text === "string") {
                return (part as Record<string, unknown>).text as string;
              }
              return "";
            })
            .join("")
            .trim();
          if (joined) return joined;
        }
      }
      if (typeof choice.text === "string" && choice.text.trim()) {
        return choice.text.trim();
      }
    }
  }

  if (record.message && typeof record.message === "object") {
    const content = (record.message as Record<string, unknown>).content;
    if (typeof content === "string" && content.trim()) {
      return content.trim();
    }
  }

  if (typeof record.response === "string" && record.response.trim()) {
    return record.response.trim();
  }

  return null;
}

export const defaultCommandRunner: CommandRunner = async ({
  executable,
  args,
  stdinText,
  timeoutMs,
}) => {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(executable, args, {
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

    const clearTimers = () => {
      clearTimeout(timer);
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
    };

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(err);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore kill error if process already exited.
      }
      const escalate = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore if already terminated.
        }
      }, 250);
      escalate.unref?.();
      killEscalationTimer = escalate;
      finishError(new Error(`本地副聊命令执行超时（>${timeoutMs}ms）。`));
    }, timeoutMs);

    child.on("error", (err) => {
      finishError(new Error(`无法启动本地副聊命令 "${executable}"：${err.message}`));
    });

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes < MAX_COMMAND_OUTPUT_BYTES) {
        const remaining = MAX_COMMAND_OUTPUT_BYTES - stdoutBytes;
        stdoutChunks.push(chunk.subarray(0, remaining));
      }
      stdoutBytes += chunk.length;
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes < 8192) {
        stderrChunks.push(chunk.subarray(0, 8192 - stderrBytes));
      }
      stderrBytes += chunk.length;
    });

    child.on("close", (code) => {
      if (killEscalationTimer) {
        clearTimeout(killEscalationTimer);
        killEscalationTimer = null;
      }
      if (settled) return;
      settled = true;
      clearTimers();
      if (code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
        reject(
          new Error(
            stderrText
              ? `本地副聊命令退出码 ${code}：${stderrText.slice(0, 240)}`
              : `本地副聊命令退出码 ${code}。`,
          ),
        );
        return;
      }
      const out = Buffer.concat(stdoutChunks).toString("utf8").trim();
      if (!out) {
        reject(new Error("本地副聊命令未返回任何输出。"));
        return;
      }
      resolve(out);
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE when command exits before reading stdin.
    });
    child.stdin.end(stdinText, "utf8");
  });
};

export function summarizeSideAskSettings(
  settings: SideChatSettingsValues,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (settings.sideAskMode === "scratchpad") {
    return sideAskModeLabel("scratchpad");
  }
  if (settings.sideAskMode === "endpoint") {
    const check = validateEndpointUrl(settings.endpointUrl);
    if (!check.ok || !check.normalized) {
      return "轻量 HTTP 接口（未配置有效 URL，自动回退草稿模式）";
    }
    const model = settings.endpointModel.trim() || "gpt-4o-mini";
    const keySource = env.SIDE_CHAT_API_KEY?.trim()
      ? "环境变量密钥"
      : settings.endpointApiKey.trim()
        ? "已配置密钥"
        : "免密钥";
    return `轻量 HTTP 接口 · ${model}（${keySource}）`;
  }
  const cmd = settings.localCommand.trim();
  if (!cmd) {
    return "本地命令行助手（未配置命令，自动回退草稿模式）";
  }
  const firstToken = cmd.split(/\s+/u)[0] ?? cmd;
  return `本地命令行助手 · ${firstToken}`;
}

export async function executeSideAsk(input: {
  question: string;
  priorMessages: readonly SideChatMessage[];
  anchor?: SideChatAnchor;
  settings: SideChatSettingsValues;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  commandRunner?: CommandRunner;
}): Promise<SideAskResult> {
  const { question, priorMessages, anchor, settings } = input;
  const env = input.env ?? process.env;
  const timeoutMs = Math.min(60000, Math.max(1000, settings.sideAskTimeoutMs || 20000));

  if (settings.sideAskMode === "scratchpad") {
    return {
      replyRole: "draft",
      replyText: buildScratchpadDraft({ question, anchor }),
      executionMeta: {
        mode: "scratchpad-fallback",
        targetLabel: "草稿笔记模式",
      },
    };
  }

  const fallbackOrThrow = (reason: string, targetLabel?: string, latencyMs?: number): SideAskResult => {
    if (!settings.fallbackToScratchpad) {
      throw new Error(reason);
    }
    return {
      replyRole: "draft",
      replyText: buildScratchpadDraft({ question, anchor, fallbackReason: reason }),
      executionMeta: {
        mode: "scratchpad-fallback",
        ...(targetLabel ? { targetLabel } : {}),
        fallbackReason: reason,
        ...(latencyMs !== undefined ? { latencyMs } : {}),
      },
    };
  };

  if (settings.sideAskMode === "endpoint") {
    const urlCheck = validateEndpointUrl(settings.endpointUrl);
    const model = settings.endpointModel.trim() || "gpt-4o-mini";
    if (!urlCheck.ok) {
      return fallbackOrThrow(urlCheck.message, model);
    }
    if (!urlCheck.normalized) {
      // Zero network calls when endpointUrl is empty!
      return fallbackOrThrow("尚未填写副聊 HTTP 接口地址，未发起任何网络请求。", model);
    }

    const fetchFn = input.fetchImpl ?? globalThis.fetch;
    if (typeof fetchFn !== "function") {
      return fallbackOrThrow("当前运行时不支持 fetch。", model);
    }

    const apiKey = env.SIDE_CHAT_API_KEY?.trim() || settings.endpointApiKey.trim();
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (apiKey) {
      headers.authorization = `Bearer ${apiKey}`;
    }

    const anchorBlock = formatAnchorContextBlock(anchor);
    const systemContent = anchorBlock
      ? `${SIDE_CHAT_SYSTEM_PROMPT}\n\n${anchorBlock}`
      : SIDE_CHAT_SYSTEM_PROMPT;

    const chatMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
      { role: "system", content: systemContent },
    ];
    for (const msg of priorMessages.slice(-10)) {
      if (msg.role === "assistant") {
        chatMessages.push({ role: "assistant", content: msg.text });
      } else {
        chatMessages.push({ role: "user", content: msg.text });
      }
    }
    chatMessages.push({ role: "user", content: question.trim() });

    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchFn(urlCheck.normalized, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model,
          messages: chatMessages,
          stream: false,
        }),
        redirect: "error",
        signal: controller.signal,
      });
      const latencyMs = Math.max(0, Date.now() - startedAt);
      if (!response.ok) {
        return fallbackOrThrow(`副聊接口返回 HTTP ${response.status}。`, model, latencyMs);
      }
      const json: unknown = await response.json();
      const extracted = extractReplyFromCompletionJson(json);
      if (!extracted) {
        return fallbackOrThrow("副聊接口响应中未包含可解析的回复文本。", model, latencyMs);
      }
      return {
        replyRole: "assistant",
        replyText: extracted.slice(0, MAX_MESSAGE_TEXT_CHARS),
        executionMeta: {
          mode: "endpoint",
          targetLabel: model,
          latencyMs,
        },
      };
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const isAbort =
        err instanceof Error && (err.name === "AbortError" || /aborted/i.test(err.message));
      const message = isAbort
        ? `副聊接口请求超时（>${timeoutMs}ms）。`
        : `副聊接口调用失败：${err instanceof Error ? err.message : String(err)}`;
      return fallbackOrThrow(message, model, latencyMs);
    } finally {
      clearTimeout(timer);
    }
  }

  // settings.sideAskMode === "command"
  let argv: string[];
  try {
    argv = tokenizeCommandArgv(settings.localCommand);
  } catch (err) {
    return fallbackOrThrow(err instanceof Error ? err.message : "本地命令行解析失败。");
  }
  if (argv.length === 0) {
    return fallbackOrThrow("尚未填写本地副聊命令，未启动任何子进程。");
  }

  const executable = argv[0]!;
  const rawArgs = argv.slice(1);
  const promptText = buildPlainTextPrompt({ question, priorMessages, anchor });
  const hasPlaceholder = rawArgs.some((arg) => arg.includes("{{prompt}}"));
  const resolvedArgs = rawArgs.map((arg) => arg.replaceAll("{{prompt}}", promptText));
  const stdinText = hasPlaceholder ? "" : promptText;

  const runner = input.commandRunner ?? defaultCommandRunner;
  const startedAt = Date.now();
  try {
    const output = await runner({
      executable,
      args: resolvedArgs,
      stdinText,
      timeoutMs,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    return {
      replyRole: "assistant",
      replyText: output.slice(0, MAX_MESSAGE_TEXT_CHARS),
      executionMeta: {
        mode: "command",
        targetLabel: executable,
        latencyMs,
      },
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const reason = err instanceof Error ? err.message : String(err);
    return fallbackOrThrow(reason, executable, latencyMs);
  }
}
