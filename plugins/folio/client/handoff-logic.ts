import type {
  CanvasHandoffCardEvaluation,
  CanvasHandoffFileReceipt,
  CanvasHandoffLaunchDraft,
  CanvasHandoffLaunchSource,
  CanvasHandoffOperation,
  CanvasHandoffPreflight,
  CanvasHandoffProblem,
  CanvasHandoffSelection,
} from "../shared/handoff.js";
import {
  canvasHandoffLaunchSourceSchema,
  canvasHandoffSelectionSchema,
} from "../shared/handoff.js";
import { hasFolioStageLabel } from "../shared/wake.js";
import { shortAgentId } from "./attach-logic.js";

export type HandoffPreflightReady = Extract<CanvasHandoffPreflight, { state: "ready" }>;

export type HandoffAgentLike = {
  id?: string | null;
  workspaceId?: string | null;
  hostId?: string | null;
  title?: string | null;
  background?: boolean | null;
  archivedAt?: string | null;
  labels?: Readonly<Record<string, string | undefined>> | null;
};

export type HandoffWorkspaceLike = {
  id: string;
  hostId?: string | null;
  name?: string | null;
  title?: string | null;
  branch?: string | null;
  directory?: string | null;
};

function present(value: string | null | undefined): string | undefined {
  const trimmed = (value ?? "").trim();
  return trimmed || undefined;
}

export function sameHandoffSource(
  left: Pick<CanvasHandoffLaunchSource, "hostId" | "workspaceId" | "agentId"> | null | undefined,
  right: Pick<CanvasHandoffLaunchSource, "hostId" | "workspaceId" | "agentId"> | null | undefined,
): boolean {
  if (!left || !right) return false;
  return (
    left.hostId === right.hostId &&
    left.workspaceId === right.workspaceId &&
    left.agentId === right.agentId
  );
}

export function handoffSourceKey(
  source: Pick<CanvasHandoffLaunchSource, "hostId" | "workspaceId" | "agentId"> | null | undefined,
): string {
  if (!source) return "";
  return `${source.hostId}\u0000${source.workspaceId}\u0000${source.agentId}`;
}

export function formatHandoffSourceLabel(source: CanvasHandoffLaunchSource): string {
  const agent = present(source.agentTitle) ?? shortAgentId(source.agentId);
  const workspace = present(source.workspaceName) ?? source.workspaceId;
  return `${agent} · ${workspace}`;
}

export function formatHandoffSourceShort(source: CanvasHandoffLaunchSource): string {
  return present(source.agentTitle) ?? shortAgentId(source.agentId);
}

/**
 * Resolves the conversation used as the handoff source from native layout focus.
 * Never falls back to `agentRefs[0]` and rejects background/archived/stage/cwd_* sessions.
 */
export function resolveHandoffSource(input: {
  host: { id: string; label: string };
  workspaceId: string;
  workspace: HandoffWorkspaceLike | null | undefined;
  layoutAgentId: string | null;
  agent: HandoffAgentLike | null | undefined;
}):
  | { state: "ready"; source: CanvasHandoffLaunchSource }
  | { state: "unavailable"; reason: string } {
  if (input.workspace?.hostId && input.workspace.hostId !== input.host.id) {
    return { state: "unavailable", reason: "工作区不属于当前主机。" };
  }
  const agentId = present(input.layoutAgentId);
  if (!agentId) {
    return { state: "unavailable", reason: "未找到明确的当前对话。" };
  }
  if (agentId.startsWith("cwd_")) {
    return { state: "unavailable", reason: "临时工作目录会话不能作为选稿来源。" };
  }
  const agent = input.agent ?? null;
  if (!agent || present(agent.id) !== agentId) {
    return { state: "unavailable", reason: "未找到明确的当前对话。" };
  }
  if (agent.background === true) {
    return { state: "unavailable", reason: "后台会话不能作为选稿来源。" };
  }
  if (present(agent.archivedAt)) {
    return { state: "unavailable", reason: "已归档会话不能作为选稿来源。" };
  }
  if (hasFolioStageLabel(agent.labels)) {
    return { state: "unavailable", reason: "流程阶段会话不能作为普通选稿来源。" };
  }
  if (present(agent.workspaceId) && agent.workspaceId !== input.workspaceId) {
    return { state: "unavailable", reason: "当前对话不在本工作区。" };
  }
  if (present(agent.hostId) && agent.hostId !== input.host.id) {
    return { state: "unavailable", reason: "当前对话不属于当前主机。" };
  }
  const source: CanvasHandoffLaunchSource = {
    hostId: input.host.id,
    hostLabel: present(input.host.label),
    workspaceId: input.workspaceId,
    workspaceName: present(input.workspace?.name) ?? present(input.workspace?.title),
    workspaceBranch: present(input.workspace?.branch),
    workspaceDirectory: present(input.workspace?.directory),
    agentId,
    agentTitle: present(agent.title),
  };
  return { state: "ready", source: canvasHandoffLaunchSourceSchema.parse(source) };
}

/** True when a conversation can be offered as an explicit handoff source in this workspace. */
// --- Selection operations -------------------------------------------------

function normalizeSelection(selection: CanvasHandoffSelection): CanvasHandoffSelection {
  return {
    cardId: selection.cardId,
    version: selection.version,
    includeNotes: selection.includeNotes === true,
    originalAssetIds: [...new Set(selection.originalAssetIds)].sort(),
  };
}

export function sortHandoffSelections(
  selections: readonly CanvasHandoffSelection[],
): CanvasHandoffSelection[] {
  return selections
    .map(normalizeSelection)
    .sort((left, right) => left.cardId.localeCompare(right.cardId));
}

export function handoffSelectionSignature(selections: readonly CanvasHandoffSelection[]): string {
  return JSON.stringify(sortHandoffSelections(selections));
}

export function upsertHandoffSelection(
  selections: readonly CanvasHandoffSelection[],
  next: CanvasHandoffSelection,
): CanvasHandoffSelection[] {
  const byCard = new Map<string, CanvasHandoffSelection>();
  for (const selection of selections) byCard.set(selection.cardId, normalizeSelection(selection));
  byCard.set(next.cardId, normalizeSelection(next));
  return sortHandoffSelections([...byCard.values()]);
}

/** Per-card explicit version change resets notes opt-in and original-image fallback. */
export function changeHandoffSelectionVersion(
  selection: CanvasHandoffSelection,
  version: number,
): CanvasHandoffSelection {
  return {
    cardId: selection.cardId,
    version,
    includeNotes: false,
    originalAssetIds: [],
  };
}

export function toggleHandoffNotes(
  selections: readonly CanvasHandoffSelection[],
  cardId: string,
): CanvasHandoffSelection[] {
  return sortHandoffSelections(
    selections.map((selection) =>
      selection.cardId === cardId
        ? { ...selection, includeNotes: !selection.includeNotes }
        : selection,
    ),
  );
}

export function toggleHandoffOriginalAsset(
  selections: readonly CanvasHandoffSelection[],
  cardId: string,
  assetId: string,
): CanvasHandoffSelection[] {
  return sortHandoffSelections(
    selections.map((selection) => {
      if (selection.cardId !== cardId) return selection;
      const has = selection.originalAssetIds.includes(assetId);
      return {
        ...selection,
        originalAssetIds: has
          ? selection.originalAssetIds.filter((id) => id !== assetId)
          : [...selection.originalAssetIds, assetId],
      };
    }),
  );
}

export function removeHandoffSelection(
  selections: readonly CanvasHandoffSelection[],
  cardId: string,
): CanvasHandoffSelection[] {
  return sortHandoffSelections(selections.filter((selection) => selection.cardId !== cardId));
}

/** Validates and normalizes a one-use launch draft selection (explicit version, notes off). */
export function selectionFromLaunch(draft: CanvasHandoffLaunchDraft): CanvasHandoffSelection {
  return canvasHandoffSelectionSchema.parse({
    cardId: draft.card.cardId,
    version: draft.card.version,
    includeNotes: false,
    originalAssetIds: [],
  });
}

// --- Preflight evaluation ------------------------------------------------

export function handoffEvaluationMap(
  preflight: HandoffPreflightReady | null,
): Record<string, CanvasHandoffCardEvaluation> {
  const map: Record<string, CanvasHandoffCardEvaluation> = {};
  for (const card of preflight?.cards ?? []) map[card.cardId] = card;
  return map;
}

export function resolveHandoffCardBlock(
  selection: CanvasHandoffSelection,
  evaluation: CanvasHandoffCardEvaluation | null | undefined,
): { blocked: boolean; message: string } {
  if (!evaluation) {
    return { blocked: true, message: "尚未核对所选版本，请稍候。" };
  }
  if (evaluation.cardId !== selection.cardId || evaluation.version !== selection.version) {
    return { blocked: true, message: "所选版本与核对结果不一致，请重新核对。" };
  }
  if (evaluation.state === "broken" || evaluation.state === "invalid") {
    return {
      blocked: true,
      message: evaluation.message ?? "原稿不完整或素材异常，请修复素材或换版。",
    };
  }
  if (evaluation.state === "over_limit") {
    if (selection.originalAssetIds.length === 0) {
      return {
        blocked: true,
        message: evaluation.message ?? "内联后超过 2 MiB，请选择合规原图或换版。",
      };
    }
    return validateOriginalSelection(selection, evaluation);
  }
  // evaluation.state === "ready": HTML is within limit, but an explicit original-image
  // choice returned by a previous preflight is still valid while every selected asset
  // remains eligible. The chooser stays available so the user can adjust or cancel it.
  if (selection.originalAssetIds.length > 0) {
    return validateOriginalSelection(selection, evaluation);
  }
  return { blocked: false, message: "" };
}

function validateOriginalSelection(
  selection: CanvasHandoffSelection,
  evaluation: CanvasHandoffCardEvaluation,
): { blocked: boolean; message: string } {
  const eligible = new Set(
    evaluation.originalImages.filter((image) => image.eligible).map((image) => image.assetId),
  );
  if (selection.originalAssetIds.some((assetId) => !eligible.has(assetId))) {
    return { blocked: true, message: "所选原图不合规或已变更，请重新选择。" };
  }
  return { blocked: false, message: "" };
}

export function effectiveHandoffNotes(
  selection: CanvasHandoffSelection,
  evaluation: CanvasHandoffCardEvaluation | null | undefined,
): boolean {
  return selection.includeNotes && (evaluation?.openNoteCount ?? 0) > 0;
}

export function countHandoffPlannedFiles(
  selections: readonly CanvasHandoffSelection[],
  preflight: HandoffPreflightReady | null,
): number {
  if (preflight) return preflight.files.length;
  return selections.reduce((total, selection) => {
    const base = selection.originalAssetIds.length > 0 ? selection.originalAssetIds.length : 1;
    return total + base + (selection.includeNotes ? 1 : 0);
  }, 0);
}

export function resolveHandoffSubmitState(input: {
  source: CanvasHandoffLaunchSource | null;
  selections: readonly CanvasHandoffSelection[];
  preflight: HandoffPreflightReady | null;
  preflightProblem: string;
  expectedPreflightGeneration: number;
  expectedStorageGeneration: string;
  preflightStorageGeneration: string;
  title: string;
  attachEnabled: boolean;
  pendingLaunch: boolean;
  busy: boolean;
  staleMessage?: string;
  siteUrl?: string;
  apiUrl?: string;
}): { ok: boolean; message: string } {
  if (input.busy) return { ok: false, message: "正在提交，请勿重复操作。" };
  if (input.staleMessage) return { ok: false, message: input.staleMessage };
  if (input.siteUrl !== undefined || input.apiUrl !== undefined) {
    if (!input.siteUrl || !input.apiUrl) {
      return { ok: false, message: "Folio 站点配置已变更或缺失，请重新核对后再提交。" };
    }
  }
  if (!input.source) return { ok: false, message: "无法确认来源对话。" };
  if (input.selections.length === 0) return { ok: false, message: "尚未选择画布。" };
  if (input.attachEnabled) {
    return { ok: false, message: "带稿与关联已有会话互斥，请取消关联后再提交。" };
  }
  if (input.pendingLaunch) return { ok: false, message: "请先处理待确认的替换。" };
  if (!input.title.trim()) return { ok: false, message: "请填写任务标题。" };
  if (input.preflightProblem) return { ok: false, message: input.preflightProblem };
  if (!input.preflight) return { ok: false, message: "正在核对所选版本，请稍候。" };
  if (
    !input.expectedStorageGeneration ||
    !input.preflightStorageGeneration ||
    input.expectedStorageGeneration !== input.preflightStorageGeneration
  ) {
    return { ok: false, message: "本地画布存储目录或状态已变更，请重新核对后再提交。" };
  }
  if (
    input.preflight.preflightGeneration !== input.expectedPreflightGeneration ||
    input.preflight.source.workspaceId !== input.source.workspaceId ||
    input.preflight.source.agentId !== input.source.agentId
  ) {
    return { ok: false, message: "快照已变更，请重新核对后再提交。" };
  }
  if (!input.preflight.snapshotDigest.trim() || !input.preflight.confirmationId) {
    return { ok: false, message: "所选版本尚不可提交，请先处理下方提示。" };
  }
  const evaluations = handoffEvaluationMap(input.preflight);
  for (const selection of input.selections) {
    const block = resolveHandoffCardBlock(selection, evaluations[selection.cardId]);
    if (block.blocked) return { ok: false, message: block.message };
  }
  if (input.preflight.files.length === 0) {
    return { ok: false, message: "没有可提交的附件。" };
  }
  return { ok: true, message: "" };
}

export type HandoffPreflightMatch =
  | { state: "idle" }
  | { state: "loading" }
  | { state: "ready"; preflight: HandoffPreflightReady }
  | { state: "problem"; problem: CanvasHandoffProblem };

type CapturedHandoffPreflight = CanvasHandoffPreflight & {
  clientStorageGeneration?: unknown;
};

/** Attach the local storage generation that was actually queried to a preflight result. */
export function captureHandoffPreflightStorage(
  data: CanvasHandoffPreflight,
  storageGeneration: string,
): CanvasHandoffPreflight {
  return { ...data, clientStorageGeneration: storageGeneration } as CapturedHandoffPreflight;
}

/** Read the captured local storage generation from a confirmed preflight result. */
export function handoffPreflightStorageGeneration(
  preflight: HandoffPreflightReady | null,
): string {
  const value = (preflight as CapturedHandoffPreflight | null)?.clientStorageGeneration;
  return typeof value === "string" ? value : "";
}

export function matchHandoffPreflight(input: {
  data: unknown;
  source: CanvasHandoffLaunchSource | null;
  generation: number;
  storageGeneration?: string;
}): HandoffPreflightMatch {
  if (!input.source) return { state: "idle" };
  const data = input.data as CapturedHandoffPreflight | undefined;
  if (!data) return { state: "loading" };
  if (
    input.storageGeneration !== undefined &&
    data.clientStorageGeneration !== input.storageGeneration
  ) {
    return { state: "loading" };
  }
  if (data.state !== "ready") {
    return { state: "problem", problem: data };
  }
  if (
    data.preflightGeneration !== input.generation ||
    data.source.workspaceId !== input.source.workspaceId ||
    data.source.agentId !== input.source.agentId
  ) {
    return { state: "loading" };
  }
  return { state: "ready", preflight: data };
}

export type HandoffCanvasGate = {
  ready: boolean;
  storageGeneration: string;
  known?: boolean;
};

/** Ready-to-unready or generation changes invalidate picked versions, notes, and pending confirmations. */
export function shouldClearHandoffSelectionsOnCanvasChange(
  previous: HandoffCanvasGate,
  next: HandoffCanvasGate,
): boolean {
  if (previous.ready) {
    if (!next.ready) return true;
    return previous.storageGeneration !== next.storageGeneration;
  }
  // A loaded non-ready state replaces the initial "not loaded yet" state with a stale selection.
  return previous.known === false && next.known === true && !next.ready;
}

export function formatHandoffProblem(problem: { state: string; message?: string }): string {
  const message = present(problem.message);
  if (message) return message;
  switch (problem.state) {
    case "missing_token":
      return "未配置访问令牌。请在 Folio 设置中补全凭据。";
    case "unauthorized":
      return "Folio 站点拒绝了当前凭据。请在设置中更新令牌后重试。";
    case "forbidden":
      return "当前身份没有创建任务或上传附件的权限。";
    case "unavailable":
      return "无法连接到 Folio 站点。请检查网络或站点地址。";
    case "invalid_input":
      return "提交内容无效，请检查后重试。";
    case "source_invalid":
      return "无法确认来源对话。仍可建单；要带稿，请从原对话打开。";
    case "site_changed":
      return "Folio 站点或身份已变更，本次交接已停止。未自动改用新站点。";
    case "snapshot_changed":
      return "所选版本或未解决意见已变更，请重新核对后再提交。";
    case "storage_changed":
      return "本地画布存储目录或状态已变更，请重新选择并核对后再提交。";
    case "not_found":
      return "未找到该交接记录。";
    default:
      return "Folio 站点返回了未预期的结果，请稍后重试或到原站核对。";
  }
}

export function isHandoffConnectionProblem(state: string): boolean {
  return [
    "missing_token",
    "unauthorized",
    "forbidden",
    "unavailable",
    "site_changed",
  ].includes(state);
}

// --- Result / operation state -------------------------------------------

export function handoffFileCounts(files: readonly CanvasHandoffFileReceipt[]): {
  total: number;
  uploaded: number;
  failed: number;
  unknown: number;
  pending: number;
} {
  let uploaded = 0;
  let failed = 0;
  let unknown = 0;
  let pending = 0;
  for (const file of files) {
    if (file.status === "uploaded") uploaded += 1;
    else if (file.status === "failed") failed += 1;
    else if (file.status === "unknown") unknown += 1;
    else pending += 1;
  }
  return { total: files.length, uploaded, failed, unknown, pending };
}

export function handoffOperationCanRetryUploads(operation: CanvasHandoffOperation): boolean {
  if (operation.blocked) return false;
  if (operation.createState !== "created" || !operation.taskId) return false;
  if (handoffStartState(operation) === "starting") return false;
  const counts = handoffFileCounts(operation.files);
  return counts.failed + counts.pending > 0 && counts.unknown === 0;
}

export function handoffOperationCanReconcile(operation: CanvasHandoffOperation): boolean {
  if (operation.createState === "creating" || operation.startState === "starting") return true;
  if (!operation.taskId) return false;
  if (operation.createState !== "created") return false;
  if (operation.blocked) return true;
  return (
    operation.files.some((file) => file.status === "unknown") ||
    operation.startState === "unknown"
  );
}

export function handoffOperationCanRetryStart(operation: CanvasHandoffOperation): boolean {
  if (operation.blocked) return false;
  if (operation.createState !== "created" || !operation.taskId) return false;
  if (!operation.willStart) return false;
  if (operation.files.length === 0) return false;
  if (operation.files.some((file) => file.status !== "uploaded")) return false;
  return handoffStartState(operation) === "failed";
}

/** Explicit start for a task whose uploads were reconciled after losing the start receipt. */
export function handoffOperationCanStart(operation: CanvasHandoffOperation): boolean {
  if (operation.blocked) return false;
  if (operation.createState !== "created" || !operation.taskId) return false;
  if (!operation.willStart) return false;
  if (operation.files.length === 0) return false;
  if (operation.files.some((file) => file.status !== "uploaded")) return false;
  return handoffStartState(operation) === "waiting";
}

/** A settled operation may return to a fresh form only when nothing known or unknown is discarded. */
export function handoffOperationCanStartNew(operation: CanvasHandoffOperation): boolean {
  const closed = "closed" in operation && operation.closed === true;
  if (!closed) return false;
  if (operation.createState !== "created" || !operation.taskId) return false;
  if (operation.files.some((file) => file.status !== "uploaded")) return false;
  const startState = handoffStartState(operation);
  if (
    startState === "starting" ||
    startState === "unknown" ||
    startState === "waiting" ||
    startState === "failed"
  ) {
    return false;
  }
  return true;
}

export function handoffOperationCanAbandon(operation: CanvasHandoffOperation): boolean {
  return operation.createState === "create_unknown";
}

function handoffStartState(operation: CanvasHandoffOperation): string {
  const state: string = operation.startState;
  return state;
}

export function handoffOperationHeadline(operation: Pick<
  CanvasHandoffOperation,
  "createState" | "taskId"
>): { tone: "ok" | "warn" | "neutral"; label: string } {
  if (operation.createState === "created" && operation.taskId) {
    return { tone: "ok", label: "Folio 任务已创建" };
  }
  if (operation.createState === "create_unknown") {
    return { tone: "warn", label: "建单待核对" };
  }
  return { tone: "neutral", label: "正在创建任务" };
}

export function handoffFileStatusLabel(status: CanvasHandoffFileReceipt["status"]): string {
  switch (status) {
    case "uploaded":
      return "已入库";
    case "failed":
      return "上传失败";
    case "unknown":
      return "待核对";
    default:
      return "待上传";
  }
}

export function handoffFileStatusTone(
  status: CanvasHandoffFileReceipt["status"],
): "ok" | "bad" | "warn" | "neutral" {
  switch (status) {
    case "uploaded":
      return "ok";
    case "failed":
      return "bad";
    case "unknown":
      return "warn";
    default:
      return "neutral";
  }
}

export function handoffOperationNotices(
  operation: CanvasHandoffOperation,
): Array<{ tone: "warn" | "bad" | "ok"; text: string }> {
  const notices: Array<{ tone: "warn" | "bad" | "ok"; text: string }> = [];
  const counts = handoffFileCounts(operation.files);
  if (operation.createState === "create_unknown") {
    notices.push({
      tone: "warn",
      text: present(operation.createMessage) ?? "没有收到建单回执。请按标题在原站看板核对，勿重复建单。",
    });
  }
  if (operation.blocked) {
    notices.push({
      tone: "warn",
      text: operation.blocked.message.trim() || "站点已变更，补传已停止。请恢复原站点和原身份，再核对任务。",
    });
  }
  if (counts.unknown > 0) {
    notices.push({
      tone: "warn",
      text: "上传后连接中断，请先核对原任务的附件。不会自动重发。",
    });
  } else if (operation.createState === "created") {
    if (counts.failed > 0 && counts.pending > 0) {
      notices.push({
        tone: "warn",
        text: `有 ${counts.failed} 件上传失败、${counts.pending} 件尚未上传。只补传未入库文件，不重建任务，也不重传原稿。`,
      });
    } else if (counts.failed > 0) {
      notices.push({
        tone: "warn",
        text: `有 ${counts.failed} 件上传失败。只补传失败文件，不重建任务，也不重传原稿。`,
      });
    } else if (counts.pending > 0) {
      notices.push({
        tone: "warn",
        text: `有 ${counts.pending} 件尚未上传。只补传未入库文件，不重建任务，也不重传原稿。`,
      });
    }
  }
  const startState = handoffStartState(operation);
  if (startState === "failed") {
    notices.push({
      tone: "warn",
      text: "附件已齐。只重试启动，不再上传。",
    });
  }
  if (startState === "forbidden") {
    notices.push({
      tone: "warn",
      text: present(operation.startMessage) ?? "当前令牌缺少启动权限，无法启动流程；不提供重试。",
    });
  }
  if (startState === "unknown") {
    notices.push({
      tone: "warn",
      text: "启动回执丢失。请打开原任务核对，不会自动重发。",
    });
  }
  return notices;
}

export function handoffOperationStartStatus(operation: CanvasHandoffOperation): {
  label: string;
  tone: "ok" | "bad" | "warn" | "neutral";
} {
  if (!operation.willStart) return { label: "按选择暂不启动", tone: "neutral" };
  if (operation.createState !== "created" || !operation.taskId) {
    return { label: "待核对", tone: "warn" };
  }
  if (operation.blocked) return { label: "等待附件齐全", tone: "warn" };
  const allUploaded =
    operation.files.length > 0 && operation.files.every((file) => file.status === "uploaded");
  const startState = handoffStartState(operation);
  if (startState === "started") return { label: "已启动", tone: "ok" };
  if (startState === "observed") return { label: "已观测到运行", tone: "ok" };
  if (startState === "failed") return { label: "启动失败", tone: "bad" };
  if (startState === "forbidden") return { label: "无权限启动", tone: "bad" };
  if (startState === "unknown") return { label: "待核对", tone: "warn" };
  if (startState === "starting") return { label: "启动中…", tone: "neutral" };
  if (!allUploaded) return { label: "等待附件齐全", tone: "warn" };
  return { label: "待启动", tone: "warn" };
}

export function handoffOperationWakeStatus(operation: CanvasHandoffOperation): {
  label: string;
  tone: "ok" | "bad" | "warn" | "neutral";
} {
  if (!operation.wakeRequested) return { label: "未启用", tone: "neutral" };
  if (operation.createState !== "created" || !operation.taskId) {
    return { label: "待核对", tone: "warn" };
  }
  if (operation.wakeState === "registered") return { label: "已登记", tone: "ok" };
  if (operation.wakeState === "failed") return { label: "登记失败", tone: "bad" };
  if (operation.wakeState === "unknown") return { label: "待核对", tone: "warn" };
  return { label: "待登记", tone: "warn" };
}

// --- Formatting & intent -------------------------------------------------

export function formatHandoffMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatHandoffVersionList(selections: readonly CanvasHandoffSelection[]): string {
  return sortHandoffSelections(selections)
    .map((selection) => `v${selection.version}`)
    .join("、");
}

export function resolveHandoffStartIntent(input: {
  hasSelections: boolean;
  attachEnabled: boolean;
  autoStart: boolean;
  templateId: string | null;
}): boolean {
  if (input.attachEnabled) return true;
  if (!input.hasSelections) return input.autoStart;
  return input.autoStart && (input.templateId === null || input.templateId.trim() !== "");
}

export function handoffStartIntentLabel(input: {
  hasSelections: boolean;
  willStart: boolean;
}): string {
  if (!input.hasSelections) return input.willStart ? "立即启动" : "暂不启动";
  return input.willStart ? "入库后启动" : "暂不启动";
}

export function handoffFooterCountLabel(input: {
  selections: readonly CanvasHandoffSelection[];
  preflight: HandoffPreflightReady | null;
  blocked: boolean;
}): string {
  if (input.selections.length === 0) return "不带画布";
  const versions = formatHandoffVersionList(input.selections);
  if (input.blocked) return `${versions} · 选稿待处理`;
  const count = countHandoffPlannedFiles(input.selections, input.preflight);
  return `${versions} · ${count} 件附件`;
}

export function newClientSubmissionId(): string {
  const cryptoLike = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (cryptoLike && typeof cryptoLike.randomUUID === "function") {
    return `hand_sub_${cryptoLike.randomUUID()}`;
  }
  return `hand_sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

// --- Mount-loss recovery reference (tab.state) ---------------------------

export type PersistedHandoffSubmission = {
  clientSubmissionId: string;
  handoffId?: string;
};

export function readPersistedHandoffSubmission(tabState: unknown): PersistedHandoffSubmission | null {
  if (!tabState || typeof tabState !== "object" || Array.isArray(tabState)) return null;
  const record = (tabState as Record<string, unknown>).folioHandoff;
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const value = record as Record<string, unknown>;
  const clientSubmissionId = typeof value.clientSubmissionId === "string" ? value.clientSubmissionId.trim() : "";
  if (!clientSubmissionId) return null;
  const handoffId = typeof value.handoffId === "string" ? value.handoffId.trim() : "";
  return handoffId ? { clientSubmissionId, handoffId } : { clientSubmissionId };
}

export function mergePersistedHandoffSubmission(
  existing: unknown,
  pending: PersistedHandoffSubmission | null,
): Record<string, unknown> {
  const base =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  if (pending) {
    base.folioHandoff = pending.handoffId
      ? { clientSubmissionId: pending.clientSubmissionId, handoffId: pending.handoffId }
      : { clientSubmissionId: pending.clientSubmissionId };
  } else {
    delete base.folioHandoff;
  }
  return base;
}

/** True only when the tab's persisted recovery reference points at this exact operation. */
export function shouldClearPersistedHandoffSubmission(
  tabState: unknown,
  operation: Pick<CanvasHandoffOperation, "handoffId" | "clientSubmissionId">,
): boolean {
  const persisted = readPersistedHandoffSubmission(tabState);
  if (!persisted) return false;
  if (persisted.handoffId !== undefined && persisted.handoffId !== operation.handoffId) {
    return false;
  }
  return persisted.clientSubmissionId === operation.clientSubmissionId;
}

// --- Scoped query keys ---------------------------------------------------

export function handoffCandidatesQueryKey(input: {
  hostId: string;
  sourceHostId: string;
  workspaceId: string;
  agentId: string;
  storageGeneration: string;
}): readonly unknown[] {
  return [
    "folio",
    "canvas-handoff-candidates",
    input.hostId,
    input.sourceHostId,
    input.workspaceId,
    input.agentId,
    input.storageGeneration,
  ];
}

export function handoffCreateMetaQueryKey(input: {
  hostId: string;
  workspaceId: string;
  configRevision: string;
}): readonly unknown[] {
  return ["folio", "create-meta", input.hostId, input.workspaceId, input.configRevision];
}

export function handoffPreflightQueryKey(input: {
  hostId: string;
  sourceHostId: string;
  workspaceId: string;
  agentId: string;
  generation: number;
  signature: string;
  scope: "panel" | "picker";
  configRevision?: string;
  siteUrl?: string;
  apiUrl?: string;
  storageGeneration: string;
}): readonly unknown[] {
  return [
    "folio",
    "canvas-handoff-preflight",
    input.scope,
    input.hostId,
    input.sourceHostId,
    input.workspaceId,
    input.agentId,
    input.generation,
    input.signature,
    input.configRevision ?? "",
    input.siteUrl ?? "",
    input.apiUrl ?? "",
    input.storageGeneration,
  ];
}
