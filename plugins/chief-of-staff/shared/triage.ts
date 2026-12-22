import {
  DEFAULT_STALLED_THRESHOLD_MINUTES,
  PARENT_AGENT_ID_LABEL,
  TRIAGE_BUCKETS,
  TRIAGE_BUCKET_LABELS,
  TRIAGE_BUCKET_ORDER,
  type AgentTokenUsage,
  type BucketCounts,
  type FleetSnapshot,
  type PendingPermissionSummary,
  type TriageBucket,
  type TriagedAgent,
} from "./contract.js";

export interface RawPermissionLike {
  id?: string | null;
  title?: string | null;
  name?: string | null;
  toolName?: string | null;
  kind?: string | null;
  description?: string | null;
}

export interface RawUsageLike {
  inputTokens?: number | null;
  cachedInputTokens?: number | null;
  outputTokens?: number | null;
  totalCostUsd?: number | null;
  contextWindowUsedTokens?: number | null;
  contextWindowMaxTokens?: number | null;
}

export interface RawAgentInput {
  id: string;
  title?: string | null;
  provider?: string | null;
  model?: string | null;
  status?: string | null;
  workspaceId?: string | null;
  parentAgentId?: string | null;
  labels?: Readonly<Record<string, string>> | null;
  requiresAttention?: boolean | null;
  attentionReason?: "finished" | "error" | "permission" | null;
  attentionTimestamp?: string | null;
  pendingPermissions?: readonly RawPermissionLike[] | null;
  lastError?: string | null;
  background?: boolean | null;
  archivedAt?: string | null;
  waitingOn?: number | null;
  backgroundWork?: { count?: number | null; runningCount?: number | null } | null;
  activeTurn?: { turnId?: string | null; startedAt?: string | null } | null;
  lastUsage?: RawUsageLike | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  lastUserMessageAt?: string | null;
  lastActivityAt?: string | null;
}

export interface RawWorkspaceInput {
  id: string;
  name?: string | null;
  title?: string | null;
  branch?: string | null;
  projectDisplayName?: string | null;
}

export interface AgentTreeNode {
  agent: TriagedAgent;
  children: AgentTreeNode[];
  highestBucket: TriageBucket;
  attentionCount: number;
  activeCount: number;
}

export interface TriageOptions {
  nowMs?: number;
  stalledThresholdMinutes?: number;
  includeBackground?: boolean;
  includeIdle?: boolean;
  workspaceId?: string;
  rootAgentId?: string;
  truncated?: boolean;
}

export interface BriefFormatOptions {
  maxAgentsPerBucket?: number;
  includeIdle?: boolean;
  attentionOnly?: boolean;
  scopeLabel?: string;
  peekSummaries?: Readonly<Record<string, string>>;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function nonNegativeNumber(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

export function parseTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function extractParentAgentId(agent: Pick<RawAgentInput, "id" | "labels" | "parentAgentId">): string | null {
  const fromLabel = nonEmptyString(agent.labels?.[PARENT_AGENT_ID_LABEL]);
  const candidate = fromLabel ?? nonEmptyString(agent.parentAgentId);
  if (!candidate || candidate === agent.id) return null;
  return candidate;
}

export function normalizeTokenUsage(raw: RawUsageLike | null | undefined): AgentTokenUsage {
  const inputTokens = nonNegativeNumber(raw?.inputTokens);
  const cachedInputTokens = nonNegativeNumber(raw?.cachedInputTokens);
  const outputTokens = nonNegativeNumber(raw?.outputTokens);
  const totalCostUsd = nonNegativeNumber(raw?.totalCostUsd);
  const contextWindowUsedTokens = nonNegativeNumber(raw?.contextWindowUsedTokens);
  const contextWindowMaxTokens = nonNegativeNumber(raw?.contextWindowMaxTokens);

  let totalTokens: number | null = null;
  if (inputTokens !== null || outputTokens !== null) {
    totalTokens = (inputTokens ?? 0) + (outputTokens ?? 0);
  }

  let contextUsagePercent: number | null = null;
  if (contextWindowUsedTokens !== null && contextWindowMaxTokens !== null && contextWindowMaxTokens > 0) {
    const rawPct = Math.round((contextWindowUsedTokens / contextWindowMaxTokens) * 100);
    contextUsagePercent = Math.max(0, Math.min(100, rawPct));
  }

  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    totalTokens,
    totalCostUsd,
    contextWindowUsedTokens,
    contextWindowMaxTokens,
    contextUsagePercent,
  };
}

export function normalizePendingPermissions(
  list: readonly RawPermissionLike[] | null | undefined,
): PendingPermissionSummary[] {
  if (!Array.isArray(list) || list.length === 0) return [];
  return list.map((item, idx) => {
    const id = nonEmptyString(item?.id) ?? `perm_${idx + 1}`;
    const toolName = nonEmptyString(item?.toolName) ?? nonEmptyString(item?.name);
    const title = nonEmptyString(item?.title) ?? toolName ?? nonEmptyString(item?.kind) ?? "权限审批请求";
    const description = nonEmptyString(item?.description);
    return { id, title, toolName, description };
  });
}

export function isAttentionBucket(bucket: TriageBucket): boolean {
  return bucket === "needs_permission" || bucket === "needs_review" || bucket === "errored";
}

export function higherPriorityBucket(a: TriageBucket, b: TriageBucket): TriageBucket {
  return TRIAGE_BUCKET_ORDER[a] <= TRIAGE_BUCKET_ORDER[b] ? a : b;
}

export function classifyAgentBucket(
  agent: RawAgentInput,
  options: { nowMs: number; stalledThresholdMs: number },
): {
  bucket: TriageBucket;
  bucketReason: string;
  isStalled: boolean;
  elapsedMs: number;
  waitingOnCount: number;
  pendingPermissions: PendingPermissionSummary[];
} {
  const status = nonEmptyString(agent.status) ?? "idle";
  const pendingPermissions = normalizePendingPermissions(agent.pendingPermissions);
  const lastError = nonEmptyString(agent.lastError);
  const waitingOnCount = Math.max(
    0,
    nonNegativeNumber(agent.waitingOn) ??
      nonNegativeNumber(agent.backgroundWork?.runningCount) ??
      nonNegativeNumber(agent.backgroundWork?.count) ??
      0,
  );

  const activityTs =
    parseTimestampMs(agent.lastActivityAt) ??
    parseTimestampMs(agent.updatedAt) ??
    parseTimestampMs(agent.lastUserMessageAt) ??
    parseTimestampMs(agent.createdAt);

  const runningStartTs =
    parseTimestampMs(agent.activeTurn?.startedAt) ??
    parseTimestampMs(agent.lastUserMessageAt) ??
    activityTs;

  const isRunningStatus = status === "running" || status === "initializing";
  const referenceTs = isRunningStatus ? runningStartTs : activityTs;
  const elapsedMs = referenceTs !== null ? Math.max(0, options.nowMs - referenceTs) : 0;

  const idleSinceActivityMs = activityTs !== null ? Math.max(0, options.nowMs - activityTs) : 0;
  const isStalled =
    isRunningStatus &&
    pendingPermissions.length === 0 &&
    options.stalledThresholdMs > 0 &&
    idleSinceActivityMs >= options.stalledThresholdMs;

  // 1. Top priority: Needs Permission
  if (pendingPermissions.length > 0 || (agent.requiresAttention && agent.attentionReason === "permission")) {
    const count = Math.max(1, pendingPermissions.length);
    const firstTitle = pendingPermissions[0]?.title;
    const bucketReason = firstTitle
      ? `待批权限 (${count})：${truncateInline(firstTitle, 48)}`
      : `待批权限 (${count})`;
    return {
      bucket: "needs_permission",
      bucketReason,
      isStalled: false,
      elapsedMs,
      waitingOnCount,
      pendingPermissions,
    };
  }

  // 2. Finished / Requires Attention (ready for review)
  if (
    agent.requiresAttention === true &&
    agent.attentionReason !== "error" &&
    status !== "error" &&
    !lastError
  ) {
    return {
      bucket: "needs_review",
      bucketReason: "刚完工，等待审阅结果",
      isStalled: false,
      elapsedMs,
      waitingOnCount,
      pendingPermissions,
    };
  }

  // 3. Errored or Stalled
  if (status === "error" || agent.attentionReason === "error" || lastError !== null) {
    return {
      bucket: "errored",
      bucketReason: lastError ? `报错：${truncateInline(lastError, 60)}` : "会话异常报错，需介入排查",
      isStalled: false,
      elapsedMs,
      waitingOnCount,
      pendingPermissions,
    };
  }

  if (isStalled) {
    const mins = Math.max(1, Math.floor(idleSinceActivityMs / 60_000));
    return {
      bucket: "errored",
      bucketReason: `疑似卡住：运行中已 ${mins} 分钟无新动态`,
      isStalled: true,
      elapsedMs,
      waitingOnCount,
      pendingPermissions,
    };
  }

  // 4. Active Running (or waiting on child/background work)
  if (isRunningStatus) {
    return {
      bucket: "running",
      bucketReason: status === "initializing" ? "正在启动初始化" : "正在执行中",
      isStalled: false,
      elapsedMs,
      waitingOnCount,
      pendingPermissions,
    };
  }

  if (waitingOnCount > 0) {
    return {
      bucket: "running",
      bucketReason: `等待 ${waitingOnCount} 项后台/子代理任务`,
      isStalled: false,
      elapsedMs,
      waitingOnCount,
      pendingPermissions,
    };
  }

  // 5. Quiet Idle / Archived
  return {
    bucket: "idle",
    bucketReason: agent.archivedAt ? "已归档" : status === "closed" ? "已关闭" : "空闲待命",
    isStalled: false,
    elapsedMs,
    waitingOnCount,
    pendingPermissions,
  };
}

export function compareTriagedAgents(a: TriagedAgent, b: TriagedAgent): number {
  if (a.bucketRank !== b.bucketRank) {
    return a.bucketRank - b.bucketRank;
  }
  const aTs =
    parseTimestampMs(a.attentionTimestamp) ??
    parseTimestampMs(a.lastActivityAt) ??
    parseTimestampMs(a.updatedAt) ??
    parseTimestampMs(a.createdAt) ??
    0;
  const bTs =
    parseTimestampMs(b.attentionTimestamp) ??
    parseTimestampMs(b.lastActivityAt) ??
    parseTimestampMs(b.updatedAt) ??
    parseTimestampMs(b.createdAt) ??
    0;
  if (aTs !== bTs) {
    return bTs - aTs;
  }
  return a.id.localeCompare(b.id);
}

/**
 * Resolves parent-child ancestry safely with cycle detection and deterministic cycle-breaking.
 * Never enters an infinite loop and never drops any agent on cycles (A->B->A, A->B->C->A, etc.).
 */
function resolveLineage(
  rawParentById: ReadonlyMap<string, string | null>,
): Map<string, { resolvedParentId: string | null; rootAgentId: string; depth: number; cycleBroken: boolean }> {
  const result = new Map<
    string,
    { resolvedParentId: string | null; rootAgentId: string; depth: number; cycleBroken: boolean }
  >();
  const resolvedParent = new Map<string, string | null>();
  const cycleBrokenSet = new Set<string>();

  // Only keep parent links whose target exists in this fleet set.
  for (const [id, parentId] of rawParentById) {
    resolvedParent.set(id, parentId && rawParentById.has(parentId) && parentId !== id ? parentId : null);
  }

  // Detect and break cycles deterministically (break at lexicographically smallest node in the cycle).
  const state = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const sortedIds = Array.from(rawParentById.keys()).sort((a, b) => a.localeCompare(b));

  for (const startId of sortedIds) {
    if (state.get(startId) === 2) continue;
    const path: string[] = [];
    const indexInPath = new Map<string, number>();
    let curr: string | null = startId;

    while (curr !== null && state.get(curr) !== 2) {
      const seenAt = indexInPath.get(curr);
      if (seenAt !== undefined) {
        const cycle = path.slice(seenAt);
        // Break parent link of the lexicographically smallest member so result is order-independent.
        let breakNode = cycle[0]!;
        for (const member of cycle) {
          if (member.localeCompare(breakNode) < 0) breakNode = member;
        }
        resolvedParent.set(breakNode, null);
        cycleBrokenSet.add(breakNode);
        break;
      }
      indexInPath.set(curr, path.length);
      path.push(curr);
      state.set(curr, 1);
      curr = resolvedParent.get(curr) ?? null;
    }

    for (const node of path) {
      state.set(node, 2);
    }
  }

  // Compute rootAgentId and depth for every node (guaranteed acyclic now).
  for (const id of rawParentById.keys()) {
    let depth = 0;
    let curr = id;
    const visited = new Set<string>([id]);
    while (true) {
      const parent = resolvedParent.get(curr) ?? null;
      if (!parent || visited.has(parent)) {
        result.set(id, {
          resolvedParentId: resolvedParent.get(id) ?? null,
          rootAgentId: curr,
          depth,
          cycleBroken: cycleBrokenSet.has(id),
        });
        break;
      }
      visited.add(parent);
      curr = parent;
      depth += 1;
    }
  }

  return result;
}

export function emptyBucketCounts(): BucketCounts {
  return {
    needs_permission: 0,
    needs_review: 0,
    errored: 0,
    running: 0,
    idle: 0,
  };
}

export function triageFleet(
  rawAgents: readonly RawAgentInput[],
  rawWorkspaces: readonly RawWorkspaceInput[] = [],
  options: TriageOptions = {},
): FleetSnapshot {
  const nowMs = options.nowMs ?? Date.now();
  const stalledThresholdMinutes = options.stalledThresholdMinutes ?? DEFAULT_STALLED_THRESHOLD_MINUTES;
  const stalledThresholdMs = stalledThresholdMinutes * 60_000;
  const includeBackground = options.includeBackground ?? false;

  const workspaceMap = new Map<string, RawWorkspaceInput>();
  for (const ws of rawWorkspaces) {
    workspaceMap.set(ws.id, ws);
  }

  // Deduplicate agents by id and optionally filter background helpers
  const agentMap = new Map<string, RawAgentInput>();
  for (const agent of rawAgents) {
    if (!agent.id) continue;
    if (!includeBackground && agent.background === true) continue;
    agentMap.set(agent.id, agent);
  }

  // Build lineage across the full visible fleet first so subagent trees across workspaces stay intact
  const rawParentById = new Map<string, string | null>();
  for (const [id, agent] of agentMap) {
    rawParentById.set(id, extractParentAgentId(agent));
  }
  const lineage = resolveLineage(rawParentById);

  // Build children adjacency map on the acyclic resolved lineage
  const childrenMap = new Map<string, string[]>();
  for (const [id, info] of lineage) {
    if (info.resolvedParentId) {
      const list = childrenMap.get(info.resolvedParentId);
      if (list) list.push(id);
      else childrenMap.set(info.resolvedParentId, [id]);
    }
  }

  // If scoped to a rootAgentId, keep only that root and its entire descendant subtree.
  let allowedIds: Set<string> | null = null;
  if (options.rootAgentId) {
    allowedIds = new Set<string>();
    const queue: string[] = [];
    if (agentMap.has(options.rootAgentId)) {
      queue.push(options.rootAgentId);
    } else {
      // Even if the coordinator itself wasn't in the list, include direct children pointing to rootAgentId
      for (const [id, rawParent] of rawParentById) {
        if (rawParent === options.rootAgentId) queue.push(id);
      }
    }
    while (queue.length > 0) {
      const curr = queue.shift()!;
      if (allowedIds.has(curr)) continue;
      allowedIds.add(curr);
      for (const childId of childrenMap.get(curr) ?? []) {
        queue.push(childId);
      }
    }
  }

  if (options.workspaceId) {
    const wsIds = new Set<string>();
    for (const [id, agent] of agentMap) {
      if (agent.workspaceId === options.workspaceId) {
        wsIds.add(id);
      }
    }
    if (allowedIds) {
      allowedIds = new Set([...allowedIds].filter((id) => wsIds.has(id)));
    } else {
      allowedIds = wsIds;
    }
  }

  // Re-resolve lineage within the scoped subset so depth & rootAgentId are accurate for scoped queries
  const scopedRawParents = new Map<string, string | null>();
  for (const [id] of agentMap) {
    if (allowedIds && !allowedIds.has(id)) continue;
    scopedRawParents.set(id, rawParentById.get(id) ?? null);
  }
  const scopedLineage = resolveLineage(scopedRawParents);
  const scopedChildren = new Map<string, string[]>();
  for (const [id, info] of scopedLineage) {
    if (info.resolvedParentId) {
      const list = scopedChildren.get(info.resolvedParentId);
      if (list) list.push(id);
      else scopedChildren.set(info.resolvedParentId, [id]);
    }
  }

  // Classify each scoped agent
  const preliminary = new Map<string, TriagedAgent>();
  for (const id of scopedLineage.keys()) {
    const raw = agentMap.get(id)!;
    const lin = scopedLineage.get(id)!;
    const ws = raw.workspaceId ? workspaceMap.get(raw.workspaceId) : undefined;
    const classified = classifyAgentBucket(raw, { nowMs, stalledThresholdMs });
    const title = nonEmptyString(raw.title) ?? `Agent ${id.slice(0, 8)}`;

    preliminary.set(id, {
      id,
      title,
      provider: nonEmptyString(raw.provider) ?? "unknown",
      model: nonEmptyString(raw.model),
      status: nonEmptyString(raw.status) ?? "idle",
      workspaceId: nonEmptyString(raw.workspaceId),
      workspaceName: nonEmptyString(ws?.title) ?? nonEmptyString(ws?.name),
      workspaceBranch: nonEmptyString(ws?.branch),
      projectName: nonEmptyString(ws?.projectDisplayName),
      parentAgentId: rawParentById.get(id) ?? null,
      resolvedParentId: lin.resolvedParentId,
      rootAgentId: lin.rootAgentId,
      depth: lin.depth,
      cycleBroken: lin.cycleBroken,
      bucket: classified.bucket,
      bucketRank: TRIAGE_BUCKET_ORDER[classified.bucket],
      bucketReason: classified.bucketReason,
      isStalled: classified.isStalled,
      requiresAttention: Boolean(raw.requiresAttention),
      attentionReason: raw.attentionReason ?? null,
      pendingPermissionCount: classified.pendingPermissions.length,
      pendingPermissions: classified.pendingPermissions,
      lastError: nonEmptyString(raw.lastError),
      background: Boolean(raw.background),
      waitingOnCount: classified.waitingOnCount,
      directChildCount: (scopedChildren.get(id) ?? []).length,
      descendantCount: 0,
      subtreeHighestBucket: classified.bucket,
      subtreeAttentionCount: isAttentionBucket(classified.bucket) ? 1 : 0,
      tokenUsage: normalizeTokenUsage(raw.lastUsage),
      elapsedMs: classified.elapsedMs,
      createdAt: nonEmptyString(raw.createdAt),
      updatedAt: nonEmptyString(raw.updatedAt),
      lastActivityAt: nonEmptyString(raw.lastActivityAt) ?? nonEmptyString(raw.updatedAt),
      attentionTimestamp: nonEmptyString(raw.attentionTimestamp),
    });
  }

  // Bottom-up rollup of descendantCount, subtreeHighestBucket, subtreeAttentionCount
  const computed = new Map<
    string,
    { descendantCount: number; highestBucket: TriageBucket; attentionCount: number }
  >();

  function computeSubtree(id: string): {
    descendantCount: number;
    highestBucket: TriageBucket;
    attentionCount: number;
  } {
    const cached = computed.get(id);
    if (cached) return cached;
    const item = preliminary.get(id)!;
    let descendantCount = 0;
    let highestBucket: TriageBucket = item.bucket;
    let attentionCount = isAttentionBucket(item.bucket) ? 1 : 0;

    for (const childId of scopedChildren.get(id) ?? []) {
      const childStats = computeSubtree(childId);
      descendantCount += 1 + childStats.descendantCount;
      highestBucket = higherPriorityBucket(highestBucket, childStats.highestBucket);
      attentionCount += childStats.attentionCount;
    }

    const res = { descendantCount, highestBucket, attentionCount };
    computed.set(id, res);
    return res;
  }

  const allTriaged: TriagedAgent[] = [];
  const counts = emptyBucketCounts();

  for (const [id, item] of preliminary) {
    const stats = computeSubtree(id);
    const enriched: TriagedAgent = {
      ...item,
      descendantCount: stats.descendantCount,
      subtreeHighestBucket: stats.highestBucket,
      subtreeAttentionCount: stats.attentionCount,
    };
    counts[enriched.bucket] += 1;
    allTriaged.push(enriched);
  }

  allTriaged.sort(compareTriagedAgents);

  const includeIdle = options.includeIdle ?? true;
  const visibleAgents = includeIdle ? allTriaged : allTriaged.filter((a) => a.bucket !== "idle");

  const attentionTotal = counts.needs_permission + counts.needs_review + counts.errored;
  const activeTotal = attentionTotal + counts.running;

  return {
    agents: visibleAgents,
    counts,
    attentionTotal,
    activeTotal,
    totalAgents: allTriaged.length,
    generatedAt: new Date(nowMs).toISOString(),
    stalledThresholdMinutes,
    truncated: Boolean(options.truncated),
  };
}

/**
 * Reconstructs multi-level parent -> child -> grandchild forest from triaged agents.
 * Sorted by subtree priority (highestBucket) first, then root agent priority.
 */
export function buildAgentForest(agents: readonly TriagedAgent[]): AgentTreeNode[] {
  const byId = new Map<string, TriagedAgent>();
  for (const agent of agents) {
    byId.set(agent.id, agent);
  }

  // Re-run cycle-safe lineage resolution in case caller passed a custom/filtered subset
  const parentMap = new Map<string, string | null>();
  for (const agent of agents) {
    const candidate = agent.cycleBroken ? null : (agent.resolvedParentId ?? agent.parentAgentId);
    parentMap.set(agent.id, candidate && byId.has(candidate) && candidate !== agent.id ? candidate : null);
  }
  const lineage = resolveLineage(parentMap);

  const childrenById = new Map<string, string[]>();
  const rootIds: string[] = [];

  for (const agent of agents) {
    const parentId = lineage.get(agent.id)?.resolvedParentId ?? null;
    if (parentId && byId.has(parentId)) {
      const list = childrenById.get(parentId);
      if (list) list.push(agent.id);
      else childrenById.set(parentId, [agent.id]);
    } else {
      rootIds.push(agent.id);
    }
  }

  function buildNode(id: string): AgentTreeNode {
    const agent = byId.get(id)!;
    const childNodes = (childrenById.get(id) ?? []).map(buildNode);
    childNodes.sort(compareTreeNodes);

    let highestBucket: TriageBucket = agent.bucket;
    let attentionCount = isAttentionBucket(agent.bucket) ? 1 : 0;
    let activeCount = agent.bucket !== "idle" ? 1 : 0;

    for (const child of childNodes) {
      highestBucket = higherPriorityBucket(highestBucket, child.highestBucket);
      attentionCount += child.attentionCount;
      activeCount += child.activeCount;
    }

    return {
      agent,
      children: childNodes,
      highestBucket,
      attentionCount,
      activeCount,
    };
  }

  const roots = rootIds.map(buildNode);
  roots.sort(compareTreeNodes);
  return roots;
}

function compareTreeNodes(a: AgentTreeNode, b: AgentTreeNode): number {
  const rankDiff = TRIAGE_BUCKET_ORDER[a.highestBucket] - TRIAGE_BUCKET_ORDER[b.highestBucket];
  if (rankDiff !== 0) return rankDiff;
  if (a.attentionCount !== b.attentionCount) return b.attentionCount - a.attentionCount;
  return compareTriagedAgents(a.agent, b.agent);
}

/**
 * Returns direct & nested descendants of a coordinator agent as a sorted tree forest.
 */
export function buildSubagentSubtree(
  agents: readonly TriagedAgent[],
  coordinatorId: string,
): {
  coordinator: TriagedAgent | null;
  descendants: TriagedAgent[];
  forest: AgentTreeNode[];
  counts: BucketCounts;
} {
  const byId = new Map<string, TriagedAgent>();
  for (const agent of agents) {
    byId.set(agent.id, agent);
  }

  const childrenByParent = new Map<string, TriagedAgent[]>();
  for (const agent of agents) {
    const parentId = agent.cycleBroken ? null : (agent.resolvedParentId ?? agent.parentAgentId);
    if (!parentId || parentId === agent.id) continue;
    const list = childrenByParent.get(parentId);
    if (list) list.push(agent);
    else childrenByParent.set(parentId, [agent]);
  }

  const descendants: TriagedAgent[] = [];
  const visited = new Set<string>([coordinatorId]);
  const queue: TriagedAgent[] = [...(childrenByParent.get(coordinatorId) ?? [])];

  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (visited.has(curr.id)) continue;
    visited.add(curr.id);
    descendants.push(curr);
    for (const grandChild of childrenByParent.get(curr.id) ?? []) {
      if (!visited.has(grandChild.id)) {
        queue.push(grandChild);
      }
    }
  }

  descendants.sort(compareTriagedAgents);

  const counts = emptyBucketCounts();
  for (const d of descendants) {
    counts[d.bucket] += 1;
  }

  // Build forest rooted at direct children of coordinatorId
  const forest = buildAgentForest(descendants);

  return {
    coordinator: byId.get(coordinatorId) ?? null,
    descendants,
    forest,
    counts,
  };
}

export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) return remSec > 0 ? `${totalMin}m${remSec}s` : `${totalMin}m`;
  const totalHrs = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHrs < 24) return remMin > 0 ? `${totalHrs}h${remMin}m` : `${totalHrs}h`;
  const days = Math.floor(totalHrs / 24);
  const remHrs = totalHrs % 24;
  return remHrs > 0 ? `${days}d${remHrs}h` : `${days}d`;
}

export function formatTokenCount(count: number | null | undefined): string {
  if (count === null || count === undefined || !Number.isFinite(count)) return "—";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(Math.round(count));
}

export function formatContextUsage(usage: AgentTokenUsage): string {
  if (usage.contextUsagePercent !== null) {
    if (usage.contextWindowUsedTokens !== null && usage.contextWindowMaxTokens !== null) {
      return `${usage.contextUsagePercent}% (${formatTokenCount(usage.contextWindowUsedTokens)}/${formatTokenCount(usage.contextWindowMaxTokens)})`;
    }
    return `${usage.contextUsagePercent}%`;
  }
  if (usage.totalTokens !== null) {
    return `${formatTokenCount(usage.totalTokens)} tok`;
  }
  return "—";
}

export function truncateInline(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function formatExecutiveBriefMarkdown(
  snapshot: FleetSnapshot,
  options: BriefFormatOptions = {},
): string {
  const maxPerBucket = options.maxAgentsPerBucket ?? 15;
  const includeIdle = options.includeIdle ?? false;
  const attentionOnly = options.attentionOnly ?? false;
  const peekSummaries = options.peekSummaries ?? {};

  const lines: string[] = [];
  const scopeSuffix = options.scopeLabel ? ` · ${options.scopeLabel}` : "";
  lines.push(`# 幕僚长全局简报${scopeSuffix}`);
  lines.push("");
  lines.push(
    `> 生成时间：${snapshot.generatedAt} ｜ 总会话：${snapshot.totalAgents} ｜ 需关注：**${snapshot.attentionTotal}**（待批 ${snapshot.counts.needs_permission} · 待审 ${snapshot.counts.needs_review} · 阻塞 ${snapshot.counts.errored}）｜ 运行中：${snapshot.counts.running} ｜ 空闲：${snapshot.counts.idle}`,
  );
  if (snapshot.truncated) {
    lines.push("> 注意：会话数量超过单次采集上限，结果已截断展示。");
  }
  lines.push("");

  const sectionBuckets: readonly {
    bucket: TriageBucket;
    heading: string;
    showWhenEmpty?: boolean;
  }[] = [
    { bucket: "needs_permission", heading: "## 🚨 待批权限 (Needs Permission)" },
    { bucket: "needs_review", heading: "## ✅ 刚完工待审 (Finished / Review)" },
    { bucket: "errored", heading: "## ⚠️ 报错阻塞 (Errored / Stalled)" },
    ...(attentionOnly ? [] : [{ bucket: "running" as const, heading: "## ⚡ 执行中 (Active Running)" }]),
    ...(!attentionOnly && includeIdle
      ? [{ bucket: "idle" as const, heading: "## 💤 空闲归档 (Quiet Idle)" }]
      : []),
  ];

  const byBucket = new Map<TriageBucket, TriagedAgent[]>();
  for (const b of TRIAGE_BUCKETS) byBucket.set(b, []);
  for (const agent of snapshot.agents) {
    byBucket.get(agent.bucket)!.push(agent);
  }

  let hasAnySectionItem = false;

  for (const section of sectionBuckets) {
    const list = byBucket.get(section.bucket) ?? [];
    if (list.length === 0) continue;
    hasAnySectionItem = true;

    lines.push(`${section.heading} (${list.length})`);
    const shown = list.slice(0, maxPerBucket);
    for (const agent of shown) {
      const meta: string[] = [];
      if (agent.workspaceName) {
        meta.push(agent.workspaceBranch ? `${agent.workspaceName}@${agent.workspaceBranch}` : agent.workspaceName);
      }
      if (agent.model) meta.push(agent.model);
      else if (agent.provider && agent.provider !== "unknown") meta.push(agent.provider);
      if (agent.tokenUsage.contextUsagePercent !== null) {
        meta.push(`上下文 ${agent.tokenUsage.contextUsagePercent}%`);
      }
      meta.push(`耗时 ${formatDurationCompact(agent.elapsedMs)}`);
      if (agent.descendantCount > 0) {
        meta.push(`子代理 ${agent.descendantCount}`);
      }
      const metaText = meta.length > 0 ? ` — ${meta.join(" · ")}` : "";
      lines.push(`- **${agent.title}** (\`${agent.id.slice(0, 12)}\`)${metaText}`);
      lines.push(`  - 状态：${agent.bucketReason}`);
      const peek = peekSummaries[agent.id];
      if (peek) {
        lines.push(`  - 最新进展：${truncateInline(peek, 180)}`);
      }
    }
    if (list.length > shown.length) {
      lines.push(`- …其余 ${list.length - shown.length} 个会话已省略`);
    }
    lines.push("");
  }

  if (!hasAnySectionItem) {
    lines.push(
      attentionOnly
        ? "当前没有需要立即处理的权限审批、完工待审或报错会话。"
        : "当前所有会话均处于空闲状态，无待办阻塞项。",
    );
    lines.push("");
  }

  // Multi-level delegation tree overview for active/attention trees with children
  const forest = buildAgentForest(snapshot.agents);
  const delegationTrees = forest.filter((root) => root.children.length > 0 && root.activeCount > 0);
  if (delegationTrees.length > 0) {
    lines.push(`## 🌲 活跃委派树 (${delegationTrees.length})`);
    const renderTreeLines = (node: AgentTreeNode, indentLevel: number) => {
      const indent = "  ".repeat(indentLevel);
      const badge = TRIAGE_BUCKET_LABELS[node.agent.bucket].short;
      const modelPart = node.agent.model ? ` · ${node.agent.model}` : "";
      const ctxPart =
        node.agent.tokenUsage.contextUsagePercent !== null
          ? ` · 上下文 ${node.agent.tokenUsage.contextUsagePercent}%`
          : "";
      lines.push(
        `${indent}- [${badge}] **${node.agent.title}** (\`${node.agent.id.slice(0, 10)}\`)${modelPart}${ctxPart}`,
      );
      for (const child of node.children) {
        renderTreeLines(child, indentLevel + 1);
      }
    };
    for (const root of delegationTrees.slice(0, 10)) {
      renderTreeLines(root, 0);
    }
    lines.push("");
  }

  if (!includeIdle && snapshot.counts.idle > 0) {
    lines.push(`_另有 ${snapshot.counts.idle} 个空闲/归档会话已默认折叠。_`);
  }

  return lines.join("\n").trim();
}
