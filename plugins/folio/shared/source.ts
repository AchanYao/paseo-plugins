import type { FolioCreateTaskInput } from "./contract.js";

export const FOLIO_DESCRIPTION_MAX_LENGTH = 20_000;
export const FOLIO_SOURCE_HEADER = "Paseo 来源会话";

export type FolioTaskSource = {
  agentId?: string;
  agentTitle?: string;
  hostId?: string;
  hostLabel?: string;
  workspaceId?: string;
  workspaceName?: string;
  workspaceBranch?: string;
  workspaceDirectory?: string;
  selectionRole?: "user" | "assistant";
  selectionMessageId?: string;
};

const SHORT_FIELD_LIMIT = 200;
const DIRECTORY_LIMIT = 1000;

function clamp(value: string | undefined, limit: number): string {
  const clean = (value ?? "").replace(/\s+/g, " ").trim();
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, limit - 1)}…`;
}

export function sourceFromCreateInput(input: FolioCreateTaskInput): FolioTaskSource {
  return {
    agentId: input.agentId,
    agentTitle: input.agentTitle,
    hostId: input.hostId,
    hostLabel: input.hostLabel,
    workspaceId: input.workspaceId,
    workspaceName: input.workspaceName,
    workspaceBranch: input.workspaceBranch,
    workspaceDirectory: input.workspacePath,
    ...(input.selectionRole ? { selectionRole: input.selectionRole } : {}),
    ...(input.selectionMessageId ? { selectionMessageId: input.selectionMessageId } : {}),
  };
}

export function formatTaskSource(source: FolioTaskSource): string {
  const agentId = clamp(source.agentId, SHORT_FIELD_LIMIT);
  const agentTitle = clamp(source.agentTitle, SHORT_FIELD_LIMIT);
  const hostLabel = clamp(source.hostLabel, SHORT_FIELD_LIMIT);
  const hostId = clamp(source.hostId, SHORT_FIELD_LIMIT);
  const host = hostLabel && hostId ? `${hostLabel}（${hostId}）` : hostLabel || hostId;
  const workspaceName = clamp(source.workspaceName, SHORT_FIELD_LIMIT);
  const workspaceId = clamp(source.workspaceId, SHORT_FIELD_LIMIT);
  const workspace = workspaceName && workspaceId ? `${workspaceName}（${workspaceId}）` : workspaceName || workspaceId;
  const branch = clamp(source.workspaceBranch, SHORT_FIELD_LIMIT);
  const directory = clamp(source.workspaceDirectory, DIRECTORY_LIMIT);
  const selectionRoleLabel =
    source.selectionRole === "assistant" ? "助手消息" : source.selectionRole === "user" ? "用户消息" : "";
  const selectionMessageId = clamp(source.selectionMessageId, SHORT_FIELD_LIMIT);
  const lines = [
    agentId ? `AgentId：${agentId}` : "",
    agentTitle ? `会话标题：${agentTitle}` : "",
    host ? `主机：${host}` : "",
    workspace ? `工作区：${workspace}` : "",
    branch ? `分支：${branch}` : "",
    directory ? `工作区目录：${directory}` : "",
    selectionRoleLabel ? `消息来源：${selectionRoleLabel}` : "",
    selectionMessageId ? `消息ID：${selectionMessageId}` : "",
  ].filter(Boolean);
  if (lines.length === 0) return "";
  return [FOLIO_SOURCE_HEADER, ...lines].join("\n");
}

function containsSource(text: string, source: FolioTaskSource, block: string): boolean {
  if (!text) return false;
  if (text.includes(block)) return true;
  const agentId = clamp(source.agentId, SHORT_FIELD_LIMIT);
  return !!agentId && text.includes(FOLIO_SOURCE_HEADER) && text.includes(`AgentId：${agentId}`);
}

function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  if (max === 1) return "…";
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

/** Appends the Paseo source block to the user's description without breaking the field limit. */
export function composeTaskDescription(description: string | undefined, source: FolioTaskSource | undefined): string {
  const text = (description ?? "").trim();
  const block = source ? formatTaskSource(source) : "";
  if (!block) return clipText(text, FOLIO_DESCRIPTION_MAX_LENGTH);
  if (containsSource(text, source!, block)) return text;
  const combined = `${text}${text ? "\n\n" : ""}${block}`;
  if (combined.length <= FOLIO_DESCRIPTION_MAX_LENGTH) return combined;
  const fittedBlock = clipText(block, FOLIO_DESCRIPTION_MAX_LENGTH);
  const available = FOLIO_DESCRIPTION_MAX_LENGTH - fittedBlock.length;
  if (!text || available <= "\n\n".length) return fittedBlock;
  const clipped = clipText(text, available - "\n\n".length);
  return clipped ? `${clipped}\n\n${fittedBlock}` : fittedBlock;
}