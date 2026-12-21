import { PRESETS, resolvePresetAvatar, THEMES } from "./chat-card/core.js";
import {
  CHAT_CARD_AVATAR_PRESETS,
  MAX_FOOTER_CHARS,
  MAX_PATH_SETTING_CHARS,
  type ChatCardAvatarPresetId,
  type ChatCardLayout,
  type ChatCardMessage,
  type ChatCardScale,
  type ChatCardSettingsValues,
  type ChatCardTheme,
} from "./contract.js";

export const THEME_OPTIONS: readonly { readonly value: ChatCardTheme; readonly label: string }[] =
  THEMES.map((item) => ({ value: item.id, label: item.label }));

export const LAYOUT_OPTIONS: readonly { readonly value: ChatCardLayout; readonly label: string }[] = [
  { value: "phone", label: "手机长图" },
  { value: "pc", label: "电脑宽屏" },
];

export const SCALE_OPTIONS: readonly { readonly value: ChatCardScale; readonly label: string }[] = [
  { value: 2, label: "2× 高清" },
  { value: 3, label: "3× 超清" },
];

export const AVATAR_PRESET_OPTIONS: readonly {
  readonly value: ChatCardAvatarPresetId;
  readonly label: string;
}[] = PRESETS.map((item) => ({ value: item.id, label: item.label }));

const PRESET_ID_SET = new Set<string>(CHAT_CARD_AVATAR_PRESETS);

/**
 * Resolve a model/provider string into one of the 6 preset avatar IDs using vendored chat-card logic.
 */
export function resolveAvatarPresetId(
  modelOrProvider?: string | null,
  fallback: ChatCardAvatarPresetId = "claude",
): ChatCardAvatarPresetId {
  const url = resolvePresetAvatar(modelOrProvider, "");
  if (url) {
    const match = /\/([a-z0-9_-]+)\.[a-z0-9]+$/i.exec(url);
    if (match && PRESET_ID_SET.has(match[1])) {
      return match[1] as ChatCardAvatarPresetId;
    }
  }
  return fallback;
}

/**
 * Derive a clean human-friendly display name for a model or provider string.
 */
export function displayNameForModel(
  model?: string | null,
  provider?: string | null,
  fallback = "助手",
): string {
  const raw = String(model || provider || "").trim();
  if (!raw) return fallback;
  const leaf = raw.split("/").pop() || raw;
  if (/claude|anthropic/i.test(raw)) return "Claude";
  if (/gemini/i.test(raw)) return "Gemini";
  if (/^(?:gpt|o1|o3|o4|codex)|openai|chatgpt/i.test(leaf) || /codex|openai/i.test(raw)) {
    return "GPT";
  }
  if (/grok/i.test(raw)) return "Grok";
  if (/qwen/i.test(raw)) return "Qwen";
  if (/kimi|moonshot/i.test(raw)) return "Kimi";
  const cleaned = leaf.replace(/-\d.*$/, "").trim();
  if (!cleaned) return fallback;
  return cleaned[0]!.toUpperCase() + cleaned.slice(1);
}

/**
 * Select the IDs of the last N user-initiated turns (each turn starts at a "me" message and
 * includes all following "them" messages until the next "me" message).
 * If no "me" messages exist, falls back to the last `turnCount * 2` messages.
 */
export function selectRecentTurnIds(
  messages: readonly ChatCardMessage[],
  turnCount: number,
): string[] {
  if (!messages.length || turnCount <= 0) return [];
  const turnStarts: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.side === "me") {
      turnStarts.push(i);
    }
  }
  if (turnStarts.length === 0) {
    return messages.slice(-Math.max(1, turnCount * 2)).map((m) => m.id);
  }
  const startIndex =
    turnStarts.length <= turnCount ? 0 : turnStarts[turnStarts.length - turnCount]!;
  return messages.slice(startIndex).map((m) => m.id);
}

/**
 * Count logical user-initiated conversation turns for UI display.
 */
export function countConversationTurns(messages: readonly ChatCardMessage[]): number {
  if (!messages.length) return 0;
  let turns = 0;
  for (const msg of messages) {
    if (msg.side === "me") turns += 1;
  }
  return turns > 0 ? turns : Math.ceil(messages.length / 2);
}

/**
 * Produce a clean single-line truncated preview for turn selection rows.
 */
export function previewMessageText(text: string, maxChars = 64): string {
  const compact = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!compact) return "(空消息)";
  const chars = [...compact];
  if (chars.length <= maxChars) return compact;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join("")}…`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export type ValidationResult =
  | { ok: true; normalized: string }
  | { ok: false; message: string };

/**
 * Validate an optional host path setting (Playwright node path or Chromium executable path).
 * Empty string is allowed (uses auto-discovery).
 */
export function validateOptionalHostPath(raw: string, label: string): ValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, normalized: "" };
  if (trimmed.length > MAX_PATH_SETTING_CHARS) {
    return { ok: false, message: `${label}长度不能超过 ${MAX_PATH_SETTING_CHARS} 个字符` };
  }
  if (/[\0\r\n]/.test(trimmed)) {
    return { ok: false, message: `${label}不能包含空字符或换行符` };
  }
  const isAbsUnix = trimmed.startsWith("/");
  const isHome = trimmed === "~" || trimmed.startsWith("~/");
  const isAbsWin = /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (!isAbsUnix && !isHome && !isAbsWin) {
    return { ok: false, message: `${label}必须是绝对路径（以 / 或 ~/ 开头）` };
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes("..")) {
    return { ok: false, message: `${label}不能包含 .. 目录穿越片段` };
  }
  return { ok: true, normalized: trimmed };
}

export function validateChatCardSettings(
  draft: ChatCardSettingsValues,
): { ok: true; values: ChatCardSettingsValues } | { ok: false; field: string; message: string } {
  const footer = draft.defaultFooter.trim();
  if (footer.length > MAX_FOOTER_CHARS) {
    return {
      ok: false,
      field: "defaultFooter",
      message: `默认页脚文案不能超过 ${MAX_FOOTER_CHARS} 个字符`,
    };
  }
  if (/[\0\r\n]/.test(footer)) {
    return {
      ok: false,
      field: "defaultFooter",
      message: "默认页脚文案不能包含换行符或控制字符",
    };
  }
  const pwCheck = validateOptionalHostPath(draft.playwrightNodePath, "Playwright 路径");
  if (!pwCheck.ok) {
    return { ok: false, field: "playwrightNodePath", message: pwCheck.message };
  }
  const chromeCheck = validateOptionalHostPath(draft.chromiumExecutablePath, "Chromium 可执行文件路径");
  if (!chromeCheck.ok) {
    return { ok: false, field: "chromiumExecutablePath", message: chromeCheck.message };
  }
  return {
    ok: true,
    values: {
      defaultTheme: draft.defaultTheme,
      defaultLayout: draft.defaultLayout,
      defaultScale: draft.defaultScale,
      defaultFooter: footer,
      playwrightNodePath: pwCheck.normalized,
      chromiumExecutablePath: chromeCheck.normalized,
    },
  };
}
