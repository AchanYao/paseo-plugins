import crypto from "node:crypto";
import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  CANVAS_CHALLENGE_KIND,
  CANVAS_CHALLENGE_MAX_BYTES,
  CANVAS_HANDOFF_FILE,
  CANVAS_HANDOFF_MAX_BYTES,
  CANVAS_HANDOFF_PROTOCOL_VERSION,
  CANVAS_LEASE_KIND,
  CANVAS_LEASE_MAX_BYTES,
  CANVAS_OPERATOR_CHECK_COMMAND,
  CANVAS_ROOT_OWNER_FILE,
  CANVAS_ROOT_OWNER_KIND,
  CANVAS_ROOT_OWNER_MAX_BYTES,
  CANVAS_RUNTIME_DIR,
  CANVAS_TAKEOVER_CHALLENGE_FILE,
  CANVAS_TAKEOVER_DIR,
  CANVAS_WRITER_LEASE_FILE,
  canvasRootOwnerSchema,
  canvasHandoffPreviewSchema,
  canvasHandoffSnapshotSchema,
  canvasRuntimeStateSchema,
  canvasTakeoverChallengeSchema,
  canvasWriterLeaseSchema,
  folioCanvasRuntimeStateSub,
  folioCanvasRuntimeRefreshRpc,
  folioCanvasSettingsSchema,
  normalizeFolioCanvasSettings,
  validateCanvasStorageDir,
  type CanvasConflictPlugin,
  type CanvasEffectiveSettings,
  type CanvasHandoffPreview,
  type CanvasHandoffSnapshot,
  type CanvasRootOwner,
  type CanvasRuntimeState,
  type CanvasStoragePlatform,
  type CanvasTakeoverCandidate,
  type CanvasTakeoverChallenge,
  type CanvasTakeoverReason,
  type CanvasWriterLease,
  type FolioCanvasSettings,
} from "../shared/canvas-takeover.js";
import { readHostIdentity } from "./host.js";
import { checkPrivateDirectory } from "./canvas/private-directory.js";

const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CANVAS_PLUGIN_ID = "canvas";
const UNRESOLVED_SOURCE_PATH = "unresolved:canvas-slot";

type SourceDescriptor = {
  sourceKind: "none" | "directory" | "managed";
  configuredPath: string | null;
  binding: CanvasTakeoverChallenge["sourceBinding"];
  pathBinding: CanvasTakeoverCandidate["pathBinding"];
};

export type CanvasTakeoverSettingsRead =
  | { status: "ready"; revision: string; canvas?: unknown }
  | { status: "unavailable"; error: string };

export interface CanvasTakeoverControllerOptions {
  readSettings: () => Promise<CanvasTakeoverSettingsRead>;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  platform?: CanvasStoragePlatform;
  now?: () => Date;
  instanceId?: string;
  pid?: number;
  hostname?: string;
}

export interface CanvasStorageAccess {
  baseDir: string;
  storageRoot: string;
  isCustom: boolean;
  rootGeneration: string;
  settingsRevision: string;
  settingsGeneration: string;
  lease: CanvasWriterLease;
  effectiveSettings: CanvasEffectiveSettings;
}

export type CanvasStorageResolution =
  | ({ ok: true; state: "active"; runtimeState: CanvasRuntimeState } & Omit<
      CanvasStorageAccess,
      "effectiveSettings" | "lease"
    > & { lease: CanvasWriterLease; effectiveSettings: CanvasEffectiveSettings })
  | {
      ok: false;
      state: Exclude<CanvasRuntimeState["state"], "active"> | "active";
      reason: CanvasTakeoverReason;
      message: string;
      runtimeState: CanvasRuntimeState;
    };

export class CanvasTakeoverBlockedError extends Error {
  readonly reason: CanvasTakeoverReason;
  readonly runtimeState: CanvasRuntimeState;
  constructor(runtimeState: CanvasRuntimeState) {
    super(runtimeState.message || "画布写权不可用。");
    this.name = "CanvasTakeoverBlockedError";
    this.reason = runtimeState.reason;
    this.runtimeState = runtimeState;
  }
}

export interface CanvasTakeoverController {
  resolveStorage(paseo: unknown): Promise<CanvasStorageResolution>;
  withStorage<T>(paseo: unknown, action: (storage: CanvasStorageAccess) => Promise<T>): Promise<T>;
  getRuntimeState(paseo?: unknown): Promise<CanvasRuntimeState>;
  onSettingsChanged(paseo?: unknown): Promise<void>;
  refreshRuntime(paseo?: unknown): Promise<CanvasRuntimeState | null>;
  subscribeRuntime(listener: (state: CanvasRuntimeState) => void): () => void;
  stop(): Promise<void>;
}

type RawPluginEntry = { source?: unknown; path?: unknown; enabled?: unknown };

interface NormalizedPluginEntry {
  id: string;
  source: string;
  path: string | null;
  enabled: boolean;
}

interface ConfigPluginsResult {
  ok: boolean;
  entries?: Map<string, NormalizedPluginEntry>;
  error?: string;
}

interface SnapshotRead {
  present: boolean;
  valid: boolean;
  snapshot?: CanvasHandoffSnapshot;
  error?: string;
}

interface StoredJsonRead<T> {
  present: boolean;
  valid: boolean;
  value?: T;
  error?: string;
}

interface EvaluatedTakeover {
  runtime: CanvasRuntimeState;
  desiredStorage?: {
    storageRoot: string;
    isCustom: boolean;
    rootGeneration: string;
    settingsGeneration: string;
    settingsRevision: string;
    effectiveSettings: CanvasEffectiveSettings;
  };
  /** True when the runtime state is active and a write binding should be leased. */
  wantsLease: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hostPlatform(nodePlatform: NodeJS.Platform = process.platform): "posix" | "win32" {
  return nodePlatform === "win32" ? "win32" : "posix";
}

function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function resolvePaseoHome(env: NodeJS.ProcessEnv, homedir: string): string {
  return env.PASEO_HOME?.trim() || path.join(homedir, ".paseo");
}

function resolveDefaultCanvasDataDir(env: NodeJS.ProcessEnv, homedir: string): string {
  return path.join(resolvePaseoHome(env, homedir), "canvas-data");
}

function canonicalPathForCompare(value: string, platform: "posix" | "win32"): string {
  const resolved = path.resolve(value);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function pathLooksLikeCanvasPlugin(pluginPath: string | null): boolean {
  if (!pluginPath) return false;
  const segments = pluginPath.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) return false;
  const last = segments[segments.length - 1]?.toLowerCase() ?? "";
  if (last === "canvas" || last === "paseo-canvas") return true;
  const secondLast = segments[segments.length - 2]?.toLowerCase() ?? "";
  return secondLast === "plugins" && (last === "canvas" || last === "paseo-canvas");
}

function isManagedCanvasInstallPath(paseoHome: string, configuredPath: string): boolean {
  const pluginsRoot = path.join(paseoHome, "plugins");
  const relative = path.relative(pluginsRoot, path.resolve(configuredPath));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return false;
  const parts = relative.split(path.sep);
  if (parts.length < 3) return false;
  if (parts[0] !== CANVAS_PLUGIN_ID) return false;
  if (!UUID_SEGMENT_RE.test(parts[1] ?? "")) return false;
  return parts[2] === "checkout" || parts[2] === "node_modules";
}

function isAbsoluteAnyPlatform(value: string): boolean {
  return value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value);
}

function parseAckTimestamp(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

async function readPrivateJsonFile<T>(
  filePath: string,
  maxBytes: number,
  schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: unknown } },
): Promise<StoredJsonRead<T>> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    await checkPrivateDirectory(path.dirname(filePath), false);
    stat = await fs.lstat(filePath);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { present: false, valid: false };
    }
    return { present: true, valid: false, error: `无法检查文件：${errorMessage(error)}` };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { present: true, valid: false, error: "交接/锁文件类型非法（禁止符号链接与非普通文件）" };
  }
  if (stat.size > maxBytes) {
    return { present: true, valid: false, error: `文件超过 ${maxBytes} 字节上限` };
  }
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    handle = await fs.open(filePath, flags);
    const openedStat = await handle.stat();
    if (!openedStat.isFile() || openedStat.size > maxBytes) {
      return { present: true, valid: false, error: "打开对象与检查结果不一致或超过上限" };
    }
    const buffer = Buffer.alloc(openedStat.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, 0);
    if (bytesRead !== buffer.byteLength) {
      return { present: true, valid: false, error: "文件读取不完整" };
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    } catch {
      return { present: true, valid: false, error: "文件不是严格 UTF-8" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { present: true, valid: false, error: "文件不是合法 JSON" };
    }
    const result = schema.safeParse(parsed);
    if (!result.success) {
      return { present: true, valid: false, error: "文件未通过格式校验" };
    }
    return { present: true, valid: true, value: result.data };
  } catch (error) {
    return { present: true, valid: false, error: `无法读取文件：${errorMessage(error)}` };
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function writePrivateJsonAtomic(filePath: string, value: unknown, maxBytes: number): Promise<void> {
  const dir = path.dirname(filePath);
  await checkPrivateDirectory(dir, true);
  const serialized = `${JSON.stringify(value)}\n`;
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > maxBytes) {
    throw new Error(`写入内容超过 ${maxBytes} 字节上限`);
  }
  const tempPath = path.join(dir, `.${path.basename(filePath)}.tmp-${crypto.randomUUID()}`);
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
  try {
    handle = await fs.open(tempPath, "wx", 0o600);
    await handle.writeFile(serialized, "utf8");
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

async function createPrivateJsonExclusive(
  filePath: string,
  value: unknown,
  maxBytes: number,
): Promise<"created" | "exists"> {
  const dir = path.dirname(filePath);
  await checkPrivateDirectory(dir, true);
  const serialized = `${JSON.stringify(value)}\n`;
  const bytes = Buffer.byteLength(serialized, "utf8");
  if (bytes > maxBytes) {
    throw new Error(`写入内容超过 ${maxBytes} 字节上限`);
  }
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(filePath, "wx", 0o600);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (code === "EEXIST") return "exists";
    throw error;
  }
  try {
    await handle.writeFile(serialized, "utf8");
    await handle.sync().catch(() => {});
    await handle.close();
    return "created";
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.unlink(filePath).catch(() => {});
    throw error;
  }
}

function rootInstallIdForHost(hostId: string): string {
  return sha256(`canvas-install:v1:${hostId}`);
}

async function hasLegacyCanvasData(defaultRoot: string): Promise<boolean> {
  let entries: string[];
  try {
    await checkPrivateDirectory(defaultRoot, false);
    entries = await fs.readdir(defaultRoot);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false;
    // Unreadable data root cannot prove a clean install.
    return true;
  }
  return entries.some((entry) => entry !== CANVAS_TAKEOVER_DIR && entry !== CANVAS_RUNTIME_DIR);
}

function normalizePluginEntries(plugins: Record<string, RawPluginEntry>): Map<string, NormalizedPluginEntry> {
  const map = new Map<string, NormalizedPluginEntry>();
  for (const [id, raw] of Object.entries(plugins)) {
    if (!raw || typeof raw !== "object") continue;
    const source = typeof raw.source === "string" ? raw.source : "unknown";
    const pluginPath = typeof raw.path === "string" && raw.path.trim() ? raw.path : null;
    const enabled = raw.enabled !== false;
    map.set(id, { id, source, path: pluginPath, enabled });
  }
  return map;
}

async function readConfigPlugins(paseo: unknown): Promise<ConfigPluginsResult> {
  const holder = paseo as { config?: { get?: () => Promise<unknown> } } | null | undefined;
  const get = holder?.config?.get;
  if (typeof get !== "function") {
    return { ok: false, error: "public config.get() 不可用" };
  }
  try {
    const response = await get.call(holder?.config);
    const config = (response as { config?: unknown } | null)?.config;
    const plugins = (config as { plugins?: unknown } | null)?.plugins;
    if (plugins === undefined || plugins === null) {
      return { ok: true, entries: new Map() };
    }
    if (typeof plugins !== "object" || Array.isArray(plugins)) {
      return { ok: false, error: "config.plugins 结构非法" };
    }
    return { ok: true, entries: normalizePluginEntries(plugins as Record<string, RawPluginEntry>) };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

function baseEffectiveSettings(
  defaultRoot: string,
  overrides: Partial<CanvasEffectiveSettings> = {},
): CanvasEffectiveSettings {
  return {
    enableAgentTools: false,
    allowFolioStageAgents: false,
    storageDir: "",
    storageRoot: defaultRoot,
    isCustom: false,
    storageError: null,
    ...overrides,
  };
}

function resolveSavedStorage(
  storageDir: string,
  defaultRoot: string,
  platform: "posix" | "win32",
): { ok: true; storageRoot: string; isCustom: boolean; effectiveStorageDir: string } | { ok: false; error: string } {
  const validation = validateCanvasStorageDir(storageDir, platform);
  if (!validation.ok) return { ok: false, error: validation.message };
  if (!validation.isCustom) {
    return { ok: true, storageRoot: defaultRoot, isCustom: false, effectiveStorageDir: "" };
  }
  if (!isAbsoluteAnyPlatform(validation.normalized)) {
    return { ok: false, error: "自定义存储目录必须是绝对路径。" };
  }
  return {
    ok: true,
    storageRoot: path.resolve(validation.normalized),
    isCustom: true,
    effectiveStorageDir: validation.normalized,
  };
}

function rootGenerationFor(storageRoot: string, platform: "posix" | "win32"): string {
  return sha256(`canvas-root:v1:${platform}:${canonicalPathForCompare(storageRoot, platform)}`);
}

function settingsGenerationFor(input: {
  revision: string;
  canvas: FolioCanvasSettings;
  storageDirNormalized: string;
}): string {
  return sha256(
    JSON.stringify({
      v: 1,
      revision: input.revision,
      mode: input.canvas.mode,
      enableAgentTools: input.canvas.enableAgentTools ?? null,
      allowFolioStageAgents: input.canvas.allowFolioStageAgents ?? null,
      storageDir: input.storageDirNormalized,
      takeoverSourceKind: input.canvas.takeoverSourceKind ?? null,
      takeoverSourcePath: input.canvas.takeoverSourcePath ?? null,
      takeoverChallengeId: input.canvas.takeoverChallengeId ?? null,
    }),
  );
}

function createController(options: CanvasTakeoverControllerOptions): CanvasTakeoverController {
  const env = options.env ?? process.env;
  const homedir = options.homedir ?? os.homedir();
  const platform: "posix" | "win32" =
    options.platform && options.platform !== "any" ? options.platform : hostPlatform(process.platform);
  const now = options.now ?? (() => new Date());
  const instanceId = options.instanceId ?? `canvas-writer-${crypto.randomUUID()}`;
  const pid = options.pid ?? process.pid;
  const hostname = options.hostname ?? os.hostname();

  const paseoHome = resolvePaseoHome(env, homedir);
  const defaultRoot = resolveDefaultCanvasDataDir(env, homedir);
  const migrationDir = path.join(defaultRoot, CANVAS_TAKEOVER_DIR);
  const handoffPath = path.join(migrationDir, CANVAS_HANDOFF_FILE);
  const challengePath = path.join(migrationDir, CANVAS_TAKEOVER_CHALLENGE_FILE);
  const rootOwnerPath = path.join(migrationDir, CANVAS_ROOT_OWNER_FILE);

  let sealed = false;
  let storageEpoch = 0;
  let stopPromise: Promise<void> | null = null;
  let inFlight = 0;
  let currentLease: CanvasWriterLease | null = null;
  let pendingRelease = false;
  let leaseQueue: Promise<unknown> = Promise.resolve();
  let lastPaseo: unknown = null;
  let lastRuntimeState: CanvasRuntimeState | null = null;
  let lastRuntimeSignature = "";
  const runtimeListeners = new Set<(state: CanvasRuntimeState) => void>();
  const drainWaiters: Array<() => void> = [];

  function withLeaseLock<T>(action: () => Promise<T>): Promise<T> {
    const run = leaseQueue.then(action, action);
    leaseQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function waitForDrain(): Promise<void> {
    if (inFlight === 0) return Promise.resolve();
    return new Promise((resolve) => {
      drainWaiters.push(resolve);
    });
  }

  function wakeDrainWaitersIfIdle(): void {
    if (inFlight !== 0) return;
    for (const resolve of drainWaiters.splice(0)) resolve();
  }

  function publishRuntime(state: CanvasRuntimeState): void {
    lastRuntimeState = state;
    const signature = JSON.stringify(state);
    if (signature === lastRuntimeSignature) return;
    lastRuntimeSignature = signature;
    for (const listener of Array.from(runtimeListeners)) {
      try {
        listener(state);
      } catch {
        // Listener failures never affect writer policy.
      }
    }
  }

  async function readSnapshot(): Promise<SnapshotRead> {
    const read = await readPrivateJsonFile<CanvasHandoffSnapshot>(
      handoffPath,
      CANVAS_HANDOFF_MAX_BYTES,
      canvasHandoffSnapshotSchema,
    );
    if (!read.present) return { present: false, valid: false };
    if (!read.valid || !read.value) {
      return { present: true, valid: false, error: read.error ?? "交接快照格式非法" };
    }
    return { present: true, valid: true, snapshot: read.value };
  }

  async function readChallenge(): Promise<StoredJsonRead<CanvasTakeoverChallenge>> {
    return readPrivateJsonFile<CanvasTakeoverChallenge>(
      challengePath,
      CANVAS_CHALLENGE_MAX_BYTES,
      canvasTakeoverChallengeSchema,
    );
  }

  async function ensureChallenge(
    binding: CanvasTakeoverChallenge["sourceBinding"],
    rejectChallengeId: string | null = null,
  ): Promise<CanvasTakeoverChallenge> {
    const existing = await readChallenge();
    if (
      existing.present &&
      existing.valid &&
      existing.value &&
      existing.value.sourceBinding.kind === binding.kind &&
      existing.value.sourceBinding.path === binding.path &&
      (!rejectChallengeId || existing.value.challengeId !== rejectChallengeId)
    ) {
      return existing.value;
    }
    const challenge: CanvasTakeoverChallenge = {
      protocolVersion: CANVAS_HANDOFF_PROTOCOL_VERSION,
      kind: CANVAS_CHALLENGE_KIND,
      challengeId: crypto.randomUUID(),
      createdAt: now().toISOString(),
      sourceBinding: binding,
    };
    await writePrivateJsonAtomic(challengePath, challenge, CANVAS_CHALLENGE_MAX_BYTES);
    return challenge;
  }

  async function readRootOwner(): Promise<StoredJsonRead<CanvasRootOwner>> {
    return readPrivateJsonFile<CanvasRootOwner>(
      rootOwnerPath,
      CANVAS_ROOT_OWNER_MAX_BYTES,
      canvasRootOwnerSchema,
    );
  }

  function validatesRootOwner(owner: CanvasRootOwner, hostId: string): boolean {
    return (
      hostId !== "" &&
      owner.hostId === hostId &&
      owner.installId === rootInstallIdForHost(hostId) &&
      owner.rootGeneration === rootGenerationFor(defaultRoot, platform) &&
      canonicalPathForCompare(owner.storageRoot, platform) ===
        canonicalPathForCompare(defaultRoot, platform)
    );
  }

  async function ensureRootOwnedByHost(
    hostId: string,
  ): Promise<{ ok: true; owner: CanvasRootOwner } | { ok: false; error: string }> {
    if (!hostId) {
      return { ok: false, error: "无法从宿主读取稳定的安装身份，未建立画布根目录归属。" };
    }
    const existing = await readRootOwner();
    if (existing.present) {
      if (!existing.valid || !existing.value) {
        return { ok: false, error: existing.error ?? "画布根目录归属标记损坏或非法。" };
      }
      if (!validatesRootOwner(existing.value, hostId)) {
        return { ok: false, error: "画布根目录归属标记与当前宿主/安装不匹配。" };
      }
      return { ok: true, owner: existing.value };
    }
    const owner: CanvasRootOwner = {
      protocolVersion: CANVAS_HANDOFF_PROTOCOL_VERSION,
      kind: CANVAS_ROOT_OWNER_KIND,
      hostId,
      installId: rootInstallIdForHost(hostId),
      storageRoot: defaultRoot,
      rootGeneration: rootGenerationFor(defaultRoot, platform),
      claimedAt: now().toISOString(),
    };
    let created: "created" | "exists";
    try {
      created = await createPrivateJsonExclusive(rootOwnerPath, owner, CANVAS_ROOT_OWNER_MAX_BYTES);
    } catch (error) {
      return { ok: false, error: `无法写入画布根目录归属标记：${errorMessage(error)}` };
    }
    if (created === "created") return { ok: true, owner };
    const reread = await readRootOwner();
    if (!reread.present || !reread.valid || !reread.value) {
      return { ok: false, error: reread.error ?? "并发写入的画布根目录归属标记非法。" };
    }
    if (!validatesRootOwner(reread.value, hostId)) {
      return { ok: false, error: "画布根目录归属标记与当前宿主/安装不匹配。" };
    }
    return { ok: true, owner: reread.value };
  }

  async function readLeaseAt(storageRoot: string): Promise<StoredJsonRead<CanvasWriterLease>> {
    return readPrivateJsonFile<CanvasWriterLease>(
      path.join(storageRoot, CANVAS_RUNTIME_DIR, CANVAS_WRITER_LEASE_FILE),
      CANVAS_LEASE_MAX_BYTES,
      canvasWriterLeaseSchema,
    );
  }

  function leaseSummary(lease: CanvasWriterLease | null): CanvasRuntimeState["lease"] {
    if (!lease) return null;
    return {
      ownerInstanceId: lease.ownerInstanceId,
      storageRoot: lease.storageRoot,
      rootGeneration: lease.rootGeneration,
      settingsRevision: lease.settingsRevision,
      acquiredAt: lease.acquiredAt,
    };
  }

  function isOwnLease(lease: CanvasWriterLease): boolean {
    return currentLease !== null && lease.ownerInstanceId === currentLease.ownerInstanceId && lease.writerEpoch === currentLease.writerEpoch;
  }

  function leaseMatchesBinding(
    lease: CanvasWriterLease,
    binding: { storageRoot: string; rootGeneration: string; settingsRevision: string; settingsGeneration: string },
  ): boolean {
    return (
      lease.storageRoot === binding.storageRoot &&
      lease.rootGeneration === binding.rootGeneration &&
      lease.settingsRevision === binding.settingsRevision &&
      lease.settingsGeneration === binding.settingsGeneration &&
      lease.ownerInstanceId === instanceId
    );
  }

  function leaseLost(storageRoot: string, settings: CanvasEffectiveSettings): EvaluatedTakeover | null {
    if (currentLease?.storageRoot !== storageRoot) return null;
    return { wantsLease: false, runtime: makeRuntime({
      state: "legacy_canvas_active", reason: "writer_lease_conflict", canWrite: false,
      message: "当前画布写权租约已丢失，已隔离写入。", effectiveSettings: settings,
    }) };
  }

  async function releaseOwnedLeaseLocked(): Promise<void> {
    const lease = currentLease;
    if (!lease) return;
    const leasePath = path.join(lease.storageRoot, CANVAS_RUNTIME_DIR, CANVAS_WRITER_LEASE_FILE);
    const existing = await readLeaseAt(lease.storageRoot);
    if (!existing.present) {
      currentLease = null;
      return;
    }
    if (existing.valid && existing.value && isOwnLease(existing.value)) {
      await fs.unlink(leasePath).catch(() => {});
      currentLease = null;
      return;
    }
    // Never delete a lease owned by another writer or malformed content.
    currentLease = null;
  }

  async function acquireLeaseLocked(
    binding: { storageRoot: string; rootGeneration: string; settingsRevision: string; settingsGeneration: string; effectiveSettings: CanvasEffectiveSettings },
  ): Promise<{ ok: true; lease: CanvasWriterLease } | { ok: false; reason: "writer_lease_conflict"; error?: string }> {
    if (sealed) {
      return { ok: false, reason: "writer_lease_conflict", error: "controller stopped" };
    }
    const runtimeDir = path.join(binding.storageRoot, CANVAS_RUNTIME_DIR);
    try {
      await checkPrivateDirectory(runtimeDir, true);
    } catch (error) {
      return { ok: false, reason: "writer_lease_conflict", error: errorMessage(error) };
    }
    const leasePath = path.join(runtimeDir, CANVAS_WRITER_LEASE_FILE);
    const existing = await readLeaseAt(binding.storageRoot);
    if (existing.present) {
      return { ok: false, reason: "writer_lease_conflict", error: existing.error ?? "lease exists" };
    }
    const lease: CanvasWriterLease = {
      protocolVersion: CANVAS_HANDOFF_PROTOCOL_VERSION,
      kind: CANVAS_LEASE_KIND,
      ownerInstanceId: instanceId,
      writerEpoch: crypto.randomUUID(),
      pid,
      hostname,
      storageRoot: binding.storageRoot,
      rootGeneration: binding.rootGeneration,
      settingsRevision: binding.settingsRevision,
      settingsGeneration: binding.settingsGeneration,
      acquiredAt: now().toISOString(),
    };
    let handle: Awaited<ReturnType<typeof fs.open>> | null = null;
    try {
      handle = await fs.open(leasePath, "wx", 0o600);
      await handle.writeFile(`${JSON.stringify(lease)}\n`, "utf8");
      await handle.sync().catch(() => {});
      await handle.close();
      handle = null;
      currentLease = lease;
      return { ok: true, lease };
    } catch (error) {
      await handle?.close().catch(() => {});
      return { ok: false, reason: "writer_lease_conflict", error: errorMessage(error) };
    }
  }

  function buildHandoffPreview(input: {
    snapshotRead: SnapshotRead;
    challenge: CanvasTakeoverChallenge | null;
    expectedChallengeId: string | null;
    expectedChallengeCreatedAt: string | null;
    expectedSourcePath: string | null;
    sourceKind: CanvasHandoffPreview["sourceKind"];
  }): CanvasHandoffPreview | null {
    const { snapshotRead } = input;
    if (!snapshotRead.present) return null;
    if (!snapshotRead.valid || !snapshotRead.snapshot) {
      return canvasHandoffPreviewSchema.parse({
        status: "invalid",
        sourceSettingsRevision: "",
        enableAgentTools: null,
        allowFolioStageAgents: null,
        storageDir: null,
        storageRoot: null,
        acknowledgedAt: "",
        acknowledgedChallengeId: null,
        sourcePath: "",
        sourceKind: "unknown",
        pathVerified: null,
        freshness: "invalid",
        fresh: false,
        error: snapshotRead.error ?? "交接快照格式非法",
      });
    }
    const snapshot = snapshotRead.snapshot;
    const ackDate = parseAckTimestamp(snapshot.acknowledgedAt);
    let storageError: string | null = null;
    let storageRoot: string | null = null;
    if (snapshot.status === "ready" && snapshot.storageDir !== null) {
      const resolved = resolveSavedStorage(snapshot.storageDir, defaultRoot, platform);
      if (resolved.ok) {
        storageRoot = resolved.storageRoot;
      } else {
        storageError = resolved.error;
      }
    }
    const pathVerified =
      input.sourceKind !== "unknown" && input.expectedSourcePath && snapshot.sourcePath !== UNRESOLVED_SOURCE_PATH
        ? canonicalPathForCompare(snapshot.sourcePath, platform) === canonicalPathForCompare(input.expectedSourcePath, platform)
        : null;

    const expectedChallengeId = input.expectedChallengeId ?? input.challenge?.challengeId ?? null;
    const challengeCreatedAt = input.expectedChallengeCreatedAt ?? input.challenge?.createdAt ?? null;
    const challengeCreatedMs = challengeCreatedAt ? parseAckTimestamp(challengeCreatedAt) : null;

    let freshness: CanvasHandoffPreview["freshness"];
    if (snapshot.status === "invalid" || storageError) {
      freshness = "invalid";
    } else if (!expectedChallengeId) {
      freshness = "unacknowledged";
    } else if (snapshot.acknowledgedChallengeId !== expectedChallengeId) {
      freshness = "stale";
    } else if (ackDate === null || (challengeCreatedMs !== null && ackDate < challengeCreatedMs)) {
      freshness = "stale";
    } else if (pathVerified === false) {
      freshness = "stale";
    } else {
      freshness = "fresh";
    }
    const fresh = freshness === "fresh" && snapshot.status === "ready" && !storageError;
    return canvasHandoffPreviewSchema.parse({
      status: snapshot.status,
      sourceSettingsRevision: snapshot.sourceSettingsRevision,
      enableAgentTools: snapshot.enableAgentTools,
      allowFolioStageAgents: snapshot.allowFolioStageAgents,
      storageDir: snapshot.storageDir,
      storageRoot,
      acknowledgedAt: snapshot.acknowledgedAt,
      acknowledgedChallengeId: snapshot.acknowledgedChallengeId,
      sourcePath: snapshot.sourcePath,
      sourceKind: input.sourceKind,
      pathVerified,
      freshness,
      fresh,
      error: storageError ?? snapshot.error ?? null,
    });
  }

  function makeRuntime(input: {
    state: CanvasRuntimeState["state"];
    reason: CanvasTakeoverReason;
    message: string;
    canWrite: boolean;
    canConfirmTakeover?: boolean;
    effectiveSettings: CanvasEffectiveSettings;
    conflictPlugins?: CanvasConflictPlugin[];
    handoffPreview?: CanvasHandoffPreview | null;
    candidate?: CanvasTakeoverCandidate | null;
    lease?: CanvasWriterLease | null;
  }): CanvasRuntimeState {
    return canvasRuntimeStateSchema.parse({
      state: input.state,
      reason: input.reason,
      message: input.message,
      canWrite: input.canWrite,
      canConfirmTakeover: input.canConfirmTakeover ?? false,
      effectiveSettings: input.effectiveSettings,
      conflictPlugins: input.conflictPlugins ?? [],
      handoffPreview: input.handoffPreview ?? null,
      candidate: input.candidate ?? null,
      lease: leaseSummary(input.lease ?? null),
      updatedAt: now().toISOString(),
    });
  }

  function conflictEntry(entry: NormalizedPluginEntry): CanvasConflictPlugin {
    return { id: entry.id, source: entry.source, path: entry.path, enabled: entry.enabled };
  }

  function sourceDescriptor(input: {
    canvasEntry: NormalizedPluginEntry | undefined;
    platform: "posix" | "win32";
  }): SourceDescriptor {
    const entry = input.canvasEntry;
    if (!entry) {
      return {
        sourceKind: "none",
        configuredPath: null,
        binding: { kind: "none", path: null },
        pathBinding: "not_applicable",
      };
    }
    if (!entry.path) {
      const kind = entry.source === "directory" ? "directory" : "managed";
      return { sourceKind: kind, configuredPath: null, binding: { kind, path: null }, pathBinding: "unverified_managed_source" };
    }
    const resolved = path.resolve(entry.path);
    if (entry.source !== "directory") {
      return {
        sourceKind: "managed",
        configuredPath: resolved,
        binding: { kind: "managed", path: resolved },
        pathBinding: "unverified_managed_source",
      };
    }
    if (isManagedCanvasInstallPath(paseoHome, resolved)) {
      return {
        sourceKind: "managed",
        configuredPath: resolved,
        binding: { kind: "managed", path: resolved },
        pathBinding: "verified_managed_path",
      };
    }
    return {
      sourceKind: "directory",
      configuredPath: resolved,
      binding: { kind: "directory", path: resolved },
      pathBinding: "verified_directory_path",
    };
  }

  function verifiedActiveTransition(input: {
    canvas: FolioCanvasSettings;
    preview: CanvasHandoffPreview | null;
    source: SourceDescriptor;
  }): boolean {
    if (!input.preview || !input.preview.fresh || input.preview.status !== "ready") return false;
    if (!input.canvas.takeoverChallengeId || input.canvas.takeoverOperatorChecked !== true) return false;
    if (input.preview.acknowledgedChallengeId !== input.canvas.takeoverChallengeId) return false;
    const savedKind = input.canvas.takeoverSourceKind;
    if (savedKind === "new_install") return false;
    if (savedKind === "directory" || savedKind === "managed") {
      if (input.preview.pathVerified === false) return false;
      if (input.source.sourceKind === "none") {
        return savedKind === "managed" && !input.canvas.takeoverSourcePath;
      }
      if (input.source.sourceKind !== savedKind) return false;
      const pinned = input.canvas.takeoverSourcePath;
      const configured = input.source.configuredPath;
      if (!configured) return pinned === UNRESOLVED_SOURCE_PATH;
      return Boolean(pinned && canonicalPathForCompare(configured, platform) === canonicalPathForCompare(pinned, platform));
    }
    return false;
  }

  function savedTransitionPreview(
    canvas: FolioCanvasSettings,
    source: SourceDescriptor,
    snapshotRead: SnapshotRead,
  ): CanvasHandoffPreview | null {
    const kind =
      canvas.takeoverSourceKind === "directory"
        ? "directory"
        : canvas.takeoverSourceKind === "managed"
          ? "managed"
          : source.sourceKind === "none"
            ? "unknown"
            : source.sourceKind;
    return buildHandoffPreview({
      snapshotRead,
      challenge: null,
      expectedChallengeId: canvas.takeoverChallengeId ?? null,
      expectedChallengeCreatedAt: null,
      expectedSourcePath: source.configuredPath,
      sourceKind: kind,
    });
  }

  function confirmedTransitionCandidate(
    source: SourceDescriptor, challenge: CanvasTakeoverChallenge, preview: CanvasHandoffPreview,
  ): CanvasTakeoverCandidate {
    return {
      kind: source.sourceKind === "directory" ? "directory_upgrade" : "managed_upgrade",
      sourceKind: source.sourceKind,
      pathBinding: source.pathBinding,
      configuredSourcePath: source.configuredPath ?? UNRESOLVED_SOURCE_PATH,
      configEvidence: "authoritative",
      requiresFreshAcknowledgement: false,
      requiresOperatorCheck: true,
      operatorCheckCommand: CANVAS_OPERATOR_CHECK_COMMAND,
      canConfirm: true,
      challengeId: challenge.challengeId,
      handoff: preview,
      message: `过渡版已确认本次交接挑战。请运行 \`${CANVAS_OPERATOR_CHECK_COMMAND}\` 核对原槽位来源、修订和运行状态后确认接管。`,
      steps: [
        `运行 ${CANVAS_OPERATOR_CHECK_COMMAND}，确认原槽位过渡版正在运行且没有其他旧写者`,
        "核对原目录与两个开关（关闭状态保留）",
        "勾选操作员核对并确认接管",
      ],
    };
  }

  function disabledSlotCandidate(
    challenge: CanvasTakeoverChallenge,
    preview: CanvasHandoffPreview | null,
    source: ReturnType<typeof sourceDescriptor>,
  ): CanvasTakeoverCandidate {
    return {
      kind: "disabled_slot",
      sourceKind: source.sourceKind,
      pathBinding: source.pathBinding,
      configEvidence: "authoritative",
      requiresFreshAcknowledgement: true,
      requiresOperatorCheck: true,
      operatorCheckCommand: CANVAS_OPERATOR_CHECK_COMMAND,
      canConfirm: false,
      challengeId: challenge.challengeId,
      handoff: preview,
      message:
        "Canvas 槽位处于停用态；停用槽换包不能证明过渡版运行或排空。请启用/重载同槽过渡版，或用 paseo plugin ls canvas 核对后再确认。",
      steps: [
        `在宿主中启用或重载原槽位过渡版 Canvas（${CANVAS_OPERATOR_CHECK_COMMAND} 确认 running）`,
        "过渡版读取当前设置并确认本次新鲜挑战快照",
        "回到此处核对交接内容后确认接管",
      ],
    };
  }

  function transitionPendingCandidate(input: {
    challenge: CanvasTakeoverChallenge;
    preview: CanvasHandoffPreview | null;
    source: ReturnType<typeof sourceDescriptor>;
    snapshotRead: SnapshotRead;
  }): { candidate: CanvasTakeoverCandidate; reason: CanvasTakeoverReason } {
    const snapshotMissing = !input.snapshotRead.present;
    const snapshotInvalid =
      input.snapshotRead.present &&
      (!input.snapshotRead.valid || input.preview?.status === "invalid");
    const reason: CanvasTakeoverReason = snapshotMissing
      ? "transition_snapshot_missing"
      : snapshotInvalid
        ? "transition_snapshot_invalid"
        : "transition_acknowledgement_stale";
    return {
      reason,
      candidate: {
        kind: snapshotInvalid ? "transition_invalid" : "transition_pending_ack",
        sourceKind: input.source.sourceKind,
        pathBinding: input.source.pathBinding,
        configEvidence: "authoritative",
        requiresFreshAcknowledgement: true,
        requiresOperatorCheck: false,
        operatorCheckCommand: CANVAS_OPERATOR_CHECK_COMMAND,
        canConfirm: false,
        challengeId: input.challenge.challengeId,
        handoff: input.preview,
        message: snapshotMissing
          ? "Canvas 槽位已配置但尚未收到过渡版交接快照；请在同槽替换为过渡版并重载。"
          : snapshotInvalid
            ? "交接快照损坏或非法，无法确认旧设置；请在过渡版中重载并核对，或人工核对原目录与开关。"
            : input.preview?.pathVerified === false
              ? "交接快照来源路径与当前配置路径不一致；请重载当前槽位过渡版生成新鲜确认。"
              : "交接快照尚未确认本次挑战（旧 revision/旧快照/重放均不可用）；请重载过渡版 Canvas 生成新鲜确认。",
        steps: [
          "在宿主原槽位保留无写过渡版 Canvas 并重新加载（paseo plugin reload canvas）",
          `运行 ${CANVAS_OPERATOR_CHECK_COMMAND} 确认 running`,
          "查看本页是否出现新鲜交接确认",
        ],
      },
    };
  }

  async function evaluate(paseo: unknown): Promise<EvaluatedTakeover> {
    let settingsRead: CanvasTakeoverSettingsRead;
    try {
      settingsRead = await options.readSettings();
    } catch (error) {
      settingsRead = { status: "unavailable", error: errorMessage(error) };
    }
    if (settingsRead.status !== "ready") {
      const runtime = makeRuntime({
        state: "takeover_confirmation_required",
        reason: "folio_settings_unavailable",
        message: `无法读取 Folio 设置（${settingsRead.error}），已隔离画布写入。`,
        canWrite: false,
        effectiveSettings: baseEffectiveSettings(defaultRoot),
      });
      return { runtime, wantsLease: false };
    }

    let canvas: FolioCanvasSettings;
    if (settingsRead.canvas === undefined || settingsRead.canvas === null) {
      canvas = normalizeFolioCanvasSettings({});
    } else {
      const parsed = folioCanvasSettingsSchema.safeParse(settingsRead.canvas);
      if (!parsed.success) {
        const runtime = makeRuntime({
          state: "takeover_confirmation_required",
          reason: "handoff_settings_invalid",
          message: "Folio Canvas 设置格式非法，已隔离画布写入；请在设置页核对后保存。",
          canWrite: false,
          effectiveSettings: baseEffectiveSettings(defaultRoot),
        });
        return { runtime, wantsLease: false };
      }
      canvas = parsed.data;
    }

    const revision = settingsRead.revision;
    const config = await readConfigPlugins(paseo);
    const snapshotRead = await readSnapshot();
    const canvasEntry = config.ok ? config.entries?.get(CANVAS_PLUGIN_ID) : undefined;
    const namedConflicts = config.ok
      ? Array.from(config.entries?.values() ?? []).filter(
          (entry) =>
            entry.id !== CANVAS_PLUGIN_ID && entry.enabled && pathLooksLikeCanvasPlugin(entry.path),
        )
      : [];
    const canvasLikeEntries = config.ok
      ? Array.from(config.entries?.values() ?? []).filter(
          (entry) => entry.id === CANVAS_PLUGIN_ID || pathLooksLikeCanvasPlugin(entry.path),
        )
      : [];
    const source = config.ok
      ? sourceDescriptor({ canvasEntry, platform })
      : {
          sourceKind: "none" as const,
          configuredPath: null,
          binding: { kind: "none" as const, path: null },
          pathBinding: "unverified_managed_source" as const,
        };

    // Disabling Folio's writer must not erase the evidence required to turn it back on.
    const hasCanvasLikeEntry = canvasLikeEntries.length > 0;
    const legacyData = await hasLegacyCanvasData(defaultRoot);
    const rootOwnerRead = await readRootOwner();
    const hostId = (await readHostIdentity(paseo)).hostId ?? "";
    const rootOwnerMatches = rootOwnerRead.valid && !!rootOwnerRead.value && validatesRootOwner(rootOwnerRead.value, hostId);
    const rootOwnerUnknown = rootOwnerRead.present && !rootOwnerMatches;
    const cleanEmptyRoot = !rootOwnerRead.present && !hasCanvasLikeEntry && !legacyData && !snapshotRead.present;
    const ownedNewInstallRoot = rootOwnerMatches && !hasCanvasLikeEntry && !snapshotRead.present;
    const savedPreview = savedTransitionPreview(canvas, source, snapshotRead);
    const savedProof = verifiedActiveTransition({ canvas, preview: savedPreview, source });
    const ungatedRoot = cleanEmptyRoot || ownedNewInstallRoot || (!hasCanvasLikeEntry && savedProof);

    // ---- mode: disabled ----
    if (canvas.mode === "disabled" && (canvasEntry || namedConflicts.length > 0 || (config.ok && ungatedRoot))) {
      const resolved = resolveSavedStorage(canvas.storageDir, defaultRoot, platform);
      const effective = baseEffectiveSettings(defaultRoot, {
        storageDir: resolved.ok ? resolved.effectiveStorageDir : canvas.storageDir,
        storageRoot: resolved.ok ? resolved.storageRoot : defaultRoot,
        isCustom: resolved.ok ? resolved.isCustom : false,
        storageError: resolved.ok ? null : resolved.error,
      });
      if (namedConflicts.length > 0) {
        const runtime = makeRuntime({
          state: "legacy_canvas_active",
          reason: "legacy_canvas_active",
          message: "检测到其他活跃的 Canvas 路径插件；已隔离合并画布写入与贡献。",
          canWrite: false,
          effectiveSettings: effective,
          conflictPlugins: namedConflicts.map(conflictEntry),
        });
        return { runtime, wantsLease: false };
      }
      if (config.ok && canvasEntry) {
        if (!savedProof) {
          const challenge = await ensureChallenge(
            source.binding,
            canvas.takeoverChallengeId ?? null,
          ).catch(() => null);
          if (!challenge) {
            const runtime = makeRuntime({
              state: "takeover_confirmation_required",
              reason: "transition_snapshot_invalid",
              message: "无法写入根私有接管挑战文件，已失败关闭；请检查画布默认数据目录权限与符号链接。",
              canWrite: false,
              effectiveSettings: effective,
            });
            return { runtime, wantsLease: false };
          }
          const preview = buildHandoffPreview({
            snapshotRead,
            challenge,
            expectedChallengeId: challenge.challengeId,
            expectedChallengeCreatedAt: challenge.createdAt,
            expectedSourcePath: source.configuredPath,
            sourceKind: source.sourceKind === "none" ? "unknown" : source.sourceKind,
          });
          if (!canvasEntry.enabled) {
            const candidate = disabledSlotCandidate(challenge, preview, source);
            const runtime = makeRuntime({
              state: "disabled",
              reason: "legacy_canvas_disabled_transition_stale",
              message: candidate.message,
              canWrite: false,
              canConfirmTakeover: false,
              effectiveSettings: effective,
              handoffPreview: preview,
              candidate,
            });
            return { runtime, wantsLease: false };
          }
          if (preview?.fresh && preview.status === "ready") {
            const candidate = confirmedTransitionCandidate(source, challenge, preview);
            const runtime = makeRuntime({
              state: "disabled",
              reason: "takeover_unconfirmed",
              message: candidate.message,
              canWrite: false,
              canConfirmTakeover: true,
              effectiveSettings: effective,
              handoffPreview: preview,
              candidate,
            });
            return { runtime, wantsLease: false };
          }
          const pending = transitionPendingCandidate({ challenge, preview, source, snapshotRead });
          const runtime = makeRuntime({
            state: "disabled",
            reason: pending.reason,
            message: pending.candidate.message,
            canWrite: false,
            canConfirmTakeover: false,
            effectiveSettings: effective,
            handoffPreview: preview,
            candidate: pending.candidate,
          });
          return { runtime, wantsLease: false };
        }
        const runtime = makeRuntime({
          state: "disabled",
          reason: "canvas_disabled",
          message: "Canvas 已在 Folio 设置中停用。",
          canWrite: false,
          effectiveSettings: effective,
          handoffPreview: savedPreview,
          candidate: {
            kind: "disabled",
            sourceKind: source.sourceKind,
            pathBinding: source.pathBinding,
            configEvidence: "authoritative",
            requiresFreshAcknowledgement: false,
            requiresOperatorCheck: false,
            operatorCheckCommand: CANVAS_OPERATOR_CHECK_COMMAND,
            canConfirm: false,
            challengeId: canvas.takeoverChallengeId ?? null,
            handoff: savedPreview,
            message: "Canvas 已停用；旧 Canvas 槽位的当前同槽过渡接管证据仍新鲜，可在设置中重新启用。",
            steps: [],
          },
        });
        return { runtime, wantsLease: false };
      }
      const runtime = makeRuntime({
        state: "disabled",
        reason: "canvas_disabled",
        message: "Canvas 已在 Folio 设置中停用。",
        canWrite: false,
        effectiveSettings: effective,
        candidate: {
          kind: "disabled",
          sourceKind: source.sourceKind,
          pathBinding: source.pathBinding,
          configEvidence: config.ok ? "authoritative" : "unavailable",
          requiresFreshAcknowledgement: false,
          requiresOperatorCheck: false,
          operatorCheckCommand: CANVAS_OPERATOR_CHECK_COMMAND,
          canConfirm: false,
          challengeId: null,
          handoff: null,
          message: "Canvas 已停用；可在设置中重新启用。",
          steps: [],
        },
      });
      return { runtime, wantsLease: false };
    }

    // ---- config.get unavailable: no evidence ----
    if (!config.ok) {
      if (canvas.mode === "active") {
        // First activation may be explicitly gated by operator-verified absence or a fresh
        // snapshot plus operator check; normal active writes still require fresh config evidence
        // unless one of those explicit first-activation attestations was saved.
        const activePreview = buildHandoffPreview({
          snapshotRead,
          challenge: null,
          expectedChallengeId: canvas.takeoverChallengeId ?? null,
          expectedChallengeCreatedAt: null,
          expectedSourcePath: canvas.takeoverSourcePath ?? null,
          sourceKind: canvas.takeoverSourceKind === "managed" ? "managed" : canvas.takeoverSourceKind === "directory" ? "directory" : "unknown",
        });
        const operatorAbsence =
          canvas.takeoverSourceKind === "new_install" && canvas.takeoverOperatorConfirmedAbsence === true &&
          (cleanEmptyRoot || ownedNewInstallRoot);
        const operatorTransition =
          canvas.takeoverOperatorChecked === true &&
          activePreview !== null &&
          activePreview.fresh &&
          activePreview.status === "ready" &&
          (canvas.takeoverChallengeId ?? "") === (activePreview.acknowledgedChallengeId ?? "");
        if (!operatorAbsence && !operatorTransition) {
          const runtime = makeRuntime({
            state: "legacy_canvas_active",
            reason: "config_unavailable",
            message: `无法读取宿主插件配置（${config.error ?? "未知错误"}）以确认单写者，已隔离画布写入。请用 \`${CANVAS_OPERATOR_CHECK_COMMAND}\` 核对后重试。`,
            canWrite: false,
            effectiveSettings: baseEffectiveSettings(defaultRoot),
            handoffPreview: activePreview,
          });
          return { runtime, wantsLease: false };
        }
        // Fall through to active-mode validation below with operator attestation recorded.
      } else {
        // unconfigured with unavailable config: cannot auto-confirm clean install; operator check gates it.
        const challenge = await ensureChallenge(source.binding, canvas.takeoverChallengeId ?? null).catch(() => null);
        const preview = buildHandoffPreview({
          snapshotRead,
          challenge,
          expectedChallengeId: challenge?.challengeId ?? null,
          expectedChallengeCreatedAt: challenge?.createdAt ?? null,
          expectedSourcePath: source.configuredPath,
          sourceKind: source.sourceKind === "none" ? "unknown" : source.sourceKind,
        });
        let candidate: CanvasTakeoverCandidate;
        let reason: CanvasTakeoverReason = "config_unavailable";
        const freshUpgrade =
          preview !== null && preview.fresh && preview.status === "ready" && preview.acknowledgedChallengeId !== null;
        if (freshUpgrade) {
          candidate = {
            kind: "managed_upgrade",
            sourceKind: source.sourceKind,
            pathBinding: "unverified_managed_source",
            configEvidence: "unavailable",
            requiresFreshAcknowledgement: false,
            requiresOperatorCheck: true,
            operatorCheckCommand: CANVAS_OPERATOR_CHECK_COMMAND,
            canConfirm: true,
            challengeId: challenge?.challengeId ?? null,
            handoff: preview,
            message: `无法读取宿主插件配置以自动核对来源路径；交接挑战已确认，但请先运行 \`${CANVAS_OPERATOR_CHECK_COMMAND}\` 核对过渡版正在运行且无其他旧写者。`,
            steps: [
              `运行 ${CANVAS_OPERATOR_CHECK_COMMAND}，确认 Canvas 为过渡版且 running`,
              "确认没有其他活跃旧 Canvas 写者",
              "勾选操作员核对并确认接管",
            ],
          };
        } else {
          candidate = {
            kind: "new_install_unverified",
            sourceKind: "none",
            pathBinding: "not_applicable",
            configEvidence: "unavailable",
            requiresFreshAcknowledgement: snapshotRead.present,
            requiresOperatorCheck: true,
            operatorCheckCommand: CANVAS_OPERATOR_CHECK_COMMAND,
            canConfirm: cleanEmptyRoot || ownedNewInstallRoot,
            challengeId: challenge?.challengeId ?? null,
            handoff: preview,
            message: snapshotRead.present
              ? `无法读取宿主插件配置且存在交接快照；请运行 \`${CANVAS_OPERATOR_CHECK_COMMAND}\` 核对过渡版并重新加载以获取新鲜确认。`
              : `无法读取宿主插件配置（${config.error ?? "未知错误"}）；首次启用前请运行 \`${CANVAS_OPERATOR_CHECK_COMMAND}\` 明确核对未安装旧 Canvas，并勾选操作员确认。`,
            steps: [
              `运行 ${CANVAS_OPERATOR_CHECK_COMMAND}，确认没有旧 Canvas 安装或运行`,
              "勾选操作员已核对不存在旧安装并确认",
            ],
          };
          if (snapshotRead.present) reason = "transition_acknowledgement_stale";
        }
        const runtime = makeRuntime({
          state: "takeover_confirmation_required",
          reason,
          message: candidate.message,
          canWrite: false,
          canConfirmTakeover: candidate.canConfirm,
          effectiveSettings: baseEffectiveSettings(defaultRoot),
          handoffPreview: preview,
          candidate,
        });
        return { runtime, wantsLease: false };
      }
    }

    const activeCanvasEntry = canvasEntry && canvasEntry.enabled ? canvasEntry : undefined;
    const previewForActiveSource = buildHandoffPreview({
      snapshotRead,
      challenge: null,
      expectedChallengeId: canvas.mode === "active" ? canvas.takeoverChallengeId ?? null : null,
      expectedChallengeCreatedAt: null,
      expectedSourcePath:
        canvas.mode === "active"
          ? source.configuredPath ?? canvas.takeoverSourcePath ?? null
          : source.configuredPath,
      sourceKind:
        canvas.mode === "active"
          ? canvas.takeoverSourceKind === "directory"
            ? "directory"
            : canvas.takeoverSourceKind === "managed"
              ? "managed"
              : source.sourceKind === "none"
                ? "unknown"
                : source.sourceKind
          : source.sourceKind === "none"
            ? "unknown"
            : source.sourceKind,
    });

    const activeTransitionVerified = canvas.mode === "active" && savedProof;

    const activeLegacyConflict =
      namedConflicts.length > 0 ||
      (activeCanvasEntry !== undefined && !activeTransitionVerified && canvas.mode === "active");

    if (activeLegacyConflict) {
      const conflicts = [
        ...namedConflicts.map(conflictEntry),
        ...(activeCanvasEntry && (canvas.mode === "active" ? !activeTransitionVerified : false)
          ? [conflictEntry(activeCanvasEntry)]
          : []),
      ];
      const runtime = makeRuntime({
        state: "legacy_canvas_active",
        reason: "legacy_canvas_active",
        message:
          "检测到活跃旧 Canvas 安装或路径冲突；合并画布保持只读隔离，直到旧写者停用并被同槽过渡版替换。",
        canWrite: false,
        effectiveSettings: baseEffectiveSettings(defaultRoot),
        conflictPlugins: conflicts,
        handoffPreview: previewForActiveSource,
      });
      return { runtime, wantsLease: false };
    }

    // A disabled slot is still a discovered old installation: mode "active" alone never
    // authorizes writes without saved current same-slot transition proof plus fresh path/ack.
    if (
      canvas.mode === "active" &&
      canvasEntry !== undefined &&
      !canvasEntry.enabled &&
      !activeTransitionVerified
    ) {
      const challenge = await ensureChallenge(
        source.binding,
        canvas.takeoverChallengeId ?? null,
      ).catch(() => null);
      if (!challenge) {
        const runtime = makeRuntime({
          state: "takeover_confirmation_required",
          reason: "transition_snapshot_invalid",
          message: "无法写入根私有接管挑战文件，已失败关闭；请检查画布默认数据目录权限与符号链接。",
          canWrite: false,
          effectiveSettings: baseEffectiveSettings(defaultRoot),
        });
        return { runtime, wantsLease: false };
      }
      const preview = buildHandoffPreview({
        snapshotRead,
        challenge,
        expectedChallengeId: challenge.challengeId,
        expectedChallengeCreatedAt: challenge.createdAt,
        expectedSourcePath: source.configuredPath,
        sourceKind: source.sourceKind === "none" ? "unknown" : source.sourceKind,
      });
      const candidate = disabledSlotCandidate(challenge, preview, source);
      const runtime = makeRuntime({
        state: "takeover_confirmation_required",
        reason: "legacy_canvas_disabled_transition_stale",
        message: candidate.message,
        canWrite: false,
        canConfirmTakeover: false,
        effectiveSettings: baseEffectiveSettings(defaultRoot),
        conflictPlugins: [conflictEntry(canvasEntry)],
        handoffPreview: preview,
        candidate,
      });
      return { runtime, wantsLease: false };
    }

    // ---- mode: active ----
    if (cleanEmptyRoot && canvas.mode !== "disabled") {
      const claimed = await ensureRootOwnedByHost(hostId);
      if (!claimed.ok) {
        const runtime = makeRuntime({
          state: "takeover_confirmation_required",
          reason: "new_install_unverified",
          message: `无法建立画布根目录的全新安装归属（${claimed.error}），已失败关闭。`,
          canWrite: false,
          effectiveSettings: baseEffectiveSettings(defaultRoot),
        });
        return { runtime, wantsLease: false };
      }
    }

    if (canvas.mode === "active" && (!config.ok || canvasEntry || ungatedRoot)) {
      if (typeof canvas.enableAgentTools !== "boolean" || typeof canvas.allowFolioStageAgents !== "boolean") {
        const runtime = makeRuntime({
          state: "takeover_confirmation_required",
          reason: "handoff_settings_invalid",
          message: "Canvas 激活设置缺少明确开关值，已失败关闭；请在设置页重新确认保存。",
          canWrite: false,
          effectiveSettings: baseEffectiveSettings(defaultRoot),
          handoffPreview: previewForActiveSource,
        });
        return { runtime, wantsLease: false };
      }
      const resolved = resolveSavedStorage(canvas.storageDir, defaultRoot, platform);
      if (!resolved.ok) {
        const runtime = makeRuntime({
          state: "takeover_confirmation_required",
          reason: "storage_dir_invalid",
          message: `画布存储目录非法（${resolved.error}），已失败关闭；请在设置页修正为绝对专用目录。`,
          canWrite: false,
          effectiveSettings: baseEffectiveSettings(defaultRoot, {
            storageDir: canvas.storageDir,
            storageError: resolved.error,
          }),
          handoffPreview: previewForActiveSource,
        });
        return { runtime, wantsLease: false };
      }
      const effective = baseEffectiveSettings(defaultRoot, {
        enableAgentTools: canvas.enableAgentTools,
        allowFolioStageAgents: canvas.allowFolioStageAgents,
        storageDir: resolved.effectiveStorageDir,
        storageRoot: resolved.storageRoot,
        isCustom: resolved.isCustom,
      });
      const rootGen = rootGenerationFor(resolved.storageRoot, platform);
      const settingsGen = settingsGenerationFor({
        revision,
        canvas,
        storageDirNormalized: resolved.effectiveStorageDir,
      });
      const desired = {
        storageRoot: resolved.storageRoot,
        isCustom: resolved.isCustom,
        rootGeneration: rootGen,
        settingsGeneration: settingsGen,
        settingsRevision: revision,
        effectiveSettings: effective,
      };

      const leaseRead = await readLeaseAt(resolved.storageRoot);
      if (leaseRead.present) {
        if (!leaseRead.valid || !leaseRead.value) {
          const runtime = makeRuntime({
            state: "legacy_canvas_active",
            reason: "writer_lease_conflict",
            message: "画布写权租约损坏或非法，已隔离写入；需人工确认旧实例退出后清理租约。",
            canWrite: false,
            effectiveSettings: effective,
            handoffPreview: previewForActiveSource,
          });
          return { runtime, wantsLease: false };
        }
        const fileLease = leaseRead.value;
        const ownsFileLease =
          fileLease.ownerInstanceId === instanceId &&
          currentLease !== null &&
          fileLease.writerEpoch === currentLease.writerEpoch;
        if (!ownsFileLease) {
          const runtime = makeRuntime({
            state: "legacy_canvas_active",
            reason: "writer_lease_conflict",
            message: "另一 Canvas 写者持有同一存储根租约，已隔离写入；不会按 PID/TTL 抢占。",
            canWrite: false,
            effectiveSettings: effective,
            handoffPreview: previewForActiveSource,
            lease: fileLease,
          });
          return { runtime, wantsLease: false };
        }
        if (!leaseMatchesBinding(fileLease, desired)) {
          // Binding changed (settings/root generation). Must drain before releasing old lease.
          if (inFlight > 0) {
            const runtime = makeRuntime({
              state: "active",
              reason: "lease_rebind_draining",
              message: "画布设置/存储根已变化，等待在途写入排空后换绑写权租约。",
              canWrite: false,
              effectiveSettings: effective,
              handoffPreview: previewForActiveSource,
              lease: fileLease,
            });
            return { runtime, wantsLease: false };
          }
          const runtime = makeRuntime({
            state: "active",
            reason: "none",
            message: "画布写者已激活。",
            canWrite: true,
            effectiveSettings: effective,
            handoffPreview: previewForActiveSource,
            candidate: activeCandidate(canvas, source, previewForActiveSource, "already_active"),
            lease: fileLease,
          });
          return { runtime, wantsLease: true, desiredStorage: desired };
        }
        const runtime = makeRuntime({
          state: "active",
          reason: "none",
          message: "画布写者已激活。",
          canWrite: true,
          effectiveSettings: effective,
          handoffPreview: previewForActiveSource,
          candidate: activeCandidate(canvas, source, previewForActiveSource, "already_active"),
          lease: fileLease,
        });
        return { runtime, wantsLease: true, desiredStorage: desired };
      }

      // No lease file on disk: writable if no rebind drain is pending.
      const lost = leaseLost(resolved.storageRoot, effective);
      if (lost) return lost;
      if (currentLease && !leaseMatchesBinding(currentLease, desired) && inFlight > 0) {
        const runtime = makeRuntime({
          state: "active",
          reason: "lease_rebind_draining",
          message: "画布设置/存储根已变化，等待在途写入排空后换绑写权租约。",
          canWrite: false,
          effectiveSettings: effective,
          handoffPreview: previewForActiveSource,
          lease: currentLease,
        });
        return { runtime, wantsLease: false };
      }
      const runtime = makeRuntime({
        state: "active",
        reason: "none",
        message: "画布写者已激活。",
        canWrite: true,
        effectiveSettings: effective,
        handoffPreview: previewForActiveSource,
        candidate: activeCandidate(canvas, source, previewForActiveSource, "already_active"),
        lease: currentLease,
      });
      return { runtime, wantsLease: true, desiredStorage: desired };
    }

    // ---- fresh install or unconfirmed takeover ----
    if (cleanEmptyRoot || ownedNewInstallRoot) {
      const effective = baseEffectiveSettings(defaultRoot, {
        enableAgentTools: true,
        allowFolioStageAgents: true,
        storageDir: "",
        storageRoot: defaultRoot,
        isCustom: false,
      });
      const rootGen = rootGenerationFor(defaultRoot, platform);
      const desired = {
        storageRoot: defaultRoot,
        isCustom: false,
        rootGeneration: rootGen,
        settingsGeneration: settingsGenerationFor({ revision, canvas, storageDirNormalized: "" }),
        settingsRevision: revision,
        effectiveSettings: effective,
      };
      const leaseRead = await readLeaseAt(defaultRoot);
      if (!leaseRead.present) {
        const lost = leaseLost(defaultRoot, effective);
        if (lost) return lost;
      }
      if (leaseRead.present) {
        if (!leaseRead.valid || !leaseRead.value || currentLease === null || !isOwnLease(leaseRead.value)) {
          const runtime = makeRuntime({
            state: "legacy_canvas_active",
            reason: "writer_lease_conflict",
            message: "检测到其他写者或残留租约，已隔离写入；不会按 PID/TTL 抢占。",
            canWrite: false,
            effectiveSettings: effective,
            lease: leaseRead.valid ? leaseRead.value ?? null : null,
          });
          return { runtime, wantsLease: false };
        }
      }
      const lease = leaseRead.valid ? leaseRead.value ?? null : currentLease;
      if (currentLease && !leaseMatchesBinding(currentLease, desired) && inFlight > 0) {
        const runtime = makeRuntime({
          state: "active",
          reason: "lease_rebind_draining",
          message: "Canvas 设置变化，等待在途写入排空后换绑写权租约。",
          canWrite: false,
          effectiveSettings: effective,
          lease: currentLease,
        });
        return { runtime, wantsLease: false };
      }
      const runtime = makeRuntime({
        state: "active",
        reason: "none",
        message: "全新安装：Canvas 默认启用。",
        canWrite: true,
        effectiveSettings: effective,
        candidate: {
          kind: "new_install",
          sourceKind: "none",
          pathBinding: "not_applicable",
          configEvidence: "authoritative",
          requiresFreshAcknowledgement: false,
          requiresOperatorCheck: false,
          operatorCheckCommand: CANVAS_OPERATOR_CHECK_COMMAND,
          canConfirm: false,
          challengeId: null,
          handoff: null,
          message: "全新安装：未发现旧 Canvas 安装、旧数据或交接快照，Canvas 默认启用。",
          steps: [],
        },
        lease,
      });
      return { runtime, wantsLease: true, desiredStorage: desired };
    }
    if (rootOwnerUnknown && !hasCanvasLikeEntry && !snapshotRead.present && !legacyData) {
      const runtime = makeRuntime({
        state: "takeover_confirmation_required",
        reason: "new_install_unverified",
        message:
          "画布默认存储根存在无法归属当前宿主/安装的根目录标记，已隔离写入；请核对目录后完成新鲜交接或人工确认。",
        canWrite: false,
        effectiveSettings: baseEffectiveSettings(defaultRoot),
      });
      return { runtime, wantsLease: false };
    }

    // Upgrade/takeover path: always requires a fresh challenge acknowledgement from the
    // transition package's current process (or explicit operator gate when config unavailable).
    const challenge = await ensureChallenge(source.binding, canvas.takeoverChallengeId ?? null).catch(
      () => null,
    );
    if (!challenge) {
      const runtime = makeRuntime({
        state: "takeover_confirmation_required",
        reason: "transition_snapshot_invalid",
        message: "无法写入根私有接管挑战文件，已失败关闭；请检查画布默认数据目录权限与符号链接。",
        canWrite: false,
        effectiveSettings: baseEffectiveSettings(defaultRoot),
      });
      return { runtime, wantsLease: false };
    }
    const preview = buildHandoffPreview({
      snapshotRead,
      challenge,
      expectedChallengeId: challenge.challengeId,
      expectedChallengeCreatedAt: challenge.createdAt,
      expectedSourcePath: source.configuredPath,
      sourceKind: source.sourceKind === "none" ? "unknown" : source.sourceKind,
    });
    const effective = baseEffectiveSettings(defaultRoot);

    const freshReady = preview !== null && preview.fresh && preview.status === "ready";

    let reason: CanvasTakeoverReason;
    let candidate: CanvasTakeoverCandidate;

    if (canvasEntry && !canvasEntry.enabled) {
      reason = "legacy_canvas_disabled_transition_stale";
      candidate = {
        kind: "disabled_slot",
        sourceKind: source.sourceKind,
        pathBinding: source.pathBinding,
        configEvidence: "authoritative",
        requiresFreshAcknowledgement: true,
        requiresOperatorCheck: true,
        operatorCheckCommand: CANVAS_OPERATOR_CHECK_COMMAND,
        canConfirm: false,
        challengeId: challenge.challengeId,
        handoff: preview,
        message:
          "Canvas 槽位处于停用态；停用槽换包不能证明过渡版运行或排空。请启用/重载同槽过渡版，或用 paseo plugin ls canvas 核对后再确认。",
        steps: [
          `在宿主中启用或重载原槽位过渡版 Canvas（${CANVAS_OPERATOR_CHECK_COMMAND} 确认 running）`,
          "过渡版读取当前设置并确认本次新鲜挑战快照",
          "回到此处核对交接内容后确认接管",
        ],
      };
    } else if (activeCanvasEntry) {
      if (!snapshotRead.present) {
        // An enabled canvas slot with no transition handoff snapshot cannot prove the
        // zero-writer package is installed/running; treat it as an active legacy writer.
        const legacyRuntime = makeRuntime({
          state: "legacy_canvas_active",
          reason: "legacy_canvas_active",
          message:
            "检测到活跃 Canvas 槽位但无过渡版交接快照；按旧写者隔离，直到同槽替换为无写过渡版并重载。",
          canWrite: false,
          effectiveSettings: effective,
          conflictPlugins: [conflictEntry(activeCanvasEntry)],
          handoffPreview: preview,
          candidate: {
            kind: "legacy_active",
            sourceKind: source.sourceKind,
            pathBinding: source.pathBinding,
            configEvidence: "authoritative",
            requiresFreshAcknowledgement: true,
            requiresOperatorCheck: true,
            operatorCheckCommand: CANVAS_OPERATOR_CHECK_COMMAND,
            canConfirm: false,
            challengeId: challenge.challengeId,
            handoff: preview,
            message:
              "活跃 Canvas 槽位没有无写过渡版交接快照，按旧写者隔离。请在原槽位替换为过渡版并重载，核对 paseo plugin ls canvas。",
            steps: [
              "在原槽位按宿主升级流程替换为无写过渡版 Canvas",
              `重载并运行 ${CANVAS_OPERATOR_CHECK_COMMAND} 确认 running`,
              "收到本次挑战的新鲜交接后再确认接管",
            ],
          },
        });
        return { runtime: legacyRuntime, wantsLease: false };
      }
      if (freshReady) {
        reason = "takeover_unconfirmed";
        candidate = confirmedTransitionCandidate(source, challenge, preview);
      } else {
        const snapshotMissing = !snapshotRead.present;
        const snapshotInvalid = snapshotRead.present && (!snapshotRead.valid || preview?.status === "invalid");
        reason = snapshotMissing
          ? "transition_snapshot_missing"
          : snapshotInvalid
            ? "transition_snapshot_invalid"
            : "transition_acknowledgement_stale";
        candidate = {
          kind: snapshotInvalid ? "transition_invalid" : "transition_pending_ack",
          sourceKind: source.sourceKind,
          pathBinding: source.pathBinding,
          configEvidence: "authoritative",
          requiresFreshAcknowledgement: true,
          requiresOperatorCheck: false,
          operatorCheckCommand: CANVAS_OPERATOR_CHECK_COMMAND,
          canConfirm: false,
          challengeId: challenge.challengeId,
          handoff: preview,
          message: snapshotMissing
            ? "Canvas 槽位已配置但尚未收到过渡版交接快照；请在同槽替换为过渡版并重载。"
            : snapshotInvalid
              ? "交接快照损坏或非法，无法确认旧设置；请在过渡版中重载并核对，或人工核对原目录与开关。"
              : preview?.pathVerified === false
                ? "交接快照来源路径与当前配置路径不一致；请重载当前槽位过渡版生成新鲜确认。"
                : "交接快照尚未确认本次挑战（旧 revision/旧快照/重放均不可用）；请重载过渡版 Canvas 生成新鲜确认。",
          steps: [
            "在宿主原槽位保留无写过渡版 Canvas 并重新加载（paseo plugin reload canvas）",
            `运行 ${CANVAS_OPERATOR_CHECK_COMMAND} 确认 running`,
            "查看本页是否出现新鲜交接确认",
          ],
        };
      }
    } else {
      // No configured canvas entry, but legacy data/snapshot (or persisted challenge) exists.
      const freshUpgrade = freshReady;
      if (freshUpgrade) {
        reason = "takeover_unconfirmed";
        candidate = {
          kind: "managed_upgrade",
          sourceKind: "managed",
          pathBinding: "unverified_managed_source",
          configEvidence: "authoritative",
          requiresFreshAcknowledgement: false,
          requiresOperatorCheck: true,
          operatorCheckCommand: CANVAS_OPERATOR_CHECK_COMMAND,
          canConfirm: true,
          challengeId: challenge.challengeId,
          handoff: preview,
          message: `配置投影中无 canvas 条目但存在旧数据/交接；快照已确认本次挑战，公开配置无法证明受管来源路径，请运行 \`${CANVAS_OPERATOR_CHECK_COMMAND}\` 核对后确认。`,
          steps: [
            `运行 ${CANVAS_OPERATOR_CHECK_COMMAND}，确认过渡版与受管来源/修订`,
            "确认没有其他旧 Canvas 写者且目录/开关如预期",
            "勾选操作员核对并确认接管",
          ],
        };
      } else {
        reason = legacyData ? "legacy_canvas_data_without_ack" : "transition_snapshot_missing";
        candidate = {
          kind: "managed_upgrade",
          sourceKind: "managed",
          pathBinding: "unverified_managed_source",
          configEvidence: "authoritative",
          requiresFreshAcknowledgement: true,
          requiresOperatorCheck: true,
          operatorCheckCommand: CANVAS_OPERATOR_CHECK_COMMAND,
          canConfirm: false,
          challengeId: challenge.challengeId,
          handoff: preview,
          message:
            "发现旧 Canvas 数据但配置投影中没有 canvas 条目；受管/自定义路径无法自动证明，请用 paseo plugin ls canvas 核对过渡版并完成新鲜确认。",
          steps: [
            `运行 ${CANVAS_OPERATOR_CHECK_COMMAND}，确认旧 Canvas 已换为无写过渡版`,
            "重新加载过渡版以确认本次挑战快照",
            "核对旧目录与开关后确认接管",
          ],
        };
      }
    }

    const runtime = makeRuntime({
      state: "takeover_confirmation_required",
      reason,
      message: candidate.message,
      canWrite: false,
      canConfirmTakeover: candidate.canConfirm,
      effectiveSettings: effective,
      handoffPreview: preview,
      candidate,
    });
    return { runtime, wantsLease: false };
  }

  function activeCandidate(
    canvas: FolioCanvasSettings,
    source: ReturnType<typeof sourceDescriptor>,
    preview: CanvasHandoffPreview | null,
    kind: "already_active",
  ): CanvasTakeoverCandidate {
    return {
      kind,
      sourceKind: source.sourceKind,
      pathBinding: source.pathBinding,
      configEvidence: "authoritative",
      requiresFreshAcknowledgement: false,
      requiresOperatorCheck: false,
      operatorCheckCommand: CANVAS_OPERATOR_CHECK_COMMAND,
      canConfirm: false,
      challengeId: canvas.takeoverChallengeId ?? null,
      handoff: preview,
      message: "画布写者已激活。",
      steps: [],
    };
  }

  async function ensureLeaseFor(
    evaluated: EvaluatedTakeover, epoch: number, reserve: boolean,
  ): Promise<
    | { ok: true; lease: CanvasWriterLease; desired: NonNullable<EvaluatedTakeover["desiredStorage"]> }
    | { ok: false; runtime: CanvasRuntimeState }
  > {
    const desired = evaluated.desiredStorage;
    if (!desired) {
      return { ok: false, runtime: evaluated.runtime };
    }
    return withLeaseLock(async () => {
      const blocked = () => ({ ok: false as const, runtime: makeRuntime({
        state: "active", reason: "lease_rebind_draining", message: "画布设置已更新或写者正在停止，未取得写权。",
        canWrite: false, effectiveSettings: desired.effectiveSettings,
      }) });
      const admit = (lease: CanvasWriterLease) => {
        if (sealed || epoch !== storageEpoch || pendingRelease) return blocked();
        if (reserve) inFlight += 1;
        return { ok: true as const, lease, desired };
      };
      if (sealed || epoch !== storageEpoch || pendingRelease) return blocked();

      if (currentLease) {
        const sameBinding = leaseMatchesBinding(currentLease, desired);
        const existing = await readLeaseAt(desired.storageRoot);
        if (sameBinding && existing.present && existing.valid && existing.value && isOwnLease(existing.value)) {
          return admit(existing.value);
        }
        if (sameBinding) {
          // Loss of the lease invalidates already-open registrations even when no competitor
          // has claimed the path yet. Reacquisition is a separate subsequent admission.
          if (inFlight > 0) pendingRelease = true;
          currentLease = null;
          return {
            ok: false as const,
            runtime: makeRuntime({
              state: "legacy_canvas_active",
              reason: "writer_lease_conflict",
              message: "画布写权租约丢失、被替换或损坏，已隔离写入；不会按 PID/TTL 抢占。",
              canWrite: false,
              effectiveSettings: desired.effectiveSettings,
              lease: existing.valid ? existing.value ?? null : null,
            }),
          };
        }
        // Binding changed or file missing: drain other in-flight writes before releasing.
        if (inFlight > 0) {
          pendingRelease = true;
          return {
            ok: false as const,
            runtime: makeRuntime({
              state: "active",
              reason: "lease_rebind_draining",
              message: "画布设置/存储根已变化，等待在途写入排空后换绑写权租约。",
              canWrite: false,
              effectiveSettings: desired.effectiveSettings,
              lease: currentLease,
            }),
          };
        }
        await releaseOwnedLeaseLocked();
        pendingRelease = false;
      }

      // No current lease (or just released): acquire atomically; existing file is a competitor.
      const acquired = await acquireLeaseLocked(desired);
      if (!acquired.ok) {
        const existing = await readLeaseAt(desired.storageRoot);
        return {
          ok: false as const,
          runtime: makeRuntime({
            state: "legacy_canvas_active",
            reason: "writer_lease_conflict",
            message: "无法取得画布写权租约（已有其他写者或僵尸锁）：不会按 PID/TTL 抢占。",
            canWrite: false,
            effectiveSettings: desired.effectiveSettings,
            lease: existing.valid ? existing.value ?? null : null,
          }),
        };
      }
      return admit(acquired.lease);
    });
  }

  async function releaseLeaseIfIdle(): Promise<void> {
    if (inFlight > 0) {
      pendingRelease = true;
      return;
    }
    await withLeaseLock(async () => {
      if (inFlight > 0) {
        pendingRelease = true;
        return;
      }
      await releaseOwnedLeaseLocked();
      pendingRelease = false;
    });
  }

  async function resolveStorageInternal(paseo: unknown, reserve = false): Promise<CanvasStorageResolution> {
    if (paseo) lastPaseo = paseo;
    const epoch = storageEpoch;
    if (sealed) {
      const runtime =
        lastRuntimeState ??
        makeRuntime({
          state: "takeover_confirmation_required",
          reason: "writer_lease_conflict",
          message: "Canvas 写者正在停止，已封新写。",
          canWrite: false,
          effectiveSettings: baseEffectiveSettings(defaultRoot),
        });
      return {
        ok: false,
        state: runtime.state,
        reason: runtime.reason,
        message: runtime.message,
        runtimeState: runtime,
      };
    }
    const evaluated = await evaluate(paseo);
    if (!evaluated.wantsLease || evaluated.runtime.state !== "active" || !evaluated.desiredStorage) {
      if (epoch === storageEpoch && !sealed) {
        publishRuntime(evaluated.runtime);
        if (currentLease) await releaseLeaseIfIdle();
      }
      return {
        ok: false,
        state: evaluated.runtime.state,
        reason: evaluated.runtime.reason,
        message: evaluated.runtime.message,
        runtimeState: evaluated.runtime,
      };
    }
    if (!evaluated.runtime.canWrite && evaluated.runtime.reason === "lease_rebind_draining") {
      publishRuntime(evaluated.runtime);
      return {
        ok: false,
        state: evaluated.runtime.state,
        reason: evaluated.runtime.reason,
        message: evaluated.runtime.message,
        runtimeState: evaluated.runtime,
      };
    }
    const leaseResult = await ensureLeaseFor(evaluated, epoch, reserve);
    if (!leaseResult.ok) {
      if (epoch === storageEpoch && !sealed) publishRuntime(leaseResult.runtime);
      return {
        ok: false,
        state: leaseResult.runtime.state,
        reason: leaseResult.runtime.reason,
        message: leaseResult.runtime.message,
        runtimeState: leaseResult.runtime,
      };
    }
    const desired = leaseResult.desired;
    const runtime = makeRuntime({
      state: "active",
      reason: "none",
      message: "画布写者已激活。",
      canWrite: true,
      effectiveSettings: desired.effectiveSettings,
      handoffPreview: evaluated.runtime.handoffPreview,
      candidate: evaluated.runtime.candidate,
      lease: leaseResult.lease,
    });
    if (epoch === storageEpoch && !sealed) publishRuntime(runtime);
    return {
      ok: true,
      state: "active",
      baseDir: desired.storageRoot,
      storageRoot: desired.storageRoot,
      isCustom: desired.isCustom,
      rootGeneration: desired.rootGeneration,
      settingsRevision: desired.settingsRevision,
      settingsGeneration: desired.settingsGeneration,
      lease: leaseResult.lease,
      effectiveSettings: desired.effectiveSettings,
      runtimeState: runtime,
    };
  }

  const controller: CanvasTakeoverController = {
    async resolveStorage(paseo: unknown): Promise<CanvasStorageResolution> {
      return resolveStorageInternal(paseo);
    },

    async withStorage<T>(paseo: unknown, action: (storage: CanvasStorageAccess) => Promise<T>): Promise<T> {
      const epoch = storageEpoch;
      const resolved = await resolveStorageInternal(paseo, true);
      if (!resolved.ok) {
        throw new CanvasTakeoverBlockedError(resolved.runtimeState);
      }
      try {
        if (sealed || epoch !== storageEpoch) throw new CanvasTakeoverBlockedError(makeRuntime({
          state: "active", reason: "lease_rebind_draining", message: "画布设置已更新或写者正在停止，未执行。",
          canWrite: false, effectiveSettings: resolved.effectiveSettings,
        }));
        const access: CanvasStorageAccess = {
          baseDir: resolved.baseDir,
          storageRoot: resolved.storageRoot,
          isCustom: resolved.isCustom,
          rootGeneration: resolved.rootGeneration,
          settingsRevision: resolved.settingsRevision,
          settingsGeneration: resolved.settingsGeneration,
          lease: resolved.lease,
          effectiveSettings: resolved.effectiveSettings,
        };
        return await action(access);
      } finally {
        inFlight -= 1;
        if (inFlight === 0) {
          wakeDrainWaitersIfIdle();
          if (pendingRelease && !sealed) {
            pendingRelease = false;
            void withLeaseLock(async () => {
              if (inFlight === 0) {
                await releaseOwnedLeaseLocked();
              } else {
                pendingRelease = true;
              }
            });
          }
        }
      }
    },

    async getRuntimeState(paseo?: unknown): Promise<CanvasRuntimeState> {
      if (paseo) lastPaseo = paseo;
      const effectivePaseo = paseo ?? lastPaseo;
      const evaluated = await evaluate(effectivePaseo);
      publishRuntime(evaluated.runtime);
      return evaluated.runtime;
    },

    async onSettingsChanged(paseo?: unknown): Promise<void> {
      storageEpoch += 1;
      if (paseo) lastPaseo = paseo;
      if (!lastPaseo) return;
      const state = await controller.refreshRuntime(lastPaseo);
      if (state && state.state !== "active") {
        await releaseLeaseIfIdle().catch(() => {});
      }
    },

    async refreshRuntime(paseo?: unknown): Promise<CanvasRuntimeState | null> {
      if (paseo) lastPaseo = paseo;
      if (!lastPaseo) return null;
      const resolved = await resolveStorageInternal(lastPaseo);
      return resolved.runtimeState;
    },

    subscribeRuntime(listener: (state: CanvasRuntimeState) => void): () => void {
      runtimeListeners.add(listener);
      return () => {
        runtimeListeners.delete(listener);
      };
    },

    async stop(): Promise<void> {
      if (stopPromise) return stopPromise;
      sealed = true;
      stopPromise = (async () => {
        await waitForDrain();
        await withLeaseLock(async () => {
          await releaseOwnedLeaseLocked();
          pendingRelease = false;
        });
      })();
      return stopPromise;
    },
  };

  return controller;
}

export function createCanvasTakeoverController(
  options: CanvasTakeoverControllerOptions,
): CanvasTakeoverController {
  return createController(options);
}

/**
 * Registers the folio.canvas_runtime_state subscription against a controller. The parent
 * plugin owns Folio settings and wires `onSettingsChanged` from `settings.subscribe`; this
 * helper pushes the current state on subscribe and on controller runtime updates.
 */
export function registerCanvasTakeover(
  server: PluginServerContext,
  takeover: CanvasTakeoverController,
): () => void {
  server.handle(folioCanvasRuntimeRefreshRpc, (_input, context) => takeover.getRuntimeState(context.paseo));
  server.handle(folioCanvasRuntimeStateSub, async (_input, context) => {
    if (context.signal.aborted) return;
    const initial = await takeover.getRuntimeState(context.paseo).catch(() => null);
    if (initial && !context.signal.aborted) {
      await context.push(initial).catch(() => {});
    }
    const off = takeover.subscribeRuntime((state) => {
      if (context.signal.aborted) return;
      void context.push(state).catch(() => {});
    });
    const onAbort = () => off();
    context.signal.addEventListener("abort", onAbort, { once: true });
    return () => {
      off();
      context.signal.removeEventListener("abort", onAbort);
    };
  });
  return () => {};
}
