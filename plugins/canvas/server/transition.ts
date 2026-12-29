import crypto from "node:crypto";
import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  CANVAS_CHALLENGE_ID_REGEX,
  CANVAS_CHALLENGE_KIND,
  CANVAS_CHALLENGE_MAX_BYTES,
  CANVAS_HANDOFF_FILE,
  CANVAS_HANDOFF_KIND,
  CANVAS_HANDOFF_MAX_BYTES,
  CANVAS_HANDOFF_PROTOCOL_VERSION,
  CANVAS_TAKEOVER_CHALLENGE_FILE,
  CANVAS_TAKEOVER_DIR,
} from "../shared/contract.js";
import type { CanvasSettingsValues } from "../shared/contract.js";

const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_ROOT_ONLY_RE = /^[A-Za-z]:[\\/]+$/;
const POSIX_ROOT_ONLY_RE = /^\/+$/;
const UNC_PATH_RE = /^(?:\\\\|\/\/)/;
const TRAVERSAL_SEGMENT_RE = /(^|[\\/])\.\.([\\/]|$)/;
const UNRESOLVED_SOURCE_PATH = "unresolved:canvas-slot" as const;

export type CanvasTransitionSettingsRead =
  | { status: "ready"; revision: string; values: CanvasSettingsValues }
  | { status: "invalid"; revision: string; error: string };

export interface CanvasHandoffSnapshotV1 {
  protocolVersion: typeof CANVAS_HANDOFF_PROTOCOL_VERSION;
  kind: typeof CANVAS_HANDOFF_KIND;
  status: "ready" | "invalid";
  writerDisabled: true;
  sourceSettingsRevision: string;
  acknowledgedAt: string;
  acknowledgedChallengeId: string | null;
  sourcePath: string;
  processNonce: string;
  enableAgentTools: boolean | null;
  allowFolioStageAgents: boolean | null;
  storageDir: string | null;
  error?: string;
}

const challengeSchema = z.object({
  protocolVersion: z.literal(CANVAS_HANDOFF_PROTOCOL_VERSION),
  kind: z.literal(CANVAS_CHALLENGE_KIND),
  challengeId: z.string().regex(CANVAS_CHALLENGE_ID_REGEX),
  createdAt: z.string().min(1).max(80),
  sourceBinding: z.object({
    kind: z.enum(["directory", "managed", "none"]),
    path: z.string().max(4096).nullable(),
  }),
});

function validateStorageDir(
  raw: string,
  platform: "posix" | "win32",
): { ok: true; normalized: string } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, normalized: "" };
  if (trimmed.includes("\0")) return { ok: false, message: "存储目录不能包含空字符。" };
  if (UNC_PATH_RE.test(trimmed)) {
    return { ok: false, message: "不支持 UNC 网络路径作为画布存储目录。" };
  }
  if (TRAVERSAL_SEGMENT_RE.test(trimmed)) {
    return { ok: false, message: "存储目录不能包含 `..` 路径穿越段。" };
  }
  const isPosixAbs = trimmed.startsWith("/");
  const isWinAbs = WINDOWS_ABS_RE.test(trimmed);
  if (platform === "posix" && !isPosixAbs) {
    return { ok: false, message: "POSIX 宿主机要求自定义存储目录为 `/` 开头的绝对路径。" };
  }
  if (platform === "win32" && !isWinAbs) {
    return { ok: false, message: "Windows 宿主机要求自定义存储目录为带盘符的绝对路径。" };
  }
  if (POSIX_ROOT_ONLY_RE.test(trimmed) || WINDOWS_ROOT_ONLY_RE.test(trimmed)) {
    return { ok: false, message: "不能使用系统根目录作为画布存储目录。" };
  }
  return { ok: true, normalized: trimmed.replace(/[\\/]+$/, "") };
}

function resolveDefaultRoot(env: NodeJS.ProcessEnv, homedir: string): string {
  const paseoHome = env.PASEO_HOME?.trim() || path.join(homedir, ".paseo");
  return path.join(paseoHome, "canvas-data");
}

async function readChallenge(challengePath: string): Promise<z.infer<typeof challengeSchema> | null> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(challengePath);
  } catch {
    return null;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > CANVAS_CHALLENGE_MAX_BYTES) return null;
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(challengePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > CANVAS_CHALLENGE_MAX_BYTES) return null;
    const buffer = Buffer.alloc(opened.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
    if (bytesRead !== buffer.byteLength) return null;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    const parsed = challengeSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function ensureMigrationDirectory(dir: string): Promise<void> {
  const absolute = path.resolve(dir);
  const { root } = path.parse(absolute);
  let current = root;
  for (const segment of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    if (segment.toLowerCase() === ".git") throw new Error("画布交接快照不能位于 Git 检出目录。");
    current = path.join(current, segment);
    let stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!stat) {
      await fs.mkdir(current, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      stat = await fs.lstat(current);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("画布迁移目录不允许符号链接或非目录路径。");
    await fs.lstat(path.join(current, ".git")).then(() => {
      throw new Error("画布交接快照不能位于 Git 检出目录。");
    }, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
  if (path.relative(await fs.realpath(absolute), absolute) !== "") throw new Error("画布迁移目录真实路径不一致。");
}

async function writeAtomicPrivate(filePath: string, content: string): Promise<void> {
  const dir = path.dirname(filePath);
  if (Buffer.byteLength(content, "utf8") > CANVAS_HANDOFF_MAX_BYTES) {
    throw new Error(`画布交接快照超过 ${CANVAS_HANDOFF_MAX_BYTES} 字节上限。`);
  }
  const tempPath = path.join(dir, `.${path.basename(filePath)}.tmp-${crypto.randomUUID()}`);
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(tempPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync().catch(() => {});
    await handle.close();
    handle = null;
    try {
      await fs.rename(tempPath, filePath);
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      if (process.platform !== "win32" || (code !== "EEXIST" && code !== "EPERM" && code !== "EACCES")) {
        throw error;
      }
      await fs.unlink(filePath).catch(() => {});
      await fs.rename(tempPath, filePath);
    }
  } catch (error) {
    await handle?.close().catch(() => {});
    await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

export interface WriteTransitionHandoffInput {
  settings: CanvasTransitionSettingsRead;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  platform?: "posix" | "win32";
  now?: () => Date;
  processNonce?: string;
}

/**
 * Exports only the legacy Canvas settings scope (two switches preserving false, validated
 * absolute storageDir) and acknowledges the current takeover challenge nonce. Never reads
 * other plugin settings, host config files, or canvas data; never writes canvas data.
 */
export async function writeCanvasTransitionHandoff(
  input: WriteTransitionHandoffInput,
): Promise<CanvasHandoffSnapshotV1> {
  const env = input.env ?? process.env;
  const homedir = input.homedir ?? os.homedir();
  const platform = input.platform ?? (process.platform === "win32" ? "win32" : "posix");
  const defaultRoot = resolveDefaultRoot(env, homedir);
  const migrationDir = path.join(defaultRoot, CANVAS_TAKEOVER_DIR);
  await ensureMigrationDirectory(migrationDir);
  const challenge = await readChallenge(path.join(migrationDir, CANVAS_TAKEOVER_CHALLENGE_FILE));
  const acknowledgedChallengeId = challenge?.challengeId ?? null;
  // The public daemon plugin context does not expose the running bundle's source path.
  const sourcePath = UNRESOLVED_SOURCE_PATH;
  const now = input.now ?? (() => new Date());
  const processNonce = input.processNonce ?? `canvas-transition-${crypto.randomUUID()}`;

  let snapshot: CanvasHandoffSnapshotV1;
  if (input.settings.status !== "ready") {
    snapshot = {
      protocolVersion: CANVAS_HANDOFF_PROTOCOL_VERSION,
      kind: CANVAS_HANDOFF_KIND,
      status: "invalid",
      writerDisabled: true,
      sourceSettingsRevision: input.settings.revision,
      acknowledgedAt: now().toISOString(),
      acknowledgedChallengeId,
      sourcePath,
      processNonce,
      enableAgentTools: null,
      allowFolioStageAgents: null,
      storageDir: null,
      error: `插件设置读取失败：${input.settings.error}`.slice(0, 500),
    };
  } else {
    const storage = validateStorageDir(input.settings.values.storageDir, platform);
    if (!storage.ok) {
      snapshot = {
        protocolVersion: CANVAS_HANDOFF_PROTOCOL_VERSION,
        kind: CANVAS_HANDOFF_KIND,
        status: "invalid",
        writerDisabled: true,
        sourceSettingsRevision: input.settings.revision,
        acknowledgedAt: now().toISOString(),
        acknowledgedChallengeId,
        sourcePath,
        processNonce,
        enableAgentTools: null,
        allowFolioStageAgents: null,
        storageDir: null,
        error: `旧画布存储目录非法：${storage.message}`,
      };
    } else {
      snapshot = {
        protocolVersion: CANVAS_HANDOFF_PROTOCOL_VERSION,
        kind: CANVAS_HANDOFF_KIND,
        status: "ready",
        writerDisabled: true,
        sourceSettingsRevision: input.settings.revision,
        acknowledgedAt: now().toISOString(),
        acknowledgedChallengeId,
        sourcePath,
        processNonce,
        enableAgentTools: input.settings.values.enableAgentTools === true,
        allowFolioStageAgents: input.settings.values.allowFolioStageAgents === true,
        storageDir: storage.normalized,
      };
    }
  }
  await writeAtomicPrivate(
    path.join(migrationDir, CANVAS_HANDOFF_FILE),
    `${JSON.stringify(snapshot)}\n`,
  );
  return snapshot;
}
