/**
 * Durable write-ahead journal for ordinary canvas handoff operations
 * (INV-5/6). Stores only non-secret metadata: pinned site identity (no token),
 * source/selections, file names/digests/states, known task id and claimed
 * attachment ids. Never stores HTML/image bytes or the create body.
 *
 * Files live under a plugin-private directory with 0700/0600 permissions and
 * atomic temp+fsync+rename writes. On load, any in-flight write-ahead state
 * (`creating`/`uploading`/`starting`) is normalized to its `unknown` state so
 * a restart/remount can never be mistaken for a fresh confirmation.
 */
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { HandoffPinnedSite } from "./handoff-transport.js";

export const HANDOFF_JOURNAL_VERSION = 1 as const;
export const DEFAULT_HANDOFF_JOURNAL_MAX_ENTRIES = 100;
export const DEFAULT_HANDOFF_JOURNAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_JOURNAL_FILE_BYTES = 512 * 1024;
const TOMBSTONES_FILENAME = ".tombstones.v1.json";
const MAX_TOMBSTONES = 4096;
const OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type HandoffStartIntent =
  | { mode: "todo" }
  | { mode: "none" }
  | { mode: "default" }
  | { mode: "explicit"; templateId: string };

export type HandoffCreateState = "creating" | "created" | "create_failed" | "create_unknown" | "abandoned";
export type HandoffStartState =
  | "pending"
  | "starting"
  | "started"
  | "started_observed"
  | "start_failed"
  | "start_forbidden"
  | "start_unknown"
  | "skipped_todo"
  | "skipped_no_template";
export type HandoffItemStatus = "pending" | "uploading" | "uploaded" | "failed" | "unknown";

export type HandoffOverallState =
  | "creating"
  | "create_unknown"
  | "create_failed"
  | "abandoned"
  | "needs_reconcile"
  | "needs_retry"
  | "ready_to_start"
  | "start_forbidden"
  | "start_failed"
  | "start_unknown"
  | "started"
  | "started_observed"
  | "uploaded_no_start"
  | "in_progress";

export type HandoffItemFailure = {
  status?: number;
  code?: string;
  message: string;
  at: string;
};

export type HandoffItemRecord = {
  index: number;
  filename: string;
  mimeType: string;
  byteLength: number;
  contentSha256: string;
  status: HandoffItemStatus;
  attempts: number;
  attachmentId?: string;
  uploadedAt?: string;
  failure?: HandoffItemFailure;
  reconciledAt?: string;
};

export type HandoffStartObserved = {
  at: string;
  stages: number;
  runs: number;
  workflowState: string;
};

export type HandoffSource = {
  hostId: string;
  workspaceId: string;
  agentId: string;
  [key: string]: string | number | boolean | null;
};

export type HandoffJournalRecord = {
  version: 1;
  operationId: string;
  handoffId: string;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  expiresAt: string | null;
  planDigest: string;
  snapshotDigest: string;
  source: HandoffSource;
  selections: unknown[];
  pinned: HandoffPinnedSite;
  startIntent: HandoffStartIntent;
  createState: HandoffCreateState;
  createFailure?: HandoffItemFailure;
  taskId: string | null;
  baselineAttachmentIds: string[];
  baselineCaptured?: boolean;
  baselineCapturedAt?: string;
  items: HandoffItemRecord[];
  startState: HandoffStartState;
  startFailure?: HandoffItemFailure;
  startAcceptedAt?: string;
  startObserved?: HandoffStartObserved;
  lastReconciledAt?: string;
  createdNotifiedAt?: string;
  creationNotice?: { wakeRegistered: boolean; wakeMessage: string; timelineMessage: string };
};

const plainScalarSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

const handoffSourceSchema = z
  .object({
    hostId: z.string().min(1),
    workspaceId: z.string().min(1),
    agentId: z.string().min(1),
  })
  .catchall(plainScalarSchema);

const handoffPinnedSiteSchema = z
  .object({
    apiUrl: z.string().min(1),
    displayUrl: z.string().min(1).optional(),
    siteId: z.string().min(1),
    tokenKind: z.literal("client"),
    tokenId: z.string().min(1),
    authGeneration: z.union([z.string(), z.number()]),
  })
  .strict();

const handoffStartIntentSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("todo") }).strict(),
  z.object({ mode: z.literal("none") }).strict(),
  z.object({ mode: z.literal("default") }).strict(),
  z.object({ mode: z.literal("explicit"), templateId: z.string().min(1) }).strict(),
]);

const handoffFailureSchema = z
  .object({
    status: z.number().int().optional(),
    code: z.string().optional(),
    message: z.string(),
    at: z.string(),
  })
  .strict();

const handoffItemSchema = z
  .object({
    index: z.number().int().min(0),
    filename: z.string().min(1),
    mimeType: z.string().min(1),
    byteLength: z.number().int().min(1),
    contentSha256: z.string().regex(SHA256_HEX),
    status: z.enum(["pending", "uploading", "uploaded", "failed", "unknown"]),
    attempts: z.number().int().min(0),
    attachmentId: z.string().min(1).optional(),
    uploadedAt: z.string().optional(),
    failure: handoffFailureSchema.optional(),
    reconciledAt: z.string().optional(),
  })
  .strict();

const handoffStartObservedSchema = z
  .object({
    at: z.string(),
    stages: z.number().int().min(0),
    runs: z.number().int().min(0),
    workflowState: z.string(),
  })
  .strict();

export const handoffJournalRecordSchema = z
  .object({
    version: z.literal(1),
    operationId: z.string(),
    handoffId: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
    closedAt: z.string().nullable(),
    expiresAt: z.string().nullable(),
    planDigest: z.string().regex(SHA256_HEX),
    snapshotDigest: z.string().regex(SHA256_HEX),
    source: handoffSourceSchema,
    selections: z.array(z.unknown()),
    pinned: handoffPinnedSiteSchema,
    startIntent: handoffStartIntentSchema,
    createState: z.enum(["creating", "created", "create_failed", "create_unknown", "abandoned"]),
    createFailure: handoffFailureSchema.optional(),
    taskId: z.string().min(1).nullable(),
    baselineAttachmentIds: z.array(z.string().min(1)),
    baselineCaptured: z.boolean().optional(),
    baselineCapturedAt: z.string().optional(),
    items: z.array(handoffItemSchema).min(1),
    startState: z.enum([
      "pending",
      "starting",
      "started",
      "started_observed",
      "start_failed",
      "start_forbidden",
      "start_unknown",
      "skipped_todo",
      "skipped_no_template",
    ]),
    startFailure: handoffFailureSchema.optional(),
    startAcceptedAt: z.string().optional(),
    startObserved: handoffStartObservedSchema.optional(),
    lastReconciledAt: z.string().optional(),
    createdNotifiedAt: z.string().optional(),
    creationNotice: z.object({ wakeRegistered: z.boolean(), wakeMessage: z.string().max(500), timelineMessage: z.string().max(500) }).optional(),
  })
  .strict();

export function validateOperationId(value: unknown): value is string {
  return typeof value === "string" && OPERATION_ID_PATTERN.test(value);
}

export function isHandoffClosed(record: HandoffJournalRecord): boolean {
  return record.closedAt !== null;
}

export function isHandoffExpired(record: HandoffJournalRecord, nowMs: number): boolean {
  if (record.closedAt === null || record.expiresAt === null) return false;
  const expires = Date.parse(record.expiresAt);
  return Number.isFinite(expires) && expires <= nowMs;
}

export function deriveHandoffState(record: HandoffJournalRecord): HandoffOverallState {
  if (record.createState === "abandoned") return "abandoned";
  if (record.createState === "create_unknown") return "create_unknown";
  if (record.createState === "creating") return "creating";
  if (record.createState === "create_failed") return "create_failed";
  if (record.startState === "started") return "started";
  if (record.startState === "started_observed") return "started_observed";
  if (record.startState === "starting" || record.startState === "start_unknown") return "start_unknown";
  if (record.items.some((item) => item.status === "uploading" || item.status === "unknown")) return "needs_reconcile";
  if (record.startState === "start_forbidden") return "start_forbidden";
  if (record.items.some((item) => item.status === "failed" || item.status === "pending")) return "needs_retry";
  if (record.startState === "start_failed") return "start_failed";
  if (record.startState === "pending") return "ready_to_start";
  if (record.startState === "skipped_todo" || record.startState === "skipped_no_template") {
    return "uploaded_no_start";
  }
  return "in_progress";
}

export function cloneJournalRecord(record: HandoffJournalRecord): HandoffJournalRecord {
  return JSON.parse(JSON.stringify(record)) as HandoffJournalRecord;
}

function normalizeInFlight(record: HandoffJournalRecord, nowIso: string): {
  record: HandoffJournalRecord;
  changed: boolean;
} {
  let changed = false;
  const next: HandoffJournalRecord = cloneJournalRecord(record);
  if (next.createState === "creating") {
    next.createState = "create_unknown";
    next.createFailure = next.createFailure ?? {
      code: "process_restarted",
      message: "上次建单请求在进程中断时尚未收到结果，需要人工核对原单。",
      at: nowIso,
    };
    changed = true;
  }
  const items = next.items.map((item) => {
    if (item.status !== "uploading") return item;
    changed = true;
    return {
      ...item,
      status: "unknown" as const,
      failure: item.failure ?? {
        code: "process_restarted",
        message: "上次上传请求在进程中断时尚未收到结果，需要核对原单附件。",
        at: nowIso,
      },
    };
  });
  if (changed) {
    next.items = items;
    if (next.startState === "starting") {
      next.startState = "start_unknown";
      next.startFailure = next.startFailure ?? {
        code: "process_restarted",
        message: "上次启动请求在进程中断时尚未收到结果，需要核对原单流程状态。",
        at: nowIso,
      };
    }
    next.updatedAt = nowIso;
  } else if (next.startState === "starting") {
    next.startState = "start_unknown";
    next.startFailure = next.startFailure ?? {
      code: "process_restarted",
      message: "上次启动请求在进程中断时尚未收到结果，需要核对原单流程状态。",
      at: nowIso,
    };
    next.updatedAt = nowIso;
    changed = true;
  }
  return { record: next, changed };
}

function isInsideBase(baseReal: string, candidateReal: string): boolean {
  const rel = path.relative(baseReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function ensurePrivateDir(dir: string): Promise<string> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(dir);
  if (stat.isSymbolicLink()) {
    throw new Error("安全拦截：交接日志目录不能是符号链接。");
  }
  if (!stat.isDirectory()) {
    throw new Error("安全拦截：交接日志路径不是目录。");
  }
  if (process.platform !== "win32") {
    await fs.chmod(dir, 0o700).catch(() => undefined);
  }
  return fs.realpath(dir);
}

async function assertSafeFileTarget(baseReal: string, targetPath: string): Promise<void> {
  const resolvedBase = path.resolve(baseReal);
  let parentReal = path.dirname(targetPath);
  try {
    parentReal = await fs.realpath(parentReal);
  } catch {
    // Parent may not exist yet; path containment check below still applies.
  }
  const resolvedTarget = path.join(path.resolve(parentReal), path.basename(targetPath));
  if (!isInsideBase(resolvedBase, resolvedTarget)) {
    throw new Error("安全拦截：交接日志路径越界。");
  }
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel) return;
  let stat;
  try {
    stat = await fs.lstat(resolvedTarget);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink()) {
    throw new Error("安全拦截：交接日志文件不能是符号链接。");
  }
  if (!stat.isFile()) {
    throw new Error("安全拦截：交接日志路径不是普通文件。");
  }
}

async function atomicWriteJson(dir: string, filePath: string, payload: unknown): Promise<void> {
  const baseReal = await ensurePrivateDir(dir);
  await assertSafeFileTarget(baseReal, filePath);
  const content = `${JSON.stringify(payload, null, 2)}\n`;
  const tempPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(tempPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tempPath, filePath);
    if (process.platform !== "win32") {
      await fs.chmod(filePath, 0o600).catch(() => undefined);
    }
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readJournalFile(
  baseReal: string,
  filePath: string,
): Promise<{ ok: true; raw: string } | { ok: false; reason: "missing" | "invalid" | "unsafe" }> {
  try {
    await assertSafeFileTarget(baseReal, filePath);
  } catch {
    return { ok: false, reason: "unsafe" };
  }
  let stat;
  try {
    stat = await fs.lstat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { ok: false, reason: "missing" };
    return { ok: false, reason: "invalid" };
  }
  if (!stat.isFile() || stat.size > MAX_JOURNAL_FILE_BYTES) return { ok: false, reason: "invalid" };
  try {
    return { ok: true, raw: await fs.readFile(filePath, "utf8") };
  } catch {
    return { ok: false, reason: "missing" };
  }
}

export type HandoffJournalCreateResult =
  | { ok: true; record: HandoffJournalRecord }
  | { ok: false; reason: "exists"; existing: HandoffJournalRecord; message: string }
  | { ok: false; reason: "closed"; message: string }
  | { ok: false; reason: "full"; message: string };

export type HandoffJournalStoreOptions = {
  dir: string;
  now?: () => Date;
  maxEntries?: number;
  ttlMs?: number;
  log?: (message: string) => void;
};

export type HandoffJournalStore = {
  readonly dir: string;
  readonly maxEntries: number;
  readonly ttlMs: number;
  init(): Promise<void>;
  get(operationId: string): Promise<HandoffJournalRecord | null>;
  create(record: HandoffJournalRecord): Promise<HandoffJournalCreateResult>;
  write(record: HandoffJournalRecord): Promise<void>;
  count(): Promise<number>;
  isTombstoned(operationId: string): Promise<boolean>;
};

export function createHandoffJournalStore(options: HandoffJournalStoreOptions): HandoffJournalStore {
  const dir = options.dir;
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_HANDOFF_JOURNAL_MAX_ENTRIES);
  const ttlMs = Math.max(1, options.ttlMs ?? DEFAULT_HANDOFF_JOURNAL_TTL_MS);
  const log = options.log ?? ((message: string) => console.error(message));
  const nowMs = () => (options.now ? options.now() : new Date()).getTime();
  const nowIso = () => new Date(nowMs()).toISOString();

  const records = new Map<string, HandoffJournalRecord>();
  const tombstones: string[] = [];
  const tombstoneSet = new Set<string>();
  let baseReal: string | null = null;
  let loadedPromise: Promise<void> | null = null;
  let chain: Promise<unknown> = Promise.resolve();

  const filePathFor = (operationId: string) => path.join(dir, `${operationId}.json`);

  const load = async (): Promise<void> => {
    baseReal = await ensurePrivateDir(dir);
    records.clear();
    tombstones.length = 0;
    tombstoneSet.clear();
    const tombstoneRead = await readJournalFile(baseReal, path.join(dir, TOMBSTONES_FILENAME));
    if (tombstoneRead.ok) {
      try {
        const parsedTombstones = JSON.parse(tombstoneRead.raw) as unknown;
        const record = parsedTombstones && typeof parsedTombstones === "object" && !Array.isArray(parsedTombstones)
          ? (parsedTombstones as Record<string, unknown>)
          : null;
        const ids = record && record.version === 1 && Array.isArray(record.operationIds) ? record.operationIds : [];
        for (const rawId of ids) {
          if (!validateOperationId(rawId) || tombstoneSet.has(rawId)) continue;
          tombstones.push(rawId);
          tombstoneSet.add(rawId);
          if (tombstones.length > MAX_TOMBSTONES) {
            const removed = tombstones.shift();
            if (removed) tombstoneSet.delete(removed);
          }
        }
      } catch {
        log("[folio] 交接日志墓碑索引损坏，已忽略。");
      }
    }
    const entries = await fs.readdir(dir).catch(() => [] as string[]);
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const operationId = name.slice(0, -".json".length);
      if (!validateOperationId(operationId)) continue;
      const filePath = filePathFor(operationId);
      const read = await readJournalFile(baseReal, filePath);
      if (!read.ok) {
        if (read.reason !== "missing") log(`[folio] 交接日志 ${name} 无法读取，已忽略。`);
        continue;
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(read.raw);
      } catch {
        log(`[folio] 交接日志 ${name} 内容损坏，已忽略。`);
        continue;
      }
      const parsed = handoffJournalRecordSchema.safeParse(parsedJson);
      if (!parsed.success || parsed.data.operationId !== operationId || parsed.data.handoffId !== operationId) {
        log(`[folio] 交接日志 ${name} 结构不符合预期，已忽略。`);
        continue;
      }
      const normalized = normalizeInFlight(parsed.data, nowIso());
      records.set(operationId, normalized.record);
      if (normalized.changed) {
        try {
          await atomicWriteJson(dir, filePath, normalized.record);
        } catch {
          log(`[folio] 交接日志 ${name} 重启归一化写回失败。`);
        }
      }
    }
  };

  const ensureLoaded = (): Promise<void> => {
    if (!loadedPromise) {
      loadedPromise = load().catch((error) => {
        loadedPromise = null;
        throw error;
      });
    }
    return loadedPromise;
  };

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };

  const pruneExpiredClosed = async (): Promise<void> => {
    if (!baseReal) return;
    const now = nowMs();
    const expired: string[] = [];
    for (const [operationId, record] of records.entries()) {
      if (!isHandoffExpired(record, now)) continue;
      expired.push(operationId);
    }
    if (expired.length === 0) return;
    const nextTombstones = [...tombstones];
    const nextTombstoneSet = new Set(tombstoneSet);
    for (const operationId of expired) {
      if (nextTombstoneSet.has(operationId)) continue;
      nextTombstones.push(operationId);
      nextTombstoneSet.add(operationId);
      if (nextTombstones.length > MAX_TOMBSTONES) {
        const removed = nextTombstones.shift();
        if (removed) nextTombstoneSet.delete(removed);
      }
    }
    // Persist tombstones before deleting files: a crash between the two must
    // never leave an expired closed id absent from disk and un-tombstoned.
    try {
      await atomicWriteJson(dir, path.join(dir, TOMBSTONES_FILENAME), {
        version: 1,
        operationIds: nextTombstones,
      });
    } catch {
      log("[folio] 写回交接日志墓碑索引失败，暂不清理过期记录。");
      return;
    }
    tombstones.length = 0;
    tombstones.push(...nextTombstones);
    tombstoneSet.clear();
    for (const operationId of nextTombstones) tombstoneSet.add(operationId);
    for (const operationId of expired) {
      try {
        const target = filePathFor(operationId);
        await assertSafeFileTarget(baseReal, target);
        await fs.rm(target, { force: true });
        records.delete(operationId);
      } catch {
        log(`[folio] 清理过期交接日志 ${operationId} 失败。`);
      }
    }
  };

  return {
    dir,
    maxEntries,
    ttlMs,
    init: () =>
      enqueue(async () => {
        await ensureLoaded();
      }),
    get: (operationId) =>
      enqueue(async () => {
        if (!validateOperationId(operationId)) return null;
        await ensureLoaded();
        const found = records.get(operationId);
        return found ? cloneJournalRecord(found) : null;
      }),
    create: (record) =>
      enqueue(async () => {
        if (!validateOperationId(record.operationId) || record.operationId !== record.handoffId) {
          throw new Error("交接操作编号格式非法。");
        }
        const parsed = handoffJournalRecordSchema.safeParse(record);
        if (!parsed.success) {
          throw new Error("交接日志记录结构非法。");
        }
        await ensureLoaded();
        const existing = records.get(record.operationId);
        if (existing) {
          return {
            ok: false,
            reason: "exists",
            existing: cloneJournalRecord(existing),
            message: "该操作编号已有交接记录。",
          };
        }
        if (tombstoneSet.has(record.operationId)) {
          return {
            ok: false,
            reason: "closed",
            message: "该操作编号此前已结案并清理，请使用新的操作编号重新提交。",
          };
        }
        if (records.size >= maxEntries) {
          await pruneExpiredClosed();
        }
        if (records.size >= maxEntries) {
          return {
            ok: false,
            reason: "full",
            message: `交接日志已达上限（${maxEntries} 条），请先完成或放弃未决交接，再发起新提交。`,
          };
        }
        const toStore = cloneJournalRecord(parsed.data);
        await atomicWriteJson(dir, filePathFor(toStore.operationId), toStore);
        records.set(toStore.operationId, toStore);
        return { ok: true, record: cloneJournalRecord(toStore) };
      }),
    write: (record) =>
      enqueue(async () => {
        if (!validateOperationId(record.operationId) || record.operationId !== record.handoffId) {
          throw new Error("交接操作编号格式非法。");
        }
        const parsed = handoffJournalRecordSchema.safeParse(record);
        if (!parsed.success) {
          throw new Error("交接日志记录结构非法。");
        }
        await ensureLoaded();
        if (!records.has(record.operationId)) {
          throw new Error("交接日志记录不存在。");
        }
        const toStore = cloneJournalRecord(parsed.data);
        await atomicWriteJson(dir, filePathFor(toStore.operationId), toStore);
        records.set(toStore.operationId, toStore);
      }),
    count: () =>
      enqueue(async () => {
        await ensureLoaded();
        return records.size;
      }),
    isTombstoned: (operationId) =>
      enqueue(async () => {
        if (!validateOperationId(operationId)) return false;
        await ensureLoaded();
        return tombstoneSet.has(operationId);
      }),
  };
}
