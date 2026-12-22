import {
  MAX_EXCERPT_CHARS,
  type RecentTimelineQuoteCandidate,
  type SideAskMode,
  type SideChatAnchor,
  type SideChatAttachmentItem,
  type SideChatMessage,
  type SideChatMessageRole,
  type SideChatQuote,
  type SideChatQuoteRole,
  type SideChatSessionBundle,
} from "./contract.js";

const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_ROOT_ONLY_RE = /^[A-Za-z]:[\\/]+$/;
const POSIX_ROOT_ONLY_RE = /^\/+$/;
const UNC_PATH_RE = /^(?:\\\\|\/\/)/;
const TRAVERSAL_SEGMENT_RE = /(^|[\\/])\.\.([\\/]|$)/;

export type StoragePlatform = "posix" | "win32" | "any";

export type StorageDirValidation =
  | { ok: true; normalized: string; isCustom: boolean }
  | { ok: false; message: string };

/**
 * Validates custom side-chat storage directory input.
 * Empty string selects the daemon-private default (`PASEO_HOME/side-chat-data/`).
 * Rejects null bytes, UNC network shares, root directories (`/` or `C:\`),
 * relative paths, and `..` traversal segments.
 */
export function validateStorageDir(
  raw: string,
  platform: StoragePlatform = "any",
): StorageDirValidation {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, normalized: "", isCustom: false };
  }
  if (trimmed.includes("\0")) {
    return { ok: false, message: "存储目录不能包含空字符。" };
  }
  if (UNC_PATH_RE.test(trimmed)) {
    return { ok: false, message: "不支持 UNC 网络路径作为副聊存储目录，请填写本机专用目录。" };
  }
  if (TRAVERSAL_SEGMENT_RE.test(trimmed)) {
    return { ok: false, message: "存储目录不能包含 `..` 路径穿越段，请填写规范化的绝对路径。" };
  }

  const isPosixAbs = trimmed.startsWith("/");
  const isWinAbs = WINDOWS_ABS_RE.test(trimmed);

  if (platform === "posix" && !isPosixAbs) {
    return {
      ok: false,
      message: "当前宿主机为 POSIX 系统，自定义存储目录必须是以 `/` 开头的绝对路径（例如 /var/lib/paseo/side-chat-data）。",
    };
  }
  if (platform === "win32" && !isWinAbs) {
    return {
      ok: false,
      message: "当前宿主机为 Windows 系统，自定义存储目录必须是带盘符的绝对路径（例如 D:\\paseo\\side-chat-data）。",
    };
  }
  if (platform === "any" && !isPosixAbs && !isWinAbs) {
    return {
      ok: false,
      message: "自定义存储目录必须是绝对路径（例如 /var/lib/paseo/side-chat-data 或 D:\\side-chat-data），或留空使用默认目录。",
    };
  }

  if (POSIX_ROOT_ONLY_RE.test(trimmed) || WINDOWS_ROOT_ONLY_RE.test(trimmed)) {
    return {
      ok: false,
      message: "不能将系统根目录（`/` 或盘符根目录如 `C:\\`）设为副聊存储目录，请指定专用子目录。",
    };
  }

  const normalized = trimmed.replace(/[\\/]+$/, "");
  return { ok: true, normalized, isCustom: true };
}

export type EndpointUrlValidation =
  | { ok: true; normalized: string }
  | { ok: false; message: string };

export function validateEndpointUrl(raw: string): EndpointUrlValidation {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, normalized: "" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: "副聊接口地址格式无效，请填写完整的 http:// 或 https:// URL。" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: "副聊接口仅支持 http:// 或 https:// 协议。" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, message: "请勿在 URL 中内嵌账号密码，请改用 API Key 或环境变量 SIDE_CHAT_API_KEY。" };
  }
  return { ok: true, normalized: parsed.toString() };
}

function tryParseOrigin(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

/**
 * Computes the next persisted `endpointApiKey` when saving plugin settings.
 * Mirrors Folio's token-isolation policy: if the user did not explicitly type a new key
 * (`typedApiKey === null`) and the endpoint URL was cleared or changed to a different HTTP origin,
 * automatically clears the previously saved API key so it is never sent to a new host.
 */
export function resolveNextSavedEndpointApiKey(input: {
  previousEndpointUrl: string;
  nextEndpointUrl: string;
  previousApiKey: string;
  typedApiKey: string | null;
}): { apiKey: string; clearedForUrlChange: boolean } {
  if (input.typedApiKey !== null) {
    return {
      apiKey: input.typedApiKey.trim(),
      clearedForUrlChange: false,
    };
  }
  if (!input.previousApiKey) {
    return { apiKey: "", clearedForUrlChange: false };
  }
  const prevOrigin = tryParseOrigin(input.previousEndpointUrl);
  const nextOrigin = tryParseOrigin(input.nextEndpointUrl);
  if (!nextOrigin || prevOrigin !== nextOrigin) {
    return { apiKey: "", clearedForUrlChange: true };
  }
  return { apiKey: input.previousApiKey, clearedForUrlChange: false };
}

/**
 * Removes one explicit Markdown blockquote prefix (`> `) from each line when every non-empty line
 * is formatted as a blockquote, matching DSH message-quotes behavior while leaving mixed Markdown intact.
 */
export function normalizeQuoteExcerpt(raw: string): string {
  const normalized = raw.replace(/\r\n?/gu, "\n").trim();
  if (!normalized) return "";
  const lines = normalized.split("\n");
  const nonEmpty = lines.filter((line) => line.trim().length > 0);
  const allQuoted =
    nonEmpty.length > 0 && nonEmpty.every((line) => /^ {0,3}>(?:[ \t]|$)/u.test(line));
  const stripped = allQuoted
    ? lines.map((line) => line.replace(/^ {0,3}>[ \t]?/u, "")).join("\n").trim()
    : normalized;
  return stripped.slice(0, MAX_EXCERPT_CHARS);
}

/**
 * Encodes plain text as a Markdown blockquote (`> ` per line) for inserting a single quote into a composer.
 */
export function encodeMarkdownBlockquote(text: string, sourceHint?: string): string {
  const clean = text.replace(/\r\n?/gu, "\n").trim();
  if (!clean) return "";
  const header = sourceHint?.trim() ? `> [${sourceHint.trim()}]\n` : "";
  const quotedLines = clean
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
  return `${header}${quotedLines}\n\n`;
}

export function messageRoleLabel(role: SideChatMessageRole): string {
  switch (role) {
    case "note":
      return "随手笔记";
    case "question":
      return "副聊提问";
    case "assistant":
      return "副聊回复";
    case "draft":
      return "草稿推演";
  }
}

export function quoteRoleLabel(role: SideChatQuoteRole, customLabel?: string): string {
  if (customLabel?.trim()) return customLabel.trim();
  switch (role) {
    case "assistant":
      return "Agent 回复";
    case "user":
      return "用户消息";
    case "tool":
      return "工具输出";
    case "file":
      return "文件摘录";
    case "manual":
      return "手动摘录";
  }
}

export function sideAskModeLabel(mode: SideAskMode): string {
  switch (mode) {
    case "scratchpad":
      return "草稿笔记模式（零网络请求）";
    case "endpoint":
      return "轻量 HTTP 接口（OpenAI 兼容）";
    case "command":
      return "本地命令行助手";
  }
}

export function nextDefaultThreadTitle(existingTitles: readonly string[], prefix = "副聊"): string {
  const used = new Set(existingTitles.map((t) => t.trim()));
  if (!used.has(prefix)) return prefix;
  let index = 1;
  while (used.has(`${prefix} (${index})`)) {
    index += 1;
  }
  return `${prefix} (${index})`;
}

export interface SelectedConclusionEntry {
  threadId: string;
  threadTitle: string;
  anchor?: SideChatAnchor;
  message: SideChatMessage;
}

export interface SelectedHandoffSelection {
  conclusions: SelectedConclusionEntry[];
  quotes: SideChatQuote[];
  totalCount: number;
}

/**
 * Collects all items explicitly marked for main-thread handoff (`isConclusion === true`)
 * across active side threads and pinned quote-jump bookmarks.
 */
export function collectSelectedHandoffItems(
  session: Pick<SideChatSessionBundle, "threads" | "quotes">,
): SelectedHandoffSelection {
  const conclusions: SelectedConclusionEntry[] = [];
  for (const thread of session.threads) {
    if (thread.archived) continue;
    for (const message of thread.messages) {
      if (message.isConclusion) {
        conclusions.push({
          threadId: thread.id,
          threadTitle: thread.title,
          anchor: thread.anchor,
          message,
        });
      }
    }
  }
  const quotes = session.quotes.filter((quote) => quote.isConclusion);
  return {
    conclusions,
    quotes,
    totalCount: conclusions.length + quotes.length,
  };
}

function escapeSideChatClosingTag(text: string): string {
  return text.replace(/<\/(\s*side-chat-context\b)/giu, "<\\/$1");
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatAnchorInline(anchor?: SideChatAnchor): string {
  if (!anchor || anchor.kind === "session") return "";
  const parts: string[] = [];
  if (anchor.filePath?.trim()) parts.push(`文件 ${anchor.filePath.trim()}`);
  if (anchor.turnId?.trim()) parts.push(`回合 ${anchor.turnId.trim()}`);
  if (anchor.excerpt?.trim()) {
    const snippet = anchor.excerpt.trim().replace(/\s+/g, " ").slice(0, 120);
    parts.push(`"${snippet}${anchor.excerpt.trim().length > 120 ? "…" : ""}"`);
  }
  return parts.join(" · ");
}

/**
 * Formats selected side-chat conclusions and pinned quote-jump annotations into a clean,
 * context-isolated `<side-chat-context>` block for explicit main-composer attachment or queued send.
 */
export function formatSideChatContext(input: {
  agentId: string;
  conclusions: readonly SelectedConclusionEntry[];
  quotes: readonly SideChatQuote[];
  includePromptInstruction?: boolean;
}): string {
  const { conclusions, quotes } = input;
  if (conclusions.length === 0 && quotes.length === 0) {
    return "";
  }

  const lines: string[] = [];
  if (input.includePromptInstruction) {
    lines.push("请结合以下我在侧边副聊与引用书签中整理的结论和批注继续推进主会话任务：");
    lines.push("");
  }

  lines.push(
    `<side-chat-context session="${escapeXmlAttr(input.agentId)}" conclusions="${conclusions.length}" quotes="${quotes.length}">`,
  );

  if (conclusions.length > 0) {
    lines.push("## 副聊结论（Side-Chat Takeaways）");
    conclusions.forEach((entry, idx) => {
      const cleanBody = escapeSideChatClosingTag(entry.message.text.trim());
      lines.push(`${idx + 1}. [${escapeSideChatClosingTag(entry.threadTitle)} · ${messageRoleLabel(entry.message.role)}] ${cleanBody}`);
      const anchorSummary = formatAnchorInline(entry.anchor);
      if (anchorSummary) {
        lines.push(`   - 关联锚点：${escapeSideChatClosingTag(anchorSummary)}`);
      }
      if (entry.message.annotation.trim()) {
        lines.push(`   - 行内批注：${escapeSideChatClosingTag(entry.message.annotation.trim())}`);
      }
    });
  }

  if (conclusions.length > 0 && quotes.length > 0) {
    lines.push("");
  }

  if (quotes.length > 0) {
    lines.push("## 引用书签与行内批注（Pinned Quotes & Annotations）");
    quotes.forEach((quote, idx) => {
      const metaParts: string[] = [quoteRoleLabel(quote.role, quote.speakerLabel)];
      if (quote.turnId?.trim()) metaParts.push(`Turn ${quote.turnId.trim()}`);
      if (quote.filePath?.trim()) metaParts.push(quote.filePath.trim());
      lines.push(`${idx + 1}. [${escapeSideChatClosingTag(metaParts.join(" · "))}]`);
      const excerptLines = escapeSideChatClosingTag(quote.excerpt.trim()).split("\n");
      for (const line of excerptLines) {
        lines.push(line.length > 0 ? `   > ${line}` : "   >");
      }
      if (quote.annotation.trim()) {
        lines.push(`   - 行内批注：${escapeSideChatClosingTag(quote.annotation.trim())}`);
      }
    });
  }

  lines.push("</side-chat-context>");
  return lines.join("\n");
}

export function buildSideChatAttachmentItem(input: {
  workspaceId: string;
  agentId: string;
  conclusions: readonly SelectedConclusionEntry[];
  quotes: readonly SideChatQuote[];
}): SideChatAttachmentItem {
  const conclusionCount = input.conclusions.length;
  const quoteCount = input.quotes.length;
  const total = conclusionCount + quoteCount;

  const firstText =
    input.conclusions[0]?.message.text ??
    input.quotes[0]?.annotation ??
    input.quotes[0]?.excerpt ??
    "副聊结论与引用批注";
  const singleLinePreview = firstText.replace(/\s+/g, " ").trim().slice(0, 64);

  const fingerprintParts = [
    ...input.conclusions.map((c) => `${c.message.id}:${c.message.updatedAt}`),
    ...input.quotes.map((q) => `${q.id}:${q.updatedAt}`),
  ].join("|");
  const agentDigest = simpleStableHash(`${input.workspaceId}:${input.agentId}`);
  const contentDigest = simpleStableHash(fingerprintParts || "empty");

  const summaryBadges: string[] = [];
  if (conclusionCount > 0) summaryBadges.push(`${conclusionCount} 条结论`);
  if (quoteCount > 0) summaryBadges.push(`${quoteCount} 条引用批注`);

  return {
    id: `side-chat-${agentDigest}-${contentDigest}`,
    identifier: "副聊结论",
    title: `副聊回注 · ${summaryBadges.join(" + ") || `共 ${total} 项`}`,
    subtitle: singleLinePreview,
    url: `paseo://side-chat/${encodeURIComponent(input.agentId)}?items=${total}`,
    text: formatSideChatContext({
      agentId: input.agentId,
      conclusions: input.conclusions,
      quotes: input.quotes,
    }),
    resourceType: "side-chat-context",
  };
}

/**
 * Extracts clean recent assistant and user messages from Paseo SDK timeline entries
 * for the 1-click "抓取当前会话最近回复" quote picker.
 */
export function extractRecentRepliesFromTimeline(
  entries: ReadonlyArray<{
    turnId?: string | null;
    seqStart?: number;
    item?: unknown;
  }>,
  maxCandidates = 12,
): RecentTimelineQuoteCandidate[] {
  const mergedByKey = new Map<string, RecentTimelineQuoteCandidate>();
  const orderKeys: string[] = [];

  for (let idx = 0; idx < entries.length; idx += 1) {
    const entry = entries[idx];
    const rawItem = entry?.item;
    if (!rawItem || typeof rawItem !== "object") continue;
    const item = rawItem as Record<string, unknown>;
    const type = typeof item.type === "string" ? item.type : "";
    if (type !== "assistant_message" && type !== "user_message") continue;

    const text = typeof item.text === "string" ? item.text.trim() : "";
    // Skip empty items and previously injected side-chat-context blocks to avoid recursive clutter.
    if (!text) continue;
    if (type === "user_message" && text.includes("<side-chat-context ") && text.endsWith("</side-chat-context>")) {
      continue;
    }

    const itemId = typeof item.id === "string" && item.id.trim() ? item.id.trim() : undefined;
    const turnId = typeof entry.turnId === "string" && entry.turnId.trim() ? entry.turnId.trim() : undefined;
    const seqStart = typeof entry.seqStart === "number" && Number.isFinite(entry.seqStart) ? entry.seqStart : undefined;
    const role: "assistant" | "user" = type === "assistant_message" ? "assistant" : "user";
    const key = itemId ? `${role}:${itemId}` : `${role}:${turnId ?? "turn"}:${seqStart ?? idx}`;

    const existing = mergedByKey.get(key);
    if (existing) {
      mergedByKey.set(key, {
        ...existing,
        excerpt: text.slice(0, MAX_EXCERPT_CHARS),
      });
    } else {
      orderKeys.push(key);
      mergedByKey.set(key, {
        key,
        ...(turnId ? { turnId } : {}),
        ...(itemId ? { itemId } : {}),
        ...(seqStart !== undefined ? { seqStart } : {}),
        role,
        speakerLabel: role === "assistant" ? "Agent 回复" : "用户消息",
        excerpt: text.slice(0, MAX_EXCERPT_CHARS),
      });
    }
  }

  // Return newest first, prioritizing assistant replies while still keeping recent user turns accessible.
  const chronological = orderKeys
    .map((k) => mergedByKey.get(k))
    .filter((item): item is RecentTimelineQuoteCandidate => item !== undefined);
  return chronological.reverse().slice(0, Math.max(1, maxCandidates));
}

export function simpleStableHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}
