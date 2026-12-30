#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * One-time standalone upgrade command for migrating legacy v1 `wake-watches.json`
 * records into Folio's session-watch handoff pipeline.
 *
 * Pure Node, zero dependencies, never wired into the running Folio plugin.
 * Operators must stop the old Folio plugin and confirm its sender exited/drained
 * before running `final`. The script never starts, stops, installs, or removes
 * Paseo plugin slots, never auto-signs Folio human cutovers, and never exposes
 * tokens, local file paths, or legacy wake message text in payloads or output.
 */

export const WAKE_WATCHES_FILENAME = "wake-watches.json";
export const MIGRATION_STATE_DIRNAME = "legacy-watch-migration";
export const MIGRATION_LOCK_FILENAME = ".legacy-watch-migration.lock";
export const MAX_CUTOVER_BATCH_SIZE = 200;
export const MAX_LEGACY_FILE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_LOCK_TIMEOUT_MS = 15_000;

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const CUTOVER_ID_RE = /^[A-Za-z0-9_-]{4,160}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const SAFE_TASK_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const SAFE_ENTITY_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;
const SAFE_ATTENTION_KEY_RE = /^[A-Za-z0-9._:@#|-]{1,240}$/;

const VALID_MIGRATION_STATUSES = new Set([
  "watching",
  "pending_delivery",
  "woken",
  "expired",
  "skipped_archived",
  "skipped_missing",
  "skipped_ineligible",
  "skipped_deleted",
]);

const ACTIVE_WATCH_STATUSES = new Set(["watching", "pending_delivery"]);

const FROZEN_LOCAL_STATES = new Set([
  "frozen",
  "submitted_unknown",
  "pending_unverified",
  "confirmed_awaiting_retire",
  "retired",
  "conflict",
  "rejected",
]);

const ALLOWED_TERMINAL_KINDS = new Set([
  "completed",
  "closed",
  "blocked",
  "failed",
  "workflow_failed",
  "expired",
  "deleted",
  "archived",
  "missing",
  "ineligible",
]);

const ALLOWED_PENDING_ATTENTION_KINDS = new Set([
  "awaiting_review",
  "awaiting_delivery",
  "needs_check",
  "permission",
  "blocked",
  "workflow_failed",
  "execution_error",
  "runtime_interrupted",
  "stage_timeout",
  "stage_wait_blocked",
  "upstream_closed",
  "paseo_unreachable",
]);

const ALLOWED_RECEIPT_REASONS = new Set([
  "activated",
  "migrated",
  "already_covered",
  "terminal_pending",
  "prior_round_exited",
  "cutover_not_drained",
  "delivery_unverified",
  "ended",
  "expired",
  "canceled_before_commit",
  "self_attached",
  "proof_expired",
  "task_missing",
  "retired",
  "accepted",
  "ignored",
]);

const ALLOWED_HTTP_ERROR_CODES = new Set([
  "bad_field",
  "conflict",
  "not_found",
  "forbidden",
  "unauthorized",
  "agent_auth",
  "insufficient_permission",
  "site_mismatch",
  "origin_mismatch",
  "endpoint_changed",
  "migration_out_of_scope",
  "session_watch_ineligible",
  "paseo_unreachable",
  "loopback_only",
]);

export class LegacyWatchMigrationError extends Error {
  constructor(code, safeMessage) {
    super(safeMessage);
    this.name = "LegacyWatchMigrationError";
    this.code = code;
  }
}

export function classifySafeErrorCode(error) {
  if (error instanceof LegacyWatchMigrationError) return error.code;
  const code = typeof error?.code === "string" ? error.code : "";
  switch (code) {
    case "ENOENT":
      return "missing";
    case "EACCES":
    case "EPERM":
      return "permission_denied";
    case "ENOTDIR":
      return "not_a_directory";
    case "EISDIR":
      return "is_a_directory";
    case "ENOSPC":
    case "EROFS":
      return "disk_unwritable";
    case "ELOOP":
      return "symlink_blocked";
    default:
      return "io_error";
  }
}

export function safeErrorMessage(code) {
  switch (code) {
    case "missing":
      return "未找到旧版关注文件。";
    case "permission_denied":
      return "本地存储目录或文件权限不足，未修改原件。";
    case "not_a_directory":
      return "本地存储路径不是有效目录，未修改原件。";
    case "is_a_directory":
      return "目标文件位置是目录而非普通文件，未修改原件。";
    case "disk_unwritable":
      return "磁盘空间不足或文件系统只读，写入失败，原件已保留。";
    case "symlink_blocked":
      return "检测到符号链接，已安全拦截，未读写文件。";
    case "path_escape":
      return "检测到越界路径，已安全拦截。";
    case "not_regular_file":
      return "目标不是普通文件，已安全拦截。";
    case "file_too_large":
      return "旧版关注文件超过体积上限，已拒绝读取。";
    case "corrupt_json":
      return "旧版关注文件或冻结文件 JSON 损坏，已保留原件不做覆盖。";
    case "invalid_schema":
      return "旧版关注文件或冻结切点状态结构无效，已保留原件不做覆盖。";
    case "write_error":
      return "本地写盘失败，原件已保留。";
    case "migration_locked":
      return "同一宿主数据目录已有迁移任务正在运行，请等待其完成后再重试。";
    case "old_sender_not_stopped":
      return "执行最终移交前必须先在宿主停止旧版插件发信并确认排空（--confirm-old-sender-stopped）。";
    case "invalid_cutover_id":
      return "cutoverId 格式无效。";
    case "invalid_connection_id":
      return "必须提供有效的 Folio 主机连接 ID（--connection-id）。";
    case "invalid_manifest":
      return "冻结批次清单格式无效或与目标站点/连接不匹配。";
    case "site_incompatible":
      return "目标 Folio 站点不支持存量关注交接（缺少 siteId 或 sessionWatchHandoff >= 1）。";
    case "site_mismatch":
      return "目标 Folio 站点或 API 地址与冻结切点不一致，已停止提交（零跨站凭据发送）。";
    case "token_missing":
      return "缺少访问令牌（请通过环境变量 FOLIO_MIGRATION_TOKEN 提供，或使用与目标 API 地址配对的 FOLIO_PLUGIN_TOKEN / FOLIO_TOKEN）。";
    case "token_site_mismatch":
      return "环境变量令牌未与目标站点/API 地址配对，已拒绝跨站发送凭据；请改用 FOLIO_MIGRATION_TOKEN 或核对配对地址。";
    case "token_invalid":
      return "访问令牌无效、已过期或缺少 session_watches:write 权限。";
    case "token_mismatch":
      return "当前访问令牌与冻结切点记录的令牌不一致，已停止提交。";
    case "network_error":
      return "网络请求失败，原件已保留。";
    case "timeout":
      return "请求超时，原件已保留。";
    case "redirect_blocked":
      return "接口返回重定向，已安全拦截（不转发凭据）。";
    case "invalid_receipt":
      return "服务端回执错配或格式损坏，未退役原件。";
    case "server_error":
      return "服务端暂时返回 5xx 错误，原件已保留。";
    case "local_record_changed_after_freeze":
      return "本地旧关注在冻结后发生了新轮次或状态变更，与冻结摘要不一致，已保留原件与冻结证据，请人工处理。";
    case "local_status_changed_before_confirm":
      return "本地旧关注在确认前已不再处于有效待移交状态，已保留原件与冻结证据，请人工核对。";
    case "local_record_missing":
      return "本地旧关注文件缺少该冻结记录，已保留冻结证据，请人工核对。";
    case "delivery_unverified":
      return "Folio 暂无法证明当前轮次是否已送达（delivery_unverified），已保留原件等待自动对账后复核。";
    default:
      return "本地读写或移交处理失败，原件已保留。";
  }
}

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function cleanExactId(value, maxLen = 200) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed !== value || trimmed.length > maxLen || hasControlChar(trimmed)) return "";
  return trimmed;
}

function cleanTrimmedId(value, maxLen = 200) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || hasControlChar(trimmed)) return "";
  return trimmed;
}

function cleanSafeTaskId(value) {
  if (typeof value !== "string") return "";
  return SAFE_TASK_ID_RE.test(value) ? value : "";
}

function cleanSafeEntityId(value, maxLen = 200) {
  if (typeof value !== "string") return "";
  if (value.length === 0 || value.length > maxLen || value.includes("..")) return "";
  return SAFE_ENTITY_ID_RE.test(value) ? value : "";
}

function cleanOptionalKey(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 240 || hasControlChar(trimmed) || trimmed.includes("..") || !SAFE_ATTENTION_KEY_RE.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

function sanitizeReportStatus(raw) {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (VALID_MIGRATION_STATUSES.has(trimmed)) return trimmed;
  }
  return "invalid";
}

function sanitizeReportTaskId(raw) {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (SAFE_TASK_ID_RE.test(trimmed)) return trimmed;
  }
  return "";
}

function sanitizeReceiptReason(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return ALLOWED_RECEIPT_REASONS.has(trimmed) ? trimmed : "unknown_reason";
}

function safeHttpErrorCode(body, status) {
  const code = typeof body?.error?.code === "string" ? body.error.code.trim() : "";
  if (code && ALLOWED_HTTP_ERROR_CODES.has(code)) return code;
  return `http_${status}`;
}

/** Deterministic canonical JSON matching Folio `server/domain/session-watch-canonical.ts`. */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  const pairs = [];
  for (const key of keys) {
    if (value[key] === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  }
  return `{${pairs.join(",")}}`;
}

/** Strict ISO timestamp normalizer matching Folio `normalizeIsoUtc`. */
export function normalizeIsoUtc(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!ISO_UTC_RE.test(trimmed)) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/** Normalizes an http(s) business base URL matching Folio `normalizeBusinessBaseUrl`. */
export function normalizeBusinessBaseUrl(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  const origin = `${parsed.protocol}//${parsed.host.toLowerCase()}`;
  return `${origin}${pathname}`;
}

export function normalizeOrigin(raw) {
  const base = normalizeBusinessBaseUrl(raw);
  if (!base) return null;
  try {
    const parsed = new URL(base);
    return `${parsed.protocol}//${parsed.host.toLowerCase()}`;
  } catch {
    return null;
  }
}

export function computeRecordKey(input) {
  const created = normalizeIsoUtc(input.legacyCreatedAt);
  if (!created) {
    throw new LegacyWatchMigrationError("invalid_record", "legacyCreatedAt 无效。");
  }
  const payload = canonicalJson([
    1,
    input.siteId,
    input.serverId,
    input.paseoAgentId,
    input.taskId,
    input.canonicalBusinessBaseUrl,
    created,
  ]);
  return sha256Hex(`folio-session-watch-record:v1\n${payload}`);
}

export function computeCoreDigest(normalizedWithoutConnectionId) {
  return sha256Hex(`folio-session-watch-core:v1\n${canonicalJson(normalizedWithoutConnectionId)}`);
}

export function mapLegacyPendingAttentionKind(rawKind) {
  if (typeof rawKind !== "string") return null;
  const trimmed = rawKind.trim();
  if (trimmed === "waiting_human") return "awaiting_review";
  if (ALLOWED_PENDING_ATTENTION_KINDS.has(trimmed)) return trimmed;
  return null;
}

/**
 * Validates that a legacy record's origin, business base URL, and host ID are present,
 * internally consistent, and strictly match the target site and host. Never backfills
 * missing origin or host ownership from target parameters.
 */
function verifyLegacyOwnership(rawRecord, target) {
  const rawSiteUrl = typeof rawRecord.siteUrl === "string" ? rawRecord.siteUrl.trim() : "";
  const rawSiteOrigin = typeof rawRecord.siteOrigin === "string" ? rawRecord.siteOrigin.trim() : "";
  if (!rawSiteUrl && !rawSiteOrigin) {
    return { ok: false, category: "invalid", reason: "missing_origin" };
  }
  const normUrl = rawSiteUrl ? normalizeBusinessBaseUrl(rawSiteUrl) : null;
  const normOrigin = rawSiteOrigin ? normalizeOrigin(rawSiteOrigin) : null;
  if ((rawSiteUrl && !normUrl) || (rawSiteOrigin && !normOrigin)) {
    return { ok: false, category: "invalid", reason: "invalid_origin" };
  }
  if (normUrl && normOrigin && normalizeOrigin(normUrl) !== normOrigin) {
    return { ok: false, category: "invalid", reason: "invalid_origin" };
  }
  const effectiveOrigin = normOrigin ?? normalizeOrigin(normUrl);
  const effectiveSiteUrl = normUrl ?? effectiveOrigin;
  if (!effectiveOrigin || !effectiveSiteUrl) {
    return { ok: false, category: "invalid", reason: "invalid_origin" };
  }

  if (target.canonicalBusinessBaseUrl) {
    const targetBase = target.canonicalBusinessBaseUrl;
    const targetOrigin = normalizeOrigin(targetBase);
    if (normUrl) {
      // Exact business base URL (scheme + host + port + subpath) must match.
      if (normUrl !== targetBase) {
        return { ok: false, category: "other_site", reason: "site_mismatch" };
      }
    } else {
      // Bare origin without siteUrl can only match a root-path target of the same origin.
      if (!targetOrigin || targetBase !== targetOrigin || effectiveOrigin !== targetOrigin) {
        return { ok: false, category: "other_site", reason: "site_mismatch" };
      }
    }
  }

  const rawHostId = cleanSafeEntityId(typeof rawRecord.hostId === "string" ? rawRecord.hostId.trim() : "", 200);
  if (!rawHostId) {
    return { ok: false, category: "invalid", reason: "missing_host" };
  }
  if (target.serverId && rawHostId !== target.serverId) {
    return { ok: false, category: "other_host", reason: "host_mismatch" };
  }

  return {
    ok: true,
    siteOrigin: effectiveOrigin,
    siteUrl: effectiveSiteUrl,
    legacyHostId: rawHostId,
  };
}

/**
 * Projects a raw legacy v1 `WakeWatchRecord` onto Folio's strict whitelisted
 * `SessionWatchMigrationRecordV1` payload. Never carries title, summary,
 * message text, errors, workspace paths, or credentials, and never backfills
 * missing origin or mismatched host ownership.
 */
export function projectLegacyRecord(rawRecord, context) {
  if (!rawRecord || typeof rawRecord !== "object" || Array.isArray(rawRecord)) {
    return { ok: false, reason: "invalid_record" };
  }
  const status = typeof rawRecord.status === "string" ? rawRecord.status.trim() : "";
  if (!VALID_MIGRATION_STATUSES.has(status)) {
    return { ok: false, reason: "invalid_status" };
  }
  const taskId = cleanSafeTaskId(rawRecord.taskId);
  const paseoAgentId = cleanSafeEntityId(rawRecord.sourceAgentId, 200);
  const siteId = cleanSafeEntityId(context.siteId, 120);
  const serverId = cleanSafeEntityId(context.serverId, 200);
  const canonicalBusinessBaseUrl = normalizeBusinessBaseUrl(context.canonicalBusinessBaseUrl);
  if (!taskId || !paseoAgentId || !siteId || !serverId || !canonicalBusinessBaseUrl) {
    return { ok: false, reason: "invalid_identity" };
  }

  const ownership = verifyLegacyOwnership(rawRecord, {
    canonicalBusinessBaseUrl,
    serverId,
  });
  if (!ownership.ok) {
    return { ok: false, reason: ownership.reason };
  }

  const legacyCreatedAt = normalizeIsoUtc(rawRecord.createdAt);
  const expiresAt = normalizeIsoUtc(rawRecord.expiresAt);
  if (!legacyCreatedAt || !expiresAt) {
    return { ok: false, reason: "invalid_timestamp" };
  }

  let terminalKind = null;
  if (rawRecord.terminalKind !== undefined && rawRecord.terminalKind !== null) {
    const tk = cleanTrimmedId(rawRecord.terminalKind, 60);
    if (!tk || !ALLOWED_TERMINAL_KINDS.has(tk)) {
      return { ok: false, reason: "invalid_terminal_kind" };
    }
    terminalKind = tk;
  }

  const activeAttentionKey = cleanOptionalKey(rawRecord.activeAttentionKey);
  const lastNotifiedAttentionKey = cleanOptionalKey(rawRecord.lastNotifiedAttentionKey);
  if (activeAttentionKey === undefined || lastNotifiedAttentionKey === undefined) {
    return { ok: false, reason: "invalid_attention_key" };
  }

  let attentionEpisode = 0;
  if (rawRecord.attentionEpisode !== undefined && rawRecord.attentionEpisode !== null) {
    if (
      typeof rawRecord.attentionEpisode !== "number" ||
      !Number.isInteger(rawRecord.attentionEpisode) ||
      rawRecord.attentionEpisode < 0
    ) {
      return { ok: false, reason: "invalid_attention_episode" };
    }
    attentionEpisode = rawRecord.attentionEpisode;
  }

  let pendingAttention = null;
  if (rawRecord.pendingAttention !== undefined && rawRecord.pendingAttention !== null) {
    if (typeof rawRecord.pendingAttention !== "object" || Array.isArray(rawRecord.pendingAttention)) {
      return { ok: false, reason: "invalid_pending_attention" };
    }
    const pKey = cleanOptionalKey(rawRecord.pendingAttention.key);
    const pEpisode = rawRecord.pendingAttention.episode;
    const pKind = mapLegacyPendingAttentionKind(rawRecord.pendingAttention.kind);
    if (
      !pKey ||
      typeof pEpisode !== "number" ||
      !Number.isInteger(pEpisode) ||
      pEpisode <= 0 ||
      !pKind
    ) {
      return { ok: false, reason: "invalid_pending_attention" };
    }
    pendingAttention = { key: pKey, episode: pEpisode, kind: pKind };
  }

  const normalized = {
    version: 1,
    siteId,
    serverId,
    paseoAgentId,
    taskId,
    legacyHostId: ownership.legacyHostId,
    legacyOrigin: {
      siteOrigin: ownership.siteOrigin,
      siteUrl: ownership.siteUrl,
    },
    legacyCreatedAt,
    status,
    expiresAt,
    terminalKind,
    activeAttentionKey,
    lastNotifiedAttentionKey,
    attentionEpisode,
    pendingAttention,
  };

  const connectionId = context.connectionId ? cleanExactId(context.connectionId, 200) : "";
  const recordKey = computeRecordKey({
    siteId,
    serverId,
    paseoAgentId,
    taskId,
    canonicalBusinessBaseUrl,
    legacyCreatedAt,
  });
  const coreDigest = computeCoreDigest(normalized);
  const record = connectionId ? { ...normalized, connectionId } : { ...normalized };

  return {
    ok: true,
    recordKey,
    coreDigest,
    record,
    normalized,
  };
}

export function resolveFolioDataDir(input = {}) {
  if (input.dataDir) return path.resolve(input.dataDir);
  const env = input.env ?? process.env;
  const home = input.homedir ?? os.homedir();
  const paseoHome = input.paseoHome?.trim() || env.PASEO_HOME?.trim() || path.join(home, ".paseo");
  return path.join(path.resolve(paseoHome), "folio-data");
}

function isInsideBase(baseReal, candidateReal) {
  const rel = path.relative(baseReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function assertNoSymlinkPath(baseDir, targetPath, createBase) {
  if (createBase) {
    await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
  }
  const baseStat = await fs.lstat(baseDir);
  if (baseStat.isSymbolicLink()) {
    throw new LegacyWatchMigrationError("symlink_blocked", safeErrorMessage("symlink_blocked"));
  }
  if (!baseStat.isDirectory()) {
    throw new LegacyWatchMigrationError("not_a_directory", safeErrorMessage("not_a_directory"));
  }
  if (createBase && process.platform !== "win32") {
    await fs.chmod(baseDir, 0o700).catch(() => undefined);
  }
  const baseReal = await fs.realpath(baseDir);
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isInsideBase(resolvedBase, resolvedTarget)) {
    throw new LegacyWatchMigrationError("path_escape", safeErrorMessage("path_escape"));
  }

  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel) return;

  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = baseReal;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let stat;
    try {
      stat = await fs.lstat(cursor);
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new LegacyWatchMigrationError("symlink_blocked", safeErrorMessage("symlink_blocked"));
    }
    const segReal = await fs.realpath(cursor);
    if (!isInsideBase(baseReal, segReal)) {
      throw new LegacyWatchMigrationError("path_escape", safeErrorMessage("path_escape"));
    }
  }
}

export async function atomicWriteProtectedJson(baseDir, targetPath, payload) {
  const parentDir = path.dirname(targetPath);
  await assertNoSymlinkPath(baseDir, parentDir, true);
  await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await fs.chmod(parentDir, 0o700).catch(() => undefined);
  }
  await assertNoSymlinkPath(baseDir, targetPath, false);

  const content = `${JSON.stringify(payload, null, 2)}\n`;
  const tempPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  let handle = null;
  try {
    handle = await fs.open(tempPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tempPath, targetPath);
    if (process.platform !== "win32") {
      await fs.chmod(targetPath, 0o600).catch(() => undefined);
    }
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function isLocalPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

async function createAtomicLockFile(dataDir, targetLockPath, payload) {
  await assertNoSymlinkPath(dataDir, targetLockPath, false);
  const tmpPath = `${targetLockPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  let handle = null;
  try {
    handle = await fs.open(tmpPath, "wx", 0o600);
    await handle.writeFile(payload, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    try {
      await fs.link(tmpPath, targetLockPath);
      return;
    } catch (linkError) {
      if (linkError?.code === "EEXIST") throw linkError;
      if (
        linkError?.code !== "EPERM" &&
        linkError?.code !== "EXDEV" &&
        linkError?.code !== "ENOSYS"
      ) {
        throw linkError;
      }
      // Fallback for filesystems without hardlink support: create via `wx` and unlink on write error.
      let created = false;
      let directHandle = null;
      try {
        directHandle = await fs.open(targetLockPath, "wx", 0o600);
        created = true;
        await directHandle.writeFile(payload, "utf8");
        await directHandle.sync();
        await directHandle.close();
        directHandle = null;
      } catch (wxError) {
        if (directHandle) await directHandle.close().catch(() => undefined);
        if (created) await fs.unlink(targetLockPath).catch(() => undefined);
        throw wxError;
      }
    }
  } finally {
    if (handle) await handle.close().catch(() => undefined);
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

async function readLockMetadata(dataDir, lockPath) {
  try {
    await assertNoSymlinkPath(dataDir, lockPath, false);
    const raw = await fs.readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.version !== 1) return null;
    if (typeof parsed.ownerToken !== "string" || parsed.ownerToken.length < 16) return null;
    if (typeof parsed.hostname !== "string" || !parsed.hostname) return null;
    if (!Number.isInteger(parsed.pid) || parsed.pid <= 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isProvablyDeadLocalLock(meta) {
  if (!meta) return false;
  if (meta.hostname !== os.hostname()) return false;
  // Never steal a lock owned by our own live PID (same-process concurrency).
  if (meta.pid === process.pid) return false;
  return !isLocalPidAlive(meta.pid);
}

async function tryReclaimDeadLock(dataDir, lockPath, observedMeta) {
  if (!isProvablyDeadLocalLock(observedMeta)) return false;
  const reclaimPath = `${lockPath}.reclaim`;
  const reclaimOwner = crypto.randomBytes(12).toString("hex");
  const reclaimPayload = JSON.stringify({
    version: 1,
    ownerToken: reclaimOwner,
    pid: process.pid,
    hostname: os.hostname(),
    acquiredAt: new Date().toISOString(),
  });
  try {
    await createAtomicLockFile(dataDir, reclaimPath, reclaimPayload);
  } catch (error) {
    if (error?.code === "EEXIST") {
      // Clean up a crashed reclaim guard only if its local PID is also provably dead.
      const guardMeta = await readLockMetadata(dataDir, reclaimPath);
      if (isProvablyDeadLocalLock(guardMeta)) {
        await fs.unlink(reclaimPath).catch(() => undefined);
      }
    }
    return false;
  }
  try {
    const current = await readLockMetadata(dataDir, lockPath);
    if (
      current &&
      current.ownerToken === observedMeta.ownerToken &&
      isProvablyDeadLocalLock(current)
    ) {
      await fs.unlink(lockPath).catch(() => undefined);
      return true;
    }
    return false;
  } finally {
    const guardCurrent = await readLockMetadata(dataDir, reclaimPath);
    if (guardCurrent?.ownerToken === reclaimOwner) {
      await fs.unlink(reclaimPath).catch(() => undefined);
    }
  }
}

/**
 * Cross-process exclusive lock on the host's `folio-data` directory using atomic temp-write +
 * hardlink (`fs.link`) creation with complete owner metadata (`ownerToken`, `pid`, `hostname`).
 * Never steals a live lock (including same-PID concurrency or foreign hosts). Safely reclaims
 * an abandoned lockfile ONLY when the lock metadata belongs to this exact hostname and the
 * recorded PID is provably dead (`ESRCH`), serialized behind a `.reclaim` guard.
 */
async function acquireDataDirLock(dataDir, lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS) {
  const lockPath = path.join(dataDir, MIGRATION_LOCK_FILENAME);
  await assertNoSymlinkPath(dataDir, lockPath, true);
  const ownerToken = crypto.randomBytes(16).toString("hex");
  const payload = JSON.stringify({
    version: 1,
    ownerToken,
    pid: process.pid,
    hostname: os.hostname(),
    acquiredAt: new Date().toISOString(),
  });
  const deadline = Date.now() + Math.max(0, lockTimeoutMs);

  while (true) {
    try {
      await createAtomicLockFile(dataDir, lockPath, payload);
      return async () => {
        try {
          const current = await readLockMetadata(dataDir, lockPath);
          if (current?.ownerToken === ownerToken) {
            await fs.unlink(lockPath);
          }
        } catch {
          // Best-effort release; never delete a lock owned by another process.
        }
      };
    } catch (error) {
      if (error?.code === "EEXIST") {
        const existing = await readLockMetadata(dataDir, lockPath);
        if (existing && isProvablyDeadLocalLock(existing)) {
          const reclaimed = await tryReclaimDeadLock(dataDir, lockPath, existing);
          if (reclaimed) continue;
        }
        if (Date.now() >= deadline) {
          throw new LegacyWatchMigrationError("migration_locked", safeErrorMessage("migration_locked"));
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
        continue;
      }
      const code = classifySafeErrorCode(error);
      throw new LegacyWatchMigrationError(code, safeErrorMessage(code));
    }
  }
}

async function readProtectedFile(baseDir, filePath) {
  try {
    await fs.lstat(baseDir);
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "missing" };
    throw error;
  }
  await assertNoSymlinkPath(baseDir, filePath, false);
  let stat;
  try {
    stat = await fs.lstat(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "missing" };
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new LegacyWatchMigrationError("symlink_blocked", safeErrorMessage("symlink_blocked"));
  }
  if (stat.isDirectory()) {
    throw new LegacyWatchMigrationError("is_a_directory", safeErrorMessage("is_a_directory"));
  }
  if (!stat.isFile()) {
    throw new LegacyWatchMigrationError("not_regular_file", safeErrorMessage("not_regular_file"));
  }
  if (stat.size > MAX_LEGACY_FILE_BYTES) {
    throw new LegacyWatchMigrationError("file_too_large", safeErrorMessage("file_too_large"));
  }
  const text = await fs.readFile(filePath, "utf8");
  return { status: "ok", text };
}

/**
 * Reads and strictly validates `wake-watches.json` v1 without ever modifying it.
 */
export async function readLegacyWatchesFile(dataDir) {
  const filePath = path.join(dataDir, WAKE_WATCHES_FILENAME);
  const read = await readProtectedFile(dataDir, filePath);
  if (read.status === "missing") {
    return { status: "missing", watches: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    throw new LegacyWatchMigrationError("corrupt_json", safeErrorMessage("corrupt_json"));
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    (parsed.version !== undefined && parsed.version !== 1) ||
    !parsed.watches ||
    typeof parsed.watches !== "object" ||
    Array.isArray(parsed.watches)
  ) {
    throw new LegacyWatchMigrationError("invalid_schema", safeErrorMessage("invalid_schema"));
  }
  return { status: "ok", rawEnvelope: parsed, watches: parsed.watches };
}

function classifyLegacyRecords(watches, options) {
  const nowMs = (options.now ?? (() => new Date()))().getTime();
  const eligible = [];
  const skipped = [];

  for (const [watchKey, raw] of Object.entries(watches)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      skipped.push({ watchKey, taskId: "", status: "invalid", category: "invalid", reason: "invalid_record" });
      continue;
    }
    const safeTaskId = sanitizeReportTaskId(raw.taskId);
    const rawStatus = typeof raw.status === "string" ? raw.status.trim() : "";
    const safeStatus = sanitizeReportStatus(rawStatus);
    if (!VALID_MIGRATION_STATUSES.has(rawStatus)) {
      skipped.push({ watchKey, taskId: safeTaskId, status: "invalid", category: "invalid", reason: "invalid_status" });
      continue;
    }
    if (rawStatus === "expired") {
      skipped.push({ watchKey, taskId: safeTaskId, status: safeStatus, category: "expired", reason: "expired" });
      continue;
    }
    if (!ACTIVE_WATCH_STATUSES.has(rawStatus)) {
      skipped.push({ watchKey, taskId: safeTaskId, status: safeStatus, category: "ended", reason: "ended" });
      continue;
    }
    const expiresIso = normalizeIsoUtc(raw.expiresAt);
    if (!expiresIso) {
      skipped.push({ watchKey, taskId: safeTaskId, status: safeStatus, category: "invalid", reason: "invalid_timestamp" });
      continue;
    }
    if (Date.parse(expiresIso) <= nowMs) {
      skipped.push({ watchKey, taskId: safeTaskId, status: safeStatus, category: "expired", reason: "expired" });
      continue;
    }

    const ownership = verifyLegacyOwnership(raw, {
      canonicalBusinessBaseUrl: options.canonicalBusinessBaseUrl,
      serverId: options.serverId,
    });
    if (!ownership.ok) {
      skipped.push({
        watchKey,
        taskId: safeTaskId,
        status: safeStatus,
        category: ownership.category,
        reason: ownership.reason,
      });
      continue;
    }

    if (options.siteId && options.serverId && options.canonicalBusinessBaseUrl) {
      const projected = projectLegacyRecord(raw, {
        siteId: options.siteId,
        serverId: options.serverId,
        connectionId: options.connectionId,
        canonicalBusinessBaseUrl: options.canonicalBusinessBaseUrl,
      });
      if (!projected.ok) {
        skipped.push({
          watchKey,
          taskId: safeTaskId,
          status: safeStatus,
          category: "invalid",
          reason: projected.reason,
        });
        continue;
      }
      eligible.push({
        watchKey,
        taskId: projected.normalized.taskId,
        paseoAgentId: projected.normalized.paseoAgentId,
        legacyCreatedAt: projected.normalized.legacyCreatedAt,
        expiresAt: projected.normalized.expiresAt,
        legacyStatus: projected.normalized.status,
        recordKey: projected.recordKey,
        coreDigest: projected.coreDigest,
        projection: projected.record,
      });
    } else {
      const created = normalizeIsoUtc(raw.createdAt);
      const validTaskId = cleanSafeTaskId(raw.taskId);
      const agentId = cleanSafeEntityId(raw.sourceAgentId, 200);
      const activeKey = cleanOptionalKey(raw.activeAttentionKey);
      const lastNotifiedKey = cleanOptionalKey(raw.lastNotifiedAttentionKey);
      const pendingKeyValid =
        raw.pendingAttention === undefined ||
        raw.pendingAttention === null ||
        (typeof raw.pendingAttention === "object" &&
          !Array.isArray(raw.pendingAttention) &&
          Boolean(cleanOptionalKey(raw.pendingAttention.key)));
      if (
        !validTaskId ||
        !agentId ||
        !created ||
        activeKey === undefined ||
        lastNotifiedKey === undefined ||
        !pendingKeyValid
      ) {
        skipped.push({ watchKey, taskId: safeTaskId, status: safeStatus, category: "invalid", reason: "invalid_identity" });
        continue;
      }
      eligible.push({
        watchKey,
        taskId: validTaskId,
        paseoAgentId: agentId,
        legacyCreatedAt: created,
        expiresAt: expiresIso,
        legacyStatus: rawStatus,
        recordKey: null,
        coreDigest: null,
        projection: null,
      });
    }
  }

  eligible.sort((a, b) => {
    const c1 = a.legacyCreatedAt.localeCompare(b.legacyCreatedAt);
    if (c1 !== 0) return c1;
    const c2 = a.taskId.localeCompare(b.taskId);
    if (c2 !== 0) return c2;
    return (a.recordKey ?? a.watchKey).localeCompare(b.recordKey ?? b.watchKey);
  });

  const batches = [];
  for (let i = 0; i < eligible.length; i += MAX_CUTOVER_BATCH_SIZE) {
    batches.push(eligible.slice(i, i + MAX_CUTOVER_BATCH_SIZE));
  }

  const skippedCounts = {
    ended: skipped.filter((s) => s.category === "ended").length,
    expired: skipped.filter((s) => s.category === "expired").length,
    otherSite: skipped.filter((s) => s.category === "other_site").length,
    otherHost: skipped.filter((s) => s.category === "other_host").length,
    invalid: skipped.filter((s) => s.category === "invalid").length,
  };

  return { eligible, batches, skipped, skippedCounts };
}

function boundedFetchSignal(timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(100, timeoutMs));
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => clearTimeout(timer),
  };
}

async function fetchJsonStrict({ fetchImpl, url, method, token, body, timeoutMs }) {
  const timing = boundedFetchSignal(timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const headers = { accept: "application/json" };
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "manual",
        credentials: "omit",
        signal: timing.signal,
      });
    } catch {
      return timing.timedOut() ? { kind: "timeout" } : { kind: "network" };
    }
    if (
      response.type === "opaqueredirect" ||
      response.status === 0 ||
      (response.status >= 300 && response.status < 400)
    ) {
      return { kind: "redirect" };
    }
    let parsed;
    try {
      parsed = await response.json();
    } catch {
      return { kind: "bad_json", status: response.status };
    }
    return { kind: "json", status: response.status, body: parsed };
  } finally {
    timing.cleanup();
  }
}

/**
 * Unauthenticated `/health` probe ALWAYS runs first and verifies `expectedSiteId`
 * (when provided) BEFORE any bearer token is sent to `/api/agent/v1/token`.
 */
async function probeSiteAndToken({ apiUrl, token, expectedSiteId, fetchImpl, timeoutMs, now }) {
  const health = await fetchJsonStrict({
    fetchImpl,
    url: `${apiUrl}/health`,
    method: "GET",
    timeoutMs,
  });
  if (health.kind === "redirect") {
    throw new LegacyWatchMigrationError("redirect_blocked", safeErrorMessage("redirect_blocked"));
  }
  if (health.kind === "timeout") {
    throw new LegacyWatchMigrationError("timeout", safeErrorMessage("timeout"));
  }
  if (health.kind !== "json" || health.status !== 200 || !health.body || health.body.ok !== true) {
    throw new LegacyWatchMigrationError("network_error", safeErrorMessage("network_error"));
  }
  const siteId = typeof health.body.siteId === "string" ? health.body.siteId.trim() : "";
  const cap = health.body.capabilities?.sessionWatchHandoff;
  if (!siteId || typeof cap !== "number" || cap < 1) {
    throw new LegacyWatchMigrationError("site_incompatible", safeErrorMessage("site_incompatible"));
  }
  // Check siteId match BEFORE sending any Authorization header!
  if (expectedSiteId && siteId !== expectedSiteId) {
    throw new LegacyWatchMigrationError("site_mismatch", safeErrorMessage("site_mismatch"));
  }

  const tok = await fetchJsonStrict({
    fetchImpl,
    url: `${apiUrl}/api/agent/v1/token`,
    method: "GET",
    token,
    timeoutMs,
  });
  if (tok.kind === "redirect") {
    throw new LegacyWatchMigrationError("redirect_blocked", safeErrorMessage("redirect_blocked"));
  }
  if (tok.kind === "timeout") {
    throw new LegacyWatchMigrationError("timeout", safeErrorMessage("timeout"));
  }
  if (tok.kind !== "json" || tok.status !== 200 || !tok.body || typeof tok.body !== "object") {
    throw new LegacyWatchMigrationError("token_invalid", safeErrorMessage("token_invalid"));
  }
  const tokenId = typeof tok.body.id === "string" ? tok.body.id.trim() : "";
  const perms = Array.isArray(tok.body.permissions) ? tok.body.permissions : [];
  const nowMs = (now ?? (() => new Date()))().getTime();
  const expired =
    typeof tok.body.expiresAt === "string" &&
    tok.body.expiresAt.trim() &&
    Date.parse(tok.body.expiresAt) <= nowMs;
  if (tok.body.kind !== "client" || !tokenId || expired || !perms.includes("session_watches:write")) {
    throw new LegacyWatchMigrationError("token_invalid", safeErrorMessage("token_invalid"));
  }

  return { siteId, tokenId };
}

function parseMigrationReceipt(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const handoffId = typeof raw.handoffId === "string" ? raw.handoffId.trim() : "";
  const result = raw.result;
  const recordKey = typeof raw.recordKey === "string" ? raw.recordKey.trim() : "";
  const taskId = typeof raw.taskId === "string" ? raw.taskId.trim() : "";
  if (
    !handoffId ||
    !recordKey ||
    !taskId ||
    (result !== "accepted" && result !== "ignored" && result !== "pending")
  ) {
    return null;
  }
  const reason = sanitizeReceiptReason(raw.reason);
  return { handoffId, result, reason, recordKey, taskId };
}

function retiredStatusForReceipt(receiptResult, receiptReason) {
  if (receiptResult === "ignored" && receiptReason === "expired") return "expired";
  if (receiptResult === "ignored" && receiptReason === "ended") return "skipped_deleted";
  return "woken";
}

function selectBatch(batches, batchNumber) {
  const idx = (batchNumber ?? 1) - 1;
  if (!Number.isInteger(idx) || idx < 0) {
    throw new LegacyWatchMigrationError("invalid_batch", "批次编号必须是正整数。");
  }
  if (batches.length === 0) return [];
  if (idx >= batches.length) {
    throw new LegacyWatchMigrationError("invalid_batch", `批次编号超出范围（共 ${batches.length} 批）。`);
  }
  return batches[idx];
}

/** Read-only local inspection of legacy v1 `wake-watches.json`. Never writes to disk. */
export async function inspectLegacyWatches(options) {
  const dataDir = resolveFolioDataDir(options);
  const canonicalBusinessBaseUrl = options.siteUrl
    ? normalizeBusinessBaseUrl(options.siteUrl)
    : null;
  if (options.siteUrl && !canonicalBusinessBaseUrl) {
    throw new LegacyWatchMigrationError("invalid_site_url", "站点地址格式无效。");
  }
  const read = await readLegacyWatchesFile(dataDir);
  if (read.status === "missing") {
    return {
      ok: true,
      fileStatus: "missing",
      totalRecords: 0,
      eligibleCount: 0,
      batchCount: 0,
      maxBatchSize: MAX_CUTOVER_BATCH_SIZE,
      skippedCounts: { ended: 0, expired: 0, otherSite: 0, otherHost: 0, invalid: 0 },
      skipped: [],
      batches: [],
    };
  }
  const classified = classifyLegacyRecords(read.watches, {
    siteId: options.siteId,
    serverId: options.serverId,
    connectionId: options.connectionId,
    canonicalBusinessBaseUrl,
    now: options.now,
  });
  return {
    ok: true,
    fileStatus: "present",
    totalRecords: Object.keys(read.watches).length,
    eligibleCount: classified.eligible.length,
    batchCount: classified.batches.length,
    maxBatchSize: MAX_CUTOVER_BATCH_SIZE,
    skippedCounts: classified.skippedCounts,
    skipped: classified.skipped.map((s) => ({
      taskId: s.taskId,
      status: s.status,
      category: s.category,
      reason: s.reason,
    })),
    batches: classified.batches.map((items, index) => ({
      batch: index + 1,
      count: items.length,
      items: items.map((item) => ({
        taskId: item.taskId,
        paseoAgentId: item.paseoAgentId,
        legacyCreatedAt: item.legacyCreatedAt,
        expiresAt: item.expiresAt,
        legacyStatus: item.legacyStatus,
        ...(item.recordKey ? { recordKey: item.recordKey } : {}),
        ...(item.coreDigest ? { coreDigest: item.coreDigest } : {}),
      })),
    })),
  };
}

/**
 * Preflight against Folio (`mode: "preflight"`). Zero writes to `wake-watches.json`.
 * Produces the complete `cutoverRequest` manifest (with mandatory `connectionId`) for the
 * human operator to review and submit via Folio's human cutover endpoint.
 */
export async function preflightLegacyWatches(options) {
  const dataDir = resolveFolioDataDir(options);
  const canonicalBusinessBaseUrl = normalizeBusinessBaseUrl(options.siteUrl);
  const apiUrl = normalizeBusinessBaseUrl(options.apiUrl || options.siteUrl);
  if (!canonicalBusinessBaseUrl || !apiUrl) {
    throw new LegacyWatchMigrationError("invalid_site_url", "站点或 API 地址格式无效。");
  }
  const serverId = cleanExactId(options.serverId, 200);
  if (!serverId) {
    throw new LegacyWatchMigrationError("invalid_server_id", "必须提供有效的宿主 serverId。");
  }
  const connectionId = cleanExactId(options.connectionId, 120);
  if (!connectionId) {
    throw new LegacyWatchMigrationError("invalid_connection_id", safeErrorMessage("invalid_connection_id"));
  }
  const token = typeof options.token === "string" ? options.token.trim() : "";
  if (!token) {
    throw new LegacyWatchMigrationError("token_missing", safeErrorMessage("token_missing"));
  }
  const rawExpectedSiteId = options.expectedSiteId ?? options.siteId;
  let expectedSiteId;
  if (rawExpectedSiteId !== undefined && rawExpectedSiteId !== null && String(rawExpectedSiteId).trim() !== "") {
    expectedSiteId = cleanSafeEntityId(String(rawExpectedSiteId).trim(), 120);
    if (!expectedSiteId) {
      throw new LegacyWatchMigrationError("site_mismatch", safeErrorMessage("site_mismatch"));
    }
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const { siteId, tokenId } = await probeSiteAndToken({
    apiUrl,
    token,
    expectedSiteId,
    fetchImpl,
    timeoutMs: options.timeoutMs,
    now: options.now,
  });

  const read = await readLegacyWatchesFile(dataDir);
  if (read.status === "missing") {
    return {
      ok: true,
      siteId,
      tokenId,
      connectionId,
      businessBaseUrl: canonicalBusinessBaseUrl,
      batch: options.batch ?? 1,
      totalBatches: 0,
      eligibleCount: 0,
      skippedCounts: { ended: 0, expired: 0, otherSite: 0, otherHost: 0, invalid: 0 },
      skipped: [],
      preflightResults: [],
      cutoverRequest: null,
    };
  }

  const classified = classifyLegacyRecords(read.watches, {
    siteId,
    serverId,
    connectionId,
    canonicalBusinessBaseUrl,
    now: options.now,
  });
  const selected = selectBatch(classified.batches, options.batch ?? 1);
  const preflightResults = [];
  const cutoverItems = [];

  for (const item of selected) {
    // Include connectionId in the deterministic preflight handoffId because Folio hashes connectionId into requestDigest.
    const handoffId = `pref_${sha256Hex(`${item.recordKey}:${item.coreDigest}:${connectionId}`).slice(0, 24)}`;
    const res = await fetchJsonStrict({
      fetchImpl,
      url: `${apiUrl}/api/agent/v1/session-watch-handoff/migrations`,
      method: "POST",
      token,
      body: {
        handoffId,
        mode: "preflight",
        record: item.projection,
      },
      timeoutMs: options.timeoutMs,
    });
    if (res.kind !== "json") {
      const code =
        res.kind === "timeout"
          ? "timeout"
          : res.kind === "redirect"
            ? "redirect_blocked"
            : "network_error";
      preflightResults.push({
        taskId: item.taskId,
        recordKey: item.recordKey,
        coreDigest: item.coreDigest,
        status: "error",
        reason: code,
      });
      continue;
    }
    if (res.status !== 200 && res.status !== 201) {
      preflightResults.push({
        taskId: item.taskId,
        recordKey: item.recordKey,
        coreDigest: item.coreDigest,
        status: "rejected",
        reason: safeHttpErrorCode(res.body, res.status),
      });
      continue;
    }
    const receipt = parseMigrationReceipt(res.body);
    if (!receipt || receipt.handoffId !== handoffId || receipt.recordKey !== item.recordKey || receipt.taskId !== item.taskId) {
      preflightResults.push({
        taskId: item.taskId,
        recordKey: item.recordKey,
        coreDigest: item.coreDigest,
        status: "error",
        reason: "invalid_receipt",
      });
      continue;
    }
    preflightResults.push({
      taskId: item.taskId,
      recordKey: item.recordKey,
      coreDigest: item.coreDigest,
      status: receipt.result,
      reason: receipt.reason,
    });
    if (receipt.result === "pending") {
      cutoverItems.push({
        taskId: item.taskId,
        paseoAgentId: item.paseoAgentId,
        legacyCreatedAt: item.legacyCreatedAt,
        expiresAt: item.expiresAt,
        legacyStatus: item.legacyStatus,
        recordKey: item.recordKey,
        coreDigest: item.coreDigest,
      });
    }
  }

  return {
    ok: true,
    siteId,
    tokenId,
    connectionId,
    businessBaseUrl: canonicalBusinessBaseUrl,
    batch: options.batch ?? 1,
    totalBatches: classified.batches.length,
    eligibleCount: selected.length,
    skippedCounts: classified.skippedCounts,
    skipped: classified.skipped.map((s) => ({
      taskId: s.taskId,
      status: s.status,
      category: s.category,
      reason: s.reason,
    })),
    preflightResults,
    cutoverRequest:
      cutoverItems.length > 0
        ? {
            tokenId,
            connectionId,
            businessBaseUrl: canonicalBusinessBaseUrl,
            items: cutoverItems,
          }
        : null,
  };
}

function frozenStatePath(dataDir, cutoverId) {
  return path.join(dataDir, MIGRATION_STATE_DIRNAME, `${cutoverId}.json`);
}

function validateFrozenProjection(projection, entry, top) {
  if (!projection || typeof projection !== "object" || Array.isArray(projection)) return false;
  if (
    projection.version !== 1 ||
    projection.siteId !== top.siteId ||
    projection.serverId !== top.serverId ||
    projection.paseoAgentId !== entry.paseoAgentId ||
    projection.taskId !== entry.taskId ||
    projection.legacyCreatedAt !== entry.legacyCreatedAt ||
    projection.expiresAt !== entry.expiresAt ||
    projection.status !== entry.legacyStatus
  ) {
    return false;
  }
  if ((projection.connectionId ?? "") !== top.connectionId) return false;
  const { connectionId: _ignored, ...withoutConn } = projection;
  void _ignored;
  let recomputedKey;
  try {
    recomputedKey = computeRecordKey({
      siteId: top.siteId,
      serverId: top.serverId,
      paseoAgentId: entry.paseoAgentId,
      taskId: entry.taskId,
      canonicalBusinessBaseUrl: top.canonicalBusinessBaseUrl,
      legacyCreatedAt: entry.legacyCreatedAt,
    });
  } catch {
    return false;
  }
  if (recomputedKey !== entry.recordKey) return false;
  if (computeCoreDigest(withoutConn) !== entry.coreDigest) return false;
  return true;
}

/**
 * Strictly validates a persisted frozen cutover state document, including every entry's
 * projection digest and state/receipt invariants so a damaged state file can NEVER skip
 * confirmation and retire a local record.
 */
function validateFrozenCutoverState(parsed, expectedCutoverId) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  if (parsed.version !== 1 || parsed.cutoverId !== expectedCutoverId) return false;
  const siteId = cleanExactId(parsed.siteId, 120);
  const tokenId = cleanExactId(parsed.tokenId, 120);
  const serverId = cleanExactId(parsed.serverId, 200);
  const connectionId = cleanExactId(parsed.connectionId, 120);
  const canonicalBusinessBaseUrl = normalizeBusinessBaseUrl(parsed.canonicalBusinessBaseUrl);
  const apiUrl = normalizeBusinessBaseUrl(parsed.apiUrl);
  if (!siteId || !tokenId || !serverId || !connectionId || !canonicalBusinessBaseUrl || !apiUrl) {
    return false;
  }
  if (canonicalBusinessBaseUrl !== parsed.canonicalBusinessBaseUrl || apiUrl !== parsed.apiUrl) {
    return false;
  }
  if (!Array.isArray(parsed.entries) || parsed.entries.length > MAX_CUTOVER_BATCH_SIZE) {
    return false;
  }
  const top = { siteId, tokenId, serverId, connectionId, canonicalBusinessBaseUrl, apiUrl };
  const seenKeys = new Set();

  for (const entry of parsed.entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    if (typeof entry.watchKey !== "string" || !entry.watchKey.trim()) return false;
    if (!cleanExactId(entry.handoffId, 160)) return false;
    if (typeof entry.recordKey !== "string" || !HEX_64_RE.test(entry.recordKey)) return false;
    if (seenKeys.has(entry.recordKey)) return false;
    seenKeys.add(entry.recordKey);
    if (typeof entry.coreDigest !== "string" || !HEX_64_RE.test(entry.coreDigest)) return false;
    if (!cleanSafeTaskId(entry.taskId) || !cleanSafeEntityId(entry.paseoAgentId, 200)) return false;
    if (!normalizeIsoUtc(entry.legacyCreatedAt) || !normalizeIsoUtc(entry.expiresAt)) return false;
    if (typeof entry.legacyStatus !== "string" || !ACTIVE_WATCH_STATUSES.has(entry.legacyStatus)) return false;
    if (typeof entry.localState !== "string" || !FROZEN_LOCAL_STATES.has(entry.localState)) return false;

    if (!validateFrozenProjection(entry.projection, entry, top)) return false;

    const rr = entry.receiptResult;
    const reason = typeof entry.receiptReason === "string" ? entry.receiptReason.trim() : "";
    if (entry.localState === "confirmed_awaiting_retire" || entry.localState === "retired") {
      if ((rr !== "accepted" && rr !== "ignored") || !reason) return false;
    } else if (entry.localState === "pending_unverified") {
      if (rr !== "pending") return false;
    } else if (entry.localState === "frozen" || entry.localState === "submitted_unknown") {
      if (rr !== null && rr !== undefined) return false;
    }
  }
  return true;
}

async function readFrozenCutoverState(dataDir, cutoverId) {
  const filePath = frozenStatePath(dataDir, cutoverId);
  const read = await readProtectedFile(dataDir, filePath);
  if (read.status === "missing") return null;
  let parsed;
  try {
    parsed = JSON.parse(read.text);
  } catch {
    throw new LegacyWatchMigrationError("corrupt_json", "冻结切点状态文件损坏，已停止处理。");
  }
  if (!validateFrozenCutoverState(parsed, cutoverId)) {
    throw new LegacyWatchMigrationError("invalid_schema", "冻结切点状态文件结构或确认回执不一致，已保留原件并停止处理。");
  }
  return parsed;
}

function normalizeManifestInput(rawManifest, expected) {
  const source =
    rawManifest && typeof rawManifest === "object" && rawManifest.cutoverRequest
      ? rawManifest.cutoverRequest
      : rawManifest;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    throw new LegacyWatchMigrationError("invalid_manifest", safeErrorMessage("invalid_manifest"));
  }
  const mTokenId = cleanExactId(source.tokenId, 120);
  const mConnId = cleanExactId(source.connectionId, 120);
  const mBaseUrl = normalizeBusinessBaseUrl(source.businessBaseUrl);
  if (
    !mTokenId ||
    !mConnId ||
    !mBaseUrl ||
    mTokenId !== expected.tokenId ||
    mConnId !== expected.connectionId ||
    mBaseUrl !== expected.canonicalBusinessBaseUrl
  ) {
    throw new LegacyWatchMigrationError("invalid_manifest", safeErrorMessage("invalid_manifest"));
  }
  if (!Array.isArray(source.items) || source.items.length < 1 || source.items.length > MAX_CUTOVER_BATCH_SIZE) {
    throw new LegacyWatchMigrationError("invalid_manifest", safeErrorMessage("invalid_manifest"));
  }
  const seen = new Set();
  const items = [];
  for (const item of source.items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new LegacyWatchMigrationError("invalid_manifest", safeErrorMessage("invalid_manifest"));
    }
    const taskId = cleanSafeTaskId(item.taskId);
    const paseoAgentId = cleanSafeEntityId(item.paseoAgentId, 200);
    const legacyCreatedAt = normalizeIsoUtc(item.legacyCreatedAt);
    const expiresAt = normalizeIsoUtc(item.expiresAt);
    const legacyStatus = typeof item.legacyStatus === "string" ? item.legacyStatus.trim() : "";
    const recordKey = typeof item.recordKey === "string" ? item.recordKey.trim() : "";
    const coreDigest = typeof item.coreDigest === "string" ? item.coreDigest.trim() : "";
    if (
      !taskId ||
      !paseoAgentId ||
      !legacyCreatedAt ||
      !expiresAt ||
      !ACTIVE_WATCH_STATUSES.has(legacyStatus) ||
      !HEX_64_RE.test(recordKey) ||
      !HEX_64_RE.test(coreDigest) ||
      seen.has(recordKey)
    ) {
      throw new LegacyWatchMigrationError("invalid_manifest", safeErrorMessage("invalid_manifest"));
    }
    seen.add(recordKey);
    items.push({ taskId, paseoAgentId, legacyCreatedAt, expiresAt, legacyStatus, recordKey, coreDigest });
  }
  return items;
}

function findMatchingLiveRecord(watches, entry) {
  if (entry.watchKey && Object.hasOwn(watches, entry.watchKey)) {
    const candidate = watches[entry.watchKey];
    if (candidate && typeof candidate === "object" && candidate.taskId === entry.taskId) {
      return { watchKey: entry.watchKey, record: candidate };
    }
  }
  for (const [key, rec] of Object.entries(watches)) {
    if (!rec || typeof rec !== "object") continue;
    if (
      rec.taskId === entry.taskId &&
      rec.sourceAgentId === entry.paseoAgentId &&
      normalizeIsoUtc(rec.createdAt) === entry.legacyCreatedAt
    ) {
      return { watchKey: key, record: rec };
    }
  }
  return null;
}

function verifyLiveMatchesFrozen(liveRecord, entry, frozenMeta) {
  const projected = projectLegacyRecord(liveRecord, {
    siteId: frozenMeta.siteId,
    serverId: frozenMeta.serverId,
    connectionId: frozenMeta.connectionId,
    canonicalBusinessBaseUrl: frozenMeta.canonicalBusinessBaseUrl,
  });
  if (!projected.ok) return false;
  return projected.recordKey === entry.recordKey && projected.coreDigest === entry.coreDigest;
}

/**
 * Executes final cutover handoff (`mode: "final"`) with cross-process locking per `dataDir`,
 * strict site/API/token binding, frozen manifest digests, idempotent replay on lost confirmations,
 * B5 same-key new-round protection, and atomic local retirement that never overwrites corrupt files,
 * swallows write errors, or leaks secrets/paths.
 */
export async function runLegacyWatchesFinal(options) {
  if (options.confirmOldSenderStopped !== true) {
    throw new LegacyWatchMigrationError(
      "old_sender_not_stopped",
      safeErrorMessage("old_sender_not_stopped"),
    );
  }
  const cutoverId = typeof options.cutoverId === "string" ? options.cutoverId.trim() : "";
  if (!CUTOVER_ID_RE.test(cutoverId)) {
    throw new LegacyWatchMigrationError("invalid_cutover_id", safeErrorMessage("invalid_cutover_id"));
  }

  const dataDir = resolveFolioDataDir(options);
  const canonicalBusinessBaseUrl = normalizeBusinessBaseUrl(options.siteUrl);
  const apiUrl = normalizeBusinessBaseUrl(options.apiUrl || options.siteUrl);
  if (!canonicalBusinessBaseUrl || !apiUrl) {
    throw new LegacyWatchMigrationError("invalid_site_url", "站点或 API 地址格式无效。");
  }
  const serverId = cleanExactId(options.serverId, 200);
  if (!serverId) {
    throw new LegacyWatchMigrationError("invalid_server_id", "必须提供有效的宿主 serverId。");
  }
  const connectionId = cleanExactId(options.connectionId, 120);
  if (!connectionId) {
    throw new LegacyWatchMigrationError("invalid_connection_id", safeErrorMessage("invalid_connection_id"));
  }

  const releaseLock = await acquireDataDirLock(
    dataDir,
    options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
  );
  try {
    return await runLegacyWatchesFinalLocked({
      ...options,
      dataDir,
      cutoverId,
      canonicalBusinessBaseUrl,
      apiUrl,
      serverId,
      connectionId,
    });
  } finally {
    await releaseLock();
  }
}

async function runLegacyWatchesFinalLocked(options) {
  const {
    dataDir,
    cutoverId,
    canonicalBusinessBaseUrl,
    apiUrl,
    serverId,
    connectionId,
  } = options;
  const token = typeof options.token === "string" ? options.token.trim() : "";
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => new Date());
  const writeJson = options.atomicWriteImpl ?? atomicWriteProtectedJson;
  const statePath = frozenStatePath(dataDir, cutoverId);
  const watchesPath = path.join(dataDir, WAKE_WATCHES_FILENAME);

  const persistFrozenState = async (state) => {
    try {
      await writeJson(dataDir, statePath, state);
      return { ok: true };
    } catch (error) {
      return { ok: false, code: classifySafeErrorCode(error) };
    }
  };

  const rawExpectedSiteId = options.expectedSiteId ?? options.siteId;
  let explicitExpectedSiteId;
  if (rawExpectedSiteId !== undefined && rawExpectedSiteId !== null && String(rawExpectedSiteId).trim() !== "") {
    explicitExpectedSiteId = cleanSafeEntityId(String(rawExpectedSiteId).trim(), 120);
    if (!explicitExpectedSiteId) {
      throw new LegacyWatchMigrationError("site_mismatch", safeErrorMessage("site_mismatch"));
    }
  }

  let frozen = await readFrozenCutoverState(dataDir, cutoverId);
  let skippedSummary = { ended: 0, expired: 0, otherSite: 0, otherHost: 0, invalid: 0 };
  let skippedItems = [];
  let preVerifiedNetwork = false;

  if (!frozen) {
    if (!token) {
      throw new LegacyWatchMigrationError("token_missing", safeErrorMessage("token_missing"));
    }
    const manifestSiteId =
      typeof options.manifest?.siteId === "string" && options.manifest.siteId.trim()
        ? cleanSafeEntityId(options.manifest.siteId.trim(), 120)
        : "";
    if (explicitExpectedSiteId && manifestSiteId && explicitExpectedSiteId !== manifestSiteId) {
      throw new LegacyWatchMigrationError("site_mismatch", safeErrorMessage("site_mismatch"));
    }
    const expectedFirstSiteId = explicitExpectedSiteId || manifestSiteId || undefined;
    const { siteId, tokenId } = await probeSiteAndToken({
      apiUrl,
      token,
      expectedSiteId: expectedFirstSiteId,
      fetchImpl,
      timeoutMs: options.timeoutMs,
      now,
    });
    preVerifiedNetwork = true;
    const read = await readLegacyWatchesFile(dataDir);
    if (read.status === "missing") {
      return {
        ok: true,
        cutoverId,
        reconciled: true,
        eligibleCount: 0,
        retiredCount: 0,
        pendingUnverifiedCount: 0,
        unknownCount: 0,
        conflictCount: 0,
        rejectedCount: 0,
        writeErrorCount: 0,
        skippedCounts: skippedSummary,
        skipped: [],
        results: [],
      };
    }
    const classified = classifyLegacyRecords(read.watches, {
      siteId,
      serverId,
      connectionId,
      canonicalBusinessBaseUrl,
      now,
    });
    skippedSummary = classified.skippedCounts;
    skippedItems = classified.skipped.map((s) => ({
      taskId: s.taskId,
      status: s.status,
      category: s.category,
      reason: s.reason,
    }));

    let selected;
    if (options.manifest !== undefined && options.manifest !== null) {
      const manifestItems = normalizeManifestInput(options.manifest, {
        tokenId,
        connectionId,
        canonicalBusinessBaseUrl,
      });
      const byRecordKey = new Map(classified.eligible.map((item) => [item.recordKey, item]));
      selected = [];
      for (const mItem of manifestItems) {
        const liveItem = byRecordKey.get(mItem.recordKey);
        if (!liveItem || liveItem.coreDigest !== mItem.coreDigest) {
          throw new LegacyWatchMigrationError(
            "local_record_changed_after_freeze",
            safeErrorMessage("local_record_changed_after_freeze"),
          );
        }
        selected.push(liveItem);
      }
    } else {
      selected = selectBatch(classified.batches, options.batch ?? 1);
    }

    frozen = {
      version: 1,
      cutoverId,
      siteId,
      tokenId,
      serverId,
      connectionId,
      canonicalBusinessBaseUrl,
      apiUrl,
      frozenAt: now().toISOString(),
      entries: selected.map((item) => ({
        watchKey: item.watchKey,
        handoffId: `mig_${cutoverId}_${item.recordKey.slice(0, 16)}`,
        recordKey: item.recordKey,
        coreDigest: item.coreDigest,
        taskId: item.taskId,
        paseoAgentId: item.paseoAgentId,
        legacyCreatedAt: item.legacyCreatedAt,
        expiresAt: item.expiresAt,
        legacyStatus: item.legacyStatus,
        projection: item.projection,
        localState: "frozen",
        receiptResult: null,
        receiptReason: null,
        lastReason: null,
        retiredAt: null,
      })),
    };
    const saved = await persistFrozenState(frozen);
    if (!saved.ok) {
      throw new LegacyWatchMigrationError(saved.code, safeErrorMessage(saved.code));
    }
  } else {
    // Existing frozen cutover: bind apiUrl, canonicalBusinessBaseUrl, serverId, connectionId, and explicit siteId BEFORE any HTTP request!
    if (
      frozen.serverId !== serverId ||
      frozen.connectionId !== connectionId ||
      frozen.canonicalBusinessBaseUrl !== canonicalBusinessBaseUrl ||
      frozen.apiUrl !== apiUrl ||
      (explicitExpectedSiteId && frozen.siteId !== explicitExpectedSiteId)
    ) {
      throw new LegacyWatchMigrationError("site_mismatch", safeErrorMessage("site_mismatch"));
    }
  }

  // Only probe Folio network if at least one entry still needs a network final submission.
  const needsNetwork = frozen.entries.some(
    (e) =>
      e.localState === "frozen" ||
      e.localState === "submitted_unknown" ||
      e.localState === "pending_unverified",
  );
  if (needsNetwork && !preVerifiedNetwork) {
    if (!token) {
      throw new LegacyWatchMigrationError("token_missing", safeErrorMessage("token_missing"));
    }
    // Pass expectedSiteId so /health checks siteId BEFORE any bearer token is sent to /token!
    const probed = await probeSiteAndToken({
      apiUrl,
      token,
      expectedSiteId: frozen.siteId,
      fetchImpl,
      timeoutMs: options.timeoutMs,
      now,
    });
    if (probed.tokenId !== frozen.tokenId) {
      throw new LegacyWatchMigrationError("token_mismatch", safeErrorMessage("token_mismatch"));
    }
  }

  const results = [];

  for (const entry of frozen.entries) {
    // Re-read current wake-watches.json fresh for EVERY entry (including previously retired ones!).
    let liveFile;
    try {
      liveFile = await readLegacyWatchesFile(dataDir);
    } catch (error) {
      const code = classifySafeErrorCode(error);
      entry.lastReason = code;
      results.push({
        taskId: entry.taskId,
        recordKey: entry.recordKey,
        coreDigest: entry.coreDigest,
        state: "write_error",
        reason: code,
        message: safeErrorMessage(code),
      });
      continue;
    }

    const matched = liveFile.status === "ok" ? findMatchingLiveRecord(liveFile.watches, entry) : null;

    if (entry.localState === "retired") {
      // Never blindly trust `retired` without verifying live `wake-watches.json` wasn't externally reverted!
      const liveStatus =
        matched && typeof matched.record.status === "string" ? matched.record.status.trim() : "";
      if (matched && ACTIVE_WATCH_STATUSES.has(liveStatus)) {
        if (!verifyLiveMatchesFrozen(matched.record, entry, frozen)) {
          entry.localState = "conflict";
          entry.lastReason = "local_record_changed_after_freeze";
          const saved = await persistFrozenState(frozen);
          results.push({
            taskId: entry.taskId,
            recordKey: entry.recordKey,
            coreDigest: entry.coreDigest,
            state: saved.ok ? "conflict" : "write_error",
            reason: saved.ok ? "local_record_changed_after_freeze" : saved.code,
            message: safeErrorMessage(saved.ok ? "local_record_changed_after_freeze" : saved.code),
          });
          continue;
        }
        // Record was confirmed & matches exact frozen digest: fall through to local retirement!
        entry.localState = "confirmed_awaiting_retire";
      } else {
        results.push({
          taskId: entry.taskId,
          recordKey: entry.recordKey,
          coreDigest: entry.coreDigest,
          state: "retired",
          reason: entry.receiptReason ?? entry.receiptResult ?? "retired",
        });
        continue;
      }
    }

    if (liveFile.status === "missing" || !matched) {
      entry.localState = "conflict";
      entry.lastReason = "local_record_missing";
      const saved = await persistFrozenState(frozen);
      results.push({
        taskId: entry.taskId,
        recordKey: entry.recordKey,
        coreDigest: entry.coreDigest,
        state: saved.ok ? "conflict" : "write_error",
        reason: saved.ok ? "local_record_missing" : saved.code,
        message: safeErrorMessage(saved.ok ? "local_record_missing" : saved.code),
      });
      continue;
    }

    const liveStatus = typeof matched.record.status === "string" ? matched.record.status.trim() : "";
    if (!ACTIVE_WATCH_STATUSES.has(liveStatus)) {
      const expectedRetired =
        entry.localState === "confirmed_awaiting_retire"
          ? retiredStatusForReceipt(entry.receiptResult, entry.receiptReason)
          : null;
      if (
        expectedRetired &&
        liveStatus === expectedRetired &&
        (matched.record.pendingAttention === null || matched.record.pendingAttention === undefined) &&
        !matched.record.message &&
        !matched.record.summary
      ) {
        entry.localState = "retired";
        entry.retiredAt = entry.retiredAt ?? now().toISOString();
        entry.lastReason = entry.receiptReason ?? entry.receiptResult ?? "retired";
        const saved = await persistFrozenState(frozen);
        if (!saved.ok) {
          entry.localState = "confirmed_awaiting_retire";
          results.push({
            taskId: entry.taskId,
            recordKey: entry.recordKey,
            coreDigest: entry.coreDigest,
            state: "write_error",
            reason: saved.code,
            message: safeErrorMessage(saved.code),
          });
          continue;
        }
        results.push({
          taskId: entry.taskId,
          recordKey: entry.recordKey,
          coreDigest: entry.coreDigest,
          state: "retired",
          reason: entry.lastReason,
        });
        continue;
      }
      entry.localState = "conflict";
      entry.lastReason = "local_status_changed_before_confirm";
      const saved = await persistFrozenState(frozen);
      results.push({
        taskId: entry.taskId,
        recordKey: entry.recordKey,
        coreDigest: entry.coreDigest,
        state: saved.ok ? "conflict" : "write_error",
        reason: saved.ok ? "local_status_changed_before_confirm" : saved.code,
        message: safeErrorMessage(saved.ok ? "local_status_changed_before_confirm" : saved.code),
      });
      continue;
    }

    // CRITICAL B5 GUARD: compare current live record's coreDigest against the FIRST frozen coreDigest!
    if (!verifyLiveMatchesFrozen(matched.record, entry, frozen)) {
      entry.localState = "conflict";
      entry.lastReason = "local_record_changed_after_freeze";
      const saved = await persistFrozenState(frozen);
      results.push({
        taskId: entry.taskId,
        recordKey: entry.recordKey,
        coreDigest: entry.coreDigest,
        state: saved.ok ? "conflict" : "write_error",
        reason: saved.ok ? "local_record_changed_after_freeze" : saved.code,
        message: safeErrorMessage(saved.ok ? "local_record_changed_after_freeze" : saved.code),
      });
      continue;
    }

    if (entry.localState === "conflict" || entry.localState === "rejected") {
      results.push({
        taskId: entry.taskId,
        recordKey: entry.recordKey,
        coreDigest: entry.coreDigest,
        state: entry.localState,
        reason: entry.lastReason ?? entry.localState,
        message: safeErrorMessage(entry.lastReason ?? entry.localState),
      });
      continue;
    }

    // Network submission step — skipped completely when `confirmed_awaiting_retire` (local write retry only!).
    if (entry.localState !== "confirmed_awaiting_retire") {
      const prevLocalState = entry.localState;
      const prevReceiptResult = entry.receiptResult;
      const prevReceiptReason = entry.receiptReason;
      // Clear any previous non-terminal receipt (e.g. `pending`) before persisting `submitted_unknown`
      // so a network disconnect or crash leaves disk state strictly valid for subsequent recovery runs.
      entry.localState = "submitted_unknown";
      entry.receiptResult = null;
      entry.receiptReason = null;
      const marked = await persistFrozenState(frozen);
      if (!marked.ok) {
        entry.localState = prevLocalState;
        entry.receiptResult = prevReceiptResult;
        entry.receiptReason = prevReceiptReason;
        results.push({
          taskId: entry.taskId,
          recordKey: entry.recordKey,
          coreDigest: entry.coreDigest,
          state: "write_error",
          reason: marked.code,
          message: safeErrorMessage(marked.code),
        });
        continue;
      }

      const res = await fetchJsonStrict({
        fetchImpl,
        url: `${apiUrl}/api/agent/v1/session-watch-handoff/migrations`,
        method: "POST",
        token,
        body: {
          handoffId: entry.handoffId,
          mode: "final",
          cutoverId,
          record: entry.projection,
        },
        timeoutMs: options.timeoutMs,
      });

      if (res.kind !== "json") {
        const code =
          res.kind === "timeout"
            ? "timeout"
            : res.kind === "redirect"
              ? "redirect_blocked"
              : res.kind === "bad_json"
                ? "invalid_receipt"
                : "network_error";
        entry.lastReason = code;
        const saved = await persistFrozenState(frozen);
        results.push({
          taskId: entry.taskId,
          recordKey: entry.recordKey,
          coreDigest: entry.coreDigest,
          state: saved.ok ? "unknown" : "write_error",
          reason: saved.ok ? code : saved.code,
          message: safeErrorMessage(saved.ok ? code : saved.code),
        });
        continue;
      }

      if (res.status >= 500) {
        entry.lastReason = "server_error";
        const saved = await persistFrozenState(frozen);
        results.push({
          taskId: entry.taskId,
          recordKey: entry.recordKey,
          coreDigest: entry.coreDigest,
          state: saved.ok ? "unknown" : "write_error",
          reason: saved.ok ? "server_error" : saved.code,
          message: safeErrorMessage(saved.ok ? "server_error" : saved.code),
        });
        continue;
      }

      if (res.status >= 400 && res.status < 500) {
        const code = safeHttpErrorCode(res.body, res.status);
        entry.localState = res.status === 409 ? "conflict" : "rejected";
        entry.lastReason = code;
        const saved = await persistFrozenState(frozen);
        results.push({
          taskId: entry.taskId,
          recordKey: entry.recordKey,
          coreDigest: entry.coreDigest,
          state: saved.ok ? entry.localState : "write_error",
          reason: saved.ok ? code : saved.code,
          message: saved.ok ? `Folio 拒绝了本次移交（${code}），已保留原件。` : safeErrorMessage(saved.code),
        });
        continue;
      }

      if (res.status !== 200 && res.status !== 201) {
        entry.lastReason = "invalid_receipt";
        const saved = await persistFrozenState(frozen);
        results.push({
          taskId: entry.taskId,
          recordKey: entry.recordKey,
          coreDigest: entry.coreDigest,
          state: saved.ok ? "unknown" : "write_error",
          reason: saved.ok ? "invalid_receipt" : saved.code,
          message: safeErrorMessage(saved.ok ? "invalid_receipt" : saved.code),
        });
        continue;
      }

      const receipt = parseMigrationReceipt(res.body);
      if (
        !receipt ||
        receipt.handoffId !== entry.handoffId ||
        receipt.recordKey !== entry.recordKey ||
        receipt.taskId !== entry.taskId
      ) {
        entry.lastReason = "invalid_receipt";
        const saved = await persistFrozenState(frozen);
        results.push({
          taskId: entry.taskId,
          recordKey: entry.recordKey,
          coreDigest: entry.coreDigest,
          state: saved.ok ? "unknown" : "write_error",
          reason: saved.ok ? "invalid_receipt" : saved.code,
          message: safeErrorMessage(saved.ok ? "invalid_receipt" : saved.code),
        });
        continue;
      }

      if (receipt.result === "pending") {
        const nextReason = receipt.reason ?? "delivery_unverified";
        entry.localState = "pending_unverified";
        entry.receiptResult = "pending";
        entry.receiptReason = nextReason;
        entry.lastReason = nextReason;
        const saved = await persistFrozenState(frozen);
        if (!saved.ok) {
          entry.localState = "submitted_unknown";
          entry.receiptResult = null;
          entry.receiptReason = null;
        }
        results.push({
          taskId: entry.taskId,
          recordKey: entry.recordKey,
          coreDigest: entry.coreDigest,
          state: saved.ok ? "pending_unverified" : "write_error",
          reason: saved.ok ? nextReason : saved.code,
          message: safeErrorMessage(saved.ok ? nextReason : saved.code),
        });
        continue;
      }

      // Folio durably confirmed `accepted` or `ignored`: persist before retiring locally.
      const nextConfirmReason = receipt.reason ?? receipt.result;
      entry.localState = "confirmed_awaiting_retire";
      entry.receiptResult = receipt.result;
      entry.receiptReason = nextConfirmReason;
      entry.lastReason = nextConfirmReason;
      const persistedConfirm = await persistFrozenState(frozen);
      if (!persistedConfirm.ok) {
        entry.localState = "submitted_unknown";
        entry.receiptResult = null;
        entry.receiptReason = null;
        results.push({
          taskId: entry.taskId,
          recordKey: entry.recordKey,
          coreDigest: entry.coreDigest,
          state: "write_error",
          reason: persistedConfirm.code,
          message: safeErrorMessage(persistedConfirm.code),
        });
        continue;
      }
    }

    // Protected read-verify-retire step on `wake-watches.json` (serialized under dataDir lock!).
    let latestFile;
    try {
      latestFile = await readLegacyWatchesFile(dataDir);
    } catch (error) {
      const code = classifySafeErrorCode(error);
      entry.lastReason = code;
      await persistFrozenState(frozen);
      results.push({
        taskId: entry.taskId,
        recordKey: entry.recordKey,
        coreDigest: entry.coreDigest,
        state: "write_error",
        reason: code,
        message: safeErrorMessage(code),
      });
      continue;
    }

    if (latestFile.status === "missing") {
      entry.localState = "conflict";
      entry.lastReason = "local_record_missing";
      const saved = await persistFrozenState(frozen);
      results.push({
        taskId: entry.taskId,
        recordKey: entry.recordKey,
        coreDigest: entry.coreDigest,
        state: saved.ok ? "conflict" : "write_error",
        reason: saved.ok ? "local_record_missing" : saved.code,
        message: safeErrorMessage(saved.ok ? "local_record_missing" : saved.code),
      });
      continue;
    }

    const latestMatch = findMatchingLiveRecord(latestFile.watches, entry);
    if (!latestMatch || !verifyLiveMatchesFrozen(latestMatch.record, entry, frozen)) {
      entry.localState = "conflict";
      entry.lastReason = "local_record_changed_after_freeze";
      const saved = await persistFrozenState(frozen);
      results.push({
        taskId: entry.taskId,
        recordKey: entry.recordKey,
        coreDigest: entry.coreDigest,
        state: saved.ok ? "conflict" : "write_error",
        reason: saved.ok ? "local_record_changed_after_freeze" : saved.code,
        message: safeErrorMessage(saved.ok ? "local_record_changed_after_freeze" : saved.code),
      });
      continue;
    }

    const nowIso = now().toISOString();
    const retiredStatus = retiredStatusForReceipt(entry.receiptResult, entry.receiptReason);
    const updatedWatches = {
      ...latestFile.watches,
      [latestMatch.watchKey]: {
        ...latestMatch.record,
        status: retiredStatus,
        updatedAt: nowIso,
        nextAttemptAt: null,
        lastError: "",
        summary: "",
        message: "",
        pendingAttention: null,
      },
    };

    try {
      await writeJson(dataDir, watchesPath, { version: 1, watches: updatedWatches });
    } catch (error) {
      const code = classifySafeErrorCode(error);
      entry.lastReason = code;
      await persistFrozenState(frozen);
      results.push({
        taskId: entry.taskId,
        recordKey: entry.recordKey,
        coreDigest: entry.coreDigest,
        state: "write_error",
        reason: code,
        message: safeErrorMessage(code),
      });
      continue;
    }

    entry.localState = "retired";
    entry.retiredAt = nowIso;
    entry.lastReason = entry.receiptReason ?? entry.receiptResult ?? "retired";
    const persistedRetired = await persistFrozenState(frozen);
    if (!persistedRetired.ok) {
      // Do NOT report reconciled=true if persisting the retired state failed!
      entry.localState = "confirmed_awaiting_retire";
      results.push({
        taskId: entry.taskId,
        recordKey: entry.recordKey,
        coreDigest: entry.coreDigest,
        state: "write_error",
        reason: persistedRetired.code,
        message: safeErrorMessage(persistedRetired.code),
      });
      continue;
    }
    results.push({
      taskId: entry.taskId,
      recordKey: entry.recordKey,
      coreDigest: entry.coreDigest,
      state: "retired",
      reason: entry.lastReason,
    });
  }

  const retiredCount = results.filter((r) => r.state === "retired").length;
  const pendingUnverifiedCount = results.filter((r) => r.state === "pending_unverified").length;
  const unknownCount = results.filter((r) => r.state === "unknown").length;
  const conflictCount = results.filter((r) => r.state === "conflict").length;
  const rejectedCount = results.filter((r) => r.state === "rejected").length;
  const writeErrorCount = results.filter((r) => r.state === "write_error").length;

  return {
    ok: true,
    cutoverId,
    siteId: frozen.siteId,
    eligibleCount: frozen.entries.length,
    retiredCount,
    pendingUnverifiedCount,
    unknownCount,
    conflictCount,
    rejectedCount,
    writeErrorCount,
    reconciled:
      retiredCount === frozen.entries.length &&
      pendingUnverifiedCount === 0 &&
      unknownCount === 0 &&
      conflictCount === 0 &&
      rejectedCount === 0 &&
      writeErrorCount === 0,
    skippedCounts: skippedSummary,
    skipped: skippedItems,
    results,
  };
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--confirm-old-sender-stopped") {
      flags.confirmOldSenderStopped = true;
      continue;
    }
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    if (key === "token") {
      throw new LegacyWatchMigrationError(
        "token_in_argv_forbidden",
        "禁止通过命令行参数传递令牌，请改用环境变量 FOLIO_MIGRATION_TOKEN 或配对的 FOLIO_PLUGIN_TOKEN / FOLIO_TOKEN。",
      );
    }
    const next = rest[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new LegacyWatchMigrationError("invalid_args", `参数 --${key} 缺少取值。`);
    }
    flags[key] = next;
    i += 1;
  }
  return { command, flags };
}

/**
 * Resolves a migration token strictly paired with the target site/API URL so stale
 * generic env tokens from another site can never be forwarded across sites.
 */
export function resolveEnvTokenForTarget(env = process.env, target = {}) {
  const dedicated = env.FOLIO_MIGRATION_TOKEN?.trim() || "";
  if (dedicated) return dedicated;

  const targetApi = normalizeBusinessBaseUrl(target.apiUrl || target.siteUrl || "");
  const targetSite = normalizeBusinessBaseUrl(target.siteUrl || "");

  const pluginToken = env.FOLIO_PLUGIN_TOKEN?.trim() || "";
  if (pluginToken) {
    const pluginHealth = normalizeBusinessBaseUrl(env.FOLIO_PLUGIN_HEALTH_URL || "");
    const pluginUrl = normalizeBusinessBaseUrl(env.FOLIO_PLUGIN_URL || "");
    const expected = pluginHealth || pluginUrl;
    if (!expected || !targetApi || expected !== targetApi) {
      throw new LegacyWatchMigrationError("token_site_mismatch", safeErrorMessage("token_site_mismatch"));
    }
    return pluginToken;
  }

  const folioToken = env.FOLIO_TOKEN?.trim() || "";
  if (folioToken) {
    const folioBase = normalizeBusinessBaseUrl(env.FOLIO_BASE_URL || "");
    if (!folioBase || !targetApi || folioBase !== targetApi || (targetSite && folioBase !== targetSite)) {
      throw new LegacyWatchMigrationError("token_site_mismatch", safeErrorMessage("token_site_mismatch"));
    }
    return folioToken;
  }

  return "";
}

async function readManifestFile(manifestFilePath) {
  const raw = await fs.readFile(path.resolve(manifestFilePath), "utf8");
  try {
    return JSON.parse(raw);
  } catch {
    throw new LegacyWatchMigrationError("invalid_manifest", safeErrorMessage("invalid_manifest"));
  }
}

export async function runCli(argv, env = process.env, deps = {}) {
  const { command, flags } = parseCliArgs(argv);
  const batch = flags.batch !== undefined ? Number(flags.batch) : undefined;
  const expectedSiteId = flags["expected-site-id"] ?? flags["site-id"];
  const common = {
    paseoHome: flags["paseo-home"],
    dataDir: flags["data-dir"],
    siteUrl: flags["site-url"],
    apiUrl: flags["api-url"],
    siteId: expectedSiteId,
    expectedSiteId,
    serverId: flags["server-id"],
    connectionId: flags["connection-id"],
    batch,
    env,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    ...(deps.lockTimeoutMs !== undefined ? { lockTimeoutMs: deps.lockTimeoutMs } : {}),
  };

  if (command === "inspect") {
    return inspectLegacyWatches(common);
  }
  if (command === "preflight") {
    const token = resolveEnvTokenForTarget(env, { siteUrl: common.siteUrl, apiUrl: common.apiUrl });
    return preflightLegacyWatches({ ...common, token });
  }
  if (command === "final") {
    const manifest = flags["manifest-file"] ? await readManifestFile(flags["manifest-file"]) : undefined;
    const token = resolveEnvTokenForTarget(env, { siteUrl: common.siteUrl, apiUrl: common.apiUrl });
    return runLegacyWatchesFinal({
      ...common,
      cutoverId: flags["cutover-id"],
      confirmOldSenderStopped: flags.confirmOldSenderStopped === true,
      manifest,
      token,
    });
  }
  throw new LegacyWatchMigrationError(
    "unknown_command",
    "用法：node scripts/migrate-legacy-watches.mjs <inspect|preflight|final> [options]",
  );
}

const isDirectEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runCli(process.argv.slice(2), process.env)
    .then((output) => {
      process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    })
    .catch((error) => {
      const code = classifySafeErrorCode(error);
      const message =
        error instanceof LegacyWatchMigrationError ? error.message : safeErrorMessage(code);
      process.stderr.write(`${JSON.stringify({ ok: false, code, message })}\n`);
      process.exitCode = 1;
    });
}
