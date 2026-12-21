import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const CHAT_CARD_PANEL_ID = "chat-card";
export const CHAT_CARD_SETTINGS_ID = "chat-card";

export const CHAT_CARD_THEMES = ["wechat", "editorial", "ink"] as const;
export type ChatCardTheme = (typeof CHAT_CARD_THEMES)[number];

export const CHAT_CARD_LAYOUTS = ["phone", "pc"] as const;
export type ChatCardLayout = (typeof CHAT_CARD_LAYOUTS)[number];

export const CHAT_CARD_SCALES = [2, 3] as const;
export type ChatCardScale = (typeof CHAT_CARD_SCALES)[number];

export const CHAT_CARD_AVATAR_PRESETS = [
  "claude",
  "gpt",
  "grok",
  "gemini",
  "qwen",
  "kimi",
] as const;
export type ChatCardAvatarPresetId = (typeof CHAT_CARD_AVATAR_PRESETS)[number];

export const IMAGE_ID_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MAX_RENDER_MESSAGES = 300;
export const MAX_MESSAGE_TEXT_CHARS = 40_000;
export const MAX_FOOTER_CHARS = 120;
export const MAX_CONTACT_NAME_CHARS = 80;
export const MAX_PATH_SETTING_CHARS = 500;
export const MAX_CACHED_IMAGES = 30;

export const chatCardThemeSchema = z.enum(CHAT_CARD_THEMES);
export const chatCardLayoutSchema = z.enum(CHAT_CARD_LAYOUTS);
export const chatCardScaleSchema = z.union([z.literal(2), z.literal(3)]);
export const chatCardAvatarPresetSchema = z.enum(CHAT_CARD_AVATAR_PRESETS);
export const agentIdSchema = z.string().trim().min(1).max(200);
export const imageIdSchema = z.string().regex(IMAGE_ID_UUID_REGEX, "无效的图片标识");

export const chatCardSettings = defineSettings({
  id: CHAT_CARD_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: z.object({
    defaultTheme: chatCardThemeSchema.default("wechat"),
    defaultLayout: chatCardLayoutSchema.default("phone"),
    defaultScale: chatCardScaleSchema.default(2),
    defaultFooter: z.string().max(MAX_FOOTER_CHARS).default(""),
    playwrightNodePath: z.string().max(MAX_PATH_SETTING_CHARS).default(""),
    chromiumExecutablePath: z.string().max(MAX_PATH_SETTING_CHARS).default(""),
  }),
});

export type ChatCardSettingsValues = z.output<typeof chatCardSettings.schema>;

export const DEFAULT_CHAT_CARD_SETTINGS: ChatCardSettingsValues = {
  defaultTheme: "wechat",
  defaultLayout: "phone",
  defaultScale: 2,
  defaultFooter: "",
  playwrightNodePath: "",
  chromiumExecutablePath: "",
};

export type SaveChatCardSettings = (
  values: ChatCardSettingsValues,
  revision: string,
) => Promise<boolean>;

export const chatCardMessageSchema = z.object({
  id: z.string().min(1).max(200),
  side: z.enum(["me", "them"]),
  text: z.string().min(1).max(MAX_MESSAGE_TEXT_CHARS),
  at: z.number().finite().nullable(),
});
export type ChatCardMessage = z.infer<typeof chatCardMessageSchema>;

export const chatCardGetMessagesRpc = defineRpc({
  name: "chat-card.get-messages",
  input: z.object({
    agentId: agentIdSchema,
  }),
  output: z.object({
    agentId: z.string(),
    contactName: z.string(),
    model: z.string(),
    provider: z.string(),
    avatarPresetId: chatCardAvatarPresetSchema,
    messages: z.array(chatCardMessageSchema),
    truncated: z.boolean(),
  }),
});

export const chatCardRenderedPageSchema = z.object({
  imageId: imageIdSchema,
  pageIndex: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  byteLength: z.number().int().positive(),
  filePath: z.string().min(1),
  dataUrl: z.string().startsWith("data:image/png;base64,"),
});
export type ChatCardRenderedPage = z.infer<typeof chatCardRenderedPageSchema>;

export const chatCardRenderPngRpc = defineRpc({
  name: "chat-card.render-png",
  input: z.object({
    messages: z.array(chatCardMessageSchema).min(1).max(MAX_RENDER_MESSAGES),
    theme: chatCardThemeSchema.default("wechat"),
    layout: chatCardLayoutSchema.default("phone"),
    scale: chatCardScaleSchema.default(2),
    contactName: z.string().trim().max(MAX_CONTACT_NAME_CHARS).default(""),
    avatarPresetId: chatCardAvatarPresetSchema.default("claude"),
    footer: z.string().max(MAX_FOOTER_CHARS).default(""),
  }),
  output: z.object({
    pages: z.array(chatCardRenderedPageSchema).min(1),
    engine: z.enum(["playwright", "cdp"]),
    theme: chatCardThemeSchema,
    layout: chatCardLayoutSchema,
    scale: chatCardScaleSchema,
    contactName: z.string(),
    messageCount: z.number().int().positive(),
  }),
});

export const chatCardCopyImageRpc = defineRpc({
  name: "chat-card.copy-image",
  input: z.object({
    imageId: imageIdSchema,
  }),
  output: z.object({
    copied: z.boolean(),
    reason: z.enum(["ok", "unsupported_platform", "not_found", "clipboard_failed"]),
    filePath: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const chatCardRuntimeStatusRpc = defineRpc({
  name: "chat-card.runtime-status",
  input: z.object({}),
  output: z.object({
    platform: z.string(),
    clipboardSupported: z.boolean(),
    cacheDir: z.string(),
    cachedImageCount: z.number().int().nonnegative(),
    playwrightAvailable: z.boolean(),
    chromiumAvailable: z.boolean(),
    engineHint: z.string(),
  }),
});
