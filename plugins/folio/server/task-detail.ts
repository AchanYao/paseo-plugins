import type { FolioCapabilities } from "../shared/contract.js";
import { FOLIO_SOURCE_HEADER } from "../shared/source.js";
import type { FolioTaskAgentItem } from "../shared/task-agents.js";
import type {
  FolioErrorCode,
  FolioTaskDetailCounts,
  FolioTaskDetailOutput,
  FolioTaskDetailRun,
  FolioTaskDetailStage,
} from "../shared/task-detail.js";
import { resolveFolioAccess } from "./access.js";
import { readHostIdentity } from "./host.js";
import type { FetchLike } from "./probe.js";
import {
  MAX_EXTRA_LOOKUPS,
  collectLocalTaskAgents,
  fetchFolioTaskDetail,
  fetchSingleLocalAgent,
  type LocalAgentSnapshot,
  type ParsedFolioRun,
  type ParsedFolioStage,
  type ParsedFolioTaskDetail,
  type PaseoAgentsListLike,
} from "./task-agents.js";

const DESCRIPTION_SUMMARY_MAX_CHARS = 280;

/** Extracts a concise plain-text summary from a Folio task description, omitting the Paseo source block. */
export function extractDescriptionSummary(
  description: string,
  maxChars: number = DESCRIPTION_SUMMARY_MAX_CHARS,
): string {
  const raw = description.trim();
  if (!raw) return "";

  const lines = raw.split(/\r?\n/);
  const kept: string[] = [];
  let inSourceBlock = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === FOLIO_SOURCE_HEADER) {
      inSourceBlock = true;
      continue;
    }
    if (inSourceBlock) {
      if (!trimmed) {
        inSourceBlock = false;
      }
      continue;
    }
    if (!trimmed) continue;
    const cleaned = trimmed
      .replace(/^#{1,6}\s+/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+\.\s+/, "")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/__([^_]+)__/g, "$1")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned) kept.push(cleaned);
  }

  const joined = kept.join(" ").replace(/\s+/g, " ").trim();
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function compareStages(a: ParsedFolioStage, b: ParsedFolioStage): number {
  if (a.archived !== b.archived) return a.archived ? 1 : -1;
  const posA = a.position ?? Number.MAX_SAFE_INTEGER;
  const posB = b.position ?? Number.MAX_SAFE_INTEGER;
  if (posA !== posB) return posA - posB;
  return a.id.localeCompare(b.id);
}

function compareRuns(a: ParsedFolioRun, b: ParsedFolioRun): number {
  const attA = a.attempt ?? 0;
  const attB = b.attempt ?? 0;
  if (attA !== attB) return attA - attB;
  const tsA = Date.parse(a.startedAt || a.finishedAt || "");
  const tsB = Date.parse(b.startedAt || b.finishedAt || "");
  if (Number.isFinite(tsA) && Number.isFinite(tsB) && tsA !== tsB) return tsA - tsB;
  const timeCmp = (a.startedAt || a.finishedAt).localeCompare(b.startedAt || b.finishedAt);
  if (timeCmp !== 0) return timeCmp;
  return a.id.localeCompare(b.id);
}

function buildRunAgentItem(input: {
  run: ParsedFolioRun;
  stage: ParsedFolioStage | null;
  local: LocalAgentSnapshot | null;
  localConnectionIds: ReadonlySet<string>;
}): FolioTaskAgentItem {
  const { run, stage, local, localConnectionIds } = input;
  let availability: FolioTaskAgentItem["availability"] = "local";
  let unavailableReason = "";
  if (!local) {
    if (run.connectionId && localConnectionIds.size > 0 && !localConnectionIds.has(run.connectionId)) {
      availability = "remote";
      unavailableReason = "该会话位于其他主机，无法在当前主机直接打开。";
    } else if (run.connectionId && localConnectionIds.has(run.connectionId)) {
      availability = "unavailable";
      unavailableReason = "当前主机未找到该会话（可能已删除）。";
    } else {
      availability = "unavailable";
      unavailableReason = "未在当前主机找到该会话（可能位于其他主机或已删除）。";
    }
  }
  return {
    agentId: run.paseoAgentId,
    kind: "stage",
    availability,
    isCurrent: false,
    title: local?.title || run.paseoAgentTitle || stage?.name || run.paseoAgentId.slice(0, 8),
    stageName: stage?.name ?? "",
    stagePosition: stage?.position ?? null,
    stageArchived: stage?.archived ?? false,
    attempt: run.attempt,
    runId: run.id,
    runStatus: run.status,
    paseoStatus: local?.status ?? "",
    requiresAttention: local?.requiresAttention ?? false,
    attentionReason: local?.attentionReason ?? "",
    backgroundWorkCount: local?.backgroundWorkCount ?? 0,
    provider: local?.provider || run.provider || "",
    model: local?.model ?? "",
    workspaceId: local?.workspaceId ?? "",
    archivedAt: local?.archivedAt ?? "",
    lastActivityAt: local?.lastActivityAt || run.finishedAt || run.startedAt || "",
    connectionId: run.connectionId,
    unavailableReason,
  };
}

function computeDetailCounts(input: {
  stages: readonly FolioTaskDetailStage[];
  sourceAgent: FolioTaskAgentItem | null;
  relatedAgents: readonly FolioTaskAgentItem[];
}): FolioTaskDetailCounts {
  const byAgent = new Map<string, FolioTaskAgentItem>();
  const recordAgent = (agent: FolioTaskAgentItem) => {
    const prev = byAgent.get(agent.agentId);
    // Prefer a local live snapshot if the same agent appears more than once.
    if (!prev || (prev.availability !== "local" && agent.availability === "local")) {
      byAgent.set(agent.agentId, agent);
    }
  };
  for (const stage of input.stages) {
    for (const run of stage.runs) {
      if (run.agent) recordAgent(run.agent);
    }
  }
  if (input.sourceAgent) recordAgent(input.sourceAgent);
  for (const rel of input.relatedAgents) recordAgent(rel);

  let local = 0;
  let running = 0;
  let attention = 0;
  let error = 0;
  let archived = 0;
  let remote = 0;
  for (const item of byAgent.values()) {
    if (item.availability === "local") {
      local += 1;
      if (item.paseoStatus === "running" || item.paseoStatus === "initializing") running += 1;
      if (item.requiresAttention) attention += 1;
      if (item.paseoStatus === "error") error += 1;
    } else if (item.availability === "remote") {
      remote += 1;
    }
    if (item.archivedAt) archived += 1;
  }

  return {
    stagesTotal: input.stages.filter((stage) => !stage.archived).length || input.stages.length,
    sessionsTotal: byAgent.size,
    local,
    running,
    attention,
    error,
    archived,
    remote,
  };
}

/** Builds the full ordered stage-and-session view model without collapsing repeated runs of an agent. */
export function buildTaskDetailViewModel(input: {
  taskId: string;
  hostLabel: string;
  folioUrl: string;
  folioApiUrl?: string;
  folioState: "ready" | "degraded";
  folioMessage: string;
  folioErrorCode?: FolioErrorCode;
  capabilities?: FolioCapabilities;
  localAgents: readonly LocalAgentSnapshot[];
  extraLocalSnapshots?: ReadonlyMap<string, LocalAgentSnapshot>;
  folioDetail: ParsedFolioTaskDetail | null;
}): FolioTaskDetailOutput {
  const localById = new Map<string, LocalAgentSnapshot>();
  if (input.extraLocalSnapshots) {
    for (const [id, snap] of input.extraLocalSnapshots) {
      localById.set(id, snap);
    }
  }
  for (const snap of input.localAgents) {
    localById.set(snap.id, snap);
  }

  const localConnectionIds = new Set<string>();
  const rawRuns = input.folioDetail ? (input.folioDetail.allRuns ?? input.folioDetail.runs) : [];
  for (const run of rawRuns) {
    if (run.paseoAgentId && run.connectionId && localById.has(run.paseoAgentId)) {
      localConnectionIds.add(run.connectionId);
    }
  }

  const runsByStage = new Map<string, ParsedFolioRun[]>();
  const stageIds = new Set<string>((input.folioDetail?.stages ?? []).map((stage) => stage.id));
  const orphanRuns: ParsedFolioRun[] = [];
  for (const run of rawRuns) {
    if (run.taskStageId && stageIds.has(run.taskStageId)) {
      const bucket = runsByStage.get(run.taskStageId) ?? [];
      bucket.push(run);
      runsByStage.set(run.taskStageId, bucket);
    } else {
      orphanRuns.push(run);
    }
  }

  const usedAgentIds = new Set<string>();
  const currentStageId = input.folioDetail?.task?.currentStageId ?? "";
  let currentStageName = "";
  let currentStageKind = "";

  const sortedStages = (input.folioDetail?.stages ?? []).slice().sort(compareStages);
  const stages: FolioTaskDetailStage[] = [];
  for (const stage of sortedStages) {
    const stageRuns = (runsByStage.get(stage.id) ?? []).slice().sort(compareRuns);
    // Keep all active stages; include archived stages only when they hold runs.
    if (stage.archived && stageRuns.length === 0) continue;

    const mappedRuns: FolioTaskDetailRun[] = stageRuns.map((run) => {
      const agent = run.paseoAgentId
        ? buildRunAgentItem({
            run,
            stage,
            local: localById.get(run.paseoAgentId) ?? null,
            localConnectionIds,
          })
        : null;
      if (agent) usedAgentIds.add(agent.agentId);
      return {
        runId: run.id,
        attempt: run.attempt,
        runStatus: run.status,
        kind: run.kind ?? "",
        roleName: run.roleName ?? "",
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        connectionId: run.connectionId,
        agent,
      };
    });

    const isCurrent = Boolean(
      (currentStageId && stage.id === currentStageId) || (!currentStageId && stage.status === "active"),
    );
    if (isCurrent) {
      currentStageName = stage.name;
      currentStageKind = stage.kind ?? "";
    }

    stages.push({
      id: stage.id,
      position: stage.position,
      name: stage.name,
      kind: stage.kind ?? "",
      status: stage.status ?? "",
      roleName: stage.roleName ?? "",
      archived: stage.archived,
      isCurrent,
      runs: mappedRuns,
    });
  }

  if (orphanRuns.length > 0) {
    const sortedOrphans = orphanRuns.slice().sort(compareRuns);
    stages.push({
      id: "__unlinked__",
      position: null,
      name: "其他阶段运行",
      kind: "agent",
      status: "",
      roleName: "",
      archived: true,
      isCurrent: false,
      runs: sortedOrphans.map((run) => {
        const agent = run.paseoAgentId
          ? buildRunAgentItem({
              run,
              stage: null,
              local: localById.get(run.paseoAgentId) ?? null,
              localConnectionIds,
            })
          : null;
        if (agent) usedAgentIds.add(agent.agentId);
        return {
          runId: run.id,
          attempt: run.attempt,
          runStatus: run.status,
          kind: run.kind ?? "",
          roleName: run.roleName ?? "",
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
          connectionId: run.connectionId,
          agent,
        };
      }),
    });
  }

  let sourceAgent: FolioTaskAgentItem | null = null;
  const sourceAgentId = input.folioDetail?.sourceAgentId ?? null;
  if (sourceAgentId && !usedAgentIds.has(sourceAgentId)) {
    const local = localById.get(sourceAgentId) ?? null;
    usedAgentIds.add(sourceAgentId);
    sourceAgent = {
      agentId: sourceAgentId,
      kind: "source",
      availability: local ? "local" : "unavailable",
      isCurrent: false,
      title: local?.title || "来源会话",
      stageName: "",
      stagePosition: null,
      stageArchived: false,
      attempt: null,
      runId: "",
      runStatus: "",
      paseoStatus: local?.status ?? "",
      requiresAttention: local?.requiresAttention ?? false,
      attentionReason: local?.attentionReason ?? "",
      backgroundWorkCount: local?.backgroundWorkCount ?? 0,
      provider: local?.provider ?? "",
      model: local?.model ?? "",
      workspaceId: local?.workspaceId ?? "",
      archivedAt: local?.archivedAt ?? "",
      lastActivityAt: local?.lastActivityAt ?? "",
      connectionId: "",
      unavailableReason: local ? "" : "来源会话不在当前主机或已删除。",
    };
  }

  const relatedAgents: FolioTaskAgentItem[] = [];
  for (const local of input.localAgents) {
    if (usedAgentIds.has(local.id)) continue;
    usedAgentIds.add(local.id);
    relatedAgents.push({
      agentId: local.id,
      kind: "related",
      availability: "local",
      isCurrent: false,
      title: local.title || local.id.slice(0, 8),
      stageName: "",
      stagePosition: null,
      stageArchived: false,
      attempt: null,
      runId: "",
      runStatus: "",
      paseoStatus: local.status,
      requiresAttention: local.requiresAttention,
      attentionReason: local.attentionReason ?? "",
      backgroundWorkCount: local.backgroundWorkCount,
      provider: local.provider,
      model: local.model ?? "",
      workspaceId: local.workspaceId ?? "",
      archivedAt: local.archivedAt ?? "",
      lastActivityAt: local.lastActivityAt,
      connectionId: "",
      unavailableReason: "",
    });
  }
  relatedAgents.sort((a, b) => {
    const byTime = b.lastActivityAt.localeCompare(a.lastActivityAt);
    if (byTime !== 0) return byTime;
    return a.agentId.localeCompare(b.agentId);
  });

  const taskSummary = input.folioDetail
    ? {
        id: input.folioDetail.taskId,
        title: input.folioDetail.taskTitle,
        projectId: input.folioDetail.task?.projectId ?? "",
        projectName: input.folioDetail.task?.projectName ?? "",
        status: input.folioDetail.task?.status ?? "",
        workflowState: input.folioDetail.task?.workflowState ?? "",
        priority: input.folioDetail.task?.priority ?? "",
        currentStageId,
        currentStageName,
        currentStageKind,
        ...(input.folioDetail.task?.currentRunId !== undefined
          ? { currentRunId: input.folioDetail.task.currentRunId }
          : {}),
        nextAction: input.folioDetail.task?.nextAction ?? "",
        descriptionSummary: extractDescriptionSummary(input.folioDetail.task?.description ?? ""),
        updatedAt: input.folioDetail.task?.updatedAt ?? "",
        externalUrl: input.folioDetail.task?.externalUrl ?? "",
      }
    : null;

  return {
    taskId: input.taskId,
    folioState: input.folioState,
    folioMessage: input.folioMessage,
    ...(input.folioErrorCode ? { folioErrorCode: input.folioErrorCode } : {}),
    folioUrl: input.folioUrl,
    ...(input.folioApiUrl ? { folioApiUrl: input.folioApiUrl } : {}),
    hostLabel: input.hostLabel,
    task: taskSummary,
    stages,
    sourceAgent,
    relatedAgents,
    counts: computeDetailCounts({ stages, sourceAgent, relatedAgents }),
    ...(input.capabilities ? { capabilities: input.capabilities } : {}),
    ...(input.folioDetail?.acceptanceAction !== undefined
      ? { acceptanceAction: input.folioDetail.acceptanceAction }
      : {}),
    ...(input.folioDetail?.stageStopReason !== undefined
      ? { stageStopReason: input.folioDetail.stageStopReason }
      : {}),
    ...(input.folioDetail?.paseoPermissionPending !== undefined
      ? { paseoPermissionPending: input.folioDetail.paseoPermissionPending }
      : {}),
    ...(input.folioDetail?.activeBrief !== undefined
      ? { activeBrief: input.folioDetail.activeBrief }
      : {}),
    ...(input.folioDetail?.briefs !== undefined ? { briefs: input.folioDetail.briefs } : {}),
    ...(input.folioDetail?.attachments !== undefined
      ? { attachments: input.folioDetail.attachments }
      : {}),
  };
}

/** Loads full task stages, runs, and fused local Paseo session snapshots with graceful degradation. */
export async function loadFolioTaskDetail(input: {
  taskId: string;
  savedUrl: string;
  savedHealthUrl: string;
  savedToken: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  now?: () => Date;
  timeoutMs?: number;
  taskTimeoutMs?: number;
  readFile?: (path: string) => Promise<string>;
  home?: string;
  paseo: PaseoAgentsListLike | null | undefined;
}): Promise<FolioTaskDetailOutput> {
  const taskId = input.taskId.trim();
  const [host, localAgents, folioOutcome] = await Promise.all([
    readHostIdentity(input.paseo),
    collectLocalTaskAgents({ paseo: input.paseo, taskId }).catch((error: unknown) => {
      console.error("[folio] failed to list local task agents:", error instanceof Error ? error.message : String(error));
      return [] as LocalAgentSnapshot[];
    }),
    (async () => {
      const access = await resolveFolioAccess({
        savedUrl: input.savedUrl,
        savedHealthUrl: input.savedHealthUrl,
        savedToken: input.savedToken,
        env: input.env,
        fetchImpl: input.fetchImpl,
        now: input.now,
        timeoutMs: input.timeoutMs,
        readFile: input.readFile,
        home: input.home,
      });
      if (!access.ok) {
        const accessCode: FolioErrorCode =
          access.problem.state === "missing_token" ? "missing_token" : "transient";
        return {
          folioState: "degraded" as const,
          folioMessage: access.problem.message,
          folioErrorCode: accessCode,
          folioUrl: access.site.url,
          folioApiUrl: access.site.healthUrl,
          capabilities: access.site.capabilities,
          detail: null as ParsedFolioTaskDetail | null,
        };
      }
      const detail = await fetchFolioTaskDetail({
        healthUrl: access.site.healthUrl,
        token: access.token,
        taskId,
        fetchImpl: input.fetchImpl,
        timeoutMs: input.taskTimeoutMs,
      });
      if (!detail.ok) {
        return {
          folioState: "degraded" as const,
          folioMessage: detail.message,
          folioErrorCode: detail.code ?? "transient",
          folioUrl: access.site.url,
          folioApiUrl: access.site.healthUrl,
          capabilities: access.site.capabilities,
          detail: null as ParsedFolioTaskDetail | null,
        };
      }
      return {
        folioState: "ready" as const,
        folioMessage: "",
        folioErrorCode: undefined as FolioErrorCode | undefined,
        folioUrl: access.site.url,
        folioApiUrl: access.site.healthUrl,
        capabilities: access.site.capabilities,
        detail: detail.detail,
      };
    })(),
  ]);

  const knownIds = new Set(localAgents.map((agent) => agent.id));
  const candidateIds: string[] = [];
  if (folioOutcome.detail) {
    if (folioOutcome.detail.sourceAgentId && !knownIds.has(folioOutcome.detail.sourceAgentId)) {
      candidateIds.push(folioOutcome.detail.sourceAgentId);
    }
    for (const run of folioOutcome.detail.runs) {
      if (run.paseoAgentId && !knownIds.has(run.paseoAgentId) && !candidateIds.includes(run.paseoAgentId)) {
        candidateIds.push(run.paseoAgentId);
      }
    }
  }

  const extraLocalSnapshots = new Map<string, LocalAgentSnapshot>();
  const toLookup = candidateIds.slice(0, MAX_EXTRA_LOOKUPS);
  if (toLookup.length > 0 && typeof input.paseo?.agents?.ref === "function") {
    const settled = await Promise.all(
      toLookup.map(async (id) => ({ id, snap: await fetchSingleLocalAgent(input.paseo, id) })),
    );
    for (const entry of settled) {
      if (entry.snap) extraLocalSnapshots.set(entry.id, entry.snap);
    }
  }

  return buildTaskDetailViewModel({
    taskId,
    hostLabel: host.hostLabel || host.hostId || "",
    folioUrl: folioOutcome.folioUrl,
    ...(folioOutcome.folioApiUrl ? { folioApiUrl: folioOutcome.folioApiUrl } : {}),
    folioState: folioOutcome.folioState,
    folioMessage: folioOutcome.folioMessage,
    ...(folioOutcome.folioErrorCode ? { folioErrorCode: folioOutcome.folioErrorCode } : {}),
    ...(folioOutcome.capabilities ? { capabilities: folioOutcome.capabilities } : {}),
    localAgents,
    extraLocalSnapshots,
    folioDetail: folioOutcome.detail,
  });
}
