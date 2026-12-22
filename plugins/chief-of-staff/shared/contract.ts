import {
  PluginAttachmentSearchPayloadSchema,
  defineAttachmentSource,
  defineRpc,
  defineSettings,
} from "@getpaseo/plugin";
import { z } from "zod";

export const PARENT_AGENT_ID_LABEL = "paseo.parent-agent-id";

export const COS_SCREEN_ID = "briefing";
export const COS_SIDEBAR_ITEM_ID = "briefing";
export const COS_PEEK_PANEL_ID = "subagent-peek-panel";
export const COS_PEEK_PILL_ID = "subagent-peek";
export const COS_SETTINGS_ID = "chief-of-staff";
export const COS_ATTACHMENT_SOURCE_ID = "chief-of-staff-brief";

export const DEFAULT_STALLED_THRESHOLD_MINUTES = 15;

export const TRIAGE_BUCKETS = [
  "needs_permission",
  "needs_review",
  "errored",
  "running",
  "idle",
] as const;

export type TriageBucket = (typeof TRIAGE_BUCKETS)[number];

export const triageBucketSchema = z.enum(TRIAGE_BUCKETS);

export const TRIAGE_BUCKET_ORDER: Readonly<Record<TriageBucket, number>> = {
  needs_permission: 0,
  needs_review: 1,
  errored: 2,
  running: 3,
  idle: 4,
};

export const TRIAGE_BUCKET_LABELS: Readonly<
  Record<TriageBucket, { zh: string; en: string; short: string }>
> = {
  needs_permission: { zh: "待批权限", en: "Needs Permission", short: "待批" },
  needs_review: { zh: "刚完工待审", en: "Finished / Review", short: "待审" },
  errored: { zh: "报错阻塞", en: "Errored / Stalled", short: "阻塞" },
  running: { zh: "执行中", en: "Active Running", short: "运行" },
  idle: { zh: "空闲归档", en: "Quiet Idle", short: "空闲" },
};

export const agentTokenUsageSchema = z.object({
  inputTokens: z.number().nonnegative().nullable(),
  cachedInputTokens: z.number().nonnegative().nullable(),
  outputTokens: z.number().nonnegative().nullable(),
  totalTokens: z.number().nonnegative().nullable(),
  totalCostUsd: z.number().nonnegative().nullable(),
  contextWindowUsedTokens: z.number().nonnegative().nullable(),
  contextWindowMaxTokens: z.number().nonnegative().nullable(),
  contextUsagePercent: z.number().int().min(0).max(100).nullable(),
});

export type AgentTokenUsage = z.infer<typeof agentTokenUsageSchema>;

export const pendingPermissionSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  toolName: z.string().nullable(),
  description: z.string().nullable(),
});

export type PendingPermissionSummary = z.infer<typeof pendingPermissionSummarySchema>;

export const triagedAgentSchema = z.object({
  id: z.string(),
  title: z.string(),
  provider: z.string(),
  model: z.string().nullable(),
  status: z.string(),
  workspaceId: z.string().nullable(),
  workspaceName: z.string().nullable(),
  workspaceBranch: z.string().nullable(),
  projectName: z.string().nullable(),
  parentAgentId: z.string().nullable(),
  resolvedParentId: z.string().nullable(),
  rootAgentId: z.string(),
  depth: z.number().int().nonnegative(),
  cycleBroken: z.boolean(),
  bucket: triageBucketSchema,
  bucketRank: z.number().int().min(0).max(4),
  bucketReason: z.string(),
  isStalled: z.boolean(),
  requiresAttention: z.boolean(),
  attentionReason: z.enum(["finished", "error", "permission"]).nullable(),
  pendingPermissionCount: z.number().int().nonnegative(),
  pendingPermissions: z.array(pendingPermissionSummarySchema),
  lastError: z.string().nullable(),
  background: z.boolean(),
  waitingOnCount: z.number().int().nonnegative(),
  directChildCount: z.number().int().nonnegative(),
  descendantCount: z.number().int().nonnegative(),
  subtreeHighestBucket: triageBucketSchema,
  subtreeAttentionCount: z.number().int().nonnegative(),
  tokenUsage: agentTokenUsageSchema,
  elapsedMs: z.number().nonnegative(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  lastActivityAt: z.string().nullable(),
  attentionTimestamp: z.string().nullable(),
});

export type TriagedAgent = z.infer<typeof triagedAgentSchema>;

export const bucketCountsSchema = z.object({
  needs_permission: z.number().int().nonnegative(),
  needs_review: z.number().int().nonnegative(),
  errored: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  idle: z.number().int().nonnegative(),
});

export type BucketCounts = z.infer<typeof bucketCountsSchema>;

export const fleetSnapshotInputSchema = z.object({
  rootAgentId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  includeIdle: z.boolean().optional(),
  includeBackground: z.boolean().optional(),
  stalledMinutes: z.number().int().min(1).max(240).optional(),
});

export const fleetSnapshotOutputSchema = z.object({
  agents: z.array(triagedAgentSchema),
  counts: bucketCountsSchema,
  attentionTotal: z.number().int().nonnegative(),
  activeTotal: z.number().int().nonnegative(),
  totalAgents: z.number().int().nonnegative(),
  generatedAt: z.string(),
  stalledThresholdMinutes: z.number().int().positive(),
  truncated: z.boolean(),
});

export type FleetSnapshot = z.infer<typeof fleetSnapshotOutputSchema>;

export const peekAgentInputSchema = z.object({
  agentId: z.string().min(1),
  maxChars: z.number().int().min(80).max(2000).optional(),
});

export const peekActivityKindSchema = z.enum([
  "assistant_message",
  "tool_call",
  "reasoning",
  "error",
  "user_message",
  "none",
]);

export type PeekActivityKind = z.infer<typeof peekActivityKindSchema>;

export const peekAgentOutputSchema = z.object({
  found: z.boolean(),
  agentId: z.string(),
  title: z.string(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  status: z.string(),
  bucket: triageBucketSchema,
  bucketReason: z.string(),
  elapsedMs: z.number().nonnegative(),
  latestTurnSummary: z.string(),
  latestActivityKind: peekActivityKindSchema,
  latestToolName: z.string().nullable(),
  latestTimestamp: z.string().nullable(),
  tokenUsage: agentTokenUsageSchema,
  pendingPermissions: z.array(pendingPermissionSummarySchema),
  lastError: z.string().nullable(),
  peekedAt: z.string(),
  warning: z.string().nullable(),
});

export type PeekAgentResult = z.infer<typeof peekAgentOutputSchema>;

export const briefGenerateInputSchema = z.object({
  rootAgentId: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  includeIdle: z.boolean().optional(),
  includeBackground: z.boolean().optional(),
  maxAgentsPerBucket: z.number().int().min(1).max(50).optional(),
  attentionOnly: z.boolean().optional(),
});

export const briefGenerateOutputSchema = z.object({
  title: z.string(),
  markdown: z.string(),
  generatedAt: z.string(),
  counts: bucketCountsSchema,
  attentionTotal: z.number().int().nonnegative(),
  totalAgents: z.number().int().nonnegative(),
});

export type ExecutiveBriefResult = z.infer<typeof briefGenerateOutputSchema>;

export const chiefOfStaffSettings = defineSettings({
  id: COS_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: z.object({
    enableAgentTools: z.boolean().default(true),
    stalledThresholdMinutes: z.number().int().min(3).max(240).default(DEFAULT_STALLED_THRESHOLD_MINUTES),
    includeBackground: z.boolean().default(false),
  }),
});

export const cosFleetSnapshotRpc = defineRpc({
  name: "cos.fleet.snapshot",
  input: fleetSnapshotInputSchema,
  output: fleetSnapshotOutputSchema,
});

export const cosAgentPeekRpc = defineRpc({
  name: "cos.agent.peek",
  input: peekAgentInputSchema,
  output: peekAgentOutputSchema,
});

export const cosBriefGenerateRpc = defineRpc({
  name: "cos.brief.generate",
  input: briefGenerateInputSchema,
  output: briefGenerateOutputSchema,
});

export const cosSearchAttachmentsRpc = defineRpc({
  name: "cos.attachments.search",
  input: z.object({
    query: z.string().default(""),
  }),
  output: PluginAttachmentSearchPayloadSchema,
});

export const chiefOfStaffAttachmentSource = defineAttachmentSource({
  id: COS_ATTACHMENT_SOURCE_ID,
  title: "幕僚长全局简报",
  icon: "Radar",
  pickerTitle: "附加幕僚长全局简报",
  searchPlaceholder: "搜索全部简报、需关注简报或工作区名称…",
  search: cosSearchAttachmentsRpc,
});
