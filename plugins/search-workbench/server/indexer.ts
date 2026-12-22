import path from "node:path";
import type {
  IndexStats,
  LifecycleState,
  SearchResultItem,
  SortOrder,
  StatusBucket,
} from "../shared/contract.js";
import { executeSearchQuery, type ExecuteSearchResult } from "../shared/filter.js";
import type { ArchivedWorkspaceRecord, ArchivedWorkspaceStore } from "./storage.js";

const PAGE_LIMIT = 200;
const MAX_WORKSPACE_PAGES = 100;
const MAX_AGENT_PAGES = 200;
const DEFAULT_TTL_MS = 30_000;
const DEFAULT_SOFT_DIRTY_COOLDOWN_MS = 3_000;

export interface PaseoSearchApiLike {
  workspaces: {
    list: (options: {
      includeBackground?: boolean;
      filter?: { includeBackground?: boolean };
      page?: { limit: number; cursor?: string };
    }) => Promise<{
      entries: ReadonlyArray<unknown>;
      pageInfo: { hasMore: boolean; nextCursor?: string | null };
    }>;
  };
  agents: {
    list: (options: {
      includeBackground?: boolean;
      filter?: { includeArchived?: boolean; includeBackground?: boolean };
      page?: { limit: number; cursor?: string };
    }) => Promise<{
      entries: ReadonlyArray<unknown>;
      pageInfo: { hasMore: boolean; nextCursor?: string | null };
    }>;
  };
}

export interface CachedWorkspaceMeta {
  id: string;
  name: string | null;
  projectId: string | null;
  projectName: string | null;
  branch: string | null;
}

interface IndexSnapshot {
  docs: SearchResultItem[];
  stats: IndexStats;
  workspaceMetaById: Map<string, CachedWorkspaceMeta>;
  builtAtMs: number;
  version: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asBoolean(value: unknown): boolean {
  return value === true;
}

function parseIsoMs(iso: string | null): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function deriveAgentStatusBuckets(
  rawStatus: string,
  requiresAttention: boolean,
): StatusBucket[] {
  const lower = rawStatus.toLowerCase();
  const buckets: StatusBucket[] = [];
  if (lower === "running" || lower === "initializing") {
    buckets.push("running");
  }
  if (requiresAttention) {
    buckets.push("attention");
  }
  if (lower === "error") {
    buckets.push("error");
  }
  if ((lower === "idle" || lower === "closed" || buckets.length === 0) && !requiresAttention) {
    if (!buckets.includes("idle") && buckets.length === 0) {
      buckets.push("idle");
    }
  }
  return buckets;
}

function deriveWorkspaceStatusBuckets(rawStatus: string): {
  buckets: StatusBucket[];
  requiresAttention: boolean;
} {
  const lower = rawStatus.toLowerCase();
  if (lower === "running" || lower === "waiting") {
    return { buckets: ["running"], requiresAttention: false };
  }
  if (lower === "attention" || lower === "needs_input") {
    return { buckets: ["attention"], requiresAttention: true };
  }
  if (lower === "failed" || lower === "error") {
    return { buckets: ["error"], requiresAttention: false };
  }
  return { buckets: ["idle"], requiresAttention: false };
}

function fallbackBasename(cwd: string | null): string | null {
  if (!cwd) return null;
  const cleaned = cwd.replace(/[\\/]+$/, "");
  if (!cleaned) return null;
  const base = path.basename(cleaned);
  return base || null;
}

interface RawLiveWorkspace {
  id: string;
  name: string;
  projectKey: string | null;
  projectName: string | null;
  branch: string | null;
  rawStatus: string;
  background: boolean;
  createdAt: string | null;
  updatedAt: string | null;
}

interface RawAgentRecord {
  id: string;
  title: string;
  provider: string | null;
  model: string | null;
  rawStatus: string;
  workspaceId: string | null;
  workspaceName: string | null;
  projectKey: string | null;
  projectName: string | null;
  branch: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  archivedAt: string | null;
  background: boolean;
  requiresAttention: boolean;
  attentionReason: string | null;
}

function parseWorkspaceEntry(raw: unknown): RawLiveWorkspace | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = asNonEmptyString(rec.id);
  if (!id) return null;

  const gitRuntime = asRecord(rec.gitRuntime);
  const title = asNonEmptyString(rec.title);
  const name =
    title ??
    asNonEmptyString(rec.name) ??
    fallbackBasename(asNonEmptyString(rec.workspaceDirectory)) ??
    id;
  const branch =
    asNonEmptyString(rec.branch) ??
    asNonEmptyString(gitRuntime?.currentBranch) ??
    null;
  const projectKey = asNonEmptyString(rec.projectId);
  const projectName =
    asNonEmptyString(rec.projectCustomName) ??
    asNonEmptyString(rec.projectDisplayName) ??
    projectKey;
  const rawStatus = asNonEmptyString(rec.status) ?? "done";
  const createdAt = asNonEmptyString(rec.createdAt);
  const updatedAt =
    asNonEmptyString(rec.activityAt) ??
    asNonEmptyString(rec.updatedAt) ??
    asNonEmptyString(rec.lastUserMessageAt) ??
    createdAt;

  return {
    id,
    name,
    projectKey,
    projectName,
    branch,
    rawStatus,
    background: asBoolean(rec.background),
    createdAt,
    updatedAt,
  };
}

function parseAgentEntry(raw: unknown): RawAgentRecord | null {
  const entry = asRecord(raw);
  if (!entry) return null;
  const agent = asRecord(entry.agent) ?? entry;
  const id = asNonEmptyString(agent.id);
  if (!id) return null;

  const project = asRecord(entry.project);
  const checkout = asRecord(project?.checkout);
  const cwd = asNonEmptyString(agent.cwd);

  const projectKey = asNonEmptyString(project?.projectKey);
  const projectName = asNonEmptyString(project?.projectName) ?? projectKey;
  const workspaceName = asNonEmptyString(project?.workspaceName) ?? fallbackBasename(cwd);
  const branch = asNonEmptyString(checkout?.currentBranch);

  const title =
    asNonEmptyString(agent.title) ??
    (workspaceName ? `${workspaceName} · ${id.slice(0, 8)}` : id);
  const createdAt = asNonEmptyString(agent.createdAt);
  const archivedAt = asNonEmptyString(agent.archivedAt);
  const rawUpdated =
    asNonEmptyString(agent.updatedAt) ??
    asNonEmptyString(agent.lastUserMessageAt) ??
    archivedAt ??
    createdAt;
  const updatedAt =
    archivedAt && parseIsoMs(archivedAt) > parseIsoMs(rawUpdated)
      ? archivedAt
      : rawUpdated;

  return {
    id,
    title,
    provider: asNonEmptyString(agent.provider),
    model: asNonEmptyString(agent.model),
    rawStatus: asNonEmptyString(agent.status) ?? "idle",
    workspaceId: asNonEmptyString(agent.workspaceId),
    workspaceName,
    projectKey,
    projectName,
    branch,
    createdAt,
    updatedAt,
    archivedAt: asNonEmptyString(agent.archivedAt),
    background: asBoolean(agent.background),
    requiresAttention: asBoolean(agent.requiresAttention),
    attentionReason: asNonEmptyString(agent.attentionReason),
  };
}

async function fetchAllWorkspaces(paseo: PaseoSearchApiLike): Promise<RawLiveWorkspace[]> {
  const listFn = paseo.workspaces?.list;
  if (typeof listFn !== "function") {
    throw new Error("当前 Paseo 宿主机未暴露 workspaces.list 接口。");
  }

  const results: RawLiveWorkspace[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < MAX_WORKSPACE_PAGES; page += 1) {
    const response = await listFn.call(paseo.workspaces, {
      includeBackground: true,
      filter: { includeBackground: true },
      page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
    });

    for (const raw of response?.entries ?? []) {
      const parsed = parseWorkspaceEntry(raw);
      if (parsed && !seenIds.has(parsed.id)) {
        seenIds.add(parsed.id);
        results.push(parsed);
      }
    }

    const nextCursor = response?.pageInfo?.nextCursor ?? null;
    if (!response?.pageInfo?.hasMore || !nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    if (page === MAX_WORKSPACE_PAGES - 1) {
      console.warn(
        `[search-workbench] workspaces.list reached page cap (${MAX_WORKSPACE_PAGES}); results truncated at ${results.length}.`,
      );
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return results;
}

async function fetchAllAgents(paseo: PaseoSearchApiLike): Promise<RawAgentRecord[]> {
  const listFn = paseo.agents?.list;
  if (typeof listFn !== "function") {
    throw new Error("当前 Paseo 宿主机未暴露 agents.list 接口。");
  }

  const results: RawAgentRecord[] = [];
  const seenIds = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < MAX_AGENT_PAGES; page += 1) {
    const response = await listFn.call(paseo.agents, {
      includeBackground: true,
      filter: {
        includeArchived: true,
        includeBackground: true,
      },
      page: { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
    });

    for (const raw of response?.entries ?? []) {
      const parsed = parseAgentEntry(raw);
      if (parsed && !seenIds.has(parsed.id)) {
        seenIds.add(parsed.id);
        results.push(parsed);
      }
    }

    const nextCursor = response?.pageInfo?.nextCursor ?? null;
    if (!response?.pageInfo?.hasMore || !nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    if (page === MAX_AGENT_PAGES - 1) {
      console.warn(
        `[search-workbench] agents.list reached page cap (${MAX_AGENT_PAGES}); results truncated at ${results.length}.`,
      );
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return results;
}

interface WorkspaceAgentRollup {
  count: number;
  latestAgentId: string | null;
  latestAgentTitle: string | null;
  latestUpdatedMs: number;
  latestUpdatedIso: string | null;
  earliestCreatedMs: number;
  earliestCreatedIso: string | null;
  latestArchivedMs: number;
  latestArchivedIso: string | null;
  hasError: boolean;
  projectKey: string | null;
  projectName: string | null;
  workspaceName: string | null;
  branch: string | null;
}

export class SearchIndexService {
  private snapshot: IndexSnapshot | null = null;
  private dirtyVersion = 1;
  private softDirtyPending = false;
  private inflightBuild: Promise<IndexSnapshot> | null = null;
  private readonly archiveStore: ArchivedWorkspaceStore;
  private readonly ttlMs: number;
  private readonly softDirtyCooldownMs: number;
  private readonly now: () => number;

  constructor(options: {
    archiveStore: ArchivedWorkspaceStore;
    ttlMs?: number;
    softDirtyCooldownMs?: number;
    now?: () => number;
  }) {
    this.archiveStore = options.archiveStore;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.softDirtyCooldownMs = options.softDirtyCooldownMs ?? DEFAULT_SOFT_DIRTY_COOLDOWN_MS;
    this.now = options.now ?? (() => Date.now());
  }

  markDirty(): void {
    this.dirtyVersion += 1;
    this.softDirtyPending = false;
  }

  /**
   * Marks the index stale for high-frequency turn/permission events while honoring a short
   * cooldown (`softDirtyCooldownMs`) so concurrent active turns do not thrash full rebuilds.
   */
  markSoftDirty(): void {
    this.softDirtyPending = true;
  }

  lookupCachedWorkspace(workspaceId: string): CachedWorkspaceMeta | null {
    return this.snapshot?.workspaceMetaById.get(workspaceId) ?? null;
  }

  private isSnapshotFresh(minVersion: number = this.dirtyVersion): boolean {
    if (!this.snapshot) return false;
    if (this.snapshot.version < minVersion) return false;
    const ageMs = this.now() - this.snapshot.builtAtMs;
    if (ageMs > this.ttlMs) return false;
    if (this.softDirtyPending && ageMs >= this.softDirtyCooldownMs) return false;
    return true;
  }

  async ensureSnapshot(
    paseo: PaseoSearchApiLike,
    forceRefresh: boolean = false,
  ): Promise<IndexSnapshot> {
    if (forceRefresh) {
      this.dirtyVersion += 1;
    }
    const targetVersion = this.dirtyVersion;

    if (!forceRefresh && this.isSnapshotFresh(targetVersion) && this.snapshot) {
      return this.snapshot;
    }

    if (this.inflightBuild) {
      const awaited = await this.inflightBuild;
      if (awaited.version >= targetVersion && (!forceRefresh || awaited.version === this.dirtyVersion)) {
        return awaited;
      }
      // A newer invalidation or forceRefresh arrived while the previous build was in flight.
      if (this.inflightBuild) {
        return this.inflightBuild;
      }
    }

    const startVersion = this.dirtyVersion;
    this.softDirtyPending = false;
    const buildPromise = this.buildSnapshot(paseo, startVersion).finally(() => {
      if (this.inflightBuild === buildPromise) {
        this.inflightBuild = null;
      }
    });
    this.inflightBuild = buildPromise;
    return buildPromise;
  }

  private async buildSnapshot(
    paseo: PaseoSearchApiLike,
    startVersion: number,
  ): Promise<IndexSnapshot> {
    const [liveWorkspaces, agents, hookArchived] = await Promise.all([
      fetchAllWorkspaces(paseo),
      fetchAllAgents(paseo),
      this.archiveStore.listRecords(),
    ]);

    const liveWorkspaceMap = new Map<string, RawLiveWorkspace>();
    for (const ws of liveWorkspaces) {
      liveWorkspaceMap.set(ws.id, ws);
    }

    const hookArchivedMap = new Map<string, ArchivedWorkspaceRecord>();
    for (const rec of hookArchived) {
      hookArchivedMap.set(rec.id, rec);
    }

    const rollupByWorkspaceId = new Map<string, WorkspaceAgentRollup>();
    for (const agent of agents) {
      if (!agent.workspaceId) continue;
      const updatedMs = parseIsoMs(agent.updatedAt ?? agent.archivedAt ?? agent.createdAt);
      const createdMs = parseIsoMs(agent.createdAt ?? agent.updatedAt);
      const archivedMs = parseIsoMs(agent.archivedAt);

      let rollup = rollupByWorkspaceId.get(agent.workspaceId);
      if (!rollup) {
        rollup = {
          count: 0,
          latestAgentId: null,
          latestAgentTitle: null,
          latestUpdatedMs: -1,
          latestUpdatedIso: null,
          earliestCreatedMs: Number.POSITIVE_INFINITY,
          earliestCreatedIso: null,
          latestArchivedMs: -1,
          latestArchivedIso: null,
          hasError: false,
          projectKey: null,
          projectName: null,
          workspaceName: null,
          branch: null,
        };
        rollupByWorkspaceId.set(agent.workspaceId, rollup);
      }

      rollup.count += 1;
      if (agent.rawStatus.toLowerCase() === "error") rollup.hasError = true;
      if (!rollup.projectKey && agent.projectKey) rollup.projectKey = agent.projectKey;
      if (!rollup.projectName && agent.projectName) rollup.projectName = agent.projectName;
      if (!rollup.workspaceName && agent.workspaceName) rollup.workspaceName = agent.workspaceName;
      if (!rollup.branch && agent.branch) rollup.branch = agent.branch;

      if (updatedMs >= rollup.latestUpdatedMs) {
        rollup.latestUpdatedMs = updatedMs;
        rollup.latestUpdatedIso = agent.updatedAt ?? agent.archivedAt ?? agent.createdAt;
        rollup.latestAgentId = agent.id;
        rollup.latestAgentTitle = agent.title;
        if (agent.projectKey) rollup.projectKey = agent.projectKey;
        if (agent.projectName) rollup.projectName = agent.projectName;
        if (agent.workspaceName) rollup.workspaceName = agent.workspaceName;
        if (agent.branch) rollup.branch = agent.branch;
      }
      if (createdMs > 0 && createdMs < rollup.earliestCreatedMs) {
        rollup.earliestCreatedMs = createdMs;
        rollup.earliestCreatedIso = agent.createdAt;
      }
      if (archivedMs > rollup.latestArchivedMs && agent.archivedAt) {
        rollup.latestArchivedMs = archivedMs;
        rollup.latestArchivedIso = agent.archivedAt;
      }
    }

    const docs: SearchResultItem[] = [];
    const workspaceMetaById = new Map<string, CachedWorkspaceMeta>();

    // 1. Live & background workspaces
    for (const ws of liveWorkspaces) {
      const rollup = rollupByWorkspaceId.get(ws.id);
      const { buckets, requiresAttention } = deriveWorkspaceStatusBuckets(ws.rawStatus);
      const lifecycle: LifecycleState = ws.background ? "background" : "active";

      workspaceMetaById.set(ws.id, {
        id: ws.id,
        name: ws.name,
        projectId: ws.projectKey,
        projectName: ws.projectName,
        branch: ws.branch,
      });

      docs.push({
        id: ws.id,
        entityType: "workspace",
        lifecycle,
        title: ws.name,
        projectKey: ws.projectKey,
        projectName: ws.projectName,
        workspaceId: ws.id,
        workspaceName: ws.name,
        branch: ws.branch,
        provider: null,
        model: null,
        rawStatus: ws.rawStatus,
        statusBuckets: buckets,
        requiresAttention,
        attentionReason: requiresAttention ? ws.rawStatus : null,
        createdAt: ws.createdAt,
        updatedAt: ws.updatedAt ?? rollup?.latestUpdatedIso ?? ws.createdAt,
        archivedAt: null,
        latestAgentId: rollup?.latestAgentId ?? null,
        latestAgentTitle: rollup?.latestAgentTitle ?? null,
        agentCount: rollup?.count ?? 0,
        archiveSource: "live",
      });
    }

    // 2. Archived workspaces synthesized from archived agents + merged with hook-captured records
    const archivedWorkspaceIds = new Set<string>();
    for (const wsId of rollupByWorkspaceId.keys()) {
      if (!liveWorkspaceMap.has(wsId)) archivedWorkspaceIds.add(wsId);
    }
    for (const wsId of hookArchivedMap.keys()) {
      if (!liveWorkspaceMap.has(wsId)) archivedWorkspaceIds.add(wsId);
    }

    let archivedWorkspaceCount = 0;
    for (const wsId of archivedWorkspaceIds) {
      const rollup = rollupByWorkspaceId.get(wsId);
      const hookRec = hookArchivedMap.get(wsId);
      archivedWorkspaceCount += 1;

      const title =
        hookRec?.name ??
        rollup?.workspaceName ??
        hookRec?.cwdName ??
        fallbackBasename(hookRec?.cwd ?? null) ??
        wsId;
      const projectKey = hookRec?.projectId ?? rollup?.projectKey ?? null;
      const projectName = hookRec?.projectName ?? rollup?.projectName ?? projectKey;
      const branch = hookRec?.branch ?? rollup?.branch ?? null;
      const archivedAt =
        hookRec?.archivedAt ??
        rollup?.latestArchivedIso ??
        rollup?.latestUpdatedIso ??
        hookRec?.capturedAt ??
        null;
      const rollupUpdatedIso = rollup?.latestUpdatedIso ?? null;
      const updatedAt =
        parseIsoMs(archivedAt) >= parseIsoMs(rollupUpdatedIso)
          ? (archivedAt ?? rollupUpdatedIso)
          : rollupUpdatedIso;
      const createdAt = rollup?.earliestCreatedIso ?? archivedAt;
      const rawStatus = rollup?.hasError ? "failed" : "done";
      const { buckets, requiresAttention } = deriveWorkspaceStatusBuckets(rawStatus);

      workspaceMetaById.set(wsId, {
        id: wsId,
        name: title,
        projectId: projectKey,
        projectName,
        branch,
      });

      docs.push({
        id: wsId,
        entityType: "workspace",
        lifecycle: "archived",
        title,
        projectKey,
        projectName,
        workspaceId: wsId,
        workspaceName: title,
        branch,
        provider: null,
        model: null,
        rawStatus,
        statusBuckets: buckets,
        requiresAttention,
        attentionReason: null,
        createdAt,
        updatedAt,
        archivedAt,
        latestAgentId: rollup?.latestAgentId ?? null,
        latestAgentTitle: rollup?.latestAgentTitle ?? null,
        agentCount: rollup?.count ?? 0,
        archiveSource: rollup ? "agent_derived" : "hook_recorded",
      });
    }

    // 3. All agents (active, background, archived)
    for (const agent of agents) {
      const liveWs = agent.workspaceId ? liveWorkspaceMap.get(agent.workspaceId) : undefined;
      const hookWs = agent.workspaceId ? hookArchivedMap.get(agent.workspaceId) : undefined;

      const lifecycle: LifecycleState = agent.archivedAt
        ? "archived"
        : agent.background
          ? "background"
          : "active";
      const projectKey = agent.projectKey ?? liveWs?.projectKey ?? hookWs?.projectId ?? null;
      const projectName = agent.projectName ?? liveWs?.projectName ?? hookWs?.projectName ?? projectKey;
      const workspaceName = agent.workspaceName ?? liveWs?.name ?? hookWs?.name ?? null;
      const branch = agent.branch ?? liveWs?.branch ?? hookWs?.branch ?? null;
      const statusBuckets = deriveAgentStatusBuckets(agent.rawStatus, agent.requiresAttention);

      docs.push({
        id: agent.id,
        entityType: "agent",
        lifecycle,
        title: agent.title,
        projectKey,
        projectName,
        workspaceId: agent.workspaceId,
        workspaceName,
        branch,
        provider: agent.provider,
        model: agent.model,
        rawStatus: agent.rawStatus,
        statusBuckets,
        requiresAttention: agent.requiresAttention,
        attentionReason: agent.attentionReason,
        createdAt: agent.createdAt,
        updatedAt: agent.updatedAt,
        archivedAt: agent.archivedAt,
        latestAgentId: null,
        latestAgentTitle: null,
        agentCount: 0,
        archiveSource: "live",
      });
    }

    const builtAtMs = this.now();
    const workspaceCount = liveWorkspaces.length + archivedWorkspaceCount;
    const stats: IndexStats = {
      totalCount: docs.length,
      agentCount: agents.length,
      workspaceCount,
      archivedWorkspaceCount,
      indexedAt: new Date(builtAtMs).toISOString(),
    };

    const nextSnapshot: IndexSnapshot = {
      docs,
      stats,
      workspaceMetaById,
      builtAtMs,
      version: startVersion,
    };
    this.snapshot = nextSnapshot;
    return nextSnapshot;
  }

  async query(
    paseo: PaseoSearchApiLike,
    input: { query: string; sort: SortOrder; offset: number; limit: number },
  ): Promise<ExecuteSearchResult & { indexStats: IndexStats }> {
    const snap = await this.ensureSnapshot(paseo, false);
    const result = executeSearchQuery(snap.docs, {
      query: input.query,
      sort: input.sort,
      offset: input.offset,
      limit: input.limit,
      nowMs: this.now(),
    });
    return {
      ...result,
      indexStats: snap.stats,
    };
  }

  async refresh(paseo: PaseoSearchApiLike): Promise<{ indexStats: IndexStats }> {
    const snap = await this.ensureSnapshot(paseo, true);
    return { indexStats: snap.stats };
  }
}
