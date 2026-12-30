/**
 * Ordinary canvas handoff durable executor (INV-5/6/8).
 *
 * Two-step API:
 *   const prepared = await executor.prepareHandoff(input)
 *   const result = await executor.confirmHandoff(prepared)
 * plus recovery: reconcileHandoff / retryUploadsHandoff / startHandoff /
 * abandonHandoff / getHandoff.
 *
 * Dependencies are injected: source/provenance validation, snapshot
 * reconstruction, auth resolution, HTTP fetch and the journal store. The
 * executor never persists tokens or payload bytes; frozen bytes live only in
 * bounded process memory (and are rebuilt + digest-checked for retry).
 */
import crypto from "node:crypto";
import { buildDispatchSourceHeaders } from "./create.js";
import {
  HANDOFF_DEFAULT_MAX_DOWNLOAD_BYTES,
  HANDOFF_DEFAULT_MAX_JSON_BYTES,
  HANDOFF_DEFAULT_TIMEOUT_MS,
  HANDOFF_MAX_HTML_BYTES,
  HANDOFF_MAX_IMAGE_BYTES,
  HANDOFF_MAX_TEXT_BYTES,
  createTaskHttp,
  downloadAttachmentBytesHttp,
  getTaskDetailHttp,
  hasPermission,
  normalizeMime,
  pinSiteIdentity,
  samePinnedIdentity,
  startTaskHttp,
  uploadAttachmentHttp,
  verifySiteIdentity,
  type FetchLike,
  type HandoffAuthGeneration,
  type HandoffPinnedSite,
  type HandoffVerifiedIdentity,
  type RemoteAttachment,
  type RemoteTaskDetail,
  type TransportFailure,
  type VerifySiteIdentityFailure,
} from "./handoff-transport.js";
import {
  cloneJournalRecord,
  deriveHandoffState,
  isHandoffExpired,
  validateOperationId,
  type HandoffCreateState,
  type HandoffItemFailure,
  type HandoffItemRecord,
  type HandoffJournalRecord,
  type HandoffJournalStore,
  type HandoffOverallState,
  type HandoffSource,
  type HandoffStartIntent,
  type HandoffStartObserved,
  type HandoffStartState,
} from "./handoff-journal.js";
import { normalizeFolioUrl } from "../shared/url.js";

const ALLOWED_CREATE_KEYS: Record<string, true> = {
  title: true,
  projectId: true,
  description: true,
  acceptanceCriteria: true,
  nextAction: true,
  priority: true,
  templateId: true,
  autoStart: true,
};
const IMAGE_MIMES: Record<string, true> = {
  "image/png": true,
  "image/jpeg": true,
  "image/webp": true,
  "image/gif": true,
  "image/avif": true,
};
const MAX_SELECTIONS_JSON_CHARS = 64 * 1024;
const MAX_SOURCE_JSON_CHARS = 8 * 1024;
const MAX_JSON_DEPTH = 32;
const DEFAULT_MAX_FILES = 24;
const DEFAULT_MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const MAX_OLD_SHA_CANDIDATES = 5;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type ResolveHandoffAuthInput = { signal?: AbortSignal };

export type HandoffAuthSuccess = {
  ok: true;
  apiUrl: string;
  displayUrl?: string;
  token: string;
  authGeneration: HandoffAuthGeneration;
};

export type HandoffAuthFailure = { ok: false; code?: string; message: string };

export type ResolveHandoffAuth = (
  input: ResolveHandoffAuthInput,
) => Promise<HandoffAuthSuccess | HandoffAuthFailure>;

export type ValidateSourceResult =
  | { ok: true; source: HandoffSource }
  | { ok: false; code?: string; message: string };

export type ValidateHandoffSource = (raw: unknown) => Promise<ValidateSourceResult> | ValidateSourceResult;

export type SnapshotFile = {
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
};

export type SnapshotReconstructionResult =
  | { ok: true; files: readonly SnapshotFile[] }
  | { ok: false; code?: string; message: string };

export type ReconstructSnapshot = (input: {
  source: HandoffSource;
  selections: readonly unknown[];
  storageGeneration?: string;
  signal?: AbortSignal;
}) => Promise<SnapshotReconstructionResult>;

export type HandoffCreatedInfo = {
  operationId: string;
  handoffId: string;
  taskId: string;
  source: HandoffSource;
  site: HandoffPinnedSite;
  startIntent: HandoffStartIntent;
  at: string;
};

export type HandoffExecutorDeps = {
  journal: HandoffJournalStore;
  resolveAuth: ResolveHandoffAuth;
  validateSource: ValidateHandoffSource;
  reconstructSnapshot: ReconstructSnapshot;
  /** Synchronous local storage authority fence; separate from network site identity/auth. */
  isStorageCurrent?: (storageGeneration: string) => boolean;
  onCreated?: (info: HandoffCreatedInfo) => Promise<HandoffJournalRecord["creationNotice"]> | HandoffJournalRecord["creationNotice"];
  fetchImpl?: FetchLike;
  now?: () => Date;
  timeoutMs?: number;
  maxJsonBytes?: number;
  maxDownloadBytes?: number;
  maxFiles?: number;
  maxTotalBytes?: number;
  maxHtmlBytes?: number;
  maxImageBytes?: number;
  maxTextBytes?: number;
  log?: (message: string) => void;
};

export type PrepareHandoffInput = {
  operationId: string;
  source: unknown;
  create: unknown;
  selections: unknown;
  storageGeneration?: string;
  expectedSnapshotDigest?: string;
  signal?: AbortSignal;
};

export type HandoffPreparedItem = {
  readonly index: number;
  readonly filename: string;
  readonly mimeType: string;
  readonly byteLength: number;
  readonly contentSha256: string;
};

export type PreparedHandoff = {
  readonly operationId: string;
  readonly handoffId: string;
  readonly snapshotDigest: string;
  readonly planDigest: string;
  readonly source: HandoffSource;
  readonly selections: readonly unknown[];
  readonly createBody: Readonly<Record<string, unknown>>;
  readonly startIntent: HandoffStartIntent;
  readonly items: readonly HandoffPreparedItem[];
};

export type PrepareHandoffResult =
  | {
      ok: true;
      prepared: PreparedHandoff;
      snapshotDigest: string;
      planDigest: string;
      items: readonly HandoffPreparedItem[];
    }
  | { ok: false; code: "invalid_input" | "snapshot_changed" | "snapshot_invalid" | "storage_changed" | "aborted"; message: string };

export type HandoffErrorCode =
  | "invalid_input"
  | "snapshot_changed"
  | "snapshot_drifted"
  | "storage_changed"
  | "site_or_auth_changed"
  | "auth_unavailable"
  | "unauthorized"
  | "forbidden"
  | "journal_full"
  | "operation_conflict"
  | "operation_expired"
  | "not_found"
  | "invalid_state"
  | "unknown_items"
  | "not_ready"
  | "redirect"
  | "timeout"
  | "network"
  | "aborted"
  | "unexpected"
  | "journal_io";

export type HandoffReceipt = {
  operationId: string;
  handoffId: string;
  state: HandoffOverallState;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  expiresAt: string | null;
  expired: boolean;
  source: HandoffSource;
  site: HandoffPinnedSite;
  snapshotDigest: string;
  planDigest: string;
  selections: readonly unknown[];
  create: {
    state: HandoffCreateState;
    taskId: string | null;
    failure?: HandoffItemFailure;
    notifiedAt?: string;
    notice?: HandoffJournalRecord["creationNotice"];
  };
  items: HandoffItemRecord[];
  start: {
    state: HandoffStartState;
    intent: HandoffStartIntent;
    failure?: HandoffItemFailure;
    acceptedAt?: string;
    observed?: HandoffStartObserved;
  };
  baselineAttachmentIds: string[];
  lastReconciledAt?: string;
};

export type HandoffActionResult =
  | { ok: true; handoff: HandoffReceipt }
  | { ok: false; code: HandoffErrorCode; message: string; handoff?: HandoffReceipt; status?: number };

export type HandoffActionOptions = { signal?: AbortSignal; expectedSite?: HandoffPinnedSite; storageGeneration?: string };

export type HandoffExecutor = {
  prepareHandoff(input: PrepareHandoffInput): Promise<PrepareHandoffResult>;
  confirmHandoff(prepared: PreparedHandoff, options?: HandoffActionOptions): Promise<HandoffActionResult>;
  findSubmission(operationId: string, hostId: string, submitDigest: string): Promise<HandoffActionResult | null>;
  reconcileHandoff(operationId: string, options?: HandoffActionOptions): Promise<HandoffActionResult>;
  retryUploadsHandoff(operationId: string, options?: HandoffActionOptions): Promise<HandoffActionResult>;
  startHandoff(operationId: string, options?: HandoffActionOptions): Promise<HandoffActionResult>;
  abandonHandoff(operationId: string, options?: HandoffActionOptions): Promise<HandoffActionResult>;
  getHandoff(operationId: string): Promise<HandoffActionResult>;
};

type PreparedEntry = {
  operationId: string;
  storageGeneration?: string;
  snapshotDigest: string;
  planDigest: string;
  source: HandoffSource;
  selections: unknown[];
  createBody: Record<string, unknown>;
  startIntent: HandoffStartIntent;
  items: HandoffPreparedItem[];
  bytes: Uint8Array[];
  result: HandoffActionResult | null;
  inFlight: Promise<HandoffActionResult> | null;
};

type AuthContext = {
  token: string;
  authGeneration: HandoffAuthGeneration;
  tokenDigest: string;
  identity: HandoffVerifiedIdentity;
  pinned: HandoffPinnedSite;
};

type AuthContextResult =
  | { ok: true; ctx: AuthContext }
  | { ok: false; code: HandoffErrorCode; message: string; status?: number };

type CommitResult =
  | { ok: true; record: HandoffJournalRecord }
  | { ok: false; code: "journal_io"; message: string; record: HandoffJournalRecord };

type UploadOutcome =
  | { ok: true; record: HandoffJournalRecord }
  | { ok: false; code: HandoffErrorCode; message: string; status?: number; record: HandoffJournalRecord };

type StartOutcome =
  | { ok: true; record: HandoffJournalRecord }
  | { ok: false; code: HandoffErrorCode; message: string; status?: number; record: HandoffJournalRecord };

type PreparedItemMeta = {
  index: number;
  filename: string;
  mimeType: string;
  byteLength: number;
  contentSha256: string;
};

function sha256Hex(input: string | Uint8Array): string {
  const hash = crypto.createHash("sha256");
  if (typeof input === "string") hash.update(input, "utf8");
  else hash.update(input);
  return hash.digest("hex");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function clonePlainJson(
  value: unknown,
  path: string,
  depth: number,
  seen: WeakSet<object>,
): { ok: true; value: unknown } | { ok: false; message: string } {
  if (depth > MAX_JSON_DEPTH) return { ok: false, message: `${path} 嵌套过深。` };
  if (value === null) return { ok: true, value: null };
  if (typeof value === "string" || typeof value === "boolean") return { ok: true, value };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return { ok: false, message: `${path} 包含非法数字。` };
    return { ok: true, value };
  }
  if (typeof value !== "object") {
    return { ok: false, message: `${path} 必须是普通 JSON 数据。` };
  }
  if (seen.has(value)) return { ok: false, message: `${path} 包含循环引用。` };
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      for (let index = 0; index < value.length; index += 1) {
        const cloned = clonePlainJson(value[index], `${path}[${index}]`, depth + 1, seen);
        if (!cloned.ok) return cloned;
        out.push(cloned.value);
      }
      return { ok: true, value: out };
    }
    if (!isPlainObject(value)) return { ok: false, message: `${path} 必须是普通 JSON 对象。` };
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        return { ok: false, message: `${path} 包含非法字段。` };
      }
      const cloned = clonePlainJson(entry, `${path}.${key}`, depth + 1, seen);
      if (!cloned.ok) return cloned;
      out[key] = cloned.value;
    }
    return { ok: true, value: out };
  } finally {
    seen.delete(value);
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  for (const entry of Object.values(value as Record<string, unknown>)) {
    deepFreeze(entry);
  }
  return Object.freeze(value);
}

function filenameProblem(filename: string): string | null {
  if (!filename) return "附件文件名不能为空。";
  if (/[\u0000-\u001f\u007f]/.test(filename)) return "附件文件名包含非法控制字符。";
  if (filename.includes("/") || filename.includes("\\")) return "附件文件名不能包含路径分隔符。";
  if (filename === "." || filename === "..") return "附件文件名非法。";
  if (Array.from(filename).length >= 180) return "附件文件名必须少于 180 个码点。";
  return null;
}

function mimeMaxBytes(
  mime: string,
  limits: { maxHtmlBytes: number; maxImageBytes: number; maxTextBytes: number },
): { ok: true; maxBytes: number } | { ok: false; message: string } {
  if (mime === "text/html") return { ok: true, maxBytes: limits.maxHtmlBytes };
  if (mime === "text/plain") return { ok: true, maxBytes: limits.maxTextBytes };
  if (IMAGE_MIMES[mime] === true) return { ok: true, maxBytes: limits.maxImageBytes };
  return { ok: false, message: `不支持的附件类型：${mime || "未知"}` };
}

function buildCreatePlan(
  raw: unknown,
): { ok: true; createBody: Record<string, unknown>; startIntent: HandoffStartIntent } | { ok: false; message: string } {
  if (!isPlainObject(raw)) return { ok: false, message: "建单输入必须是普通 JSON 对象。" };
  if (Object.prototype.hasOwnProperty.call(raw, "attachSession")) {
    return { ok: false, message: "带稿交接不能同时关联已有会话（attachSession）。" };
  }
  for (const key of Object.keys(raw)) {
    if (ALLOWED_CREATE_KEYS[key] !== true) return { ok: false, message: `不支持的建单字段：${key}` };
  }
  const titleRaw = raw.title;
  if (typeof titleRaw !== "string") return { ok: false, message: "标题不能为空。" };
  const title = titleRaw.trim();
  if (!title) return { ok: false, message: "标题不能为空。" };
  if (title.length > 160) return { ok: false, message: "标题不能超过 160 字。" };

  const projectRaw = raw.projectId;
  if (typeof projectRaw !== "string") return { ok: false, message: "必须指定项目编号 projectId。" };
  const projectId = projectRaw.trim();
  if (!projectId) return { ok: false, message: "必须指定项目编号 projectId。" };

  const autoStartRaw = raw.autoStart;
  let autoStart = true;
  if (autoStartRaw !== undefined) {
    if (typeof autoStartRaw !== "boolean") return { ok: false, message: "autoStart 必须是布尔值。" };
    autoStart = autoStartRaw;
  }

  let templateId: string | undefined;
  let templateMode: "default" | "none" | "explicit" = "default";
  if (Object.prototype.hasOwnProperty.call(raw, "templateId") && raw.templateId !== undefined && raw.templateId !== null) {
    if (typeof raw.templateId !== "string") return { ok: false, message: "templateId 必须是字符串。" };
    const trimmed = raw.templateId.trim();
    if (trimmed === "") {
      templateMode = "none";
    } else {
      templateMode = "explicit";
      templateId = trimmed;
    }
  }

  const startIntent: HandoffStartIntent = !autoStart
    ? { mode: "todo" }
    : templateMode === "none"
      ? { mode: "none" }
      : templateMode === "explicit" && templateId !== undefined
        ? { mode: "explicit", templateId }
        : { mode: "default" };

  const createBody: Record<string, unknown> = { projectId, title, autoStart: false };
  for (const field of ["description", "acceptanceCriteria", "nextAction", "priority"] as const) {
    const value = raw[field];
    if (value === undefined) continue;
    if (typeof value !== "string") return { ok: false, message: `${field} 必须是字符串。` };
    const trimmed = value.trim();
    if (trimmed) createBody[field] = trimmed;
  }
  if (templateMode === "explicit" && templateId !== undefined) createBody.templateId = templateId;
  return { ok: true, createBody, startIntent };
}

function validateSourceRecord(raw: unknown): { ok: true; source: HandoffSource } | { ok: false; message: string } {
  if (!isPlainObject(raw)) return { ok: false, message: "来源记录必须是普通 JSON 对象。" };
  const entries = Object.entries(raw);
  if (entries.length > 32) return { ok: false, message: "来源记录字段过多。" };
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of entries) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") {
      return { ok: false, message: "来源记录包含非法字段。" };
    }
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
    ) {
      out[key] = value;
      continue;
    }
    return { ok: false, message: `来源记录字段 ${key} 必须是标量。` };
  }
  for (const field of ["hostId", "workspaceId", "agentId"] as const) {
    const value = out[field];
    if (typeof value !== "string" || !value.trim()) return { ok: false, message: `来源记录缺少 ${field}。` };
    if (/[\u0000-\u001f\u007f]/.test(value)) return { ok: false, message: `来源记录 ${field} 包含控制字符。` };
    if (value.length > 512) return { ok: false, message: `来源记录 ${field} 过长。` };
  }
  if (JSON.stringify(out).length > MAX_SOURCE_JSON_CHARS) {
    return { ok: false, message: "来源记录过大。" };
  }
  return { ok: true, source: out as HandoffSource };
}

function mapVerifyFailure(verified: VerifySiteIdentityFailure): {
  code: HandoffErrorCode;
  message: string;
  status?: number;
} {
  if (verified.kind === "redirect") {
    return { code: "redirect", message: verified.message, ...(verified.status === undefined ? {} : { status: verified.status }) };
  }
  if (verified.kind === "unauthorized") {
    return { code: "unauthorized", message: verified.message, ...(verified.status === undefined ? {} : { status: verified.status }) };
  }
  if (verified.kind === "forbidden") {
    return { code: "forbidden", message: verified.message, ...(verified.status === undefined ? {} : { status: verified.status }) };
  }
  if (verified.kind === "timeout" || verified.kind === "network" || verified.kind === "aborted") {
    return { code: verified.kind, message: verified.message };
  }
  if (verified.kind === "site_mismatch") {
    return { code: "site_or_auth_changed", message: verified.message };
  }
  return { code: "unexpected", message: verified.message, ...(verified.status === undefined ? {} : { status: verified.status }) };
}

function mapTransportFailure(failure: TransportFailure): {
  code: HandoffErrorCode;
  message: string;
  status?: number;
} {
  if (failure.kind === "redirect") {
    return { code: "redirect", message: "接口返回了重定向，插件不会跟随跳转。", status: failure.status };
  }
  if (failure.kind === "timeout") {
    return { code: "timeout", message: "请求 Folio 超时。", ...(failure.status === undefined ? {} : { status: failure.status }) };
  }
  if (failure.kind === "network") {
    return { code: "network", message: "连不上 Folio 接口。", ...(failure.status === undefined ? {} : { status: failure.status }) };
  }
  if (failure.kind === "aborted") {
    return { code: "aborted", message: "操作已取消。", ...(failure.status === undefined ? {} : { status: failure.status }) };
  }
  if (failure.kind === "malformed") return { code: "unexpected", message: failure.message };
  if (failure.status === 401) return { code: "unauthorized", message: failure.message, status: 401 };
  if (failure.status === 403) return { code: "forbidden", message: failure.message, status: 403 };
  return { code: "unexpected", message: failure.message, status: failure.status };
}

function trimmedField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value.trim() : "";
}

function isTypedStageEntry(entry: unknown, taskId: string): boolean {
  if (!isPlainObject(entry)) return false;
  if (!trimmedField(entry, "id")) return false;
  if (!trimmedField(entry, "kind") && !trimmedField(entry, "status")) return false;
  if (entry.taskId !== undefined) {
    if (typeof entry.taskId !== "string" || entry.taskId.trim() !== taskId) return false;
  }
  return true;
}

function isTypedRunEntry(entry: unknown, taskId: string): boolean {
  if (!isPlainObject(entry)) return false;
  if (!trimmedField(entry, "id")) return false;
  if (!trimmedField(entry, "taskStageId") && !trimmedField(entry, "status")) return false;
  if (entry.taskId !== undefined) {
    if (typeof entry.taskId !== "string" || entry.taskId.trim() !== taskId) return false;
  }
  return true;
}

function startEvidenceCounts(detail: RemoteTaskDetail): { stages: number; runs: number } {
  let stages = 0;
  let runs = 0;
  for (const entry of detail.stages) {
    if (isTypedStageEntry(entry, detail.taskId)) stages += 1;
  }
  for (const entry of detail.runs) {
    if (isTypedRunEntry(entry, detail.taskId)) runs += 1;
  }
  return { stages, runs };
}

function hasPositiveStartEvidence(detail: RemoteTaskDetail): boolean {
  const counts = startEvidenceCounts(detail);
  return counts.stages > 0 || counts.runs > 0;
}

function hasMalformedEvidenceEntries(detail: RemoteTaskDetail): boolean {
  return (
    detail.stages.some((entry) => !isTypedStageEntry(entry, detail.taskId)) ||
    detail.runs.some((entry) => !isTypedRunEntry(entry, detail.taskId))
  );
}

function isTaskTerminalDetail(detail: RemoteTaskDetail): boolean {
  const statusLower = detail.status.trim().toLowerCase();
  const workflowLower = detail.workflowState.trim().toLowerCase();
  return Boolean(
    detail.closedAt ||
      detail.completedAt ||
      statusLower === "done" ||
      statusLower === "closed" ||
      statusLower === "completed" ||
      workflowLower === "done" ||
      workflowLower === "closed" ||
      workflowLower === "completed",
  );
}

function isTrustedStartableDetail(detail: RemoteTaskDetail): boolean {
  if (!detail.taskId) return false;
  if (!detail.status.trim() || !detail.workflowState.trim()) return false;
  if (isTaskTerminalDetail(detail)) return false;
  if (hasMalformedEvidenceEntries(detail)) return false;
  return true;
}

function remoteSha256(att: RemoteAttachment): string {
  const raw = typeof att.sha256 === "string" ? att.sha256.trim().toLowerCase() : "";
  return SHA256_HEX.test(raw) ? raw : "";
}

function buildReceipt(record: HandoffJournalRecord, nowMs: number): HandoffReceipt {
  return {
    operationId: record.operationId,
    handoffId: record.handoffId,
    state: deriveHandoffState(record),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    closedAt: record.closedAt,
    expiresAt: record.expiresAt,
    expired: isHandoffExpired(record, nowMs),
    source: { ...record.source },
    site: { ...record.pinned },
    snapshotDigest: record.snapshotDigest,
    planDigest: record.planDigest,
    selections: record.selections,
    create: {
      state: record.createState,
      taskId: record.taskId,
      ...(record.createFailure ? { failure: { ...record.createFailure } } : {}),
      ...(record.createdNotifiedAt ? { notifiedAt: record.createdNotifiedAt } : {}),
      ...(record.creationNotice ? { notice: { ...record.creationNotice } } : {}),
    },
    items: record.items.map((item) => ({
      ...item,
      ...(item.failure ? { failure: { ...item.failure } } : {}),
    })),
    start: {
      state: record.startState,
      intent: { ...record.startIntent },
      ...(record.startFailure ? { failure: { ...record.startFailure } } : {}),
      ...(record.startAcceptedAt ? { acceptedAt: record.startAcceptedAt } : {}),
      ...(record.startObserved ? { observed: { ...record.startObserved } } : {}),
    },
    baselineAttachmentIds: [...record.baselineAttachmentIds],
    ...(record.lastReconciledAt ? { lastReconciledAt: record.lastReconciledAt } : {}),
  };
}

export function createHandoffExecutor(deps: HandoffExecutorDeps): HandoffExecutor {
  const journal = deps.journal;
  const limits = {
    maxFiles: deps.maxFiles ?? DEFAULT_MAX_FILES,
    maxTotalBytes: deps.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES,
    maxHtmlBytes: deps.maxHtmlBytes ?? HANDOFF_MAX_HTML_BYTES,
    maxImageBytes: deps.maxImageBytes ?? HANDOFF_MAX_IMAGE_BYTES,
    maxTextBytes: deps.maxTextBytes ?? HANDOFF_MAX_TEXT_BYTES,
    maxDownloadBytes: deps.maxDownloadBytes ?? HANDOFF_DEFAULT_MAX_DOWNLOAD_BYTES,
  };
  const timeoutMs = deps.timeoutMs ?? HANDOFF_DEFAULT_TIMEOUT_MS;
  const maxJsonBytes = deps.maxJsonBytes ?? HANDOFF_DEFAULT_MAX_JSON_BYTES;
  const log = deps.log ?? ((message: string) => console.error(message));
  const nowIso = () => (deps.now ? deps.now() : new Date()).toISOString();
  const nowMs = () => (deps.now ? deps.now() : new Date()).getTime();
  const fetchImpl = deps.fetchImpl;
  const preparedRegistry = new WeakMap<PreparedHandoff, PreparedEntry>();
  const operationLocks = new Map<string, Promise<void>>();
  let journalReady: Promise<void> | null = null;

  const ensureJournalReady = (): Promise<void> => {
    if (!journalReady) {
      journalReady = journal.init().catch((error) => {
        journalReady = null;
        throw error;
      });
    }
    return journalReady;
  };

  // Local storage authority is checked synchronously and separately from network site identity/auth.
  const storageStillCurrent = (storageGeneration: string | undefined): boolean =>
    !deps.isStorageCurrent ||
    (typeof storageGeneration === "string" && storageGeneration.length > 0 && deps.isStorageCurrent(storageGeneration));

  const exclusive = async <T>(operationId: string, fn: () => Promise<T>): Promise<T> => {
    const previous = operationLocks.get(operationId) ?? Promise.resolve();
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const chained = previous.then(() => gate);
    operationLocks.set(operationId, chained);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (operationLocks.get(operationId) === chained) operationLocks.delete(operationId);
    }
  };

  const commitRecord = async (
    record: HandoffJournalRecord,
    at: string,
    mutate: (next: HandoffJournalRecord) => void,
  ): Promise<CommitResult> => {
    const next = cloneJournalRecord(record);
    next.updatedAt = at;
    mutate(next);
    try {
      await journal.write(next);
    } catch {
      return { ok: false, code: "journal_io", message: "无法写入交接日志，已停止后续远端写入。", record };
    }
    return { ok: true, record: next };
  };

  const closeTerminal = (next: HandoffJournalRecord, at: string): void => {
    if (next.closedAt !== null) return;
    next.closedAt = at;
    next.expiresAt = new Date(Date.parse(at) + journal.ttlMs).toISOString();
  };

  const loadRecord = async (
    operationId: string,
  ): Promise<{ ok: true; record: HandoffJournalRecord | null } | { ok: false; code: "journal_io"; message: string }> => {
    if (!validateOperationId(operationId)) return { ok: true, record: null };
    try {
      return { ok: true, record: await journal.get(operationId) };
    } catch {
      return { ok: false, code: "journal_io", message: "无法读取交接日志。" };
    }
  };

  const resolveVerifiedAuth = async (
    signal?: AbortSignal,
    expectedPinned?: HandoffPinnedSite,
  ): Promise<AuthContextResult> => {
    let auth: HandoffAuthSuccess | HandoffAuthFailure;
    try {
      auth = await deps.resolveAuth({ signal });
    } catch {
      return { ok: false, code: "auth_unavailable", message: "读取 Folio 访问配置失败。" };
    }
    if (!auth.ok) {
      const code =
        auth.code === "site_changed" ? "site_or_auth_changed" :
        auth.code === "unauthorized" || auth.code === "forbidden" || auth.code === "timeout" || auth.code === "network"
          ? auth.code
          : "auth_unavailable";
      return { ok: false, code, message: auth.message || "没有可用的 Folio 访问配置或令牌。" };
    }
    if (typeof auth.token !== "string" || !auth.token.trim() || /[\u0000\r\n]/.test(auth.token)) {
      return { ok: false, code: "auth_unavailable", message: "Folio 访问令牌格式非法。" };
    }
    const normalized = normalizeFolioUrl(typeof auth.apiUrl === "string" ? auth.apiUrl : "", "Folio 地址");
    if (!normalized.ok) return { ok: false, code: "auth_unavailable", message: normalized.message };
    if (expectedPinned && normalized.url !== expectedPinned.apiUrl) {
      return {
        ok: false,
        code: "site_or_auth_changed",
        message: "站点或授权身份已变更，已停止对原交接的写入。",
      };
    }
    const verified = await verifySiteIdentity({
      fetchImpl,
      apiUrl: normalized.url,
      token: auth.token,
      authGeneration: auth.authGeneration,
      ...(expectedPinned ? { expectedSiteId: expectedPinned.siteId } : {}),
      timeoutMs,
      signal,
    });
    if (!verified.ok) return { ok: false, ...mapVerifyFailure(verified) };
    if (expectedPinned && !samePinnedIdentity(expectedPinned, verified.identity)) {
      return {
        ok: false,
        code: "site_or_auth_changed",
        message: "站点或授权身份已变更，已停止对原交接的写入。",
      };
    }
    return {
      ok: true,
      ctx: {
        token: auth.token,
        authGeneration: auth.authGeneration,
        tokenDigest: sha256Hex(auth.token),
        identity: verified.identity,
        pinned: pinSiteIdentity(verified.identity, auth.displayUrl),
      },
    };
  };

  const checkPinned = (
    record: HandoffJournalRecord,
    ctx: AuthContext,
  ): { ok: true } | { ok: false; code: "site_or_auth_changed"; message: string } => {
    if (!samePinnedIdentity(record.pinned, ctx.identity)) {
      return {
        ok: false,
        code: "site_or_auth_changed",
        message: "站点或授权身份已变更，已停止对原交接的写入。",
      };
    }
    return { ok: true };
  };

  const currentAuthStillPinned = async (
    ctx: AuthContext,
    pinned: HandoffPinnedSite,
    signal?: AbortSignal,
  ): Promise<{ ok: true; token: string } | { ok: false; code: HandoffErrorCode; message: string; status?: number }> => {
    let auth: HandoffAuthSuccess | HandoffAuthFailure;
    try {
      auth = await deps.resolveAuth({ signal });
    } catch {
      return { ok: false, code: "auth_unavailable", message: "读取 Folio 访问配置失败。" };
    }
    if (!auth.ok) {
      const code =
        auth.code === "site_changed" ? "site_or_auth_changed" :
        auth.code === "unauthorized" || auth.code === "forbidden" || auth.code === "timeout" || auth.code === "network"
          ? (auth.code as HandoffErrorCode)
          : "auth_unavailable";
      return { ok: false, code, message: auth.message || "没有可用的 Folio 访问配置或令牌。" };
    }
    if (typeof auth.token !== "string" || !auth.token.trim() || /[\u0000\r\n]/.test(auth.token)) {
      return { ok: false, code: "auth_unavailable", message: "Folio 访问令牌格式非法。" };
    }
    const normalized = normalizeFolioUrl(typeof auth.apiUrl === "string" ? auth.apiUrl : "", "Folio 地址");
    if (!normalized.ok) return { ok: false, code: "auth_unavailable", message: normalized.message };
    if (
      normalized.url !== pinned.apiUrl ||
      auth.authGeneration !== ctx.authGeneration ||
      sha256Hex(auth.token) !== ctx.tokenDigest
    ) {
      return { ok: false, code: "site_or_auth_changed", message: "站点或授权已变更，已停止后续写入。" };
    }
    return { ok: true, token: auth.token };
  };

  const affinityHeadersFor = (source: HandoffSource): Record<string, string> =>
    buildDispatchSourceHeaders({ hostId: source.hostId, agentId: source.agentId });

  const maybeNotifyCreated = async (record: HandoffJournalRecord): Promise<HandoffJournalRecord> => {
    if (!deps.onCreated || record.createState !== "created" || !record.taskId || record.createdNotifiedAt) {
      return record;
    }
    const at = nowIso();
    const committed = await commitRecord(record, at, (next) => {
      next.createdNotifiedAt = at;
    });
    if (!committed.ok) return record;
    const taskId = record.taskId;
    const info: HandoffCreatedInfo = {
      operationId: record.operationId,
      handoffId: record.handoffId,
      taskId,
      source: { ...record.source },
      site: { ...record.pinned },
      startIntent: { ...record.startIntent },
      at,
    };
    try {
      const notice = await deps.onCreated(info);
      if (notice) {
        const updated = await commitRecord(committed.record, nowIso(), (next) => { next.creationNotice = notice; });
        if (updated.ok) return updated.record;
      }
    } catch {
      log("[folio] 交接建单后的独立回调执行失败（不影响建单与附件入库）。");
    }
    return committed.record;
  };

  const itemByIndex = (record: HandoffJournalRecord, index: number): HandoffItemRecord | null =>
    record.items.find((item) => item.index === index) ?? null;

  const validateReconstructedFiles = (
    record: HandoffJournalRecord,
    files: readonly SnapshotFile[],
  ): string | null => {
    const manifest = record.items.map(({ index, filename, mimeType, byteLength, contentSha256 }) => ({
      index,
      filename,
      mimeType,
      byteLength,
      contentSha256,
    }));
    if (sha256Hex(stableStringify(manifest)) !== record.snapshotDigest) {
      return "交接清单摘要与冻结记录不一致。";
    }
    if (files.length !== record.items.length) {
      return "重建快照的附件件数与交接记录不一致。";
    }
    for (const item of record.items) {
      const file = files[item.index];
      if (!file) return `缺少第 ${item.index + 1} 个重建附件。`;
      if (file.filename !== item.filename) return `第 ${item.index + 1} 个附件文件名已变化。`;
      if (normalizeMime(file.mimeType) !== item.mimeType) return `第 ${item.index + 1} 个附件 MIME 已变化。`;
      if (!(file.bytes instanceof Uint8Array)) return `第 ${item.index + 1} 个附件字节格式非法。`;
      if (file.bytes.byteLength !== item.byteLength) return `第 ${item.index + 1} 个附件大小已变化。`;
      if (sha256Hex(file.bytes) !== item.contentSha256) return `第 ${item.index + 1} 个附件内容摘要已变化。`;
    }
    return null;
  };

  const ensureBaselineCaptured = async (
    record: HandoffJournalRecord,
    ctx: AuthContext,
    signal?: AbortSignal,
    prefetchedDetail?: RemoteTaskDetail,
  ): Promise<
    | { ok: true; record: HandoffJournalRecord }
    | { ok: false; code: HandoffErrorCode; message: string; status?: number; record: HandoffJournalRecord }
  > => {
    if (record.baselineCaptured === true) return { ok: true, record };
    if (
      record.items.some(
        (item) =>
          item.status !== "pending" ||
          item.attempts > 0 ||
          typeof item.attachmentId === "string" ||
          typeof item.uploadedAt === "string" ||
          typeof item.reconciledAt === "string" ||
          item.failure !== undefined,
      )
    ) {
      return {
        ok: false,
        code: "invalid_state",
        message: "原单附件基线尚未建立且已有上传记录，无法安全补传。",
        record,
      };
    }
    const taskId = record.taskId;
    if (!taskId) {
      return { ok: false, code: "invalid_state", message: "原任务编号缺失，无法读取附件基线。", record };
    }
    let detail = prefetchedDetail;
    if (!detail) {
      const detailResult = await getTaskDetailHttp({
        fetchImpl,
        apiUrl: record.pinned.apiUrl,
        token: ctx.token,
        taskId,
        timeoutMs,
        maxBytes: maxJsonBytes,
        signal,
      });
      if (detailResult.kind === "not_found") {
        return {
          ok: false,
          code: "not_found",
          message: "原任务不存在或已删除，无法读取附件基线；未开始上传。",
          record,
        };
      }
      if (detailResult.kind !== "ok") {
        const mapped = mapTransportFailure(detailResult);
        return {
          ok: false,
          code: mapped.code,
          message: mapped.message,
          ...(mapped.status === undefined ? {} : { status: mapped.status }),
          record,
        };
      }
      detail = detailResult.detail;
    }
    const baseline = Array.from(new Set(detail.attachments.map((att) => att.id)));
    const at = nowIso();
    const committed = await commitRecord(record, at, (next) => {
      next.baselineAttachmentIds = baseline;
      next.baselineCaptured = true;
      next.baselineCapturedAt = at;
    });
    if (!committed.ok) return committed;
    return { ok: true, record: committed.record };
  };

  const rollbackUploadWriteAhead = async (
    record: HandoffJournalRecord,
    index: number,
    loopItem: HandoffItemRecord,
  ): Promise<CommitResult> =>
    commitRecord(record, nowIso(), (next) => {
      const item = itemByIndex(next, index);
      if (!item) return;
      item.status = loopItem.status;
      item.attempts = Math.max(0, item.attempts - 1);
      if (loopItem.failure) item.failure = { ...loopItem.failure };
      else delete item.failure;
    });

  const executeUploads = async (
    initialRecord: HandoffJournalRecord,
    files: readonly Uint8Array[],
    ctx: AuthContext,
    signal?: AbortSignal,
    storageGeneration?: string,
  ): Promise<UploadOutcome> => {
    let record = initialRecord;
    if (!record.taskId) {
      return { ok: false, code: "invalid_state", message: "原任务尚未确认创建，无法上传附件。", record };
    }
    const taskId = record.taskId;
    for (const loopItem of record.items) {
      if (loopItem.status !== "pending" && loopItem.status !== "failed") continue;
      if (signal?.aborted) {
        return { ok: false, code: "aborted", message: "操作已取消，已停止后续上传。", record };
      }
      const index = loopItem.index;
      const bytes = files[index];
      if (!(bytes instanceof Uint8Array)) {
        return { ok: false, code: "snapshot_drifted", message: "冻结附件字节缺失，已停止上传。", record };
      }
      const attemptAt = nowIso();
      const uploaded = await commitRecord(record, attemptAt, (next) => {
        const item = itemByIndex(next, index);
        if (!item) return;
        item.status = "uploading";
        item.attempts += 1;
        delete item.failure;
      });
      if (!uploaded.ok) return uploaded;
      record = uploaded.record;
      // 写前日志落稳后再做最后一次配置/身份核验；失配时尚未发 POST，回滚为可证未发状态。
      const gate = await currentAuthStillPinned(ctx, record.pinned, signal);
      if (!gate.ok) {
        const rolledBack = await rollbackUploadWriteAhead(record, index, loopItem);
        if (!rolledBack.ok) return rolledBack;
        return { ok: false, code: gate.code, message: gate.message, record: rolledBack.record };
      }
      // 同步本机存储代权威核验，与网络站点身份/授权分离；未发 POST 时止写并回滚为可证未发。
      if (!storageStillCurrent(storageGeneration)) {
        const rolledBack = await rollbackUploadWriteAhead(record, index, loopItem);
        if (!rolledBack.ok) return rolledBack;
        return {
          ok: false,
          code: "storage_changed",
          message: "本机画布存储已切换或已停用；未发送后续上传请求。",
          record: rolledBack.record,
        };
      }

      const result = await uploadAttachmentHttp({
        fetchImpl,
        apiUrl: record.pinned.apiUrl,
        token: gate.token,
        taskId,
        item: {
          filename: loopItem.filename,
          mimeType: loopItem.mimeType,
          bytes,
          byteLength: loopItem.byteLength,
          contentSha256: loopItem.contentSha256,
        },
        extraHeaders: affinityHeadersFor(record.source),
        timeoutMs,
        maxBytes: maxJsonBytes,
        signal,
      });
      const at = nowIso();

      if (result.kind === "uploaded") {
        const committed = await commitRecord(record, at, (next) => {
          const item = itemByIndex(next, index);
          if (!item) return;
          item.status = "uploaded";
          item.attachmentId = result.attachmentId;
          item.uploadedAt = at;
          delete item.failure;
        });
        if (!committed.ok) return committed;
        record = committed.record;
        continue;
      }

      if (result.kind === "status") {
        const failure: HandoffItemFailure = {
          status: result.status,
          ...(result.code ? { code: result.code } : {}),
          message: result.message,
          at,
        };
        const hardStop = result.status === 401 || result.status === 403 || result.status === 404;
        if (hardStop) {
          const status = result.authoritative ? "failed" : "unknown";
          if (status === "failed") {
            const committed = await commitRecord(record, at, (next) => {
              const item = itemByIndex(next, index);
              if (!item) return;
              item.status = "failed";
              item.failure = failure;
            });
            if (!committed.ok) return committed;
            return { ok: true, record: committed.record };
          }
          const committed = await commitRecord(record, at, (next) => {
            const item = itemByIndex(next, index);
            if (!item) return;
            item.status = "unknown";
            item.failure = failure;
          });
          if (!committed.ok) return committed;
          return { ok: true, record: committed.record };
        }
        if (result.authoritative) {
          const committed = await commitRecord(record, at, (next) => {
            const item = itemByIndex(next, index);
            if (!item) return;
            item.status = "failed";
            item.failure = failure;
          });
          if (!committed.ok) return committed;
          record = committed.record;
          continue;
        }
        const committed = await commitRecord(record, at, (next) => {
          const item = itemByIndex(next, index);
          if (!item) return;
          item.status = "unknown";
          item.failure = failure;
        });
        if (!committed.ok) return committed;
        return { ok: true, record: committed.record };
      }

      const failure: HandoffItemFailure =
        result.kind === "malformed"
          ? { code: "unverifiable_receipt", message: result.message, at }
          : result.kind === "redirect"
            ? {
                ...(result.status ? { status: result.status } : {}),
                code: "redirect",
                message: "接口返回了重定向，已停止后续上传。",
                at,
              }
            : {
                code: result.kind,
                ...(result.status === undefined ? {} : { status: result.status }),
                message:
                  result.kind === "timeout"
                    ? "上传请求超时，结果待核对。"
                    : result.kind === "network"
                      ? "上传时网络中断，结果待核对。"
                      : "操作已取消，上传结果待核对。",
                at,
              };
      const committed = await commitRecord(record, at, (next) => {
        const item = itemByIndex(next, index);
        if (!item) return;
        item.status = "unknown";
        item.failure = failure;
      });
      if (!committed.ok) return committed;
      return { ok: true, record: committed.record };
    }
    return { ok: true, record };
  };

  const observeStart = async (
    initialRecord: HandoffJournalRecord,
    ctx: AuthContext,
    signal?: AbortSignal,
  ): Promise<StartOutcome> => {
    if (!initialRecord.taskId) return { ok: true, record: initialRecord };
    const detailResult = await getTaskDetailHttp({
      fetchImpl,
      apiUrl: initialRecord.pinned.apiUrl,
      token: ctx.token,
      taskId: initialRecord.taskId,
      timeoutMs,
      maxBytes: maxJsonBytes,
      signal,
    });
    if (detailResult.kind !== "ok") return { ok: true, record: initialRecord };
    const detail = detailResult.detail;
    if (!hasPositiveStartEvidence(detail)) return { ok: true, record: initialRecord };
    const counts = startEvidenceCounts(detail);
    const at = nowIso();
    const committed = await commitRecord(initialRecord, at, (next) => {
      next.startState = "started_observed";
      next.startObserved = {
        at,
        stages: counts.stages,
        runs: counts.runs,
        workflowState: detail.workflowState,
      };
      delete next.startFailure;
      closeTerminal(next, at);
    });
    if (!committed.ok) return committed;
    return { ok: true, record: committed.record };
  };

  const verifyClaimedAttachments = async (
    record: HandoffJournalRecord,
    detail: RemoteTaskDetail,
    ctx: AuthContext,
    signal?: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; message: string }> => {
    const taskId = record.taskId;
    if (!taskId) return { ok: false, message: "原任务编号缺失。" };
    for (const item of record.items) {
      if (item.status !== "uploaded") continue;
      if (!item.attachmentId) {
        return { ok: false, message: `附件 ${item.filename} 尚未确认入库。` };
      }
      const remote = detail.attachments.find((att) => att.id === item.attachmentId);
      if (!remote) return { ok: false, message: `原单缺少已认领附件（${item.filename}）。` };
      if (remote.taskId && remote.taskId !== taskId) {
        return { ok: false, message: `附件 ${item.filename} 不属于原任务。` };
      }
      if (normalizeMime(remote.mimeType ?? "") !== item.mimeType) {
        return { ok: false, message: `附件 ${item.filename} 的 MIME 与冻结清单不符。` };
      }
      if (remote.sizeBytes !== item.byteLength) {
        return { ok: false, message: `附件 ${item.filename} 的大小与冻结清单不符。` };
      }
      const sha = remoteSha256(remote);
      if (sha) {
        if (sha !== item.contentSha256) {
          return { ok: false, message: `附件 ${item.filename} 的内容已被替换。` };
        }
        continue;
      }
      const downloaded = await downloadAttachmentBytesHttp({
        fetchImpl,
        apiUrl: record.pinned.apiUrl,
        token: ctx.token,
        taskId,
        attachmentId: item.attachmentId,
        maxBytes: Math.min(limits.maxDownloadBytes, item.byteLength),
        timeoutMs,
        signal,
      });
      if (downloaded.kind !== "ok") {
        return { ok: false, message: `无法读取附件 ${item.filename} 的字节进行核对。` };
      }
      if (downloaded.bytes.byteLength !== item.byteLength || sha256Hex(downloaded.bytes) !== item.contentSha256) {
        return { ok: false, message: `附件 ${item.filename} 的字节与冻结摘要不符。` };
      }
    }
    return { ok: true };
  };

  const executeStartAttempt = async (
    initialRecord: HandoffJournalRecord,
    ctx: AuthContext,
    signal?: AbortSignal,
  ): Promise<StartOutcome> => {
    const taskId = initialRecord.taskId;
    if (!taskId) {
      return { ok: false, code: "invalid_state", message: "原任务编号缺失，无法启动。", record: initialRecord };
    }
    if (initialRecord.items.some((item) => item.status !== "uploaded")) {
      return {
        ok: false,
        code: "not_ready",
        message: "所有附件确认入库后才能启动流程。",
        record: initialRecord,
      };
    }
    if (signal?.aborted) {
      return { ok: false, code: "aborted", message: "操作已取消，未发送启动请求。", record: initialRecord };
    }
    const detailResult = await getTaskDetailHttp({
      fetchImpl,
      apiUrl: initialRecord.pinned.apiUrl,
      token: ctx.token,
      taskId,
      timeoutMs,
      maxBytes: maxJsonBytes,
      signal,
    });
    const at = nowIso();
    if (detailResult.kind === "not_found") {
      const committed = await commitRecord(initialRecord, at, (next) => {
        next.startState = "start_failed";
        next.startFailure = {
          status: 404,
          code: "task_not_found",
          message: "原任务不存在或已删除，无法启动。",
          at,
        };
      });
      if (!committed.ok) return committed;
      return { ok: true, record: committed.record };
    }
    if (detailResult.kind !== "ok") {
      if (
        detailResult.kind === "status" &&
        detailResult.authoritative &&
        (detailResult.status === 401 || detailResult.status === 403)
      ) {
        const committed = await commitRecord(initialRecord, at, (next) => {
          next.startState = "start_forbidden";
          next.startFailure = {
            status: detailResult.status,
            ...(detailResult.code ? { code: detailResult.code } : {}),
            message: detailResult.message,
            at,
          };
        });
        if (!committed.ok) return committed;
        return { ok: true, record: committed.record };
      }
      const mapped = mapTransportFailure(detailResult);
      return { ok: false, code: mapped.code, message: mapped.message, status: mapped.status, record: initialRecord };
    }
    const detail = detailResult.detail;
    if (hasPositiveStartEvidence(detail)) {
      const counts = startEvidenceCounts(detail);
      const committed = await commitRecord(initialRecord, at, (next) => {
        next.startState = "started_observed";
        next.startObserved = {
          at,
          stages: counts.stages,
          runs: counts.runs,
          workflowState: detail.workflowState,
        };
        delete next.startFailure;
        closeTerminal(next, at);
      });
      if (!committed.ok) return committed;
      return { ok: true, record: committed.record };
    }
    const verified = await verifyClaimedAttachments(initialRecord, detail, ctx, signal);
    if (!verified.ok) {
      const committed = await commitRecord(initialRecord, at, (next) => {
        next.startState = "start_failed";
        next.startFailure = {
          code: "attachments_unverified",
          message: `${verified.message} 零自动补传、零启动。`,
          at,
        };
      });
      if (!committed.ok) return committed;
      return { ok: true, record: committed.record };
    }
    if (isTaskTerminalDetail(detail)) {
      const committed = await commitRecord(initialRecord, at, (next) => {
        next.startState = "start_failed";
        next.startFailure = {
          code: "task_closed",
          message: "原任务已关闭或完成，无法启动。",
          at,
        };
      });
      if (!committed.ok) return committed;
      return { ok: true, record: committed.record };
    }
    if (!isTrustedStartableDetail(detail)) {
      const committed = await commitRecord(initialRecord, at, (next) => {
        next.startState = "start_failed";
        next.startFailure = {
          code: "detail_untrusted",
          message: "原任务详情缺少可信的工作流状态或阶段/运行记录，已停止启动。",
          at,
        };
      });
      if (!committed.ok) return committed;
      return { ok: true, record: committed.record };
    }

    const priorStartState = initialRecord.startState;
    const priorStartFailure = initialRecord.startFailure;
    const startingAt = nowIso();
    const starting = await commitRecord(initialRecord, startingAt, (next) => {
      next.startState = "starting";
      delete next.startFailure;
    });
    if (!starting.ok) return starting;
    let record = starting.record;
    if (signal?.aborted) {
      const committed = await commitRecord(record, startingAt, (next) => {
        next.startState = "start_failed";
        next.startFailure = {
          code: "aborted",
          message: "操作已取消，未发送启动请求。",
          at: startingAt,
        };
      });
      if (!committed.ok) return committed;
      return { ok: false, code: "aborted", message: "操作已取消，未发送启动请求。", record: committed.record };
    }
    // 写前日志落稳后再做最后一次配置/身份核验；失配时尚未发 POST，回滚为可证未发状态。
    const gate = await currentAuthStillPinned(ctx, record.pinned, signal);
    if (!gate.ok) {
      const rolledBack = await commitRecord(record, nowIso(), (next) => {
        next.startState = priorStartState;
        if (priorStartFailure) next.startFailure = { ...priorStartFailure };
        else delete next.startFailure;
      });
      if (!rolledBack.ok) return rolledBack;
      return { ok: false, code: gate.code, message: gate.message, record: rolledBack.record };
    }
    const startBody = record.startIntent.mode === "explicit" ? { templateId: record.startIntent.templateId } : {};
    const result = await startTaskHttp({
      fetchImpl,
      apiUrl: record.pinned.apiUrl,
      token: gate.token,
      taskId,
      body: startBody,
      extraHeaders: affinityHeadersFor(record.source),
      timeoutMs,
      maxBytes: maxJsonBytes,
      signal,
    });
    const resultAt = nowIso();
    if (result.kind === "started") {
      const committed = await commitRecord(record, resultAt, (next) => {
        next.startState = "started";
        next.startAcceptedAt = resultAt;
        delete next.startFailure;
        closeTerminal(next, resultAt);
      });
      if (!committed.ok) return committed;
      return { ok: true, record: committed.record };
    }
    if (result.kind === "status") {
      if (result.authoritative && (result.status === 401 || result.status === 403)) {
        const committed = await commitRecord(record, resultAt, (next) => {
          next.startState = "start_forbidden";
          next.startFailure = {
            status: result.status,
            ...(result.code ? { code: result.code } : {}),
            message: result.message,
            at: resultAt,
          };
        });
        if (!committed.ok) return committed;
        return { ok: true, record: committed.record };
      }
      if (result.authoritative && result.status !== 409) {
        const committed = await commitRecord(record, resultAt, (next) => {
          next.startState = "start_failed";
          next.startFailure = {
            status: result.status,
            ...(result.code ? { code: result.code } : {}),
            message: result.message,
            at: resultAt,
          };
        });
        if (!committed.ok) return committed;
        return { ok: true, record: committed.record };
      }
    }
    const failure: HandoffItemFailure =
      result.kind === "status"
        ? {
            status: result.status,
            ...(result.code ? { code: result.code } : {}),
            message: result.message,
            at: resultAt,
          }
        : result.kind === "malformed"
          ? { code: "unverifiable_receipt", message: result.message, at: resultAt }
          : result.kind === "redirect"
            ? {
                ...(result.status ? { status: result.status } : {}),
                code: "redirect",
                message: "启动请求返回了重定向，结果待核对。",
                at: resultAt,
              }
            : {
                code: result.kind,
                ...(result.status === undefined ? {} : { status: result.status }),
                message:
                  result.kind === "timeout"
                    ? "启动请求超时，结果待核对。"
                    : result.kind === "network"
                      ? "启动请求网络中断，结果待核对。"
                      : "操作已取消，启动结果待核对。",
                at: resultAt,
              };
    const unknown = await commitRecord(record, resultAt, (next) => {
      next.startState = "start_unknown";
      next.startFailure = failure;
    });
    if (!unknown.ok) return unknown;
    record = unknown.record;
    return observeStart(record, ctx, signal);
  };

  const completeAfterUploads = async (
    record: HandoffJournalRecord,
    signal?: AbortSignal,
    initialAuth?: AuthContext,
  ): Promise<HandoffActionResult> => {
    if (record.items.some((item) => item.status !== "uploaded")) {
      return { ok: true, handoff: buildReceipt(record, nowMs()) };
    }
    if (record.startIntent.mode === "todo" || record.startIntent.mode === "none") {
      const wanted = record.startIntent.mode === "todo" ? "skipped_todo" : "skipped_no_template";
      if (record.startState !== wanted) {
        const at = nowIso();
        const committed = await commitRecord(record, at, (next) => {
          next.startState = wanted;
          delete next.startFailure;
          closeTerminal(next, at);
        });
        if (!committed.ok) return { ok: false, code: committed.code, message: committed.message, handoff: buildReceipt(committed.record, nowMs()) };
        record = committed.record;
      }
      return { ok: true, handoff: buildReceipt(record, nowMs()) };
    }
    if (record.startState !== "pending") {
      return { ok: true, handoff: buildReceipt(record, nowMs()) };
    }
    // 启动权限与创建/上传权限分别校验：重新解析并证明当前站点/身份。
    const fresh = await resolveVerifiedAuth(signal, record.pinned);
    if (!fresh.ok) {
      return { ok: false, code: fresh.code, message: fresh.message, ...(fresh.status === undefined ? {} : { status: fresh.status }), handoff: buildReceipt(record, nowMs()) };
    }
    const pinned = checkPinned(record, fresh.ctx);
    if (!pinned.ok) {
      return { ok: false, code: pinned.code, message: pinned.message, handoff: buildReceipt(record, nowMs()) };
    }
    if (
      initialAuth &&
      (fresh.ctx.authGeneration !== initialAuth.authGeneration || fresh.ctx.tokenDigest !== initialAuth.tokenDigest)
    ) {
      return {
        ok: false,
        code: "site_or_auth_changed",
        message: "操作期间站点或授权已变更，已停止启动。",
        handoff: buildReceipt(record, nowMs()),
      };
    }
    if (!hasPermission(fresh.ctx.identity, "workflow:write")) {
      const at = nowIso();
      const committed = await commitRecord(record, at, (next) => {
        next.startState = "start_forbidden";
        next.startFailure = {
          code: "missing_permission",
          message: "当前令牌缺少 workflow:write 权限，无法启动流程。",
          at,
        };
      });
      if (!committed.ok) return { ok: false, code: committed.code, message: committed.message, handoff: buildReceipt(committed.record, nowMs()) };
      record = committed.record;
      return { ok: true, handoff: buildReceipt(record, nowMs()) };
    }
    const started = await executeStartAttempt(record, fresh.ctx, signal);
    if (!started.ok) {
      return {
        ok: false,
        code: started.code,
        message: started.message,
        ...(started.status === undefined ? {} : { status: started.status }),
        handoff: buildReceipt(started.record, nowMs()),
      };
    }
    return { ok: true, handoff: buildReceipt(started.record, nowMs()) };
  };

  const prepareHandoff = async (input: PrepareHandoffInput): Promise<PrepareHandoffResult> => {
    if (!validateOperationId(input.operationId)) {
      return { ok: false, code: "invalid_input", message: "交接操作编号格式非法。" };
    }
    if (input.signal?.aborted) return { ok: false, code: "aborted", message: "操作已取消。" };
    if (!storageStillCurrent(input.storageGeneration)) {
      return { ok: false, code: "storage_changed", message: "本机画布存储已切换或已停用；未准备交接。" };
    }
    let sourceResult: ValidateSourceResult;
    try {
      sourceResult = await deps.validateSource(input.source);
    } catch {
      return { ok: false, code: "invalid_input", message: "来源核验失败。" };
    }
    if (!sourceResult.ok) {
      return { ok: false, code: "invalid_input", message: sourceResult.message || "来源未通过核验。" };
    }
    const source = validateSourceRecord(sourceResult.source);
    if (!source.ok) return { ok: false, code: "invalid_input", message: source.message };

    const create = buildCreatePlan(input.create);
    if (!create.ok) return { ok: false, code: "invalid_input", message: create.message };

    if (!Array.isArray(input.selections) || input.selections.length === 0) {
      return { ok: false, code: "invalid_input", message: "至少选择一个画稿版本。" };
    }
    const selectionsCloned = clonePlainJson(input.selections, "selections", 0, new WeakSet());
    if (!selectionsCloned.ok) return { ok: false, code: "invalid_input", message: selectionsCloned.message };
    const selections = selectionsCloned.value as unknown[];
    if (JSON.stringify(selections).length > MAX_SELECTIONS_JSON_CHARS) {
      return { ok: false, code: "invalid_input", message: "选择清单过大。" };
    }

    let reconstructed: SnapshotReconstructionResult;
    try {
      reconstructed = await deps.reconstructSnapshot({
        source: source.source,
        selections,
        ...(input.storageGeneration === undefined ? {} : { storageGeneration: input.storageGeneration }),
        signal: input.signal,
      });
    } catch {
      return { ok: false, code: "snapshot_invalid", message: "读取画稿快照失败。" };
    }
    if (!reconstructed.ok) {
      return {
        ok: false,
        code: reconstructed.code === "snapshot_changed" || reconstructed.code === "storage_changed"
          ? reconstructed.code
          : "snapshot_invalid",
        message: reconstructed.message || "画稿快照不可用。",
      };
    }
    if (!storageStillCurrent(input.storageGeneration)) {
      return { ok: false, code: "storage_changed", message: "本机画布存储已切换或已停用；未准备交接。" };
    }
    if (!Array.isArray(reconstructed.files) || reconstructed.files.length === 0) {
      return { ok: false, code: "snapshot_invalid", message: "画稿快照没有可交付的附件。" };
    }
    if (reconstructed.files.length > limits.maxFiles) {
      return { ok: false, code: "snapshot_invalid", message: `附件件数超过上限（${limits.maxFiles} 件）。` };
    }
    const metaItems: PreparedItemMeta[] = [];
    const bytes: Uint8Array[] = [];
    const seenNames = new Set<string>();
    let totalBytes = 0;
    for (let index = 0; index < reconstructed.files.length; index += 1) {
      const file = reconstructed.files[index];
      if (!file || typeof file !== "object") {
        return { ok: false, code: "snapshot_invalid", message: "画稿快照附件格式非法。" };
      }
      if (typeof file.filename !== "string" || typeof file.mimeType !== "string" || !(file.bytes instanceof Uint8Array)) {
        return { ok: false, code: "snapshot_invalid", message: "画稿快照附件字段非法。" };
      }
      const nameProblem = filenameProblem(file.filename);
      if (nameProblem) return { ok: false, code: "snapshot_invalid", message: nameProblem };
      if (seenNames.has(file.filename)) {
        return { ok: false, code: "snapshot_invalid", message: `附件文件名重复：${file.filename}` };
      }
      seenNames.add(file.filename);
      const mimeType = normalizeMime(file.mimeType);
      const limit = mimeMaxBytes(mimeType, limits);
      if (!limit.ok) return { ok: false, code: "snapshot_invalid", message: limit.message };
      const byteLength = file.bytes.byteLength;
      if (byteLength <= 0) return { ok: false, code: "snapshot_invalid", message: `附件 ${file.filename} 为空。` };
      if (byteLength > limit.maxBytes) {
        return { ok: false, code: "snapshot_invalid", message: `附件 ${file.filename} 超过大小上限（${limit.maxBytes} 字节）。` };
      }
      totalBytes += byteLength;
      if (totalBytes > limits.maxTotalBytes) {
        return { ok: false, code: "snapshot_invalid", message: `附件总大小超过上限（${limits.maxTotalBytes} 字节）。` };
      }
      const copy = new Uint8Array(byteLength);
      copy.set(file.bytes);
      bytes.push(copy);
      metaItems.push({
        index,
        filename: file.filename,
        mimeType,
        byteLength,
        contentSha256: sha256Hex(copy),
      });
    }
    const snapshotDigest = sha256Hex(stableStringify(metaItems));
    if (input.expectedSnapshotDigest !== undefined) {
      if (typeof input.expectedSnapshotDigest !== "string") {
        return { ok: false, code: "invalid_input", message: "expectedSnapshotDigest 必须是字符串。" };
      }
      if (input.expectedSnapshotDigest.trim().toLowerCase() !== snapshotDigest) {
        return { ok: false, code: "snapshot_changed", message: "画稿快照已变化，请重新预检后再提交。" };
      }
    }
    const planDigest = sha256Hex(
      stableStringify({
        source: source.source,
        selections,
        snapshotDigest,
        createBody: create.createBody,
        startIntent: create.startIntent,
      }),
    );
    const frozenItems: HandoffPreparedItem[] = metaItems.map((item) => deepFreeze({ ...item }));
    const frozenSelections = deepFreeze(JSON.parse(JSON.stringify(selections)) as unknown[]);
    const frozenSource = deepFreeze(JSON.parse(JSON.stringify(source.source)) as HandoffSource);
    const frozenCreateBody = deepFreeze(JSON.parse(JSON.stringify(create.createBody)) as Record<string, unknown>);
    const frozenStartIntent = deepFreeze(JSON.parse(JSON.stringify(create.startIntent)) as HandoffStartIntent);
    const prepared: PreparedHandoff = Object.freeze({
      operationId: input.operationId,
      handoffId: input.operationId,
      snapshotDigest,
      planDigest,
      source: frozenSource,
      selections: frozenSelections,
      createBody: frozenCreateBody,
      startIntent: frozenStartIntent,
      items: Object.freeze(frozenItems),
    });
    preparedRegistry.set(prepared, {
      operationId: input.operationId,
      ...(input.storageGeneration === undefined ? {} : { storageGeneration: input.storageGeneration }),
      snapshotDigest,
      planDigest,
      source: JSON.parse(JSON.stringify(source.source)) as HandoffSource,
      selections: JSON.parse(JSON.stringify(selections)) as unknown[],
      createBody: JSON.parse(JSON.stringify(create.createBody)) as Record<string, unknown>,
      startIntent: JSON.parse(JSON.stringify(create.startIntent)) as HandoffStartIntent,
      items: metaItems.map((item) => ({ ...item })),
      bytes,
      result: null,
      inFlight: null,
    });
    return {
      ok: true,
      prepared,
      snapshotDigest,
      planDigest,
      items: prepared.items,
    };
  };

  const verifyPreparedIntegrity = (entry: PreparedEntry): string | null => {
    for (const item of entry.items) {
      const bytes = entry.bytes[item.index];
      if (!(bytes instanceof Uint8Array)) return "冻结附件字节缺失。";
      if (bytes.byteLength !== item.byteLength || sha256Hex(bytes) !== item.contentSha256) {
        return "冻结附件摘要与计划不一致。";
      }
    }
    const snapshotDigest = sha256Hex(stableStringify(entry.items));
    if (snapshotDigest !== entry.snapshotDigest) return "交接计划快照摘要不一致。";
    const planDigest = sha256Hex(
      stableStringify({
        source: entry.source,
        selections: entry.selections,
        snapshotDigest,
        createBody: entry.createBody,
        startIntent: entry.startIntent,
      }),
    );
    if (planDigest !== entry.planDigest) return "交接计划摘要不一致。";
    return null;
  };

  const replayReceipt = (existing: HandoffJournalRecord, matches: boolean): HandoffActionResult => {
    if (!matches) {
      return { ok: false, code: "operation_conflict", message: "该操作编号已绑定不同的交接计划。" };
    }
    if (isHandoffExpired(existing, nowMs())) {
      return { ok: false, code: "operation_expired", message: "该交接记录已过期结案，请使用新的操作编号重新提交。" };
    }
    if (existing.createState === "abandoned") {
      return { ok: false, code: "invalid_state", message: "该交接记录已放弃，不得重新提交。" };
    }
    return { ok: true, handoff: buildReceipt(existing, nowMs()) };
  };

  const existingForPlan = async (
    operationId: string,
    matches: (record: HandoffJournalRecord) => boolean,
  ): Promise<HandoffActionResult | null> => {
    const loaded = await loadRecord(operationId);
    if (!loaded.ok) return { ok: false, code: loaded.code, message: loaded.message };
    if (!loaded.record) {
      try {
        if (await journal.isTombstoned(operationId)) {
          return {
            ok: false,
            code: "operation_expired",
            message: "该交接记录已过期结案，请使用新的操作编号重新提交。",
          };
        }
      } catch {
        return { ok: false, code: "journal_io", message: "无法读取交接日志索引。" };
      }
      return null;
    }
    return replayReceipt(loaded.record, matches(loaded.record));
  };

  const matchesPrepared = (entry: PreparedEntry, record: HandoffJournalRecord) =>
    record.planDigest === entry.planDigest && record.snapshotDigest === entry.snapshotDigest;

  const findSubmission: HandoffExecutor["findSubmission"] = (operationId, hostId, submitDigest) =>
    exclusive(operationId, async () => {
      try {
        await ensureJournalReady();
      } catch {
        return { ok: false, code: "journal_io", message: "无法初始化交接日志。" };
      }
      return existingForPlan(operationId, (record) =>
        record.source.hostId === hostId && record.source.submitDigest === submitDigest);
    });

  const confirmNew = async (
    entry: PreparedEntry,
    signal?: AbortSignal,
    expectedSite?: HandoffPinnedSite,
    storageGeneration?: string,
  ): Promise<HandoffActionResult> => {
    const integrityProblem = verifyPreparedIntegrity(entry);
    if (integrityProblem) {
      return { ok: false, code: "snapshot_changed", message: `${integrityProblem} 请重新预检。` };
    }
    if (signal?.aborted) return { ok: false, code: "aborted", message: "操作已取消。" };
    if (!storageStillCurrent(storageGeneration)) {
      return { ok: false, code: "storage_changed", message: "本机画布存储已切换或已停用；未发送建单请求。请重新预检确认。" };
    }
    try {
      if (await journal.isTombstoned(entry.operationId)) {
        return {
          ok: false,
          code: "operation_expired",
          message: "该交接记录已过期结案，请使用新的操作编号重新提交。",
        };
      }
    } catch {
      return { ok: false, code: "journal_io", message: "无法读取交接日志索引。" };
    }
    const auth = await resolveVerifiedAuth(signal, expectedSite);
    if (!auth.ok) {
      return { ok: false, code: auth.code, message: auth.message, ...(auth.status === undefined ? {} : { status: auth.status }) };
    }
    if (!hasPermission(auth.ctx.identity, "tasks:write") || !hasPermission(auth.ctx.identity, "tasks:read") ||
      ((entry.startIntent.mode === "default" || entry.startIntent.mode === "explicit") && !hasPermission(auth.ctx.identity, "workflow:write"))) {
      return {
        ok: false,
        code: "forbidden",
        message: "当前 Folio 令牌权限不满足建单、附件核对或选定的启动意图。未发送。",
      };
    }
    const at = nowIso();
    const initialRecord: HandoffJournalRecord = {
      version: 1,
      operationId: entry.operationId,
      handoffId: entry.operationId,
      createdAt: at,
      updatedAt: at,
      closedAt: null,
      expiresAt: null,
      planDigest: entry.planDigest,
      snapshotDigest: entry.snapshotDigest,
      source: entry.source,
      selections: entry.selections,
      pinned: auth.ctx.pinned,
      startIntent: entry.startIntent,
      createState: "creating",
      taskId: null,
      baselineAttachmentIds: [],
      baselineCaptured: false,
      items: entry.items.map((item) => ({
        index: item.index,
        filename: item.filename,
        mimeType: item.mimeType,
        byteLength: item.byteLength,
        contentSha256: item.contentSha256,
        status: "pending",
        attempts: 0,
      })),
      startState: "pending",
    };
    let createdRecord: HandoffJournalRecord;
    try {
      const createResult = await journal.create(initialRecord);
      if (!createResult.ok) {
        if (createResult.reason === "closed") {
          return { ok: false, code: "operation_expired", message: createResult.message };
        }
        if (createResult.reason === "exists") {
          const existing = createResult.existing;
          return replayReceipt(existing, matchesPrepared(entry, existing));
        }
        return { ok: false, code: "journal_full", message: createResult.message };
      }
      createdRecord = createResult.record;
    } catch {
      return { ok: false, code: "journal_io", message: "无法写入交接日志，未发送建单请求。" };
    }
    if (signal?.aborted) {
      const atAbort = nowIso();
      const committed = await commitRecord(createdRecord, atAbort, (next) => {
        next.createState = "create_failed";
        next.createFailure = {
          code: "aborted",
          message: "操作已取消，未发送建单请求。",
          at: atAbort,
        };
        next.closedAt = atAbort;
        next.expiresAt = new Date(Date.parse(atAbort) + journal.ttlMs).toISOString();
      });
      const finalRecord = committed.ok ? committed.record : createdRecord;
      return {
        ok: false,
        code: "aborted",
        message: "操作已取消，未发送建单请求。",
        handoff: buildReceipt(finalRecord, nowMs()),
      };
    }

    const stillPinned = await currentAuthStillPinned(auth.ctx, createdRecord.pinned, signal);
    if (!stillPinned.ok) {
      const changedAt = nowIso();
      const updated = await commitRecord(createdRecord, changedAt, (next) => {
        next.createState = "create_failed";
        next.createFailure = { code: stillPinned.code, message: "站点或授权已变更；未发送建单请求。", at: changedAt };
        closeTerminal(next, changedAt);
      });
      return { ok: false, code: stillPinned.code, message: "站点或授权已变更；未发送建单请求。",
        handoff: buildReceipt(updated.ok ? updated.record : createdRecord, nowMs()) };
    }
    // 首次 POST 前在写前日志与再授权之后同步复核本机存储代；未发 POST 时零建单并结案。
    if (!storageStillCurrent(storageGeneration)) {
      const changedAt = nowIso();
      const updated = await commitRecord(createdRecord, changedAt, (next) => {
        next.createState = "create_failed";
        next.createFailure = {
          code: "storage_changed",
          message: "本机画布存储已切换或已停用；未发送建单请求。",
          at: changedAt,
        };
        closeTerminal(next, changedAt);
      });
      return {
        ok: false,
        code: "storage_changed",
        message: "本机画布存储已切换或已停用；未发送建单请求。请重新预检确认。",
        handoff: buildReceipt(updated.ok ? updated.record : createdRecord, nowMs()),
      };
    }
    const createCall = await createTaskHttp({
      fetchImpl,
      apiUrl: createdRecord.pinned.apiUrl,
      token: stillPinned.token,
      body: entry.createBody,
      extraHeaders: affinityHeadersFor(createdRecord.source),
      timeoutMs,
      maxBytes: maxJsonBytes,
      signal,
    });
    const createAt = nowIso();
    if (createCall.kind !== "accepted") {
      let state: "create_failed" | "create_unknown" = "create_unknown";
      let failure: HandoffItemFailure;
      let authoritativeReject = false;
      if (createCall.kind === "status") {
        authoritativeReject = createCall.authoritative;
        failure = {
          status: createCall.status,
          ...(createCall.code ? { code: createCall.code } : {}),
          message:
            createCall.message ||
            (createCall.status === 401
              ? "令牌无效或已吊销。"
              : createCall.status === 403
                ? "没有权限创建任务。"
                : `Folio 返回 HTTP ${createCall.status}。`),
          at: createAt,
        };
      } else if (createCall.kind === "malformed") {
        failure = { code: "unverifiable_receipt", message: createCall.message, at: createAt };
      } else if (createCall.kind === "redirect") {
        failure = {
          ...(createCall.status ? { status: createCall.status } : {}),
          code: "redirect",
          message: "建单接口返回了重定向，结果待核对。",
          at: createAt,
        };
      } else {
        failure = {
          code: createCall.kind,
          ...(createCall.status === undefined ? {} : { status: createCall.status }),
          message:
            createCall.kind === "timeout"
              ? "建单请求超时，结果待核对。请先到 Folio 核对任务是否已建立。"
              : createCall.kind === "network"
                ? "建单时网络中断，结果待核对。请先到 Folio 核对任务是否已建立。"
                : "操作已取消，建单结果待核对。",
          at: createAt,
        };
      }
      if (authoritativeReject) {
        state = "create_failed";
      }
      const committed = await commitRecord(createdRecord, createAt, (next) => {
        next.createState = state;
        next.createFailure = failure;
        if (state === "create_failed") {
          next.closedAt = createAt;
          next.expiresAt = new Date(Date.parse(createAt) + journal.ttlMs).toISOString();
        }
      });
      const finalRecord = committed.ok ? committed.record : createdRecord;
      return { ok: true, handoff: buildReceipt(finalRecord, nowMs()) };
    }

    const createdCommit = await commitRecord(createdRecord, createAt, (next) => {
      next.createState = "created";
      next.taskId = createCall.taskId;
      delete next.createFailure;
    });
    if (!createdCommit.ok) {
      return {
        ok: false,
        code: "journal_io",
        message: "任务已创建但交接日志写回失败，请人工核对原任务。",
        handoff: buildReceipt(createdCommit.record, nowMs()),
      };
    }
    let record = await maybeNotifyCreated(createdCommit.record);
    if (signal?.aborted) {
      return { ok: false, code: "aborted", message: "操作已取消，尚未开始上传附件。", handoff: buildReceipt(record, nowMs()) };
    }

    // Baseline snapshot before any uploads so reconciliation never claims pre-existing attachments.
    const baseline = await ensureBaselineCaptured(record, auth.ctx, signal);
    if (!baseline.ok) {
      return {
        ok: false,
        code: baseline.code,
        message: baseline.message,
        ...(baseline.status === undefined ? {} : { status: baseline.status }),
        handoff: buildReceipt(baseline.record, nowMs()),
      };
    }
    record = baseline.record;
    if (signal?.aborted) {
      return { ok: false, code: "aborted", message: "操作已取消，尚未开始上传附件。", handoff: buildReceipt(record, nowMs()) };
    }

    const uploaded = await executeUploads(record, entry.bytes, auth.ctx, signal, storageGeneration);
    record = uploaded.record;
    if (!uploaded.ok) {
      return {
        ok: false,
        code: uploaded.code,
        message: uploaded.message,
        ...(uploaded.status === undefined ? {} : { status: uploaded.status }),
        handoff: buildReceipt(record, nowMs()),
      };
    }
    return completeAfterUploads(record, signal, auth.ctx);
  };

  const confirmHandoff = async (
    prepared: PreparedHandoff,
    options?: HandoffActionOptions,
  ): Promise<HandoffActionResult> => {
    const entry = preparedRegistry.get(prepared);
    if (!entry) {
      return { ok: false, code: "invalid_input", message: "交接计划无效或不属于当前执行器，请重新预检。" };
    }
    if (options?.storageGeneration && entry.storageGeneration && options.storageGeneration !== entry.storageGeneration) {
      return { ok: false, code: "storage_changed", message: "本机画布存储已切换或已停用；请重新预检确认。" };
    }
    const storageGeneration = options?.storageGeneration ?? entry.storageGeneration;
    if (entry.inFlight) return entry.inFlight;
    const run = exclusive(entry.operationId, async (): Promise<HandoffActionResult> => {
      try {
        await ensureJournalReady();
      } catch {
        return { ok: false, code: "journal_io", message: "无法初始化交接日志。" };
      }
      const existing = await existingForPlan(entry.operationId, (record) => matchesPrepared(entry, record));
      if (existing) return existing;
      if (entry.result) return entry.result;
      return confirmNew(entry, options?.signal, options?.expectedSite, storageGeneration);
    });
    entry.inFlight = run;
    try {
      const result = await run;
      entry.result = result;
      return result;
    } finally {
      entry.inFlight = null;
    }
  };

  const reconcileHandoff = async (
    operationId: string,
    options?: HandoffActionOptions,
  ): Promise<HandoffActionResult> => {
    if (!validateOperationId(operationId)) {
      return { ok: false, code: "invalid_input", message: "交接操作编号格式非法。" };
    }
    return exclusive(operationId, async () => {
      try {
        await ensureJournalReady();
      } catch {
        return { ok: false, code: "journal_io", message: "无法初始化交接日志。" };
      }
      const loaded = await loadRecord(operationId);
      if (!loaded.ok) return { ok: false, code: loaded.code, message: loaded.message };
      if (!loaded.record) return { ok: false, code: "not_found", message: "找不到对应的交接记录。" };
      let record = loaded.record;
      if (record.createState !== "created" || !record.taskId) {
        return { ok: true, handoff: buildReceipt(record, nowMs()) };
      }
      const taskId = record.taskId;
      const hasUnknownItem = record.items.some((item) => item.status === "unknown" || item.status === "uploading");
      const hasUnknownStart = record.startState === "start_unknown" || record.startState === "starting";
      const auth = await resolveVerifiedAuth(options?.signal, record.pinned);
      if (!auth.ok) {
        return {
          ok: false,
          code: auth.code,
          message: auth.message,
          ...(auth.status === undefined ? {} : { status: auth.status }),
          handoff: buildReceipt(record, nowMs()),
        };
      }
      const pinned = checkPinned(record, auth.ctx);
      if (!pinned.ok) {
        return { ok: false, code: pinned.code, message: pinned.message, handoff: buildReceipt(record, nowMs()) };
      }
      if (!hasPermission(auth.ctx.identity, "tasks:read")) {
        return {
          ok: false,
          code: "forbidden",
          message: "当前 Folio 令牌缺少 tasks:read 权限，无法核对原单。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      if (!hasUnknownItem && !hasUnknownStart) return { ok: true, handoff: buildReceipt(record, nowMs()) };
      const detailResult = await getTaskDetailHttp({
        fetchImpl,
        apiUrl: record.pinned.apiUrl,
        token: auth.ctx.token,
        taskId,
        timeoutMs,
        maxBytes: maxJsonBytes,
        signal: options?.signal,
      });
      if (detailResult.kind === "not_found") {
        return {
          ok: false,
          code: "not_found",
          message: "原任务不存在或已删除，无法核对附件；待核对项保持原状。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      if (detailResult.kind !== "ok") {
        const mapped = mapTransportFailure(detailResult);
        return {
          ok: false,
          code: mapped.code,
          message: mapped.message,
          ...(mapped.status === undefined ? {} : { status: mapped.status }),
          handoff: buildReceipt(record, nowMs()),
        };
      }
      const detail = detailResult.detail;
      const at = nowIso();
      const next = cloneJournalRecord(record);
      const claimedIds = new Set<string>(next.baselineAttachmentIds);
      for (const item of next.items) {
        if (item.attachmentId) claimedIds.add(item.attachmentId);
      }
      let dirty = false;
      for (const item of next.items) {
        if (item.status !== "unknown" && item.status !== "uploading") continue;
        const candidates = detail.attachments.filter(
          (att) =>
            !claimedIds.has(att.id) &&
            (!att.taskId || att.taskId === taskId) &&
            att.filename === item.filename &&
            normalizeMime(att.mimeType ?? "") === item.mimeType &&
            att.sizeBytes === item.byteLength,
        );
        if (candidates.length === 0) continue;
        const matchedIds = new Set<string>();
        for (const att of candidates) {
          if (remoteSha256(att) === item.contentSha256) matchedIds.add(att.id);
        }
        if (matchedIds.size > 1) continue;
        const noShaCandidates = candidates.filter((att) => remoteSha256(att) === "");
        if (noShaCandidates.length > MAX_OLD_SHA_CANDIDATES) continue;
        let unverifiable = false;
        let authFailure: { status: number; code?: string; message: string } | null = null;
        for (const candidate of noShaCandidates) {
          if ((candidate.sizeBytes ?? 0) > limits.maxDownloadBytes) {
            unverifiable = true;
            break;
          }
          const downloaded = await downloadAttachmentBytesHttp({
            fetchImpl,
            apiUrl: record.pinned.apiUrl,
            token: auth.ctx.token,
            taskId,
            attachmentId: candidate.id,
            maxBytes: Math.min(limits.maxDownloadBytes, item.byteLength),
            timeoutMs,
            signal: options?.signal,
          });
          if (downloaded.kind === "ok") {
            if (
              downloaded.bytes.byteLength === item.byteLength &&
              sha256Hex(downloaded.bytes) === item.contentSha256
            ) {
              matchedIds.add(candidate.id);
            }
            continue;
          }
          if (downloaded.kind === "export_failed" && (downloaded.status === 401 || downloaded.status === 403)) {
            authFailure = {
              status: downloaded.status,
              ...(downloaded.code ? { code: downloaded.code } : {}),
              message: downloaded.message,
            };
            break;
          }
          unverifiable = true;
          break;
        }
        if (authFailure) {
          if (dirty) {
            next.lastReconciledAt = at;
            next.updatedAt = at;
            const committed = await commitRecord(record, at, (draft) => {
              draft.items = next.items;
              draft.lastReconciledAt = at;
            });
            if (committed.ok) record = committed.record;
          }
          return {
            ok: false,
            code: authFailure.status === 401 ? "unauthorized" : "forbidden",
            status: authFailure.status,
            message: authFailure.message || "核对附件字节时鉴权失败，待核对项保持原状。",
            handoff: buildReceipt(record, nowMs()),
          };
        }
        if (unverifiable) continue;
        if (matchedIds.size !== 1) continue;
        const matchedId = Array.from(matchedIds)[0]!;
        item.status = "uploaded";
        item.attachmentId = matchedId;
        item.reconciledAt = at;
        delete item.failure;
        claimedIds.add(matchedId);
        dirty = true;
      }
      if (next.startState === "start_unknown" || next.startState === "starting") {
        if (hasPositiveStartEvidence(detail)) {
          const counts = startEvidenceCounts(detail);
          next.startState = "started_observed";
          next.startObserved = {
            at,
            stages: counts.stages,
            runs: counts.runs,
            workflowState: detail.workflowState,
          };
          delete next.startFailure;
          dirty = true;
        }
      }
      next.lastReconciledAt = at;
      next.updatedAt = at;
      dirty = true;
      const committed = await commitRecord(record, at, (draft) => {
        draft.items = next.items;
        draft.startState = next.startState;
        draft.startObserved = next.startObserved;
        draft.startFailure = next.startFailure;
        draft.lastReconciledAt = at;
        if (next.startFailure === undefined) delete draft.startFailure;
        if (next.startObserved === undefined) delete draft.startObserved;
        if (draft.items.every((item) => item.status === "uploaded")) {
          if (draft.startState === "pending" && (draft.startIntent.mode === "todo" || draft.startIntent.mode === "none")) {
            draft.startState = draft.startIntent.mode === "todo" ? "skipped_todo" : "skipped_no_template";
          }
          if (draft.startState === "started" ||
            draft.startState === "started_observed" ||
            draft.startState === "skipped_todo" ||
            draft.startState === "skipped_no_template") closeTerminal(draft, at);
        }
      });
      if (!committed.ok) {
        return { ok: false, code: committed.code, message: committed.message, handoff: buildReceipt(record, nowMs()) };
      }
      record = committed.record;
      return { ok: true, handoff: buildReceipt(record, nowMs()) };
    });
  };

  const loadFilesForRetry = async (
    record: HandoffJournalRecord,
    signal?: AbortSignal,
    storageGeneration?: string,
  ): Promise<
    | { ok: true; files: Uint8Array[] }
    | { ok: false; code: "snapshot_drifted" | "storage_changed"; message: string }
  > => {
    // 即使内存中存在冻结字节，也必须经当前本机读取权限重建并核对原出处与持久化清单摘要。
    let reconstructed: SnapshotReconstructionResult;
    try {
      reconstructed = await deps.reconstructSnapshot({
        source: record.source,
        selections: record.selections,
        ...(storageGeneration === undefined ? {} : { storageGeneration }),
        signal,
      });
    } catch {
      return { ok: false, code: "snapshot_drifted", message: "无法从磁盘重建交接快照，已拒绝补传。" };
    }
    if (!reconstructed.ok) {
      return {
        ok: false,
        code: reconstructed.code === "storage_changed" ? "storage_changed" : "snapshot_drifted",
        message: reconstructed.message || "重建交接快照失败，已拒绝补传。",
      };
    }
    const files = reconstructed.files;
    if (!Array.isArray(files)) {
      return { ok: false, code: "snapshot_drifted", message: "重建交接快照格式非法，已拒绝补传。" };
    }
    const problem = validateReconstructedFiles(record, files);
    if (problem) return { ok: false, code: "snapshot_drifted", message: `${problem} 已拒绝补传。` };
    const bytes: Uint8Array[] = [];
    for (const item of record.items) {
      const file = files[item.index];
      const copy = new Uint8Array(file.bytes.byteLength);
      copy.set(file.bytes);
      bytes.push(copy);
    }
    return { ok: true, files: bytes };
  };

  const retryUploadsHandoff = async (
    operationId: string,
    options?: HandoffActionOptions,
  ): Promise<HandoffActionResult> => {
    if (!validateOperationId(operationId)) {
      return { ok: false, code: "invalid_input", message: "交接操作编号格式非法。" };
    }
    return exclusive(operationId, async () => {
      try {
        await ensureJournalReady();
      } catch {
        return { ok: false, code: "journal_io", message: "无法初始化交接日志。" };
      }
      const loaded = await loadRecord(operationId);
      if (!loaded.ok) return { ok: false, code: loaded.code, message: loaded.message };
      if (!loaded.record) return { ok: false, code: "not_found", message: "找不到对应的交接记录。" };
      let record = loaded.record;
      if (record.closedAt !== null) {
        if (isHandoffExpired(record, nowMs())) {
          return { ok: false, code: "operation_expired", message: "该交接记录已过期结案。", handoff: buildReceipt(record, nowMs()) };
        }
        return { ok: false, code: "invalid_state", message: "该交接记录已结案，不能补传附件。", handoff: buildReceipt(record, nowMs()) };
      }
      if (record.createState !== "created" || !record.taskId) {
        return {
          ok: false,
          code: "invalid_state",
          message: "原任务尚未确认创建，不能补传附件。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      if (record.items.some((item) => item.status === "unknown" || item.status === "uploading")) {
        return {
          ok: false,
          code: "unknown_items",
          message: "仍有待核对的上传项，请先核对原单附件。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      if (!record.items.some((item) => item.status === "failed" || item.status === "pending")) {
        return {
          ok: false,
          code: "invalid_state",
          message: "没有需要补传的附件。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      if (!storageStillCurrent(options?.storageGeneration)) {
        return {
          ok: false,
          code: "storage_changed",
          message: "本机画布存储已切换或已停用；未补传任何附件。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      const auth = await resolveVerifiedAuth(options?.signal, record.pinned);
      if (!auth.ok) {
        return {
          ok: false,
          code: auth.code,
          message: auth.message,
          ...(auth.status === undefined ? {} : { status: auth.status }),
          handoff: buildReceipt(record, nowMs()),
        };
      }
      const pinned = checkPinned(record, auth.ctx);
      if (!pinned.ok) {
        return { ok: false, code: pinned.code, message: pinned.message, handoff: buildReceipt(record, nowMs()) };
      }
      if (!hasPermission(auth.ctx.identity, "tasks:read")) {
        return {
          ok: false,
          code: "forbidden",
          message: "当前 Folio 令牌缺少 tasks:read 权限，无法核对原单后再补传。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      if (!hasPermission(auth.ctx.identity, "tasks:write")) {
        return {
          ok: false,
          code: "forbidden",
          message: "当前 Folio 令牌缺少 tasks:write 权限，无法补传附件。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      let sourceResult: ValidateSourceResult;
      try {
        sourceResult = await deps.validateSource(record.source);
      } catch {
        sourceResult = { ok: false, message: "来源核验失败。" };
      }
      if (
        !sourceResult.ok ||
        sourceResult.source.hostId !== record.source.hostId ||
        sourceResult.source.workspaceId !== record.source.workspaceId ||
        sourceResult.source.agentId !== record.source.agentId
      ) {
        return {
          ok: false,
          code: "invalid_state",
          message: sourceResult.ok ? "原画布出处与交接记录不一致，已拒绝补传。" : sourceResult.message || "无法核实原画布出处，已拒绝补传。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      if (!storageStillCurrent(options?.storageGeneration)) {
        return {
          ok: false,
          code: "storage_changed",
          message: "本机画布存储已切换或已停用；未补传任何附件。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      const taskId = record.taskId;
      if (!taskId) {
        return {
          ok: false,
          code: "invalid_state",
          message: "原任务编号缺失，不能补传附件。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      const detailResult = await getTaskDetailHttp({
        fetchImpl,
        apiUrl: record.pinned.apiUrl,
        token: auth.ctx.token,
        taskId,
        timeoutMs,
        maxBytes: maxJsonBytes,
        signal: options?.signal,
      });
      if (detailResult.kind === "not_found") {
        return {
          ok: false,
          code: "not_found",
          message: "原任务不存在或已删除，已停止补传；已认领附件保持原记录。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      if (detailResult.kind !== "ok") {
        const mapped = mapTransportFailure(detailResult);
        return {
          ok: false,
          code: mapped.code,
          message: mapped.message,
          ...(mapped.status === undefined ? {} : { status: mapped.status }),
          handoff: buildReceipt(record, nowMs()),
        };
      }
      const detail = detailResult.detail;
      if (isTaskTerminalDetail(detail)) {
        return {
          ok: false,
          code: "invalid_state",
          message: "原任务已关闭或完成，已停止补传；未发送任何上传请求。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      if (!isTrustedStartableDetail(detail)) {
        return {
          ok: false,
          code: "invalid_state",
          message: "原任务详情缺少可信状态，已停止补传；未发送任何上传请求。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      const verified = await verifyClaimedAttachments(record, detail, auth.ctx, options?.signal);
      if (!verified.ok) {
        return {
          ok: false,
          code: "invalid_state",
          message: `${verified.message} 未补传任何附件。`,
          handoff: buildReceipt(record, nowMs()),
        };
      }
      const baseline = await ensureBaselineCaptured(record, auth.ctx, options?.signal, detail);
      if (!baseline.ok) {
        return {
          ok: false,
          code: baseline.code,
          message: baseline.message,
          ...(baseline.status === undefined ? {} : { status: baseline.status }),
          handoff: buildReceipt(baseline.record, nowMs()),
        };
      }
      record = baseline.record;
      const rebuilt = await loadFilesForRetry(record, options?.signal, options?.storageGeneration);
      if (!rebuilt.ok) {
        return { ok: false, code: rebuilt.code, message: rebuilt.message, handoff: buildReceipt(record, nowMs()) };
      }
      const uploaded = await executeUploads(record, rebuilt.files, auth.ctx, options?.signal, options?.storageGeneration);
      record = uploaded.record;
      if (!uploaded.ok) {
        return {
          ok: false,
          code: uploaded.code,
          message: uploaded.message,
          ...(uploaded.status === undefined ? {} : { status: uploaded.status }),
          handoff: buildReceipt(record, nowMs()),
        };
      }
      return completeAfterUploads(record, options?.signal, auth.ctx);
    });
  };

  const startHandoff = async (
    operationId: string,
    options?: HandoffActionOptions,
  ): Promise<HandoffActionResult> => {
    if (!validateOperationId(operationId)) {
      return { ok: false, code: "invalid_input", message: "交接操作编号格式非法。" };
    }
    return exclusive(operationId, async () => {
      try {
        await ensureJournalReady();
      } catch {
        return { ok: false, code: "journal_io", message: "无法初始化交接日志。" };
      }
      const loaded = await loadRecord(operationId);
      if (!loaded.ok) return { ok: false, code: loaded.code, message: loaded.message };
      if (!loaded.record) return { ok: false, code: "not_found", message: "找不到对应的交接记录。" };
      let record = loaded.record;
      if (record.closedAt !== null && isHandoffExpired(record, nowMs())) {
        return { ok: false, code: "operation_expired", message: "该交接记录已过期结案。", handoff: buildReceipt(record, nowMs()) };
      }
      if (record.createState !== "created" || !record.taskId) {
        return {
          ok: false,
          code: "invalid_state",
          message: "原任务尚未确认创建，不能启动流程。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      const auth = await resolveVerifiedAuth(options?.signal, record.pinned);
      if (!auth.ok) {
        return {
          ok: false,
          code: auth.code,
          message: auth.message,
          ...(auth.status === undefined ? {} : { status: auth.status }),
          handoff: buildReceipt(record, nowMs()),
        };
      }
      const pinned = checkPinned(record, auth.ctx);
      if (!pinned.ok) {
        return { ok: false, code: pinned.code, message: pinned.message, handoff: buildReceipt(record, nowMs()) };
      }
      if (
        record.startState === "started" ||
        record.startState === "started_observed" ||
        record.startState === "skipped_todo" ||
        record.startState === "skipped_no_template"
      ) {
        if (record.closedAt === null) {
          const at = nowIso();
          const committed = await commitRecord(record, at, (next) => {
            closeTerminal(next, at);
          });
          if (!committed.ok) {
            return { ok: false, code: committed.code, message: committed.message, handoff: buildReceipt(committed.record, nowMs()) };
          }
          record = committed.record;
        }
        return { ok: true, handoff: buildReceipt(record, nowMs()) };
      }
      if (record.items.some((item) => item.status !== "uploaded")) {
        return {
          ok: false,
          code: "not_ready",
          message: "所有附件确认入库后才能启动流程。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      if (record.startIntent.mode === "todo" || record.startIntent.mode === "none") {
        const wanted = record.startIntent.mode === "todo" ? "skipped_todo" : "skipped_no_template";
        const at = nowIso();
        const committed = await commitRecord(record, at, (next) => {
          next.startState = wanted;
          delete next.startFailure;
          closeTerminal(next, at);
        });
        if (!committed.ok) {
          return { ok: false, code: committed.code, message: committed.message, handoff: buildReceipt(committed.record, nowMs()) };
        }
        record = committed.record;
        return { ok: true, handoff: buildReceipt(record, nowMs()) };
      }
      if (record.startState === "start_forbidden") {
        return { ok: true, handoff: buildReceipt(record, nowMs()) };
      }
      if (record.startState === "start_unknown" || record.startState === "starting") {
        if (!hasPermission(auth.ctx.identity, "tasks:read")) {
          return {
            ok: false,
            code: "forbidden",
            message: "当前 Folio 令牌缺少 tasks:read 权限，无法核对原单。",
            handoff: buildReceipt(record, nowMs()),
          };
        }
        const observed = await observeStart(record, auth.ctx, options?.signal);
        if (!observed.ok) {
          return { ok: false, code: observed.code, message: observed.message, handoff: buildReceipt(observed.record, nowMs()) };
        }
        return { ok: true, handoff: buildReceipt(observed.record, nowMs()) };
      }
      const needsStart = record.startState === "pending" || record.startState === "start_failed";
      if (!needsStart) {
        return { ok: true, handoff: buildReceipt(record, nowMs()) };
      }
      if (!hasPermission(auth.ctx.identity, "tasks:read")) {
        return {
          ok: false,
          code: "forbidden",
          message: "当前 Folio 令牌缺少 tasks:read 权限，无法核对原单。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      if (!hasPermission(auth.ctx.identity, "workflow:write")) {
        const at = nowIso();
        const committed = await commitRecord(record, at, (next) => {
          next.startState = "start_forbidden";
          next.startFailure = {
            code: "missing_permission",
            message: "当前令牌缺少 workflow:write 权限，无法启动流程。",
            at,
          };
        });
        if (!committed.ok) {
          return { ok: false, code: committed.code, message: committed.message, handoff: buildReceipt(committed.record, nowMs()) };
        }
        record = committed.record;
        return { ok: true, handoff: buildReceipt(record, nowMs()) };
      }
      const started = await executeStartAttempt(record, auth.ctx, options?.signal);
      if (!started.ok) {
        return {
          ok: false,
          code: started.code,
          message: started.message,
          ...(started.status === undefined ? {} : { status: started.status }),
          handoff: buildReceipt(started.record, nowMs()),
        };
      }
      return { ok: true, handoff: buildReceipt(started.record, nowMs()) };
    });
  };

  const abandonHandoff = async (
    operationId: string,
    options?: HandoffActionOptions,
  ): Promise<HandoffActionResult> => {
    if (!validateOperationId(operationId)) {
      return { ok: false, code: "invalid_input", message: "交接操作编号格式非法。" };
    }
    return exclusive(operationId, async () => {
      try {
        await ensureJournalReady();
      } catch {
        return { ok: false, code: "journal_io", message: "无法初始化交接日志。" };
      }
      const loaded = await loadRecord(operationId);
      if (!loaded.ok) return { ok: false, code: loaded.code, message: loaded.message };
      if (!loaded.record) return { ok: false, code: "not_found", message: "找不到对应的交接记录。" };
      let record = loaded.record;
      if (record.createState === "abandoned") {
        return { ok: true, handoff: buildReceipt(record, nowMs()) };
      }
      if (record.createState !== "create_unknown") {
        return {
          ok: false,
          code: "invalid_state",
          message: "只有建单结果未知的交接才能显式放弃（放弃后原任务仍可能已存在，请先人工核对）。",
          handoff: buildReceipt(record, nowMs()),
        };
      }
      if (options?.signal?.aborted) {
        return { ok: false, code: "aborted", message: "操作已取消。", handoff: buildReceipt(record, nowMs()) };
      }
      const at = nowIso();
      const committed = await commitRecord(record, at, (next) => {
        next.createState = "abandoned";
        next.closedAt = at;
        next.expiresAt = new Date(Date.parse(at) + journal.ttlMs).toISOString();
      });
      if (!committed.ok) {
        return { ok: false, code: committed.code, message: committed.message, handoff: buildReceipt(committed.record, nowMs()) };
      }
      record = committed.record;
      return { ok: true, handoff: buildReceipt(record, nowMs()) };
    });
  };

  const getHandoff = async (operationId: string): Promise<HandoffActionResult> => {
    if (!validateOperationId(operationId)) {
      return { ok: false, code: "invalid_input", message: "交接操作编号格式非法。" };
    }
    try {
      await ensureJournalReady();
    } catch {
      return { ok: false, code: "journal_io", message: "无法初始化交接日志。" };
    }
    const loaded = await loadRecord(operationId);
    if (!loaded.ok) return { ok: false, code: loaded.code, message: loaded.message };
    if (!loaded.record) return { ok: false, code: "not_found", message: "找不到对应的交接记录。" };
    return { ok: true, handoff: buildReceipt(loaded.record, nowMs()) };
  };

  return {
    prepareHandoff,
    confirmHandoff,
    findSubmission,
    reconcileHandoff,
    retryUploadsHandoff,
    startHandoff,
    abandonHandoff,
    getHandoff,
  };
}
