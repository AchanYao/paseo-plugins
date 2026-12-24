import type {
  FolioAttachMode,
  FolioCreateTaskInput,
  FolioProject,
  FolioStageSummary,
  FolioTemplate,
} from "../shared/contract.js";
import { missingTemplateMessage } from "../shared/template-shortcuts.js";

export const UPGRADE_REQUIRED_MESSAGE =
  "当前 Folio 站点尚未升级，不支持建单时关联已有 Paseo 会话到指定阶段，请先升级 Folio 服务端。";
export const MISSING_RUN_MESSAGE =
  "Folio 未返回阶段运行信息（run），可能是服务端版本不兼容，请到 Folio 核查任务状态。";
export const SELF_ATTACH_WAKE_NOTE =
  "当前会话已直接关联到任务阶段，不再注册游离会话完成唤醒。";

export const ATTACH_SUMMARY_MAX_CHARS = 20_000;
export const ATTACH_NEXT_ACTION_MAX_CHARS = 500;

export function resolveEffectiveAttachAgentId(input: Pick<FolioCreateTaskInput, "agentId" | "attachSession">): string {
  const explicit = input.attachSession?.agentId?.trim() ?? "";
  if (explicit) return explicit;
  return input.agentId?.trim() ?? "";
}

export function isSelfAttach(input: Pick<FolioCreateTaskInput, "agentId" | "attachSession">): boolean {
  if (!input.attachSession) return false;
  const sourceAgentId = input.agentId?.trim() ?? "";
  if (!sourceAgentId) return false;
  return resolveEffectiveAttachAgentId(input) === sourceAgentId;
}

export type BuiltAttachPayload =
  | {
      ok: true;
      payload: Record<string, unknown>;
      effectiveAgentId: string;
      mode: FolioAttachMode;
    }
  | { ok: false; message: string };

/**
 * Builds the upstream POST /api/agent/v1/tasks `attachSession` payload.
 * Enforces workspaceId isolation: parent workspaceId is only auto-filled when self-attaching.
 */
export function buildAttachSessionPayload(input: FolioCreateTaskInput): BuiltAttachPayload {
  const attach = input.attachSession;
  if (!attach) return { ok: false, message: "缺少阶段关联参数。" };

  const effectiveAgentId = resolveEffectiveAttachAgentId(input);
  if (!effectiveAgentId) {
    return { ok: false, message: "请指定要关联的 Paseo 会话 ID。" };
  }

  const mode: FolioAttachMode = attach.mode ?? "adopt";
  const rawSummary = attach.summary ?? "";
  if (mode === "adopt" && rawSummary.trim().length > 0) {
    return {
      ok: false,
      message: "接管继续（adopt）模式不允许填写交付摘要；如需直接标记已交付并推进，请切换为 deliver 模式。",
    };
  }
  if (rawSummary.length > ATTACH_SUMMARY_MAX_CHARS) {
    return { ok: false, message: `交付摘要不能超过 ${ATTACH_SUMMARY_MAX_CHARS} 字。` };
  }

  const nextAction = attach.nextAction?.trim() ?? "";
  if (nextAction.length > ATTACH_NEXT_ACTION_MAX_CHARS) {
    return { ok: false, message: `下一步说明不能超过 ${ATTACH_NEXT_ACTION_MAX_CHARS} 字。` };
  }

  const payload: Record<string, unknown> = {
    agentId: effectiveAgentId,
    mode,
  };

  const serverId = attach.serverId?.trim() || input.hostId?.trim() || "";
  if (serverId) payload.serverId = serverId;

  const connectionId = attach.connectionId?.trim() ?? "";
  if (connectionId) payload.connectionId = connectionId;

  const explicitWorkspaceId = attach.workspaceId?.trim() ?? "";
  if (explicitWorkspaceId) {
    payload.workspaceId = explicitWorkspaceId;
  } else if (isSelfAttach(input) && input.workspaceId?.trim()) {
    payload.workspaceId = input.workspaceId.trim();
  }

  const templateStageId = attach.templateStageId?.trim() ?? "";
  if (templateStageId) payload.templateStageId = templateStageId;

  if (mode === "deliver" && rawSummary.trim().length > 0) {
    payload.summary = rawSummary.trim();
  }

  if (nextAction) payload.nextAction = nextAction;

  return { ok: true, payload, effectiveAgentId, mode };
}

export function validateAttachPrecheck(input: {
  meta: {
    supportsAttachSession?: boolean;
    projects: readonly FolioProject[];
    templates: readonly FolioTemplate[];
  };
  projectId: string;
  templateId: string | undefined;
  autoStart: boolean;
  shortcutLabel?: string;
  attach: { templateStageId?: string };
}):
  | {
      ok: true;
      targetStage: FolioStageSummary | null;
      resolvedTemplate: FolioTemplate | null;
      templateStages: readonly FolioStageSummary[];
    }
  | { ok: false; message: string } {
  if (!input.meta.supportsAttachSession) {
    return { ok: false, message: UPGRADE_REQUIRED_MESSAGE };
  }
  if (!input.autoStart) {
    return {
      ok: false,
      message: "关联已有会话到指定阶段时必须立即启动流程，不能选择仅记待办。",
    };
  }
  if (input.templateId !== undefined && input.templateId.trim() === "") {
    return {
      ok: false,
      message: "关联已有会话到指定阶段需要选择包含 Agent 阶段的流程模板，不能选择无模板。",
    };
  }

  const project = input.meta.projects.find((item) => item.id === input.projectId) ?? null;
  const resolvedTemplateId =
    input.templateId?.trim() || project?.defaultTemplateId?.trim() || "";
  if (!resolvedTemplateId) {
    return {
      ok: false,
      message: "所选项目没有默认流程模板，无法关联已有会话到指定阶段，请先指定流程模板。",
    };
  }

  const template = input.meta.templates.find((item) => item.id === resolvedTemplateId) ?? null;
  if (!template) {
    return {
      ok: false,
      message: missingTemplateMessage(resolvedTemplateId, input.shortcutLabel),
    };
  }

  const stages = (template.stages && template.stages.length > 0
    ? template.stages
    : project?.defaultTemplateId === resolvedTemplateId && project.defaultTemplateStages
      ? project.defaultTemplateStages
      : []
  )
    .slice()
    .sort((left, right) => left.position - right.position);

  const requestedStageId = input.attach.templateStageId?.trim() ?? "";
  if (stages.length === 0) {
    return { ok: true, targetStage: null, resolvedTemplate: template, templateStages: stages };
  }

  if (requestedStageId) {
    const matched = stages.find((stage) => stage.id === requestedStageId);
    if (!matched) {
      return {
        ok: false,
        message: `所选流程模板「${template.name}」中不存在阶段 ${requestedStageId}，请重新选择目标阶段。`,
      };
    }
    if (matched.kind !== "agent") {
      return {
        ok: false,
        message: `阶段「${matched.name}」不是 Agent 阶段（类型为 ${matched.kind}），不支持关联已有会话。`,
      };
    }
    if (matched.allowAgentDispatch === true) {
      return {
        ok: false,
        message: `阶段「${matched.name}」是分发阶段，不支持关联已有会话，请选择普通 Agent 阶段。`,
      };
    }
    return { ok: true, targetStage: matched, resolvedTemplate: template, templateStages: stages };
  }

  const first = stages[0]!;
  if (first.kind !== "agent") {
    return {
      ok: false,
      message: `模板「${template.name}」的首阶段「${first.name}」不是 Agent 阶段，请显式指定一个 Agent 阶段。`,
    };
  }
  if (first.allowAgentDispatch === true) {
    return {
      ok: false,
      message: `模板「${template.name}」的首阶段「${first.name}」是分发阶段，不支持关联已有会话，请显式指定一个普通 Agent 阶段。`,
    };
  }
  return { ok: true, targetStage: first, resolvedTemplate: template, templateStages: stages };
}

const ATTACH_ERROR_LABELS: Readonly<Record<string, string>> = {
  session_already_bound: "目标 Paseo 会话已被其他 Folio 任务或阶段绑定，无法重复关联",
  session_owned_by_folio: "目标 Paseo 会话本身由 Folio 阶段创建，不能作为外部会话关联",
  session_has_permissions: "目标 Paseo 会话当前存在待处理的权限请求，请先处理后再关联",
  session_not_eligible: "目标 Paseo 会话当前不符合关联条件（可能已归档、属于后台会话或状态不可用）",
  workspace_mismatch: "目标 Paseo 会话的工作区与校验要求不匹配；若关联子代理，请勿传入父会话工作区 ID",
  invalid_stage_kind: "所选阶段类型不支持关联已有会话（仅支持非分发的 Agent 阶段）",
  bad_stage: "指定的目标阶段不存在或不属于当前流程模板",
  no_template: "所选项目没有可用的流程模板，无法关联已有会话",
  agent_missing: "在目标 Paseo 主机上找不到指定的会话 ID",
  paseo_unreachable: "Folio 服务端无法连接目标 Paseo 主机，请确认该主机在线",
  ambiguous_connection: "检测到多个匹配的 Paseo 主机连接，请显式指定 connectionId",
  send_prompt_unsupported: "目标 Paseo 主机连接暂不支持当前关联操作",
  bad_field: "阶段关联参数校验失败",
  workflow_busy: "任务流程正在处理其他状态变更，请稍后重试",
  stage_run_open: "当前阶段已存在进行中的运行记录，无法重复关联",
  waiting_human: "任务当前正等待人工处理，无法执行阶段关联",
  not_found: "未找到关联所需的目标资源（如连接、项目或会话）",
};

const UNAVAILABLE_ATTACH_CODES = new Set([
  "paseo_unreachable",
  "ambiguous_connection",
  "workflow_busy",
]);

export function isUnavailableAttachCode(code: string): boolean {
  return UNAVAILABLE_ATTACH_CODES.has(code);
}

export function isKnownAttachCode(code: string): boolean {
  return Object.hasOwn(ATTACH_ERROR_LABELS, code);
}

function inferAttachCodeFromMessage(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes("already bound")) return "session_already_bound";
  if (lower.includes("owned by folio") || lower.includes("folio stage")) return "session_owned_by_folio";
  if (lower.includes("pending permission")) return "session_has_permissions";
  if (lower.includes("workspace mismatch")) return "workspace_mismatch";
  if (lower.includes("paseo") && lower.includes("unreachable")) return "paseo_unreachable";
  if (lower.includes("ambiguous connection")) return "ambiguous_connection";
  if (lower.includes("agent") && lower.includes("not found")) return "agent_missing";
  return "";
}

export function mapAttachSessionError(code: string, message: string, status: number): string {
  const normalizedCode = code.trim();
  const detail = message.trim();
  const label =
    normalizedCode === "workspace_mismatch" && /server[_\s]?id/i.test(detail)
      ? "目标 Paseo 会话所在宿主机与校验要求不匹配"
      : ATTACH_ERROR_LABELS[normalizedCode] ??
        ATTACH_ERROR_LABELS[inferAttachCodeFromMessage(detail)] ??
        "";
  if (label) {
    return detail ? `${label}：${detail}` : `${label}。`;
  }
  return detail || `Folio 拒绝了阶段关联请求（HTTP ${status}）。`;
}
