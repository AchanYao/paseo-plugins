import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const WORKBENCH_SCREEN_ID = "workbench";
export const ACTION_OPEN_WORKBENCH_ID = "open-workbench";
export const DEFAULT_KEYBINDING_COMBO = "Mod+Alt+F";
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;
export const MAX_SAVED_VIEWS = 50;

export const entityTypeSchema = z.enum(["agent", "workspace"]);
export type EntityType = z.infer<typeof entityTypeSchema>;

export const lifecycleStateSchema = z.enum(["active", "background", "archived"]);
export type LifecycleState = z.infer<typeof lifecycleStateSchema>;

export const updatedRangeSchema = z.enum(["24h", "7d", "30d", "90d"]);
export type UpdatedRange = z.infer<typeof updatedRangeSchema>;

export const statusBucketSchema = z.enum(["running", "attention", "error", "idle"]);
export type StatusBucket = z.infer<typeof statusBucketSchema>;

export const sortOrderSchema = z.enum(["updated_desc", "created_desc", "title_asc"]);
export type SortOrder = z.infer<typeof sortOrderSchema>;

export const searchFilterStateSchema = z.object({
  types: z.array(entityTypeSchema).default([]),
  states: z.array(lifecycleStateSchema).default([]),
  updated: updatedRangeSchema.nullable().default(null),
  projects: z.array(z.string()).default([]),
  statuses: z.array(z.string()).default([]),
  providers: z.array(z.string()).default([]),
  models: z.array(z.string()).default([]),
  branches: z.array(z.string()).default([]),
  keywords: z.array(z.string()).default([]),
});
export type SearchFilterState = z.infer<typeof searchFilterStateSchema>;

export const searchResultItemSchema = z.object({
  id: z.string(),
  entityType: entityTypeSchema,
  lifecycle: lifecycleStateSchema,
  title: z.string(),
  projectKey: z.string().nullable(),
  projectName: z.string().nullable(),
  workspaceId: z.string().nullable(),
  workspaceName: z.string().nullable(),
  branch: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  rawStatus: z.string(),
  statusBuckets: z.array(statusBucketSchema),
  requiresAttention: z.boolean(),
  attentionReason: z.string().nullable(),
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  archivedAt: z.string().nullable(),
  latestAgentId: z.string().nullable(),
  latestAgentTitle: z.string().nullable(),
  agentCount: z.number().int().nonnegative(),
  archiveSource: z.enum(["live", "agent_derived", "hook_recorded"]).nullable(),
});
export type SearchResultItem = z.infer<typeof searchResultItemSchema>;

export const facetBucketSchema = z.object({
  value: z.string(),
  label: z.string(),
  count: z.number().int().nonnegative(),
});
export type FacetBucket = z.infer<typeof facetBucketSchema>;

export const searchFacetsSchema = z.object({
  types: z.array(facetBucketSchema),
  states: z.array(facetBucketSchema),
  updated: z.array(facetBucketSchema),
  updatedAllCount: z.number().int().nonnegative(),
  projects: z.array(facetBucketSchema),
  statuses: z.array(facetBucketSchema),
  providers: z.array(facetBucketSchema),
  models: z.array(facetBucketSchema),
  branches: z.array(facetBucketSchema),
});
export type SearchFacets = z.infer<typeof searchFacetsSchema>;

export const presetCountsSchema = z.object({
  all: z.number().int().nonnegative(),
  activeAgents: z.number().int().nonnegative(),
  archived7d: z.number().int().nonnegative(),
  attentionOrRunning: z.number().int().nonnegative(),
});
export type PresetCounts = z.infer<typeof presetCountsSchema>;

export const indexStatsSchema = z.object({
  totalCount: z.number().int().nonnegative(),
  agentCount: z.number().int().nonnegative(),
  workspaceCount: z.number().int().nonnegative(),
  archivedWorkspaceCount: z.number().int().nonnegative(),
  indexedAt: z.string(),
});
export type IndexStats = z.infer<typeof indexStatsSchema>;

export const savedViewSchema = z.object({
  id: z.string().min(1).max(80),
  name: z.string().min(1).max(60),
  query: z.string().max(500),
  sort: sortOrderSchema.default("updated_desc"),
  builtin: z.boolean().default(false),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SavedView = z.infer<typeof savedViewSchema>;

export interface BuiltinPresetView {
  readonly id: string;
  readonly name: string;
  readonly compactName: string;
  readonly query: string;
  readonly sort: SortOrder;
  readonly countKey: keyof PresetCounts;
}

export const BUILTIN_PRESET_VIEWS: readonly BuiltinPresetView[] = [
  {
    id: "preset:all",
    name: "全部记录",
    compactName: "全部",
    query: "",
    sort: "updated_desc",
    countKey: "all",
  },
  {
    id: "preset:active",
    name: "活跃会话",
    compactName: "活跃",
    query: "type:agent state:active",
    sort: "updated_desc",
    countKey: "activeAgents",
  },
  {
    id: "preset:archived-7d",
    name: "最近 7 天已归档",
    compactName: "近7天归档",
    query: "state:archived updated:7d",
    sort: "updated_desc",
    countKey: "archived7d",
  },
  {
    id: "preset:attention",
    name: "运行中 / 需关注",
    compactName: "运行·需关注",
    query: "state:active status:running status:attention",
    sort: "updated_desc",
    countKey: "attentionOrRunning",
  },
] as const;

export const searchQueryRpc = defineRpc({
  name: "search.query",
  input: z.object({
    query: z.string().max(500).default(""),
    sort: sortOrderSchema.default("updated_desc"),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  }),
  output: z.object({
    items: z.array(searchResultItemSchema),
    totalMatches: z.number().int().nonnegative(),
    matchedAgents: z.number().int().nonnegative(),
    matchedWorkspaces: z.number().int().nonnegative(),
    hasMore: z.boolean(),
    offset: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
    parsed: searchFilterStateSchema,
    facets: searchFacetsSchema,
    presetCounts: presetCountsSchema,
    indexStats: indexStatsSchema,
    showArchivedWorkspaceNotice: z.boolean(),
  }),
});

export const searchRefreshRpc = defineRpc({
  name: "search.refresh",
  input: z.object({}),
  output: z.object({
    indexStats: indexStatsSchema,
  }),
});

export const searchViewsListRpc = defineRpc({
  name: "search.views.list",
  input: z.object({}),
  output: z.object({
    views: z.array(savedViewSchema),
  }),
});

export const searchViewsSaveRpc = defineRpc({
  name: "search.views.save",
  input: z.object({
    id: z.string().min(1).max(80).optional(),
    name: z.string().trim().min(1).max(60),
    query: z.string().max(500),
    sort: sortOrderSchema.default("updated_desc"),
  }),
  output: z.object({
    view: savedViewSchema,
    views: z.array(savedViewSchema),
  }),
});

export const searchViewsDeleteRpc = defineRpc({
  name: "search.views.delete",
  input: z.object({
    id: z.string().min(1).max(80),
  }),
  output: z.object({
    deletedId: z.string(),
    views: z.array(savedViewSchema),
  }),
});
