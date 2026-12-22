import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  exportDiagramToCanvasStore,
  PatchAttachmentMemoryStore,
} from "./server/canvas-bridge.js";
import {
  defaultSafeGitExec,
  readWorkspaceGitDiffs,
  type SafeGitExecutor,
} from "./server/git-diff.js";
import {
  visualLensInspectRpc,
  visualLensOpenInCanvasRpc,
  visualLensRememberAttachmentRpc,
  visualLensSearchAttachmentsRpc,
  visualLensWatchAgentSub,
  type ActiveDiffSource,
} from "./shared/contract.js";
import { extractDiagramsFromTimeline, type TimelineDiagramCarrier } from "./shared/diagram-extractor.js";
import {
  extractDiffFromTimelineItems,
  parseUnifiedDiff,
  type TimelineDiffCarrier,
} from "./shared/diff-parser.js";
import { analyzeToolLens, type TimelineToolCarrier } from "./shared/tool-lens.js";

export interface VisualLensServerDependencies {
  gitExec?: SafeGitExecutor;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}

export interface RawTimelineEntry {
  seqStart?: number;
  turnId?: string | null;
  item?: unknown;
}

export interface RawRetirement {
  seq: number;
  retireFromSeq: number;
}

type ActiveTimelineItem = TimelineDiffCarrier & TimelineDiagramCarrier & TimelineToolCarrier;

interface ActiveTimelineEntry {
  turnId: string | null;
  item: ActiveTimelineItem;
}

function filterActiveTimelineEntries(
  entries: readonly RawTimelineEntry[],
  retirements?: readonly RawRetirement[],
): ActiveTimelineEntry[] {
  const active: ActiveTimelineEntry[] = [];
  const retireList = retirements ?? [];

  for (const entry of entries) {
    if (!entry || typeof entry.item !== "object" || entry.item === null) continue;
    const seq = typeof entry.seqStart === "number" ? entry.seqStart : -1;
    if (
      seq >= 0 &&
      retireList.some((r) => seq >= r.retireFromSeq && seq < r.seq)
    ) {
      continue;
    }
    const item = entry.item as Record<string, unknown>;
    if (typeof item.type !== "string") continue;
    const turnId =
      typeof entry.turnId === "string" && entry.turnId.trim().length > 0
        ? entry.turnId
        : null;
    active.push({
      turnId,
      item: item as unknown as ActiveTimelineItem,
    });
  }
  return active;
}

function filterActiveTimelineItems(
  entries: readonly RawTimelineEntry[],
  retirements?: readonly RawRetirement[],
): ActiveTimelineItem[] {
  return filterActiveTimelineEntries(entries, retirements).map((entry) => entry.item);
}

/**
 * Selects active timeline items belonging exclusively to the latest turn:
 * 1. Filters out retired (`seqStart` within `[retireFromSeq, seq)`) and invalid entries.
 * 2. If any active entry carries a non-empty string `turnId`, finds the last such `turnId`
 *    and returns only active entries matching it.
 * 3. Otherwise falls back to all active entries strictly after the last `user_message`
 *    (or all active entries if no `user_message` is present).
 */
export function selectLatestTurnItems(
  entries: readonly RawTimelineEntry[],
  retirements?: readonly RawRetirement[],
): ActiveTimelineItem[] {
  const active = filterActiveTimelineEntries(entries, retirements);
  if (active.length === 0) return [];

  let latestTurnId: string | null = null;
  for (let i = active.length - 1; i >= 0; i -= 1) {
    const candidate = active[i]!.turnId;
    if (candidate !== null) {
      latestTurnId = candidate;
      break;
    }
  }

  if (latestTurnId !== null) {
    return active
      .filter((entry) => entry.turnId === latestTurnId)
      .map((entry) => entry.item);
  }

  let lastUserMessageIndex = -1;
  for (let i = active.length - 1; i >= 0; i -= 1) {
    if (active[i]!.item.type === "user_message") {
      lastUserMessageIndex = i;
      break;
    }
  }

  const sliceStart = lastUserMessageIndex >= 0 ? lastUserMessageIndex + 1 : 0;
  return active.slice(sliceStart).map((entry) => entry.item);
}

async function resolveVerifiedWorkspaceCwd(
  paseo: PluginHandlerContext["paseo"],
  workspaceId: string,
  agentSnapshotCwd?: string | null,
  agentSnapshotWorkspaceId?: string | null,
): Promise<string | null> {
  if (
    agentSnapshotWorkspaceId &&
    agentSnapshotWorkspaceId !== workspaceId
  ) {
    throw new Error("当前会话与目标工作区不匹配，已拒绝跨工作区读取");
  }

  try {
    const wsHandle = paseo.workspaces.ref(workspaceId);
    if (wsHandle.directory) return wsHandle.directory;
    const cached = wsHandle.current();
    if (cached?.workspaceDirectory) return cached.workspaceDirectory;
    const refreshed = await wsHandle.refresh();
    if (refreshed?.workspaceDirectory) return refreshed.workspaceDirectory;
  } catch {
    // Fall back to agent snapshot cwd if workspace metadata lookup is unavailable
  }

  if (agentSnapshotCwd && (!agentSnapshotWorkspaceId || agentSnapshotWorkspaceId === workspaceId)) {
    return agentSnapshotCwd;
  }
  return null;
}

export function registerVisualLensServer(
  server: PluginServerContext,
  deps: VisualLensServerDependencies = {},
) {
  const gitExec = deps.gitExec ?? defaultSafeGitExec;
  const attachmentMemory = new PatchAttachmentMemoryStore();

  server.handle(visualLensInspectRpc, async (input, { paseo }) => {
    let timelineItems: ActiveTimelineItem[] = [];
    let latestTurnItems: ActiveTimelineItem[] = [];
    let agentCwd: string | null = null;
    let agentWorkspaceId: string | null = null;

    const agentHandle = paseo.agents.ref(input.agentId);
    try {
      const page = await agentHandle.timeline.refetch({
        direction: "tail",
        limit: input.timelineLimit,
        wholeTurns: true,
      });
      agentCwd = page.agent?.cwd ?? null;
      agentWorkspaceId = page.agent?.workspaceId ?? null;
      timelineItems = filterActiveTimelineItems(page.entries, page.retirements);
      latestTurnItems = selectLatestTurnItems(page.entries, page.retirements);
    } catch {
      // Agent may still be a draft or without persisted timeline entries yet
    }

    if (!agentWorkspaceId || !agentCwd) {
      try {
        const cachedAgent = typeof agentHandle.current === "function" ? agentHandle.current() : null;
        if (cachedAgent) {
          agentWorkspaceId = agentWorkspaceId ?? cachedAgent.workspaceId ?? null;
          agentCwd = agentCwd ?? cachedAgent.cwd ?? null;
        } else if (typeof agentHandle.refresh === "function") {
          const refreshedAgent = await agentHandle.refresh();
          agentWorkspaceId = agentWorkspaceId ?? refreshedAgent?.agent?.workspaceId ?? null;
          agentCwd = agentCwd ?? refreshedAgent?.agent?.cwd ?? null;
        }
      } catch {
        // Optional fallback when agent handle metadata is unavailable
      }
    }

    const workspaceCwd = await resolveVerifiedWorkspaceCwd(
      paseo,
      input.workspaceId,
      agentCwd,
      agentWorkspaceId,
    );

    const gitSnap = await readWorkspaceGitDiffs(workspaceCwd, gitExec);
    const parsedGit = parseUnifiedDiff(gitSnap.workingDiff);
    const parsedStaged = parseUnifiedDiff(gitSnap.stagedDiff);
    const turnDiffRaw = extractDiffFromTimelineItems(timelineItems, workspaceCwd);
    const parsedTurns = parseUnifiedDiff(turnDiffRaw);
    const latestTurnDiffRaw = extractDiffFromTimelineItems(latestTurnItems, workspaceCwd);
    const latestTurnPatch = parseUnifiedDiff(latestTurnDiffRaw);

    if (gitSnap.workingTruncated) {
      parsedGit.truncated = true;
    }
    if (gitSnap.stagedTruncated) {
      parsedStaged.truncated = true;
    }

    let activeDiffSource: ActiveDiffSource = "git";
    let selectedPatch = parsedGit;

    if (input.diffSource === "git") {
      activeDiffSource = "git";
      selectedPatch = parsedGit;
    } else if (input.diffSource === "staged") {
      activeDiffSource = "staged";
      selectedPatch = parsedStaged;
    } else if (input.diffSource === "turns") {
      activeDiffSource = "turns";
      selectedPatch = parsedTurns;
    } else {
      // "auto": prefer uncommitted working git diff -> staged diff -> recent turn diff blocks
      if (gitSnap.isGitRepo && parsedGit.totalFiles > 0) {
        activeDiffSource = "git";
        selectedPatch = parsedGit;
      } else if (gitSnap.isGitRepo && parsedStaged.totalFiles > 0) {
        activeDiffSource = "staged";
        selectedPatch = parsedStaged;
      } else if (parsedTurns.totalFiles > 0) {
        activeDiffSource = "turns";
        selectedPatch = parsedTurns;
      } else {
        activeDiffSource = gitSnap.isGitRepo ? "git" : "turns";
        selectedPatch = gitSnap.isGitRepo ? parsedGit : parsedTurns;
      }
    }

    const diagrams = extractDiagramsFromTimeline(timelineItems);
    const toolLens = analyzeToolLens(timelineItems, { workspaceDir: workspaceCwd });

    return {
      isGitRepo: gitSnap.isGitRepo,
      activeDiffSource,
      gitFileCount: parsedGit.totalFiles,
      stagedFileCount: parsedStaged.totalFiles,
      turnFileCount: parsedTurns.totalFiles,
      ...(gitSnap.error ? { gitError: gitSnap.error } : {}),
      patch: selectedPatch,
      latestTurnPatch,
      diagrams,
      toolLens,
      fetchedAt: new Date().toISOString(),
    };
  });

  server.handle(visualLensRememberAttachmentRpc, async (input) => {
    attachmentMemory.remember(input.item);
    return { stored: true };
  });

  server.handle(visualLensSearchAttachmentsRpc, async (input) => {
    return { items: attachmentMemory.search(input.query) };
  });

  server.handle(visualLensOpenInCanvasRpc, async (input) => {
    return exportDiagramToCanvasStore({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      title: input.title,
      html: input.html,
      env: deps.env,
      homedir: deps.homedir,
    });
  });

  server.handle(visualLensWatchAgentSub, (input, { paseo, push, signal }) => {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const schedulePush = () => {
      if (signal.aborted || debounceTimer !== null) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (signal.aborted) return;
        void push({
          type: "timeline-updated",
          agentId: input.agentId,
          updatedAt: new Date().toISOString(),
        }).catch(() => {
          // Client disconnected before push completed
        });
      }, 350);
    };

    const unsubscribe = paseo.agents.ref(input.agentId).timeline.subscribe(() => {
      schedulePush();
    });

    return () => {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      unsubscribe();
    };
  });

  return () => {};
}

export default function contribute(server: PluginServerContext) {
  return registerVisualLensServer(server);
}
