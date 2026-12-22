import type {
  EntityType,
  FacetBucket,
  LifecycleState,
  PresetCounts,
  SearchFacets,
  SearchFilterState,
  SearchResultItem,
  SortOrder,
  StatusBucket,
  UpdatedRange,
} from "./contract.js";
import { normalizeForMatch, parseSearchQuery } from "./query.js";

const ZH_COLLATOR = new Intl.Collator("zh-Hans-CN");

export const UPDATED_RANGE_MS: Record<UpdatedRange, number> = {
  "24h": 24 * 60 * 60 * 1000,
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
  "90d": 90 * 24 * 60 * 60 * 1000,
};

const UPDATED_ORDER: readonly UpdatedRange[] = ["24h", "7d", "30d", "90d"];
const TYPE_ORDER: readonly { value: EntityType; label: string }[] = [
  { value: "agent", label: "Agent 会话" },
  { value: "workspace", label: "Workspace 工作区" },
];
const STATE_ORDER: readonly { value: LifecycleState; label: string }[] = [
  { value: "active", label: "活跃 Active" },
  { value: "background", label: "后台 Background" },
  { value: "archived", label: "已归档 Archived" },
];
const STATUS_ORDER: readonly { value: StatusBucket; label: string }[] = [
  { value: "running", label: "运行中" },
  { value: "attention", label: "需关注" },
  { value: "error", label: "异常" },
  { value: "idle", label: "空闲/完成" },
];

type OmitDimension =
  | "none"
  | "types"
  | "states"
  | "updated"
  | "projects"
  | "statuses"
  | "providers"
  | "models"
  | "branches";

interface PreparedDoc {
  item: SearchResultItem;
  updatedMs: number;
  createdMs: number;
  projectKeyLower: string;
  projectNameLower: string;
  providerLower: string;
  modelLower: string;
  branchLower: string;
  rawStatusLower: string;
  searchableLower: string;
}

function parseIsoMs(iso: string | null): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function effectiveUpdatedMs(item: SearchResultItem): number {
  const updated = parseIsoMs(item.updatedAt);
  const archived = parseIsoMs(item.archivedAt);
  const created = parseIsoMs(item.createdAt);
  if (item.lifecycle === "archived") {
    const best = Math.max(updated, archived);
    return best > 0 ? best : created;
  }
  return updated > 0 ? updated : archived > 0 ? archived : created;
}

function effectiveCreatedMs(item: SearchResultItem): number {
  const created = parseIsoMs(item.createdAt);
  if (created > 0) return created;
  return effectiveUpdatedMs(item);
}

function prepareDoc(item: SearchResultItem): PreparedDoc {
  const updatedMs = effectiveUpdatedMs(item);
  const createdMs = effectiveCreatedMs(item);
  const searchableLower = normalizeForMatch(
    [
      item.title,
      item.projectName ?? "",
      item.projectKey ?? "",
      item.workspaceName ?? "",
      item.branch ?? "",
      item.provider ?? "",
      item.model ?? "",
      item.id,
      item.latestAgentTitle ?? "",
    ].join(" "),
  );

  return {
    item,
    updatedMs,
    createdMs,
    projectKeyLower: normalizeForMatch(item.projectKey ?? ""),
    projectNameLower: normalizeForMatch(item.projectName ?? ""),
    providerLower: normalizeForMatch(item.provider ?? ""),
    modelLower: normalizeForMatch(item.model ?? ""),
    branchLower: normalizeForMatch(item.branch ?? ""),
    rawStatusLower: normalizeForMatch(item.rawStatus),
    searchableLower,
  };
}

interface LoweredFilters {
  types: readonly EntityType[];
  states: readonly LifecycleState[];
  updatedCutoffMs: number | null;
  projects: readonly string[];
  statuses: readonly string[];
  providers: readonly string[];
  models: readonly string[];
  branches: readonly string[];
  keywords: readonly string[];
}

function lowerFilters(filters: SearchFilterState, nowMs: number): LoweredFilters {
  return {
    types: filters.types,
    states: filters.states,
    updatedCutoffMs: filters.updated ? nowMs - UPDATED_RANGE_MS[filters.updated] : null,
    projects: filters.projects.map(normalizeForMatch),
    statuses: filters.statuses.map(normalizeForMatch),
    providers: filters.providers.map(normalizeForMatch),
    models: filters.models.map(normalizeForMatch),
    branches: filters.branches.map(normalizeForMatch),
    keywords: filters.keywords.map(normalizeForMatch),
  };
}

function matchesPrepared(doc: PreparedDoc, lf: LoweredFilters, omit: OmitDimension): boolean {
  if (omit !== "types" && lf.types.length > 0 && !lf.types.includes(doc.item.entityType)) {
    return false;
  }
  if (omit !== "states" && lf.states.length > 0 && !lf.states.includes(doc.item.lifecycle)) {
    return false;
  }
  if (omit !== "updated" && lf.updatedCutoffMs !== null) {
    if (doc.updatedMs <= 0 || doc.updatedMs < lf.updatedCutoffMs) {
      return false;
    }
  }
  if (omit !== "projects" && lf.projects.length > 0) {
    const matchedProject = lf.projects.some(
      (p) =>
        (doc.projectNameLower && doc.projectNameLower === p) ||
        (doc.projectKeyLower && doc.projectKeyLower === p),
    );
    if (!matchedProject) return false;
  }
  if (omit !== "statuses" && lf.statuses.length > 0) {
    const matchedStatus = lf.statuses.some(
      (st) =>
        doc.item.statusBuckets.includes(st as StatusBucket) ||
        doc.rawStatusLower === st,
    );
    if (!matchedStatus) return false;
  }
  if (omit !== "providers" && lf.providers.length > 0) {
    if (!doc.providerLower || !lf.providers.includes(doc.providerLower)) {
      return false;
    }
  }
  if (omit !== "models" && lf.models.length > 0) {
    if (!doc.modelLower || !lf.models.includes(doc.modelLower)) {
      return false;
    }
  }
  if (omit !== "branches" && lf.branches.length > 0) {
    if (!doc.branchLower || !lf.branches.includes(doc.branchLower)) {
      return false;
    }
  }
  if (lf.keywords.length > 0) {
    for (const kw of lf.keywords) {
      if (!doc.searchableLower.includes(kw)) {
        return false;
      }
    }
  }
  return true;
}

function sortDynamicBuckets(
  counts: Map<string, { label: string; count: number }>,
  selectedValues: readonly string[],
  aliasMap?: ReadonlyMap<string, string>,
): FacetBucket[] {
  const selectedLower = new Set<string>();
  // Ensure selected values appear even if count is 0, resolving known aliases (e.g. projectKey -> projectName)
  // so querying by key does not inject a duplicate ghost 0-count bucket.
  for (const val of selectedValues) {
    const rawKey = normalizeForMatch(val);
    const resolvedKey = aliasMap?.get(rawKey) ?? rawKey;
    selectedLower.add(resolvedKey);
    if (!counts.has(resolvedKey)) {
      counts.set(resolvedKey, { label: val, count: 0 });
    }
  }

  return Array.from(counts.entries())
    .map(([key, entry]) => ({
      value: entry.label,
      label: entry.label,
      count: entry.count,
      _key: key,
    }))
    .sort((a, b) => {
      const aSel = selectedLower.has(a._key) ? 0 : 1;
      const bSel = selectedLower.has(b._key) ? 0 : 1;
      if (aSel !== bSel) return aSel - bSel;
      if (b.count !== a.count) return b.count - a.count;
      return ZH_COLLATOR.compare(a.label, b.label);
    })
    .map(({ value, label, count }) => ({ value, label, count }));
}

function compareDocs(a: PreparedDoc, b: PreparedDoc, sort: SortOrder): number {
  if (sort === "title_asc") {
    const byTitle = ZH_COLLATOR.compare(a.item.title, b.item.title);
    if (byTitle !== 0) return byTitle;
    if (b.updatedMs !== a.updatedMs) return b.updatedMs - a.updatedMs;
    return a.item.id.localeCompare(b.item.id);
  }
  if (sort === "created_desc") {
    if (b.createdMs !== a.createdMs) return b.createdMs - a.createdMs;
    if (b.updatedMs !== a.updatedMs) return b.updatedMs - a.updatedMs;
    return a.item.id.localeCompare(b.item.id);
  }
  if (b.updatedMs !== a.updatedMs) return b.updatedMs - a.updatedMs;
  return a.item.id.localeCompare(b.item.id);
}

/**
 * Shows the honest archived-workspace coverage boundary notice whenever archived workspaces
 * are included in the active search scope; hidden when only active items, only agents,
 * or agent-only dimensions (`provider:`/`model:`) are queried.
 */
export function shouldShowArchivedWorkspaceNotice(filters: SearchFilterState): boolean {
  const includesWorkspace =
    (filters.types.length === 0 || filters.types.includes("workspace")) &&
    filters.providers.length === 0 &&
    filters.models.length === 0;
  const includesArchived = filters.states.length === 0 || filters.states.includes("archived");
  return includesWorkspace && includesArchived;
}

export function computePresetCounts(
  docs: readonly SearchResultItem[],
  nowMs: number = Date.now(),
): PresetCounts {
  const cutoff7d = nowMs - UPDATED_RANGE_MS["7d"];
  let activeAgents = 0;
  let archived7d = 0;
  let attentionOrRunning = 0;

  for (const doc of docs) {
    if (doc.entityType === "agent" && doc.lifecycle === "active") {
      activeAgents += 1;
    }
    if (doc.lifecycle === "archived") {
      const ts = effectiveUpdatedMs(doc);
      if (ts >= cutoff7d) {
        archived7d += 1;
      }
    }
    if (
      doc.lifecycle === "active" &&
      (doc.statusBuckets.includes("running") || doc.statusBuckets.includes("attention"))
    ) {
      attentionOrRunning += 1;
    }
  }

  return {
    all: docs.length,
    activeAgents,
    archived7d,
    attentionOrRunning,
  };
}

export interface ExecuteSearchOptions {
  query: string;
  sort: SortOrder;
  offset: number;
  limit: number;
  nowMs?: number;
}

export interface ExecuteSearchResult {
  items: SearchResultItem[];
  totalMatches: number;
  matchedAgents: number;
  matchedWorkspaces: number;
  hasMore: boolean;
  offset: number;
  limit: number;
  parsed: SearchFilterState;
  facets: SearchFacets;
  presetCounts: PresetCounts;
  showArchivedWorkspaceNotice: boolean;
}

export function executeSearchQuery(
  docs: readonly SearchResultItem[],
  options: ExecuteSearchOptions,
): ExecuteSearchResult {
  const nowMs = options.nowMs ?? Date.now();
  const parsed = parseSearchQuery(options.query);
  const lf = lowerFilters(parsed, nowMs);
  const prepared = docs.map(prepareDoc);

  // Full-match list
  const matched: PreparedDoc[] = [];
  let matchedAgents = 0;
  let matchedWorkspaces = 0;

  // Disjunctive facet accumulators
  const typeCounts = new Map<EntityType, number>([
    ["agent", 0],
    ["workspace", 0],
  ]);
  const stateCounts = new Map<LifecycleState, number>([
    ["active", 0],
    ["background", 0],
    ["archived", 0],
  ]);
  const updatedCounts = new Map<UpdatedRange, number>([
    ["24h", 0],
    ["7d", 0],
    ["30d", 0],
    ["90d", 0],
  ]);
  let updatedAllCount = 0;
  const statusCounts = new Map<StatusBucket, number>([
    ["running", 0],
    ["attention", 0],
    ["error", 0],
    ["idle", 0],
  ]);
  const projectCounts = new Map<string, { label: string; count: number }>();
  const projectKeyAlias = new Map<string, string>();
  const providerCounts = new Map<string, { label: string; count: number }>();
  const modelCounts = new Map<string, { label: string; count: number }>();
  const branchCounts = new Map<string, { label: string; count: number }>();

  for (const doc of prepared) {
    const label = doc.item.projectName || doc.item.projectKey;
    if (label && doc.projectKeyLower) {
      projectKeyAlias.set(doc.projectKeyLower, normalizeForMatch(label));
    }
  }

  const cutoffs = {
    "24h": nowMs - UPDATED_RANGE_MS["24h"],
    "7d": nowMs - UPDATED_RANGE_MS["7d"],
    "30d": nowMs - UPDATED_RANGE_MS["30d"],
    "90d": nowMs - UPDATED_RANGE_MS["90d"],
  };

  for (const doc of prepared) {
    if (matchesPrepared(doc, lf, "none")) {
      matched.push(doc);
      if (doc.item.entityType === "agent") matchedAgents += 1;
      else matchedWorkspaces += 1;
    }

    if (matchesPrepared(doc, lf, "types")) {
      typeCounts.set(doc.item.entityType, (typeCounts.get(doc.item.entityType) ?? 0) + 1);
    }

    if (matchesPrepared(doc, lf, "states")) {
      stateCounts.set(doc.item.lifecycle, (stateCounts.get(doc.item.lifecycle) ?? 0) + 1);
    }

    if (matchesPrepared(doc, lf, "updated")) {
      updatedAllCount += 1;
      if (doc.updatedMs > 0) {
        for (const range of UPDATED_ORDER) {
          if (doc.updatedMs >= cutoffs[range]) {
            updatedCounts.set(range, (updatedCounts.get(range) ?? 0) + 1);
          }
        }
      }
    }

    if (matchesPrepared(doc, lf, "projects")) {
      const label = doc.item.projectName || doc.item.projectKey;
      if (label) {
        const key = normalizeForMatch(label);
        const existing = projectCounts.get(key);
        if (existing) existing.count += 1;
        else projectCounts.set(key, { label, count: 1 });
      }
    }

    if (matchesPrepared(doc, lf, "statuses")) {
      for (const bucket of doc.item.statusBuckets) {
        statusCounts.set(bucket, (statusCounts.get(bucket) ?? 0) + 1);
      }
    }

    if (matchesPrepared(doc, lf, "providers") && doc.item.provider) {
      const key = doc.providerLower;
      const existing = providerCounts.get(key);
      if (existing) existing.count += 1;
      else providerCounts.set(key, { label: doc.item.provider, count: 1 });
    }

    if (matchesPrepared(doc, lf, "models") && doc.item.model) {
      const key = doc.modelLower;
      const existing = modelCounts.get(key);
      if (existing) existing.count += 1;
      else modelCounts.set(key, { label: doc.item.model, count: 1 });
    }

    if (matchesPrepared(doc, lf, "branches") && doc.item.branch) {
      const key = doc.branchLower;
      const existing = branchCounts.get(key);
      if (existing) existing.count += 1;
      else branchCounts.set(key, { label: doc.item.branch, count: 1 });
    }
  }

  matched.sort((a, b) => compareDocs(a, b, options.sort));

  const safeOffset = Math.max(0, options.offset);
  const safeLimit = Math.max(1, options.limit);
  const pageItems = matched.slice(safeOffset, safeOffset + safeLimit).map((d) => d.item);
  const hasMore = safeOffset + pageItems.length < matched.length;

  const facets: SearchFacets = {
    types: TYPE_ORDER.map((t) => ({
      value: t.value,
      label: t.label,
      count: typeCounts.get(t.value) ?? 0,
    })),
    states: STATE_ORDER.map((s) => ({
      value: s.value,
      label: s.label,
      count: stateCounts.get(s.value) ?? 0,
    })),
    updated: UPDATED_ORDER.map((u) => ({
      value: u,
      label: u,
      count: updatedCounts.get(u) ?? 0,
    })),
    updatedAllCount,
    projects: sortDynamicBuckets(projectCounts, parsed.projects, projectKeyAlias),
    statuses: STATUS_ORDER.map((s) => ({
      value: s.value,
      label: s.label,
      count: statusCounts.get(s.value) ?? 0,
    })),
    providers: sortDynamicBuckets(providerCounts, parsed.providers),
    models: sortDynamicBuckets(modelCounts, parsed.models),
    branches: sortDynamicBuckets(branchCounts, parsed.branches),
  };

  return {
    items: pageItems,
    totalMatches: matched.length,
    matchedAgents,
    matchedWorkspaces,
    hasMore,
    offset: safeOffset,
    limit: safeLimit,
    parsed,
    facets,
    presetCounts: computePresetCounts(docs, nowMs),
    showArchivedWorkspaceNotice: shouldShowArchivedWorkspaceNotice(parsed),
  };
}
