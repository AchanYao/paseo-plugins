import type {
  FolioAttachMode,
  FolioAttachSessionInput,
  FolioProject,
  FolioStageSummary,
  FolioTemplate,
} from "../shared/contract.js";
import { hasFolioStageLabel } from "../shared/wake.js";

export const ATTACH_SUMMARY_MAX_CHARS = 20_000;

export const ATTACH_MODE_OPTIONS: readonly { value: FolioAttachMode; label: string; hint: string }[] = [
  { value: "deliver", label: "已交付并推进", hint: "直接将所选阶段标为已交付，并自动推进至后续阶段。" },
  { value: "adopt", label: "接管继续", hint: "将该会话接入所选阶段继续跟踪，不立即推进。" },
];

export function resolveSelectedTemplateStages(input: {
  projects: readonly FolioProject[];
  templates: readonly FolioTemplate[];
  selectedProjectId: string;
  selectedTemplateId: string;
}): readonly FolioStageSummary[] {
  const templateId = input.selectedTemplateId.trim();
  if (!templateId) return [];
  const template = input.templates.find((item) => item.id === templateId);
  if (template?.stages && template.stages.length > 0) {
    return template.stages.slice().sort((left, right) => left.position - right.position);
  }
  const project = input.projects.find((item) => item.id === input.selectedProjectId);
  if (project && project.defaultTemplateId === templateId && project.defaultTemplateStages) {
    return project.defaultTemplateStages.slice().sort((left, right) => left.position - right.position);
  }
  return [];
}

/** Filters to ordered, non-dispatch Agent stages eligible for session attachment. */
export function eligibleAttachStages(stages: readonly FolioStageSummary[] | undefined): FolioStageSummary[] {
  if (!stages || stages.length === 0) return [];
  return stages
    .filter((stage) => stage.kind === "agent" && stage.allowAgentDispatch !== true)
    .slice()
    .sort((left, right) => left.position - right.position);
}

/** Counts how many template stages strictly precede the selected stage. */
export function skippedStagesBefore(
  stages: readonly FolioStageSummary[] | undefined,
  targetStageId: string,
): number {
  if (!stages || stages.length === 0 || !targetStageId.trim()) return 0;
  const sorted = stages.slice().sort((left, right) => left.position - right.position);
  const index = sorted.findIndex((stage) => stage.id === targetStageId.trim());
  return index > 0 ? index : 0;
}

export type AttachCandidateLike = {
  id?: string | null;
  background?: boolean | null;
  archivedAt?: string | null;
  labels?: Readonly<Record<string, string | undefined>> | null;
};

export function isStandaloneAttachCandidate(agent: AttachCandidateLike | null | undefined): boolean {
  if (!agent) return false;
  if (typeof agent.id !== "string" || !agent.id.trim()) return false;
  if (agent.background === true) return false;
  if (typeof agent.archivedAt === "string" && agent.archivedAt.trim().length > 0) return false;
  if (hasFolioStageLabel(agent.labels)) return false;
  return true;
}

export function resolveAttachTargetState(input: {
  supportsAttachSession: boolean;
  templateId: string;
  templateStages: readonly FolioStageSummary[];
  enabledDraft: boolean;
  conversationAgentId: string | null;
  conversationAgentEligible: boolean;
  selectedAgentIdDraft: string;
  candidateAgentIds?: readonly string[];
  manualAgentIdDraft: string;
  selectedStageIdDraft: string;
}): {
  canEnable: boolean;
  disabledReason: string;
  enabled: boolean;
  eligibleStages: FolioStageSummary[];
  effectiveStageId: string;
  skippedCount: number;
  effectiveAgentId: string;
  isSelfAttach: boolean;
} {
  const eligibleStages = eligibleAttachStages(input.templateStages);
  let disabledReason = "";
  if (!input.supportsAttachSession) {
    disabledReason = "当前 Folio 站点尚未升级，不支持建单时关联已有会话到指定阶段。";
  } else if (!input.templateId.trim()) {
    disabledReason = "请先选择一个包含 Agent 阶段的流程模板。";
  } else if (eligibleStages.length === 0) {
    disabledReason = "当前流程模板没有可关联的普通 Agent 阶段（已排除人工与分发阶段）。";
  }
  const canEnable = disabledReason === "";
  const enabled = canEnable && input.enabledDraft;

  const effectiveStageId = eligibleStages.some((stage) => stage.id === input.selectedStageIdDraft)
    ? input.selectedStageIdDraft
    : eligibleStages[0]?.id ?? "";
  const skippedCount = skippedStagesBefore(input.templateStages, effectiveStageId);

  const manualAgentId = input.manualAgentIdDraft.trim();
  const rawSelectedAgentId = input.selectedAgentIdDraft.trim();
  const selectedAgentId =
    rawSelectedAgentId &&
    (input.candidateAgentIds === undefined || input.candidateAgentIds.includes(rawSelectedAgentId))
      ? rawSelectedAgentId
      : "";
  const defaultAgentId =
    input.conversationAgentEligible && input.conversationAgentId ? input.conversationAgentId.trim() : "";
  const effectiveAgentId = manualAgentId || selectedAgentId || defaultAgentId;
  const isSelf =
    enabled &&
    Boolean(input.conversationAgentId?.trim()) &&
    effectiveAgentId === input.conversationAgentId!.trim();

  return {
    canEnable,
    disabledReason,
    enabled,
    eligibleStages,
    effectiveStageId,
    skippedCount,
    effectiveAgentId,
    isSelfAttach: isSelf,
  };
}

export function validateAttachDraft(input: {
  enabled: boolean;
  supportsAttachSession: boolean;
  templateId: string;
  effectiveAgentId: string;
  effectiveStageId: string;
  mode: FolioAttachMode;
  summary: string;
}): { ok: true } | { ok: false; message: string } {
  if (!input.enabled) return { ok: true };
  if (!input.supportsAttachSession) {
    return { ok: false, message: "当前 Folio 站点尚未升级，不支持建单时关联已有会话到指定阶段。" };
  }
  if (!input.templateId.trim()) {
    return { ok: false, message: "关联已有会话到指定阶段需要选择一个流程模板。" };
  }
  if (!input.effectiveStageId.trim()) {
    return { ok: false, message: "请选择一个可关联的普通 Agent 阶段。" };
  }
  if (!input.effectiveAgentId.trim()) {
    return { ok: false, message: "请选择或手动输入要关联的 Paseo 会话 ID。" };
  }
  if (input.mode === "deliver" && input.summary.length > ATTACH_SUMMARY_MAX_CHARS) {
    return { ok: false, message: `交付摘要不能超过 ${ATTACH_SUMMARY_MAX_CHARS} 字。` };
  }
  return { ok: true };
}

export function buildCreateAttachPayload(input: {
  agentId: string;
  templateStageId: string;
  mode: FolioAttachMode;
  summary: string;
}): FolioAttachSessionInput {
  const payload: FolioAttachSessionInput = {
    agentId: input.agentId.trim(),
    mode: input.mode,
  };
  const stageId = input.templateStageId.trim();
  if (stageId) payload.templateStageId = stageId;
  if (input.mode === "deliver") {
    const summary = input.summary.trim();
    if (summary) payload.summary = summary;
  }
  return payload;
}

export function shortAgentId(agentId: string): string {
  const trimmed = agentId.trim();
  if (trimmed.length <= 10) return trimmed;
  return `${trimmed.slice(0, 8)}…`;
}
