import type { SideChatSessionBundle, SideChatThread } from "../shared/contract.js";
import { simpleStableHash } from "../shared/format.js";

export type ParsedSideSlashArgs =
  | { kind: "open-panel" }
  | { kind: "ask"; question: string }
  | { kind: "note"; text: string };

/**
 * Parses `/side` slash command arguments without sending anything to the main Agent:
 * - `/side` -> opens the Side Chat panel
 * - `/side ask <question>` or `/side ?<question>` or `/side ？<question>` -> triggers a Side-Ask
 * - `/side <note>` -> records a quick scratchpad note in the active side thread
 */
export function parseSideSlashArgs(rawArgs: string): ParsedSideSlashArgs {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return { kind: "open-panel" };
  }
  if (trimmed.startsWith("?") || trimmed.startsWith("？")) {
    const question = trimmed.slice(1).trim();
    return question ? { kind: "ask", question } : { kind: "open-panel" };
  }
  const askMatch = /^ask\s+([\s\S]+)$/iu.exec(trimmed);
  if (askMatch?.[1]?.trim()) {
    return { kind: "ask", question: askMatch[1].trim() };
  }
  return { kind: "note", text: trimmed };
}

/**
 * Resolves the active thread to render in the Side Chat panel.
 * Prefers `selectedThreadId` when it still exists; falls back to the most recently updated non-archived thread.
 */
export function resolveActiveThread(
  session: Pick<SideChatSessionBundle, "threads"> | null | undefined,
  selectedThreadId?: string | null,
): SideChatThread | null {
  if (!session) return null;
  const activeThreads = session.threads.filter((t) => !t.archived);
  if (activeThreads.length === 0) return null;
  if (selectedThreadId) {
    const found = activeThreads.find((t) => t.id === selectedThreadId);
    if (found) return found;
  }
  return activeThreads[0] ?? null;
}

/**
 * Resolves the target composer strictly for the bound `agentId`.
 * Never falls back to an unrelated `focused` composer when `agentId` is specified,
 * preventing accidental cross-session context injection.
 */
export function resolveTargetComposer<T>(input: {
  agentId: string;
  byAgent: readonly T[];
  focused: readonly T[];
}): T | null {
  if (input.agentId.trim()) {
    return input.byAgent[0] ?? null;
  }
  return input.focused[0] ?? null;
}

export function sessionAttachmentIdPrefix(workspaceId: string, agentId: string): string {
  const agentDigest = simpleStableHash(`${workspaceId}:${agentId}`);
  return `side-chat-${agentDigest}-`;
}

export function buildInjectButtonLabel(totalSelectedCount: number): string {
  return `将 ${totalSelectedCount} 条结论注入主输入框`;
}

export function buildPackageSendState(
  agentStatus: string | null | undefined,
  totalSelectedCount: number,
): {
  label: string;
  hint: string;
  isQueueing: boolean;
} {
  const isQueueing = agentStatus === "running" || agentStatus === "initializing";
  const suffix = totalSelectedCount > 0 ? ` (${totalSelectedCount})` : "";
  if (isQueueing) {
    return {
      label: `排队打包发送${suffix}`,
      hint:
        agentStatus === "initializing"
          ? "主会话正在启动，打包批注将排队等待就绪后执行"
          : "主会话运行中，打包批注将自动排队而不打断当前回合",
      isQueueing: true,
    };
  }
  return {
    label: `打包批注发送${suffix}`,
    hint: "",
    isQueueing: false,
  };
}

export function shouldRefetchOnSubscriptionStatus(
  previousStatus: string | null,
  nextStatus: string,
): boolean {
  return nextStatus === "live" && previousStatus !== "live";
}
