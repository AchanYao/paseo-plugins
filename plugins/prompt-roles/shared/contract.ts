import {
  defineAttachmentSource,
  defineRpc,
  defineSettings,
  defineSubscription,
} from "@getpaseo/plugin";
import { z } from "zod";

export const PROMPT_ROLES_SCREEN_ID = "prompt-roles";
export const PROMPT_ROLES_AGENT_PANEL_ID = "prompt-roles-agent";
export const PROMPT_ROLES_WORKSPACE_PANEL_ID = "prompt-roles-workspace";
export const PROMPT_ROLES_SETTINGS_ID = "prompt-roles";
export const PROMPT_ROLES_ATTACHMENT_SOURCE_ID = "prompt-roles-library";
export const PROMPT_ROLES_METADATA_KEY = "promptRoles.roleId";

export const ACTION_OPEN_PANEL_ID = "open-panel";
export const ACTION_OPEN_CHEATSHEET_ID = "open-cheatsheet";
export const ACTION_OPEN_LIBRARY_ID = "open-library";

export const DEFAULT_PROMPT_TAGS = [
  "代码审查",
  "架构拍板",
  "排障根因",
  "审美把关",
  "内容创作",
] as const;

export const MAX_CUSTOM_PROMPTS = 300;
export const MAX_CUSTOM_ROLES = 100;
export const MAX_SESSION_ROLE_BINDINGS = 500;

export const entityIdSchema = z
  .string()
  .trim()
  .min(1, "编号不能为空")
  .max(80, "编号过长")
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/, "编号只能包含字母、数字、点、下划线和连字符");

export const slugSchema = z
  .string()
  .trim()
  .min(1, "快捷别名不能为空")
  .max(48, "快捷别名最多 48 个字符")
  .regex(/^[a-zA-Z0-9_-]+$/, "快捷别名仅支持字母、数字、下划线和连字符");

export const tagSchema = z.string().trim().min(1, "标签不能为空").max(24, "标签最多 24 个字符");

export const agentIdSchema = z.string().trim().min(1, "会话编号不能为空").max(200);

export const promptTabSchema = z.enum(["prompts", "roles", "cheatsheet"]);
export type PromptRolesTab = z.infer<typeof promptTabSchema>;

export const panelParamsSchema = z.object({
  tab: promptTabSchema.optional(),
  query: z.string().max(120).optional(),
  promptId: z.string().max(80).optional(),
});
export type PromptRolesPanelParams = z.infer<typeof panelParamsSchema>;

export const promptRolesSettings = defineSettings({
  id: PROMPT_ROLES_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: z.object({
    enableSystemPromptInjection: z.boolean().default(true),
    storageDir: z.string().default(""),
  }),
});
export type PromptRolesSettingsValues = z.output<typeof promptRolesSettings.schema>;
export type SavePromptRolesSettings = (
  values: PromptRolesSettingsValues,
  revision: string,
) => Promise<boolean>;

export const promptTemplateSchema = z.object({
  id: entityIdSchema,
  slug: slugSchema,
  title: z.string().trim().min(1, "标题不能为空").max(80, "标题最多 80 个字符"),
  description: z.string().trim().max(240, "简介最多 240 个字符").default(""),
  tags: z.array(tagSchema).min(1, "至少选择一个标签").max(8, "最多 8 个标签"),
  body: z.string().trim().min(1, "提示词内容不能为空").max(12000, "提示词内容最多 12000 个字符"),
  defaultValues: z.record(z.string().min(1).max(64), z.string().max(600)).default({}),
  builtin: z.boolean().default(false),
  customized: z.boolean().default(false),
  pinned: z.boolean().default(false),
  updatedAt: z.string(),
});
export type PromptTemplate = z.infer<typeof promptTemplateSchema>;

export const promptUpsertInputSchema = z.object({
  id: entityIdSchema.optional(),
  slug: slugSchema,
  title: z.string().trim().min(1, "标题不能为空").max(80, "标题最多 80 个字符"),
  description: z.string().trim().max(240, "简介最多 240 个字符").default(""),
  tags: z.array(tagSchema).min(1, "至少选择一个标签").max(8, "最多 8 个标签"),
  body: z.string().trim().min(1, "提示词内容不能为空").max(12000, "提示词内容最多 12000 个字符"),
  defaultValues: z.record(z.string().min(1).max(64), z.string().max(600)).default({}),
});
export type PromptUpsertInput = z.infer<typeof promptUpsertInputSchema>;

export const rolePresetSchema = z.object({
  id: entityIdSchema,
  slug: slugSchema,
  name: z.string().trim().min(1, "角色名称不能为空").max(60, "角色名称最多 60 个字符"),
  summary: z.string().trim().min(1, "角色定位不能为空").max(200, "角色定位最多 200 个字符"),
  instructions: z
    .string()
    .trim()
    .min(1, "角色指令不能为空")
    .max(6000, "角色指令最多 6000 个字符"),
  focusAreas: z.array(z.string().trim().min(1).max(60)).max(8).default([]),
  tone: z.string().trim().max(120).default(""),
  builtin: z.boolean().default(false),
  customized: z.boolean().default(false),
  pinned: z.boolean().default(false),
  updatedAt: z.string(),
});
export type RolePreset = z.infer<typeof rolePresetSchema>;

export const roleUpsertInputSchema = z.object({
  id: entityIdSchema.optional(),
  slug: slugSchema,
  name: z.string().trim().min(1, "角色名称不能为空").max(60, "角色名称最多 60 个字符"),
  summary: z.string().trim().min(1, "角色定位不能为空").max(200, "角色定位最多 200 个字符"),
  instructions: z
    .string()
    .trim()
    .min(1, "角色指令不能为空")
    .max(6000, "角色指令最多 6000 个字符"),
  focusAreas: z.array(z.string().trim().min(1).max(60)).max(8).default([]),
  tone: z.string().trim().max(120).default(""),
});
export type RoleUpsertInput = z.infer<typeof roleUpsertInputSchema>;

export const storageInfoSchema = z.object({
  baseDir: z.string(),
  storeFile: z.string(),
  isCustom: z.boolean(),
  error: z.string().optional(),
});
export type PromptRolesStorageInfo = z.infer<typeof storageInfoSchema>;

export const promptRolesStateSchema = z.object({
  prompts: z.array(promptTemplateSchema),
  roles: z.array(rolePresetSchema),
  activeRoleId: entityIdSchema.nullable(),
  sessionRoleCount: z.number().int().nonnegative(),
  storage: storageInfoSchema,
});
export type PromptRolesState = z.infer<typeof promptRolesStateSchema>;

export const promptRolesGetStateRpc = defineRpc({
  name: "prompt-roles.state.get",
  input: z.object({
    agentId: agentIdSchema.optional(),
  }),
  output: promptRolesStateSchema,
});

export const promptRolesUpsertPromptRpc = defineRpc({
  name: "prompt-roles.prompt.upsert",
  input: promptUpsertInputSchema,
  output: z.object({
    prompt: promptTemplateSchema,
  }),
});

export const promptRolesDeletePromptRpc = defineRpc({
  name: "prompt-roles.prompt.delete",
  input: z.object({
    id: entityIdSchema,
  }),
  output: z.object({
    deletedId: entityIdSchema,
    restoredBuiltin: z.boolean(),
  }),
});

export const promptRolesTogglePinPromptRpc = defineRpc({
  name: "prompt-roles.prompt.toggle-pin",
  input: z.object({
    id: entityIdSchema,
    pinned: z.boolean().optional(),
  }),
  output: z.object({
    id: entityIdSchema,
    pinned: z.boolean(),
  }),
});

export const promptRolesUpsertRoleRpc = defineRpc({
  name: "prompt-roles.role.upsert",
  input: roleUpsertInputSchema,
  output: z.object({
    role: rolePresetSchema,
  }),
});

export const promptRolesDeleteRoleRpc = defineRpc({
  name: "prompt-roles.role.delete",
  input: z.object({
    id: entityIdSchema,
  }),
  output: z.object({
    deletedId: entityIdSchema,
    restoredBuiltin: z.boolean(),
    clearedSessions: z.number().int().nonnegative(),
  }),
});

export const promptRolesTogglePinRoleRpc = defineRpc({
  name: "prompt-roles.role.toggle-pin",
  input: z.object({
    id: entityIdSchema,
    pinned: z.boolean().optional(),
  }),
  output: z.object({
    id: entityIdSchema,
    pinned: z.boolean(),
  }),
});

export const promptRolesSetSessionRoleRpc = defineRpc({
  name: "prompt-roles.session-role.set",
  input: z.object({
    agentId: agentIdSchema,
    roleId: entityIdSchema.nullable(),
  }),
  output: z.object({
    agentId: agentIdSchema,
    activeRoleId: entityIdSchema.nullable(),
    role: rolePresetSchema.nullable(),
  }),
});

export const promptRolesResetDefaultsRpc = defineRpc({
  name: "prompt-roles.reset-defaults",
  input: z.object({
    scope: z.enum(["builtins", "all"]).default("builtins"),
  }),
  output: z.object({
    resetScope: z.enum(["builtins", "all"]),
    promptCount: z.number().int().nonnegative(),
    roleCount: z.number().int().nonnegative(),
  }),
});

export const promptRolesStorageInfoRpc = defineRpc({
  name: "prompt-roles.storage.info",
  input: z.object({}),
  output: storageInfoSchema,
});

export const promptRolesAttachmentItemSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  url: z.url(),
  text: z.string(),
  resourceType: z.string(),
});
export type PromptRolesAttachmentItem = z.infer<typeof promptRolesAttachmentItemSchema>;

export const promptRolesSearchAttachmentsRpc = defineRpc({
  name: "prompt-roles.attachments.search",
  input: z.object({
    query: z.string().max(1000),
  }),
  output: z.object({
    items: z.array(promptRolesAttachmentItemSchema),
  }),
});

export const promptRolesAttachmentSource = defineAttachmentSource({
  id: PROMPT_ROLES_ATTACHMENT_SOURCE_ID,
  title: "提示词与角色",
  icon: "Sparkles",
  pickerTitle: "附加提示词模板或协作角色",
  searchPlaceholder: "按标题、标签、别名或角色名搜索",
  search: promptRolesSearchAttachmentsRpc,
});

export const promptRolesWatchEventSchema = z.object({
  type: z.enum(["prompts-updated", "roles-updated", "session-role-updated", "reset"]),
  agentId: agentIdSchema.optional(),
  updatedAt: z.string(),
});
export type PromptRolesWatchEvent = z.infer<typeof promptRolesWatchEventSchema>;

export const promptRolesWatchSub = defineSubscription({
  name: "prompt-roles.watch",
  input: z.object({
    agentId: agentIdSchema.optional(),
  }),
  event: promptRolesWatchEventSchema,
});
