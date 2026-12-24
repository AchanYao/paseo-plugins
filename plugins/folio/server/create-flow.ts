import type { FolioCreateTaskInput, FolioCreateTaskResult, FolioStatus } from "../shared/contract.js";
import { isSelfAttach, SELF_ATTACH_WAKE_NOTE } from "./attach-session.js";
import type { PaseoWakeApiLike, WakeService } from "./wake-service.js";

export type CreateTaskWithWakeDeps = {
  createTask: (
    input: FolioCreateTaskInput,
    signal?: AbortSignal,
  ) => Promise<{ site: FolioStatus; result: FolioCreateTaskResult }>;
  wakeService: Pick<WakeService, "registerWatch">;
};

/**
 * Shared task creation + wake-on-complete registration entry point.
 * Reused by `/folio`, the create side panel, `folio_create_task`, and future workflow-template tools.
 */
export async function createTaskWithWake(
  deps: CreateTaskWithWakeDeps,
  input: FolioCreateTaskInput,
  options?: {
    signal?: AbortSignal;
    paseo?: PaseoWakeApiLike | null;
    trustedToolCaller?: boolean;
  },
): Promise<{ site: FolioStatus; result: FolioCreateTaskResult }> {
  const outcome = await deps.createTask(input, options?.signal);
  if (outcome.result.state !== "created") {
    return outcome;
  }

  const wakeOnComplete = input.wakeOnComplete ?? true;
  const sourceAgentId = input.agentId?.trim() ?? "";

  let wakeRegistered = false;
  let wakeNote = "";
  if (isSelfAttach(input)) {
    wakeNote = SELF_ATTACH_WAKE_NOTE;
  } else if (!wakeOnComplete) {
    wakeNote = "未开启完成后自动唤醒。";
  } else if (!sourceAgentId) {
    wakeNote = "当前无关联对话，未开启完成后自动唤醒。";
  } else {
    try {
      const reg = await deps.wakeService.registerWatch({
        taskId: outcome.result.task.id,
        title: outcome.result.task.title,
        projectName: outcome.result.task.projectName || outcome.result.task.projectId,
        sourceAgentId,
        hostId: input.hostId,
        workspaceId: input.workspaceId,
        siteUrl: outcome.site.url,
        healthUrl: outcome.site.healthUrl,
        wakeOnComplete,
        trustedToolCaller: options?.trustedToolCaller,
        paseo: options?.paseo,
      });
      wakeRegistered = reg.registered;
      wakeNote = reg.note;
    } catch {
      wakeRegistered = false;
      wakeNote = "唤醒监听注册失败，请稍后手动关注任务进度。";
    }
  }

  return {
    site: outcome.site,
    result: {
      ...outcome.result,
      wakeRegistered,
      wakeNote,
    },
  };
}
