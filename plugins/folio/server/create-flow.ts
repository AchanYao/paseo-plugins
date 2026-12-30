import type { FolioCreateTaskInput, FolioCreateTaskResult, FolioStatus } from "../shared/contract.js";
import { isSelfAttach, SELF_ATTACH_WAKE_NOTE } from "./attach-session.js";
import {
  UNVERIFIED_CALLER_WAKE_NOTE,
  verifyTrustedToolCaller,
  type TrustedToolCaller,
  type VerifiedCreationWatchSource,
} from "./creation-watch.js";

export type CreateTaskWithWakeDeps = {
  createTask: (
    input: FolioCreateTaskInput,
    signal?: AbortSignal,
    creationWatch?: VerifiedCreationWatchSource,
  ) => Promise<{ site: FolioStatus; result: FolioCreateTaskResult }>;
};

/**
 * Shared task creation + best-effort creation-watch handoff entry point.
 * Reused by `/folio`, the create side panel, `folio_create_task`, and workflow-template shortcut tools.
 *
 * Only host-trusted interactive tool callers (`trustedToolCaller: true` with verified `context.agent`
 * and daemon host `self.serverId`) are eligible to hand off a creation watch to Folio. Ordinary RPCs
 * (`/folio`, panel, selection) always create the task normally without subscribing on behalf of a
 * caller-supplied agent ID or focus target.
 */
export async function createTaskWithWake(
  deps: CreateTaskWithWakeDeps,
  input: FolioCreateTaskInput,
  options?: {
    signal?: AbortSignal;
    paseo?: unknown;
    trustedToolCaller?: boolean;
    trustedCaller?: TrustedToolCaller | null;
  },
): Promise<{ site: FolioStatus; result: FolioCreateTaskResult }> {
  const wakeOnComplete = input.wakeOnComplete ?? true;
  let preDeniedNote: string | null = null;
  let verifiedSource: VerifiedCreationWatchSource | undefined;

  if (isSelfAttach(input)) {
    preDeniedNote = SELF_ATTACH_WAKE_NOTE;
  } else if (!wakeOnComplete) {
    preDeniedNote = "未开启完成后自动唤醒。";
  } else if (!options?.trustedToolCaller) {
    preDeniedNote = input.agentId?.trim()
      ? UNVERIFIED_CALLER_WAKE_NOTE
      : "当前无关联对话，未开启完成后自动唤醒。";
  } else {
    const caller: TrustedToolCaller | null =
      options.trustedCaller ?? (input.agentId?.trim() ? { agentId: input.agentId.trim() } : null);
    const verified = await verifyTrustedToolCaller(options.paseo, caller);
    if (verified.ok) {
      verifiedSource = verified.source;
    } else {
      preDeniedNote = verified.note;
    }
  }

  const outcome = await deps.createTask(input, options?.signal, verifiedSource);
  if (outcome.result.state !== "created") {
    return outcome;
  }

  if (preDeniedNote !== null) {
    return {
      site: outcome.site,
      result: {
        ...outcome.result,
        wakeRegistered: false,
        wakeStatus: "not_registered",
        wakeNote: preDeniedNote,
      },
    };
  }

  if (outcome.result.wakeStatus !== undefined) {
    return outcome;
  }

  const wakeRegistered = outcome.result.wakeRegistered === true;
  return {
    site: outcome.site,
    result: {
      ...outcome.result,
      wakeRegistered,
      wakeStatus: wakeRegistered ? "registered" : "not_registered",
      wakeNote:
        outcome.result.wakeNote ??
        (wakeRegistered
          ? "已由 Folio 登记提醒：需要人工处理或到达终态后排队通知原对话。"
          : "任务已创建，未登记提醒。"),
    },
  };
}
