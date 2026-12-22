export const PAGE_MAX: number;

export interface ChatCardOption {
  readonly id: string;
  readonly label: string;
}

export interface ChatCardPresetAvatar {
  readonly id: "claude" | "gpt" | "grok" | "gemini" | "qwen" | "kimi";
  readonly label: string;
  readonly url: string;
}

export interface ChatCardInputMessage {
  id?: string | number;
  side?: "me" | "them";
  role?: string;
  author?: string;
  text?: string;
  content?: unknown;
  parts?: unknown;
  at?: number | string | Date | null;
  timestamp?: number | string | Date | null;
  createdAt?: number | string | Date | null;
}

export interface ChatCardNormalizedMessage {
  id: string;
  side: "me" | "them";
  text: string;
  at: number | null;
}

export interface ChatCardPageMessage extends ChatCardNormalizedMessage {
  part: number;
}

export interface ChatCardPage {
  messages: ChatCardPageMessage[];
  height: number;
}

export interface ChatCardPaginateOptions {
  layout?: "phone" | "pc";
  pageMax?: number;
  contentWidth?: number;
  footer?: string;
}

export interface ChatCardRenderOptions {
  layout?: "phone" | "pc" | "auto";
  theme?: "wechat" | "editorial" | "ink";
  contactName?: string;
  model?: string;
  footer?: string;
  pageMax?: number;
  contentWidth?: number;
  avatars?: {
    me?: string;
    them?: string;
  };
}

export interface ChatCardRenderResult {
  html: string;
  pages: ChatCardPage[];
  messages: ChatCardNormalizedMessage[];
  contactName: string;
  layout: "phone" | "pc" | "auto";
  theme: "wechat" | "editorial" | "ink";
}

export const FORMATS: readonly ChatCardOption[];
export const THEMES: readonly { readonly id: "wechat" | "editorial" | "ink"; readonly label: string }[];
export const PRESETS: readonly ChatCardPresetAvatar[];
export const DEFAULT_THEM: string;
export const DEFAULT_ME: string;
export const CHAT_CSS: string;

export function resolvePresetAvatar(modelOrId?: string | null, fallback?: string): string;
export function paginate(
  messages: readonly ChatCardNormalizedMessage[],
  opts?: ChatCardPaginateOptions,
): ChatCardPage[];
export function detectFormat(text: string): string | null;
export function parseSession(
  text: string,
  format?: string,
): {
  format: string;
  contactName: string;
  model: string;
  messages: ChatCardNormalizedMessage[];
};
export function normalizeMessages(
  messages: readonly ChatCardInputMessage[],
): ChatCardNormalizedMessage[];
export function renderScreen(
  messages: readonly ChatCardNormalizedMessage[],
  opts?: ChatCardRenderOptions,
): string;
export function renderDocument(
  opts: ChatCardRenderOptions & { pages: readonly ChatCardPage[] },
): string;
export function renderMessages(
  messages: readonly ChatCardInputMessage[],
  opts?: ChatCardRenderOptions,
): ChatCardRenderResult;
