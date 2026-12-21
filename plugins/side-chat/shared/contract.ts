import {
  defineAttachmentSource,
  defineRpc,
  defineSettings,
  defineSubscription,
} from "@getpaseo/plugin";
import { z } from "zod";

export const SIDE_CHAT_PANEL_ID = "side-chat";
export const SIDE_CHAT_ATTACHMENT_SOURCE_ID = "side-chat-context";
export const SIDE_CHAT_SETTINGS_ID = "side-chat";

export const MAX_THREADS_PER_SESSION = 100;
export const MAX_MESSAGES_PER_THREAD = 300;
export const MAX_QUOTES_PER_SESSION = 300;
export const MAX_MESSAGE_TEXT_CHARS = 12000;
export const MAX_ANNOTATION_CHARS = 4000;
export const MAX_EXCERPT_CHARS = 8000;

export const THREAD_ID_REGEX = /^sct_[a-zA-Z0-9_-]{4,48}$/;
export const MESSAGE_ID_REGEX = /^scm_[a-zA-Z0-9_-]{4,48}$/;
export const QUOTE_ID_REGEX = /^scq_[a-zA-Z0-9_-]{4,48}$/;

export const workspaceIdSchema = z.string().trim().min(1).max(200);
export const agentIdSchema = z.string().trim().min(1).max(200);
export const threadIdSchema = z.string().regex(THREAD_ID_REGEX, "无效的副聊线程编号");
export const messageIdSchema = z.string().regex(MESSAGE_ID_REGEX, "无效的副聊消息编号");
export const quoteIdSchema = z.string().regex(QUOTE_ID_REGEX, "无效的引用书签编号");

export const sideAskModeSchema = z.enum(["scratchpad", "endpoint", "command"]);
export type SideAskMode = z.infer<typeof sideAskModeSchema>;

export const sideChatSettings = defineSettings({
  id: SIDE_CHAT_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: z.object({
    sideAskMode: sideAskModeSchema.default("scratchpad"),
    endpointUrl: z.string().default(""),
    endpointModel: z.string().default("gpt-4o-mini"),
    endpointApiKey: z.string().default(""),
    localCommand: z.string().default(""),
    fallbackToScratchpad: z.boolean().default(true),
    sideAskTimeoutMs: z.number().int().min(1000).max(60000).default(20000),
    storageDir: z.string().default(""),
  }),
});

export type SideChatSettingsValues = z.output<typeof sideChatSettings.schema>;
export type SaveSideChatSettings = (
  values: SideChatSettingsValues,
  revision: string,
) => Promise<boolean>;

export const sideChatPanelTabSchema = z.enum(["threads", "quotes"]);
export type SideChatPanelTab = z.infer<typeof sideChatPanelTabSchema>;

export const sideChatPanelParamsSchema = z.object({
  tab: sideChatPanelTabSchema.optional(),
  threadId: threadIdSchema.optional(),
  quoteId: quoteIdSchema.optional(),
});
export type SideChatPanelParams = z.infer<typeof sideChatPanelParamsSchema>;

export const sideChatAnchorKindSchema = z.enum(["session", "quote", "turn", "file"]);
export type SideChatAnchorKind = z.infer<typeof sideChatAnchorKindSchema>;

export const sideChatAnchorSchema = z.object({
  kind: sideChatAnchorKindSchema,
  quoteId: quoteIdSchema.optional(),
  turnId: z.string().max(200).optional(),
  itemId: z.string().max(200).optional(),
  filePath: z.string().max(500).optional(),
  excerpt: z.string().max(MAX_EXCERPT_CHARS).optional(),
});
export type SideChatAnchor = z.infer<typeof sideChatAnchorSchema>;

export const sideChatExecutionMetaSchema = z.object({
  mode: z.enum(["endpoint", "command", "scratchpad-fallback"]),
  targetLabel: z.string().max(240).optional(),
  fallbackReason: z.string().max(600).optional(),
  latencyMs: z.number().int().nonnegative().optional(),
});
export type SideChatExecutionMeta = z.infer<typeof sideChatExecutionMetaSchema>;

export const sideChatMessageRoleSchema = z.enum(["note", "question", "assistant", "draft"]);
export type SideChatMessageRole = z.infer<typeof sideChatMessageRoleSchema>;

export const sideChatMessageSchema = z.object({
  id: messageIdSchema,
  role: sideChatMessageRoleSchema,
  text: z.string().min(1).max(MAX_MESSAGE_TEXT_CHARS),
  annotation: z.string().max(MAX_ANNOTATION_CHARS).default(""),
  isConclusion: z.boolean().default(false),
  executionMeta: sideChatExecutionMetaSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SideChatMessage = z.infer<typeof sideChatMessageSchema>;

export const sideChatThreadSchema = z.object({
  id: threadIdSchema,
  workspaceId: workspaceIdSchema,
  agentId: agentIdSchema,
  title: z.string().min(1).max(200),
  anchor: sideChatAnchorSchema.optional(),
  messages: z.array(sideChatMessageSchema),
  archived: z.boolean().default(false),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SideChatThread = z.infer<typeof sideChatThreadSchema>;

export const sideChatQuoteRoleSchema = z.enum(["assistant", "user", "tool", "file", "manual"]);
export type SideChatQuoteRole = z.infer<typeof sideChatQuoteRoleSchema>;

export const sideChatQuoteSchema = z.object({
  id: quoteIdSchema,
  workspaceId: workspaceIdSchema,
  agentId: agentIdSchema,
  turnId: z.string().max(200).optional(),
  itemId: z.string().max(200).optional(),
  seqStart: z.number().int().nonnegative().optional(),
  role: sideChatQuoteRoleSchema.default("assistant"),
  speakerLabel: z.string().max(80).optional(),
  filePath: z.string().max(500).optional(),
  excerpt: z.string().min(1).max(MAX_EXCERPT_CHARS),
  annotation: z.string().max(MAX_ANNOTATION_CHARS).default(""),
  isConclusion: z.boolean().default(false),
  linkedThreadId: threadIdSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SideChatQuote = z.infer<typeof sideChatQuoteSchema>;

export const sideChatSessionBundleSchema = z.object({
  workspaceId: workspaceIdSchema,
  agentId: agentIdSchema,
  threads: z.array(sideChatThreadSchema),
  quotes: z.array(sideChatQuoteSchema),
  updatedAt: z.string(),
});
export type SideChatSessionBundle = z.infer<typeof sideChatSessionBundleSchema>;

export const recentTimelineQuoteCandidateSchema = z.object({
  key: z.string().min(1).max(240),
  turnId: z.string().max(200).optional(),
  itemId: z.string().max(200).optional(),
  seqStart: z.number().int().nonnegative().optional(),
  role: z.enum(["assistant", "user"]),
  speakerLabel: z.string().max(80),
  excerpt: z.string().min(1).max(MAX_EXCERPT_CHARS),
});
export type RecentTimelineQuoteCandidate = z.infer<typeof recentTimelineQuoteCandidateSchema>;

export const sideChatGetSessionRpc = defineRpc({
  name: "side-chat.session.get",
  input: z.object({
    workspaceId: workspaceIdSchema,
    agentId: agentIdSchema,
  }),
  output: z.object({
    session: sideChatSessionBundleSchema,
  }),
});

export const sideChatCreateThreadRpc = defineRpc({
  name: "side-chat.thread.create",
  input: z.object({
    workspaceId: workspaceIdSchema,
    agentId: agentIdSchema,
    title: z.string().trim().max(200).optional(),
    anchor: sideChatAnchorSchema.optional(),
    initialNote: z.string().trim().max(MAX_MESSAGE_TEXT_CHARS).optional(),
    markInitialConclusion: z.boolean().optional(),
  }),
  output: z.object({
    session: sideChatSessionBundleSchema,
    thread: sideChatThreadSchema,
  }),
});

export const sideChatDeleteThreadRpc = defineRpc({
  name: "side-chat.thread.delete",
  input: z.object({
    workspaceId: workspaceIdSchema,
    agentId: agentIdSchema,
    threadId: threadIdSchema,
  }),
  output: z.object({
    session: sideChatSessionBundleSchema,
  }),
});

export const sideChatAddNoteRpc = defineRpc({
  name: "side-chat.message.add-note",
  input: z.object({
    workspaceId: workspaceIdSchema,
    agentId: agentIdSchema,
    threadId: threadIdSchema.optional(),
    text: z.string().trim().min(1).max(MAX_MESSAGE_TEXT_CHARS),
    annotation: z.string().trim().max(MAX_ANNOTATION_CHARS).optional(),
    isConclusion: z.boolean().optional(),
    anchor: sideChatAnchorSchema.optional(),
  }),
  output: z.object({
    session: sideChatSessionBundleSchema,
    thread: sideChatThreadSchema,
    message: sideChatMessageSchema,
  }),
});

export const sideChatAskRpc = defineRpc({
  name: "side-chat.message.ask",
  input: z.object({
    workspaceId: workspaceIdSchema,
    agentId: agentIdSchema,
    threadId: threadIdSchema.optional(),
    question: z.string().trim().min(1).max(MAX_MESSAGE_TEXT_CHARS),
    anchor: sideChatAnchorSchema.optional(),
  }),
  output: z.object({
    session: sideChatSessionBundleSchema,
    thread: sideChatThreadSchema,
    questionMessage: sideChatMessageSchema,
    replyMessage: sideChatMessageSchema,
  }),
});

export const sideChatUpdateMessageRpc = defineRpc({
  name: "side-chat.message.update",
  input: z.object({
    workspaceId: workspaceIdSchema,
    agentId: agentIdSchema,
    threadId: threadIdSchema,
    messageId: messageIdSchema,
    text: z.string().trim().min(1).max(MAX_MESSAGE_TEXT_CHARS).optional(),
    annotation: z.string().trim().max(MAX_ANNOTATION_CHARS).optional(),
    isConclusion: z.boolean().optional(),
  }),
  output: z.object({
    session: sideChatSessionBundleSchema,
    thread: sideChatThreadSchema,
    message: sideChatMessageSchema,
  }),
});

export const sideChatDeleteMessageRpc = defineRpc({
  name: "side-chat.message.delete",
  input: z.object({
    workspaceId: workspaceIdSchema,
    agentId: agentIdSchema,
    threadId: threadIdSchema,
    messageId: messageIdSchema,
  }),
  output: z.object({
    session: sideChatSessionBundleSchema,
    thread: sideChatThreadSchema,
  }),
});

export const sideChatAddQuoteRpc = defineRpc({
  name: "side-chat.quote.add",
  input: z.object({
    workspaceId: workspaceIdSchema,
    agentId: agentIdSchema,
    turnId: z.string().trim().max(200).optional(),
    itemId: z.string().trim().max(200).optional(),
    seqStart: z.number().int().nonnegative().optional(),
    role: sideChatQuoteRoleSchema.optional(),
    speakerLabel: z.string().trim().max(80).optional(),
    filePath: z.string().trim().max(500).optional(),
    excerpt: z.string().trim().min(1).max(MAX_EXCERPT_CHARS),
    annotation: z.string().trim().max(MAX_ANNOTATION_CHARS).optional(),
    isConclusion: z.boolean().optional(),
  }),
  output: z.object({
    session: sideChatSessionBundleSchema,
    quote: sideChatQuoteSchema,
  }),
});

export const sideChatUpdateQuoteRpc = defineRpc({
  name: "side-chat.quote.update",
  input: z.object({
    workspaceId: workspaceIdSchema,
    agentId: agentIdSchema,
    quoteId: quoteIdSchema,
    excerpt: z.string().trim().min(1).max(MAX_EXCERPT_CHARS).optional(),
    filePath: z.string().trim().max(500).optional(),
    annotation: z.string().trim().max(MAX_ANNOTATION_CHARS).optional(),
    isConclusion: z.boolean().optional(),
    linkedThreadId: threadIdSchema.optional(),
  }),
  output: z.object({
    session: sideChatSessionBundleSchema,
    quote: sideChatQuoteSchema,
  }),
});

export const sideChatDeleteQuoteRpc = defineRpc({
  name: "side-chat.quote.delete",
  input: z.object({
    workspaceId: workspaceIdSchema,
    agentId: agentIdSchema,
    quoteId: quoteIdSchema,
  }),
  output: z.object({
    session: sideChatSessionBundleSchema,
  }),
});

export const sideChatFetchRecentRepliesRpc = defineRpc({
  name: "side-chat.timeline.recent-replies",
  input: z.object({
    agentId: agentIdSchema,
    limit: z.number().int().min(1).max(200).default(60),
  }),
  output: z.object({
    candidates: z.array(recentTimelineQuoteCandidateSchema),
    error: z.string().optional(),
  }),
});

export const sideChatAttachmentItemSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  url: z.url(),
  text: z.string(),
  resourceType: z.string(),
});
export type SideChatAttachmentItem = z.infer<typeof sideChatAttachmentItemSchema>;

export const sideChatSearchAttachmentsRpc = defineRpc({
  name: "side-chat.attachments.search",
  input: z.object({
    query: z.string().max(200),
  }),
  output: z.object({
    items: z.array(sideChatAttachmentItemSchema),
  }),
});

export const sideChatAttachmentSource = defineAttachmentSource({
  id: SIDE_CHAT_ATTACHMENT_SOURCE_ID,
  title: "副聊结论与引用",
  icon: "MessageSquarePlus",
  pickerTitle: "附加副聊结论与引用批注",
  searchPlaceholder: "按副聊标题、结论内容或引用关键词搜索",
  search: sideChatSearchAttachmentsRpc,
});

export const sideChatStorageInfoRpc = defineRpc({
  name: "side-chat.storage.info",
  input: z.object({
    workspaceId: workspaceIdSchema.optional(),
  }),
  output: z.object({
    baseDir: z.string(),
    resolvedWorkspaceDir: z.string(),
    isCustom: z.boolean(),
    sideAskSummary: z.string(),
    hasEnvApiKey: z.boolean(),
    error: z.string().optional(),
  }),
});

export const sideChatWatchSessionEventSchema = z.object({
  type: z.enum(["threads-updated", "quotes-updated", "session-updated"]),
  workspaceId: workspaceIdSchema,
  agentId: agentIdSchema,
  updatedAt: z.string(),
});
export type SideChatWatchSessionEvent = z.infer<typeof sideChatWatchSessionEventSchema>;

export const sideChatWatchSessionSub = defineSubscription({
  name: "side-chat.session.watch",
  input: z.object({
    workspaceId: workspaceIdSchema,
    agentId: agentIdSchema,
  }),
  event: sideChatWatchSessionEventSchema,
});
