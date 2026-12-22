import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
import type { PluginAttachmentItem } from "@getpaseo/plugin";
import {
  DEFAULT_STALLED_THRESHOLD_MINUTES,
  TRIAGE_BUCKET_LABELS,
  type ExecutiveBriefResult,
  type FleetSnapshot,
  type PeekActivityKind,
  type PeekAgentResult,
} from "../shared/contract.js";
import {
  classifyAgentBucket,
  formatExecutiveBriefMarkdown,
  normalizeTokenUsage,
  triageFleet,
  truncateInline,
  type RawAgentInput,
  type RawPermissionLike,
  type RawWorkspaceInput,
} from "../shared/triage.js";

const MAX_LIST_PAGES = 10;
const PAGE_LIMIT = 200;
const DEFAULT_PEEK_MAX_CHARS = 480;
const MAX_BATCH_PEEK_AGENTS = 5;

export interface FleetFetchOptions {
  rootAgentId?: string;
  workspaceId?: string;
  includeIdle?: boolean;
  includeBackground?: boolean;
  stalledMinutes?: number;
  nowMs?: number;
}

export interface BriefGenerateOptions extends FleetFetchOptions {
  maxAgentsPerBucket?: number;
  attentionOnly?: boolean;
  includePeek?: boolean;
  scopeLabel?: string;
}

export interface PeekOptions {
  agentId: string;
  maxChars?: number;
  stalledMinutes?: number;
  nowMs?: number;
}

function asRawPermissions(value: unknown): RawPermissionLike[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const rec = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
    return {
      id: typeof rec.id === "string" ? rec.id : null,
      title: typeof rec.title === "string" ? rec.title : null,
      name: typeof rec.name === "string" ? rec.name : null,
      toolName: typeof rec.toolName === "string" ? rec.toolName : null,
      kind: typeof rec.kind === "string" ? rec.kind : null,
      description: typeof rec.description === "string" ? rec.description : null,
    };
  });
}

function mapPaseoAgentToRaw(agent: Record<string, unknown>): RawAgentInput {
  const labels =
    agent.labels && typeof agent.labels === "object" && !Array.isArray(agent.labels)
      ? (agent.labels as Record<string, string>)
      : {};
  const lastUsage =
    agent.lastUsage && typeof agent.lastUsage === "object"
      ? (agent.lastUsage as Record<string, unknown>)
      : null;
  const activeTurn =
    agent.activeTurn && typeof agent.activeTurn === "object"
      ? (agent.activeTurn as Record<string, unknown>)
      : null;
  const backgroundWork =
    agent.backgroundWork && typeof agent.backgroundWork === "object"
      ? (agent.backgroundWork as Record<string, unknown>)
      : null;

  const attentionReason =
    agent.attentionReason === "finished" ||
    agent.attentionReason === "error" ||
    agent.attentionReason === "permission"
      ? agent.attentionReason
      : null;

  return {
    id: typeof agent.id === "string" ? agent.id : "",
    title: typeof agent.title === "string" ? agent.title : null,
    provider: typeof agent.provider === "string" ? agent.provider : "unknown",
    model: typeof agent.model === "string" ? agent.model : null,
    status: typeof agent.status === "string" ? agent.status : "idle",
    workspaceId: typeof agent.workspaceId === "string" ? agent.workspaceId : null,
    parentAgentId: typeof agent.parentAgentId === "string" ? agent.parentAgentId : null,
    labels,
    requiresAttention: Boolean(agent.requiresAttention),
    attentionReason,
    attentionTimestamp: typeof agent.attentionTimestamp === "string" ? agent.attentionTimestamp : null,
    pendingPermissions: asRawPermissions(agent.pendingPermissions),
    lastError: typeof agent.lastError === "string" ? agent.lastError : null,
    background: Boolean(agent.background),
    archivedAt: typeof agent.archivedAt === "string" ? agent.archivedAt : null,
    waitingOn: typeof agent.waitingOn === "number" ? agent.waitingOn : null,
    backgroundWork: backgroundWork
      ? {
          count: typeof backgroundWork.count === "number" ? backgroundWork.count : null,
          runningCount: typeof backgroundWork.runningCount === "number" ? backgroundWork.runningCount : null,
        }
      : null,
    activeTurn: activeTurn
      ? {
          turnId: typeof activeTurn.turnId === "string" ? activeTurn.turnId : null,
          startedAt: typeof activeTurn.startedAt === "string" ? activeTurn.startedAt : null,
        }
      : null,
    lastUsage: lastUsage
      ? {
          inputTokens: typeof lastUsage.inputTokens === "number" ? lastUsage.inputTokens : null,
          cachedInputTokens: typeof lastUsage.cachedInputTokens === "number" ? lastUsage.cachedInputTokens : null,
          outputTokens: typeof lastUsage.outputTokens === "number" ? lastUsage.outputTokens : null,
          totalCostUsd: typeof lastUsage.totalCostUsd === "number" ? lastUsage.totalCostUsd : null,
          contextWindowUsedTokens:
            typeof lastUsage.contextWindowUsedTokens === "number" ? lastUsage.contextWindowUsedTokens : null,
          contextWindowMaxTokens:
            typeof lastUsage.contextWindowMaxTokens === "number" ? lastUsage.contextWindowMaxTokens : null,
        }
      : null,
    createdAt: typeof agent.createdAt === "string" ? agent.createdAt : null,
    updatedAt: typeof agent.updatedAt === "string" ? agent.updatedAt : null,
    lastUserMessageAt: typeof agent.lastUserMessageAt === "string" ? agent.lastUserMessageAt : null,
    lastActivityAt: typeof agent.lastActivityAt === "string" ? agent.lastActivityAt : null,
  };
}

async function listAllAgents(
  paseo: PaseoApi,
  includeBackground: boolean,
): Promise<{ agents: RawAgentInput[]; truncated: boolean }> {
  const collected: RawAgentInput[] = [];
  let cursor: string | undefined;
  let truncated = false;

  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const res = await paseo.agents.list({
      ...(includeBackground ? { includeBackground: true } : {}),
      page: {
        limit: PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      },
    });
    for (const entry of res.entries ?? []) {
      if (entry?.agent) {
        collected.push(mapPaseoAgentToRaw(entry.agent as unknown as Record<string, unknown>));
      }
    }
    if (res.pageInfo?.hasMore && res.pageInfo.nextCursor) {
      cursor = res.pageInfo.nextCursor;
      if (page === MAX_LIST_PAGES - 1) {
        truncated = true;
      }
    } else {
      break;
    }
  }

  return { agents: collected, truncated };
}

async function listAllWorkspaces(
  paseo: PaseoApi,
  includeBackground: boolean,
): Promise<RawWorkspaceInput[]> {
  const collected: RawWorkspaceInput[] = [];
  let cursor: string | undefined;

  try {
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const res = await paseo.workspaces.list({
        ...(includeBackground ? { includeBackground: true } : {}),
        page: {
          limit: PAGE_LIMIT,
          ...(cursor ? { cursor } : {}),
        },
      });
      for (const entry of res.entries ?? []) {
        if (entry?.id) {
          collected.push({
            id: entry.id,
            name: entry.name ?? null,
            title: entry.title ?? null,
            branch: entry.branch ?? null,
            projectDisplayName: entry.projectDisplayName ?? null,
          });
        }
      }
      if (res.pageInfo?.hasMore && res.pageInfo.nextCursor) {
        cursor = res.pageInfo.nextCursor;
      } else {
        break;
      }
    }
  } catch (err) {
    console.error(
      "[chief-of-staff] failed to list workspaces; continuing without workspace names:",
      err instanceof Error ? err.message : String(err),
    );
  }

  return collected;
}

export async function fetchFleetSnapshot(
  paseo: PaseoApi,
  options: FleetFetchOptions = {},
): Promise<FleetSnapshot> {
  const includeBackground = options.includeBackground ?? false;
  const [{ agents, truncated }, workspaces] = await Promise.all([
    listAllAgents(paseo, includeBackground),
    listAllWorkspaces(paseo, includeBackground),
  ]);

  return triageFleet(agents, workspaces, {
    nowMs: options.nowMs ?? Date.now(),
    stalledThresholdMinutes: options.stalledMinutes ?? DEFAULT_STALLED_THRESHOLD_MINUTES,
    includeBackground,
    includeIdle: options.includeIdle ?? true,
    workspaceId: options.workspaceId,
    rootAgentId: options.rootAgentId,
    truncated,
  });
}

interface TimelineEntryLike {
  turnId?: string | null;
  timestamp?: string;
  item?: Record<string, unknown>;
}

function extractErrorText(value: unknown): string | null {
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  if (value && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (typeof rec.message === "string" && rec.message.trim().length > 0) {
      return rec.message.trim();
    }
  }
  return null;
}

function extractToolDetailHint(detail: unknown): string | null {
  if (!detail || typeof detail !== "object") return null;
  const rec = detail as Record<string, unknown>;
  for (const key of ["command", "filePath", "path", "query", "url", "description"]) {
    const value = rec[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

function scopeEntriesToLatestTurn(entries: readonly TimelineEntryLike[]): readonly TimelineEntryLike[] {
  if (entries.length === 0) return entries;

  let latestTurnId: string | null = null;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const tid = entries[i]?.turnId;
    if (typeof tid === "string" && tid.trim().length > 0) {
      latestTurnId = tid.trim();
      break;
    }
  }
  if (latestTurnId) {
    return entries.filter((e) => typeof e?.turnId === "string" && e.turnId.trim() === latestTurnId);
  }

  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i]?.item?.type === "user_message") {
      return entries.slice(i);
    }
  }

  return entries;
}

export function extractLatestTurnSummary(
  entries: readonly TimelineEntryLike[],
  maxChars: number = DEFAULT_PEEK_MAX_CHARS,
): {
  summary: string;
  kind: PeekActivityKind;
  toolName: string | null;
  timestamp: string | null;
} {
  const scopedEntries = scopeEntriesToLatestTurn(entries);

  let latestAssistant: { idx: number; text: string; ts: string | null } | null = null;
  let latestError: { idx: number; text: string; ts: string | null } | null = null;
  let latestTool: { idx: number; text: string; toolName: string | null; ts: string | null } | null = null;
  let latestReasoning: { idx: number; text: string; ts: string | null } | null = null;
  let latestUser: { idx: number; text: string; ts: string | null } | null = null;

  for (let idx = 0; idx < scopedEntries.length; idx += 1) {
    const entry = scopedEntries[idx];
    const item = entry?.item;
    if (!item || typeof item !== "object") continue;
    const type = typeof item.type === "string" ? item.type : "";
    const ts = typeof entry?.timestamp === "string" ? entry.timestamp : null;

    if (type === "assistant_message" && typeof item.text === "string" && item.text.trim().length > 0) {
      latestAssistant = { idx, text: item.text.trim(), ts };
    } else if (type === "error") {
      const msg = extractErrorText(item.message);
      if (msg) {
        latestError = { idx, text: msg, ts };
      }
    } else if (type === "tool_call") {
      const name =
        (typeof item.name === "string" && item.name.trim()) ||
        (typeof item.toolName === "string" && item.toolName.trim()) ||
        (typeof item.title === "string" && item.title.trim()) ||
        "tool_call";
      const status = typeof item.status === "string" ? item.status.trim() : "";
      const errorMsg = extractErrorText(item.error);
      const detailHint = extractToolDetailHint(item.detail);
      const summaryText =
        typeof item.summary === "string" && item.summary.trim()
          ? item.summary.trim()
          : errorMsg
            ? `${name} 失败：${errorMsg}`
            : detailHint
              ? `调用工具 ${name}${status ? ` (${status})` : ""}：${detailHint}`
              : status
                ? `调用工具 ${name} (${status})`
                : `调用工具 ${name}`;
      latestTool = { idx, text: summaryText, toolName: name, ts };
    } else if (type === "reasoning" && typeof item.text === "string" && item.text.trim().length > 0) {
      latestReasoning = { idx, text: item.text.trim(), ts };
    } else if (type === "user_message" && typeof item.text === "string" && item.text.trim().length > 0) {
      latestUser = { idx, text: item.text.trim(), ts };
    }
  }

  // Within the latest turn, use chronological entry index so newer errors/tools/reasoning are never hidden behind stale text.
  if (latestError && (!latestAssistant || latestError.idx >= latestAssistant.idx)) {
    return {
      summary: truncateInline(`报错：${latestError.text}`, maxChars),
      kind: "error",
      toolName: null,
      timestamp: latestError.ts,
    };
  }

  if (
    latestTool &&
    (!latestAssistant || latestTool.idx > latestAssistant.idx) &&
    (!latestReasoning || latestTool.idx >= latestReasoning.idx)
  ) {
    return {
      summary: truncateInline(latestTool.text, maxChars),
      kind: "tool_call",
      toolName: latestTool.toolName,
      timestamp: latestTool.ts,
    };
  }

  if (latestReasoning && (!latestAssistant || latestReasoning.idx > latestAssistant.idx)) {
    return {
      summary: truncateInline(`思考中：${latestReasoning.text}`, maxChars),
      kind: "reasoning",
      toolName: null,
      timestamp: latestReasoning.ts,
    };
  }

  if (latestAssistant) {
    return {
      summary: truncateInline(latestAssistant.text, maxChars),
      kind: "assistant_message",
      toolName: latestTool?.toolName ?? null,
      timestamp: latestAssistant.ts,
    };
  }

  if (latestUser) {
    return {
      summary: truncateInline(`收到指令：${latestUser.text}`, maxChars),
      kind: "user_message",
      toolName: null,
      timestamp: latestUser.ts,
    };
  }

  return {
    summary: "暂无最新回合动态",
    kind: "none",
    toolName: null,
    timestamp: null,
  };
}

export async function peekAgentLatestTurn(
  paseo: PaseoApi,
  options: PeekOptions,
): Promise<PeekAgentResult> {
  const nowMs = options.nowMs ?? Date.now();
  const maxChars = options.maxChars ?? DEFAULT_PEEK_MAX_CHARS;
  const stalledThresholdMs = (options.stalledMinutes ?? DEFAULT_STALLED_THRESHOLD_MINUTES) * 60_000;
  const peekedAt = new Date(nowMs).toISOString();

  const ref = paseo.agents.ref(options.agentId);
  let rawAgent: RawAgentInput | null = null;
  let timelineEntries: TimelineEntryLike[] = [];
  let warning: string | null = null;

  try {
    const timeline = await ref.timeline.refetch({
      direction: "tail",
      limit: 12,
      wholeTurns: true,
    });
    if (timeline.agent) {
      rawAgent = mapPaseoAgentToRaw(timeline.agent as unknown as Record<string, unknown>);
    }
    if (Array.isArray(timeline.entries)) {
      timelineEntries = timeline.entries as unknown as TimelineEntryLike[];
    }
    if (timeline.error) {
      warning = timeline.error;
    }
  } catch (err) {
    warning = `时间线读取失败：${err instanceof Error ? err.message : String(err)}`;
  }

  if (!rawAgent) {
    try {
      const refreshed = await ref.refresh();
      if (refreshed?.agent) {
        rawAgent = mapPaseoAgentToRaw(refreshed.agent as unknown as Record<string, unknown>);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      warning = warning ? `${warning}；状态刷新失败：${msg}` : `状态刷新失败：${msg}`;
    }
  }

  if (!rawAgent) {
    return {
      found: false,
      agentId: options.agentId,
      title: `Agent ${options.agentId.slice(0, 8)}`,
      provider: null,
      model: null,
      status: "unknown",
      bucket: "idle",
      bucketReason: "未找到该会话（可能已删除或不可访问）",
      elapsedMs: 0,
      latestTurnSummary: warning ?? "无法读取该会话详情",
      latestActivityKind: "none",
      latestToolName: null,
      latestTimestamp: null,
      tokenUsage: normalizeTokenUsage(null),
      pendingPermissions: [],
      lastError: null,
      peekedAt,
      warning,
    };
  }

  const classified = classifyAgentBucket(rawAgent, { nowMs, stalledThresholdMs });
  const extracted = extractLatestTurnSummary(timelineEntries, maxChars);

  return {
    found: true,
    agentId: rawAgent.id,
    title: rawAgent.title?.trim() || `Agent ${rawAgent.id.slice(0, 8)}`,
    provider: rawAgent.provider ?? null,
    model: rawAgent.model ?? null,
    status: rawAgent.status ?? "idle",
    bucket: classified.bucket,
    bucketReason: classified.bucketReason,
    elapsedMs: classified.elapsedMs,
    latestTurnSummary: extracted.summary,
    latestActivityKind: extracted.kind,
    latestToolName: extracted.toolName,
    latestTimestamp: extracted.timestamp,
    tokenUsage: normalizeTokenUsage(rawAgent.lastUsage),
    pendingPermissions: classified.pendingPermissions,
    lastError: rawAgent.lastError ?? null,
    peekedAt,
    warning,
  };
}

export async function generateExecutiveBrief(
  paseo: PaseoApi,
  options: BriefGenerateOptions = {},
): Promise<ExecutiveBriefResult & { snapshot: FleetSnapshot; peekSummaries: Record<string, string> }> {
  const snapshot = await fetchFleetSnapshot(paseo, {
    rootAgentId: options.rootAgentId,
    workspaceId: options.workspaceId,
    includeIdle: true,
    includeBackground: options.includeBackground,
    stalledMinutes: options.stalledMinutes,
    nowMs: options.nowMs,
  });

  const peekSummaries: Record<string, string> = {};
  if (options.includePeek) {
    const candidates = snapshot.agents
      .filter((a) => a.bucket !== "idle")
      .slice(0, MAX_BATCH_PEEK_AGENTS);
    const results = await Promise.all(
      candidates.map((agent) =>
        peekAgentLatestTurn(paseo, {
          agentId: agent.id,
          maxChars: 200,
          stalledMinutes: options.stalledMinutes,
          nowMs: options.nowMs,
        }).catch(() => null),
      ),
    );
    for (const res of results) {
      if (res && res.found && res.latestActivityKind !== "none") {
        peekSummaries[res.agentId] = res.latestTurnSummary;
      }
    }
  }

  const markdown = formatExecutiveBriefMarkdown(snapshot, {
    maxAgentsPerBucket: options.maxAgentsPerBucket,
    includeIdle: options.includeIdle ?? false,
    attentionOnly: options.attentionOnly ?? false,
    scopeLabel: options.scopeLabel,
    peekSummaries,
  });

  const title = options.attentionOnly
    ? `幕僚长需关注简报 (${snapshot.attentionTotal})`
    : `幕僚长全局简报 (${snapshot.activeTotal} 活跃 / ${snapshot.attentionTotal} 需关注)`;

  return {
    title,
    markdown,
    generatedAt: snapshot.generatedAt,
    counts: snapshot.counts,
    attentionTotal: snapshot.attentionTotal,
    totalAgents: snapshot.totalAgents,
    snapshot,
    peekSummaries,
  };
}

export async function searchBriefAttachments(
  paseo: PaseoApi,
  query: string,
  options: { includeBackground?: boolean; stalledMinutes?: number; nowMs?: number } = {},
): Promise<PluginAttachmentItem[]> {
  const normalizedQuery = query.trim().toLowerCase();
  const full = await generateExecutiveBrief(paseo, {
    includeBackground: options.includeBackground,
    stalledMinutes: options.stalledMinutes,
    nowMs: options.nowMs,
    includeIdle: false,
    attentionOnly: false,
  });

  const items: PluginAttachmentItem[] = [];

  const allLabel = `此刻全局简报 · ${full.attentionTotal} 需关注 / ${full.counts.running} 运行中`;
  if (!normalizedQuery || allLabel.toLowerCase().includes(normalizedQuery) || "全局简报 brief all".includes(normalizedQuery)) {
    items.push({
      id: "brief-all",
      identifier: "COS-ALL",
      title: "此刻全局简报 (全部活跃会话)",
      subtitle: `${TRIAGE_BUCKET_LABELS.needs_permission.short} ${full.counts.needs_permission} · ${TRIAGE_BUCKET_LABELS.needs_review.short} ${full.counts.needs_review} · ${TRIAGE_BUCKET_LABELS.errored.short} ${full.counts.errored} · ${TRIAGE_BUCKET_LABELS.running.short} ${full.counts.running}`,
      url: "paseo://chief-of-staff/brief/all",
      text: full.markdown,
      resourceType: "chief-of-staff-brief",
    });
  }

  const attentionMarkdown = formatExecutiveBriefMarkdown(full.snapshot, {
    attentionOnly: true,
    includeIdle: false,
    scopeLabel: "仅需关注项",
  });
  const attentionLabel = `需关注简报 · ${full.attentionTotal} 项待处理`;
  if (
    !normalizedQuery ||
    attentionLabel.toLowerCase().includes(normalizedQuery) ||
    "需关注 待批 报错 attention".includes(normalizedQuery)
  ) {
    items.push({
      id: "brief-attention",
      identifier: "COS-ATTN",
      title: "需关注项简报 (待批 / 待审 / 阻塞)",
      subtitle: `共 ${full.attentionTotal} 项需要介入`,
      url: "paseo://chief-of-staff/brief/attention",
      text: attentionMarkdown,
      resourceType: "chief-of-staff-brief",
    });
  }

  // Group by workspace for targeted workspace brief attachments
  const workspaces = new Map<string, { name: string; count: number; attention: number }>();
  for (const agent of full.snapshot.agents) {
    if (!agent.workspaceId) continue;
    const name = agent.workspaceName ?? agent.workspaceId;
    const entry = workspaces.get(agent.workspaceId) ?? { name, count: 0, attention: 0 };
    entry.count += 1;
    if (agent.bucket === "needs_permission" || agent.bucket === "needs_review" || agent.bucket === "errored") {
      entry.attention += 1;
    }
    workspaces.set(agent.workspaceId, entry);
  }

  for (const [workspaceId, ws] of workspaces) {
    if (normalizedQuery && !ws.name.toLowerCase().includes(normalizedQuery) && !workspaceId.toLowerCase().includes(normalizedQuery)) {
      continue;
    }
    const wsAgents = full.snapshot.agents.filter((a) => a.workspaceId === workspaceId);
    const wsCounts = {
      needs_permission: wsAgents.filter((a) => a.bucket === "needs_permission").length,
      needs_review: wsAgents.filter((a) => a.bucket === "needs_review").length,
      errored: wsAgents.filter((a) => a.bucket === "errored").length,
      running: wsAgents.filter((a) => a.bucket === "running").length,
      idle: wsAgents.filter((a) => a.bucket === "idle").length,
    };
    const wsAttention = wsCounts.needs_permission + wsCounts.needs_review + wsCounts.errored;
    const wsMarkdown = formatExecutiveBriefMarkdown(
      {
        ...full.snapshot,
        agents: wsAgents,
        counts: wsCounts,
        attentionTotal: wsAttention,
        activeTotal: wsAttention + wsCounts.running,
        totalAgents: wsAgents.length,
      },
      { scopeLabel: ws.name, includeIdle: false },
    );
    items.push({
      id: `brief-ws-${workspaceId}`,
      identifier: `COS-${workspaceId.slice(0, 6).toUpperCase()}`,
      title: `工作区简报：${ws.name}`,
      subtitle: `${ws.count} 个会话 · ${ws.attention} 项需关注`,
      url: `paseo://chief-of-staff/brief/workspace/${encodeURIComponent(workspaceId)}`,
      text: wsMarkdown,
      resourceType: "chief-of-staff-brief",
    });
    if (items.length >= 8) break;
  }

  return items;
}
