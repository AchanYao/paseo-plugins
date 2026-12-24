import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  WAKE_HUMAN_ATTENTION_KINDS,
  WAKE_MAX_TERMINAL_HISTORY,
  WAKE_TERMINAL_KINDS,
  WAKE_WATCH_STATUSES,
  isWakeActiveStatus,
} from "../shared/wake.js";

export const WAKE_WATCHES_FILENAME = "wake-watches.json";

export const wakePendingAttentionSchema = z.object({
  key: z.string().min(1),
  episode: z.number().int().min(1),
  kind: z.enum(WAKE_HUMAN_ATTENTION_KINDS),
  reason: z.string().default(""),
  stageName: z.string().default(""),
  message: z.string(),
  attempts: z.number().int().min(0).default(0),
  nextAttemptAt: z.string().nullable().default(null),
  lastError: z.string().default(""),
});
export type WakePendingAttention = z.infer<typeof wakePendingAttentionSchema>;

export const wakeWatchRecordSchema = z.object({
  taskId: z.string().min(1),
  title: z.string().default(""),
  projectName: z.string().default(""),
  sourceAgentId: z.string().min(1),
  hostId: z.string().default(""),
  workspaceId: z.string().default(""),
  siteOrigin: z.string().default(""),
  siteUrl: z.string().default(""),
  status: z.enum(WAKE_WATCH_STATUSES),
  createdAt: z.string(),
  updatedAt: z.string(),
  expiresAt: z.string(),
  deliveryAttempts: z.number().int().min(0).default(0),
  nextAttemptAt: z.string().nullable().default(null),
  lastError: z.string().default(""),
  terminalKind: z.enum(WAKE_TERMINAL_KINDS).nullable().default(null),
  finalStatus: z.string().default(""),
  finalWorkflowState: z.string().default(""),
  endedStageName: z.string().default(""),
  summary: z.string().default(""),
  message: z.string().default(""),
  deliveredAt: z.string().nullable().default(null),
  deliveredVia: z.enum(["sdk", "cli"]).nullable().default(null),
  activeAttentionKey: z.string().nullable().default(null),
  lastNotifiedAttentionKey: z.string().nullable().default(null),
  attentionEpisode: z.number().int().min(0).default(0),
  pendingAttention: wakePendingAttentionSchema.nullable().default(null),
});
export type WakeWatchRecord = z.infer<typeof wakeWatchRecordSchema>;

export const wakeWatchesFileSchema = z.object({
  version: z.literal(1).default(1),
  watches: z.record(z.string(), wakeWatchRecordSchema).default({}),
});
export type WakeWatchesFile = z.infer<typeof wakeWatchesFileSchema>;

export function resolveFolioDataDir(input?: {
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}): string {
  const env = input?.env ?? process.env;
  const home = input?.homedir ?? os.homedir();
  const paseoHome = env.PASEO_HOME?.trim() || path.join(home, ".paseo");
  return path.join(paseoHome, "folio-data");
}

function isInsideBase(baseReal: string, candidateReal: string): boolean {
  const rel = path.relative(baseReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function assertNoSymlinkPath(
  baseDir: string,
  targetPath: string,
  createBase: boolean,
): Promise<void> {
  if (createBase) {
    await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
  }
  const baseStat = await fs.lstat(baseDir);
  if (baseStat.isSymbolicLink()) {
    throw new Error("安全拦截：Folio 存储目录不能是符号链接。");
  }
  if (!baseStat.isDirectory()) {
    throw new Error("Folio 存储路径已存在且不是目录。");
  }
  if (createBase && process.platform !== "win32") {
    await fs.chmod(baseDir, 0o700).catch(() => undefined);
  }
  const baseReal = await fs.realpath(baseDir);
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isInsideBase(resolvedBase, resolvedTarget)) {
    throw new Error("安全拦截：目标路径超出 Folio 存储目录范围。");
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
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error("安全拦截：检测到符号链接，拒绝越界读写。");
    }
    const segReal = await fs.realpath(cursor);
    if (!isInsideBase(baseReal, segReal)) {
      throw new Error("安全拦截：目标真实路径逃逸出 Folio 存储目录。");
    }
  }
}

async function atomicWriteJson(
  baseDir: string,
  targetPath: string,
  payload: unknown,
): Promise<void> {
  const parentDir = path.dirname(targetPath);
  await assertNoSymlinkPath(baseDir, parentDir, true);
  await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
  await assertNoSymlinkPath(baseDir, targetPath, false);

  const content = `${JSON.stringify(payload, null, 2)}\n`;
  const tempPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(tempPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readJsonIfExists(baseDir: string, filePath: string): Promise<string | null> {
  try {
    await fs.lstat(baseDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  await assertNoSymlinkPath(baseDir, filePath, false);

  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** Keeps all active watches and at most `maxTerminal` most recently updated terminal watches. */
export function pruneWakeWatches(
  watches: Readonly<Record<string, WakeWatchRecord>>,
  maxTerminal: number = WAKE_MAX_TERMINAL_HISTORY,
): Record<string, WakeWatchRecord> {
  const active: Array<[string, WakeWatchRecord]> = [];
  const terminal: Array<[string, WakeWatchRecord]> = [];

  for (const [key, record] of Object.entries(watches)) {
    if (isWakeActiveStatus(record.status)) {
      active.push([key, record]);
    } else {
      terminal.push([key, record]);
    }
  }

  terminal.sort(([, a], [, b]) => {
    const cmp = b.updatedAt.localeCompare(a.updatedAt);
    if (cmp !== 0) return cmp;
    return b.taskId.localeCompare(a.taskId);
  });

  const out: Record<string, WakeWatchRecord> = {};
  for (const [key, record] of active) {
    out[key] = record;
  }
  for (const [key, record] of terminal.slice(0, Math.max(0, maxTerminal))) {
    out[key] = record;
  }
  return out;
}

export type WakeStore = {
  readonly dataDir: string;
  readonly filePath: string;
  read(): Promise<Record<string, WakeWatchRecord>>;
  update<T>(mutator: (watches: Record<string, WakeWatchRecord>) => { changed: boolean; result: T }): Promise<T>;
};

export function createWakeStore(options?: {
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  maxTerminalHistory?: number;
  log?: (message: string) => void;
}): WakeStore {
  const dataDir = options?.dataDir ?? resolveFolioDataDir({ env: options?.env, homedir: options?.homedir });
  const filePath = path.join(dataDir, WAKE_WATCHES_FILENAME);
  const maxTerminal = options?.maxTerminalHistory ?? WAKE_MAX_TERMINAL_HISTORY;
  const log = options?.log ?? ((message: string) => console.error(message));

  let chain: Promise<unknown> = Promise.resolve();

  const readUnsafe = async (): Promise<Record<string, WakeWatchRecord>> => {
    const raw = await readJsonIfExists(dataDir, filePath);
    if (raw === null) return {};
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      log("[folio] wake-watches.json 内容损坏，已按空监听列表恢复。");
      return {};
    }
    const parsed = wakeWatchesFileSchema.safeParse(parsedJson);
    if (!parsed.success) {
      log("[folio] wake-watches.json 结构不符合预期，已按空监听列表恢复。");
      return {};
    }
    return { ...parsed.data.watches };
  };

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };

  return {
    dataDir,
    filePath,
    read: () => enqueue(readUnsafe),
    update: (mutator) =>
      enqueue(async () => {
        const current = await readUnsafe();
        const { changed, result } = mutator(current);
        if (changed) {
          const pruned = pruneWakeWatches(current, maxTerminal);
          await atomicWriteJson(dataDir, filePath, { version: 1, watches: pruned });
        }
        return result;
      }),
  };
}
