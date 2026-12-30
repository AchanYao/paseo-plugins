import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  ASSET_ID_REGEX,
  CARD_ID_REGEX,
  MAX_ANNOTATIONS_PER_CARD,
  MAX_ASSETS_PER_CARD,
  MAX_ASSET_BYTES,
  MAX_CARD_ASSETS_TOTAL_BYTES,
  MAX_HTML_BYTES,
  MAX_VERSIONS_PER_CARD,
  canvasAnnotationSchema,
  canvasCardAssetSchema,
  canvasVersionSummarySchema,
  type AnnotationStatus,
  type AnnotationTarget,
  type CanvasAnnotation,
  type CanvasAssetMimeType,
  type CanvasAttachmentItem,
  type CanvasCardAsset,
  type CanvasCardDetail,
  type CanvasCardSummary,
  type CanvasVersionSummary,
  type DecisionChoice,
} from "../../shared/canvas/contract.js";
import {
  buildCanvasAttachmentItem,
  formatTimecode,
  validateStorageDir,
  type StoragePlatform,
} from "../../shared/canvas/format.js";
import { assetExtensionForMime, openVerifiedRegularFileInsideRoot } from "./assets.js";
import { applyCanvasPatch, type CanvasPatchEdit } from "./patch.js";
import { checkPrivateDirectory } from "./private-directory.js";
import type { CanvasSnapshotReadResult, CanvasSnapshotStore } from "../canvas-snapshot.js";

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const storedCardMetaSchema = z.object({
  cardId: z.string(),
  workspaceId: z.string(),
  agentId: z.string(),
  title: z.string(),
  sourceType: z.enum(["html"]).default("html"),
  boardId: z.string().optional(),
  folioTaskId: z.string().min(1).max(160).optional(),
  assets: z.array(canvasCardAssetSchema).optional(),
  latestVersion: z.number().int().positive(),
  nextAnnotationNumber: z.number().int().positive().default(1),
  versions: z.array(canvasVersionSummarySchema),
  annotations: z.array(canvasAnnotationSchema),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface CreateCardAssetInput {
  assetId: string;
  mimeType: CanvasAssetMimeType;
  bytes: Uint8Array;
  width?: number;
  height?: number;
}

type StoredCardMeta = z.infer<typeof storedCardMetaSchema>;

export interface ResolvedBaseDir {
  baseDir: string;
  isCustom: boolean;
  error?: string;
}

export function hostStoragePlatform(nodePlatform: NodeJS.Platform = process.platform): Exclude<StoragePlatform, "any"> {
  return nodePlatform === "win32" ? "win32" : "posix";
}

export function resolveCanvasBaseDir(input: {
  savedStorageDir: string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  platform?: StoragePlatform;
}): ResolvedBaseDir {
  const env = input.env ?? process.env;
  const home = input.homedir ?? os.homedir();
  const defaultBase = path.join(env.PASEO_HOME?.trim() || path.join(home, ".paseo"), "canvas-data");
  const platform = input.platform ?? hostStoragePlatform();

  const validation = validateStorageDir(input.savedStorageDir, platform);
  if (!validation.ok) {
    return {
      baseDir: defaultBase,
      isCustom: false,
      error: validation.message,
    };
  }
  if (!validation.isCustom) {
    return { baseDir: defaultBase, isCustom: false };
  }
  const baseDir = path.resolve(validation.normalized);
  if (baseDir === path.parse(baseDir).root) {
    return { baseDir: defaultBase, isCustom: false, error: "请指定专用子目录，不能使用系统根目录。" };
  }
  return { baseDir, isCustom: true };
}

export function sanitizeWorkspaceKey(workspaceId: string): string {
  const trimmed = workspaceId.trim();
  if (!trimmed) {
    throw new Error("workspaceId 不能为空。");
  }
  const safe = trimmed
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/\.\.+/g, "_")
    .replace(/^\.+/, "")
    .replace(/\.+$/, "");
  const isReserved = WINDOWS_RESERVED_NAME_RE.test(safe);
  if (safe === trimmed && !isReserved && safe.length <= 80 && safe.length > 0) {
    return safe;
  }
  const hash = crypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 12);
  const prefix = (safe && !isReserved ? safe : "wks").slice(0, 32);
  return `${prefix}_${hash}`;
}

function assertCardId(cardId: string): void {
  if (!CARD_ID_REGEX.test(cardId)) {
    throw new Error(`无效的画布编号：${cardId}`);
  }
}

function assertAssetId(assetId: string): void {
  if (!ASSET_ID_REGEX.test(assetId)) {
    throw new Error(`无效的画布资产编号：${assetId}`);
  }
}

function generateId(prefix: "crd" | "ann"): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

function isInsideBase(baseReal: string, candidateReal: string): boolean {
  const rel = path.relative(baseReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function assertNoSymlinkPath(baseDir: string, targetPath: string): Promise<void> {
  const baseReal = await checkPrivateDirectory(baseDir, false);
  const resolvedTarget = path.resolve(targetPath);
  if (!isInsideBase(path.resolve(baseDir), resolvedTarget)) {
    throw new Error("安全拦截：目标路径超出画布存储根目录范围。");
  }

  const rel = path.relative(path.resolve(baseDir), resolvedTarget);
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
        // Remaining segments do not exist yet and are already verified relative without `..`.
        return;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error("安全拦截：检测到符号链接，拒绝越界读写。");
    }
    const segReal = await fs.realpath(cursor);
    if (!isInsideBase(baseReal, segReal)) {
      throw new Error("安全拦截：目标真实路径逃逸出画布存储根目录。");
    }
  }
}

async function atomicWriteFile(baseDir: string, targetPath: string, content: string | Uint8Array): Promise<void> {
  const parentDir = path.dirname(targetPath);
  if (!isInsideBase(path.resolve(baseDir), path.resolve(parentDir))) throw new Error("画布目标路径越界。");
  await checkPrivateDirectory(parentDir, true);
  await assertNoSymlinkPath(baseDir, targetPath);

  const tempPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  let handle: fs.FileHandle | null = null;
  let ownsTemp = false;
  try {
    handle = await fs.open(tempPath, "wx", 0o600);
    ownsTemp = true;
    if (typeof content === "string") {
      await handle.writeFile(content, "utf8");
    } else {
      await handle.writeFile(content);
    }
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    if (ownsTemp) await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function toSummary(meta: StoredCardMeta): CanvasCardSummary {
  let openAnnotationCount = 0;
  let resolvedAnnotationCount = 0;
  for (const annotation of meta.annotations) {
    if (annotation.status === "open") openAnnotationCount += 1;
    else resolvedAnnotationCount += 1;
  }
  return {
    cardId: meta.cardId,
    workspaceId: meta.workspaceId,
    agentId: meta.agentId,
    title: meta.title,
    sourceType: meta.sourceType,
    ...(meta.boardId ? { boardId: meta.boardId } : {}),
    ...(meta.folioTaskId ? { folioTaskId: meta.folioTaskId } : {}),
    latestVersion: meta.latestVersion,
    openAnnotationCount,
    resolvedAnnotationCount,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
  };
}

export class CanvasStore implements CanvasSnapshotStore {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly getBaseDir: () => Promise<ResolvedBaseDir> | ResolvedBaseDir,
    private readonly assertAdmitted: () => void = () => {},
  ) {}

  private async withLock<T>(workspaceId: string, cardId: string, fn: () => Promise<T>): Promise<T> {
    const key = `${sanitizeWorkspaceKey(workspaceId)}:${cardId}`;
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.locks.set(key, tail);
    await previous;
    try {
      this.assertAdmitted();
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) {
        this.locks.delete(key);
      }
    }
  }

  private async requireValidBaseDir(): Promise<string> {
    const resolved = await this.getBaseDir();
    this.assertAdmitted();
    if (resolved.error) {
      throw new Error(`画布存储目录配置无效：${resolved.error}`);
    }
    return resolved.baseDir;
  }

  private workspaceRootFrom(baseDir: string, workspaceId: string): string {
    return path.join(baseDir, sanitizeWorkspaceKey(workspaceId));
  }

  private cardDir(workspaceRoot: string, cardId: string): string {
    assertCardId(cardId);
    return path.join(workspaceRoot, "cards", cardId);
  }

  private metaPath(workspaceRoot: string, cardId: string): string {
    return path.join(this.cardDir(workspaceRoot, cardId), "meta.json");
  }

  private versionPath(workspaceRoot: string, cardId: string, version: number): string {
    return path.join(this.cardDir(workspaceRoot, cardId), "versions", `v${version}.html`);
  }

  private assetPath(
    workspaceRoot: string,
    cardId: string,
    assetId: string,
    mimeType: CanvasAssetMimeType,
  ): string {
    assertAssetId(assetId);
    const ext = assetExtensionForMime(mimeType);
    return path.join(this.cardDir(workspaceRoot, cardId), "assets", `${assetId}.${ext}`);
  }

  private async readMeta(
    baseDir: string,
    workspaceRoot: string,
    cardId: string,
    expectedWorkspaceId?: string,
  ): Promise<{ status: "ok"; meta: StoredCardMeta } | { status: "missing" } | { status: "corrupt" }> {
    const mPath = this.metaPath(workspaceRoot, cardId);
    try {
      await assertNoSymlinkPath(baseDir, mPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { status: "missing" };
      throw error;
    }
    try {
      const bytes = await this.readPrivateBytes(baseDir, mPath, 8 * 1024 * 1024);
      if (!bytes.ok) return { status: bytes.error.code === "missing" ? "missing" : "corrupt" };
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes.value.bytes);
      const parsed = storedCardMetaSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return { status: "corrupt" };
      if (parsed.data.cardId !== cardId) return { status: "corrupt" };
      if (expectedWorkspaceId !== undefined && parsed.data.workspaceId !== expectedWorkspaceId) {
        return { status: "corrupt" };
      }
      return { status: "ok", meta: parsed.data };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { status: "missing" };
      if (error instanceof SyntaxError || error instanceof TypeError) return { status: "corrupt" };
      throw error;
    }
  }

  private async readVersionHtml(
    baseDir: string,
    workspaceRoot: string,
    cardId: string,
    version: number,
  ): Promise<string> {
    const vPath = this.versionPath(workspaceRoot, cardId, version);
    await assertNoSymlinkPath(baseDir, vPath);
    const bytes = await this.readPrivateBytes(baseDir, vPath, MAX_HTML_BYTES);
    if (!bytes.ok) throw new Error("无法读取所选画布版本。");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.value.bytes);
  }

  private async readPrivateBytes(baseDir: string, filename: string, maxBytes: number): Promise<CanvasSnapshotReadResult<{ bytes: Uint8Array }>> {
    try {
      await checkPrivateDirectory(path.dirname(filename), false);
      const bytes = await openVerifiedRegularFileInsideRoot({
        rootReal: baseDir,
        relativePath: path.relative(baseDir, filename),
        maxBytes,
        missingMessage: "Canvas file missing",
        tooLargeMessage: "Canvas file exceeds limit",
      });
      return { ok: true, value: { bytes } };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code === "ENOENT" || (error as Error).message === "Canvas file missing"
        ? "missing" : (error as Error).message === "Canvas file exceeds limit" ? "too_large" : "invalid";
      return { ok: false, error: { code } };
    }
  }

  async readCardMeta({ workspaceId, cardId }: { workspaceId: string; cardId: string }): Promise<CanvasSnapshotReadResult<StoredCardMeta>> {
    const base = await this.requireValidBaseDir();
    const read = await this.readMeta(base, this.workspaceRootFrom(base, workspaceId), cardId, workspaceId);
    return read.status === "ok" ? { ok: true, value: read.meta }
      : { ok: false, error: { code: read.status === "missing" ? "missing" : "invalid" } };
  }

  async readVersionBytes({ workspaceId, cardId, version, maxBytes }: { workspaceId: string; cardId: string; version: number; maxBytes: number }) {
    const base = await this.requireValidBaseDir();
    return this.readPrivateBytes(base, this.versionPath(this.workspaceRootFrom(base, workspaceId), cardId, version), maxBytes);
  }

  async readAssetBytes({ workspaceId, cardId, assetId, mimeType, maxBytes }: { workspaceId: string; cardId: string; assetId: string; mimeType: CanvasAssetMimeType; maxBytes: number }) {
    const base = await this.requireValidBaseDir();
    return this.readPrivateBytes(base, this.assetPath(this.workspaceRootFrom(base, workspaceId), cardId, assetId, mimeType), maxBytes);
  }

  private async buildDetail(
    baseDir: string,
    workspaceRoot: string,
    meta: StoredCardMeta,
    requestedVersion?: number,
  ): Promise<CanvasCardDetail> {
    const activeVersion = requestedVersion ?? meta.latestVersion;
    const exists = meta.versions.some((v) => v.version === activeVersion);
    if (!exists) {
      throw new Error(`画布 ${meta.cardId} 不存在版本 v${activeVersion}。`);
    }
    const html = await this.readVersionHtml(baseDir, workspaceRoot, meta.cardId, activeVersion);
    return {
      cardId: meta.cardId,
      workspaceId: meta.workspaceId,
      agentId: meta.agentId,
      title: meta.title,
      sourceType: meta.sourceType,
      ...(meta.boardId ? { boardId: meta.boardId } : {}),
      ...(meta.folioTaskId ? { folioTaskId: meta.folioTaskId } : {}),
      latestVersion: meta.latestVersion,
      activeVersion,
      html,
      ...(meta.assets && meta.assets.length > 0 ? { assets: meta.assets } : {}),
      versions: meta.versions,
      annotations: meta.annotations,
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
    };
  }

  async getStorageInfo(workspaceId?: string): Promise<{
    baseDir: string;
    resolvedWorkspaceDir: string;
    isCustom: boolean;
    error?: string;
  }> {
    const resolved = await this.getBaseDir();
    const resolvedWorkspaceDir = workspaceId?.trim()
      ? path.join(resolved.baseDir, sanitizeWorkspaceKey(workspaceId))
      : resolved.baseDir;
    return {
      baseDir: resolved.baseDir,
      resolvedWorkspaceDir,
      isCustom: resolved.isCustom,
      ...(resolved.error ? { error: resolved.error } : {}),
    };
  }

  async createCard(input: {
    workspaceId: string;
    agentId: string;
    title: string;
    html: string;
    summary?: string;
    boardId?: string;
    folioTaskId?: string;
    assets?: readonly CreateCardAssetInput[];
  }): Promise<CanvasCardDetail> {
    const title = input.title.trim();
    if (!title) throw new Error("画布标题不能为空。");
    if (!input.html.trim()) throw new Error("画布 HTML 不能为空。");
    const byteLength = Buffer.byteLength(input.html, "utf8");
    if (byteLength > MAX_HTML_BYTES) {
      throw new Error(`画布 HTML 大小 (${byteLength} 字节) 超出上限 (${MAX_HTML_BYTES} 字节)。`);
    }

    const incomingAssets = input.assets ?? [];
    if (incomingAssets.length > MAX_ASSETS_PER_CARD) {
      throw new Error(`单张画布卡片托管图片数量超出上限（最多 ${MAX_ASSETS_PER_CARD} 张）。`);
    }
    const seenAssetIds = new Set<string>();
    let totalAssetBytes = 0;
    const assetMetas: CanvasCardAsset[] = [];
    for (const asset of incomingAssets) {
      assertAssetId(asset.assetId);
      if (seenAssetIds.has(asset.assetId)) {
        throw new Error(`重复的画布资产编号：${asset.assetId}`);
      }
      seenAssetIds.add(asset.assetId);
      if (asset.bytes.byteLength <= 0 || asset.bytes.byteLength > MAX_ASSET_BYTES) {
        throw new Error(`托管图片 ${asset.assetId} 体积超出单图上限（最多 ${MAX_ASSET_BYTES} 字节）。`);
      }
      totalAssetBytes += asset.bytes.byteLength;
      if (totalAssetBytes > MAX_CARD_ASSETS_TOTAL_BYTES) {
        throw new Error(`单张画布卡片托管图片总体积超出上限（最多 ${MAX_CARD_ASSETS_TOTAL_BYTES} 字节）。`);
      }
      assetMetas.push({
        assetId: asset.assetId,
        mimeType: asset.mimeType,
        byteLength: asset.bytes.byteLength,
        ...(asset.width !== undefined ? { width: asset.width } : {}),
        ...(asset.height !== undefined ? { height: asset.height } : {}),
      });
    }

    const baseDir = await this.requireValidBaseDir();
    const wsRoot = this.workspaceRootFrom(baseDir, input.workspaceId);
    const cardId = generateId("crd");
    const now = new Date().toISOString();
    const versionSummary: CanvasVersionSummary = {
      version: 1,
      summary: input.summary?.trim() || "初始版本",
      createdAt: now,
      byteLength,
    };
    const meta: StoredCardMeta = {
      cardId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      title,
      sourceType: "html",
      ...(input.boardId ? { boardId: input.boardId } : {}),
      ...(input.folioTaskId ? { folioTaskId: input.folioTaskId } : {}),
      ...(assetMetas.length > 0 ? { assets: assetMetas } : {}),
      latestVersion: 1,
      nextAnnotationNumber: 1,
      versions: [versionSummary],
      annotations: [],
      createdAt: now,
      updatedAt: now,
    };

    return this.withLock(input.workspaceId, cardId, async () => {
      const finalDir = this.cardDir(wsRoot, cardId);
      const parent = path.dirname(finalDir);
      await checkPrivateDirectory(parent, true);
      await fs.mkdir(finalDir, { mode: 0o700 });
      try {
        for (const asset of incomingAssets) {
          const aPath = this.assetPath(wsRoot, cardId, asset.assetId, asset.mimeType);
          await atomicWriteFile(baseDir, aPath, asset.bytes);
        }
        const vPath = this.versionPath(wsRoot, cardId, 1);
        await atomicWriteFile(baseDir, vPath, input.html);
        await atomicWriteFile(baseDir, this.metaPath(wsRoot, cardId), JSON.stringify(meta, null, 2));
      } catch (error) {
        await fs.rm(finalDir, { recursive: true, force: true });
        throw error;
      }
      return {
        cardId: meta.cardId,
        workspaceId: meta.workspaceId,
        agentId: meta.agentId,
        title: meta.title,
        sourceType: meta.sourceType,
        ...(meta.boardId ? { boardId: meta.boardId } : {}),
        ...(meta.folioTaskId ? { folioTaskId: meta.folioTaskId } : {}),
        latestVersion: 1,
        activeVersion: 1,
        html: input.html,
        ...(assetMetas.length > 0 ? { assets: assetMetas } : {}),
        versions: meta.versions,
        annotations: meta.annotations,
        createdAt: meta.createdAt,
        updatedAt: meta.updatedAt,
      };
    });
  }

  async getAsset(
    workspaceId: string,
    cardId: string,
    assetId: string,
  ): Promise<{ bytes: Uint8Array; asset: CanvasCardAsset } | null> {
    const baseDir = await this.requireValidBaseDir();
    const wsRoot = this.workspaceRootFrom(baseDir, workspaceId);
    assertCardId(cardId);
    assertAssetId(assetId);

    const read = await this.readMeta(baseDir, wsRoot, cardId, workspaceId);
    if (read.status !== "ok") {
      return null;
    }
    const asset = read.meta.assets?.find((item) => item.assetId === assetId);
    if (!asset) {
      return null;
    }

    const result = await this.readPrivateBytes(baseDir, this.assetPath(wsRoot, cardId, assetId, asset.mimeType), MAX_ASSET_BYTES);
    if (result.ok) return { bytes: result.value.bytes, asset };
    if (result.error.code === "missing") return null;
    throw new Error("无法安全读取画布资产。");
  }

  async getCard(workspaceId: string, cardId: string, version?: number, agentId?: string): Promise<CanvasCardDetail | null> {
    const baseDir = await this.requireValidBaseDir();
    const wsRoot = this.workspaceRootFrom(baseDir, workspaceId);
    assertCardId(cardId);
    const read = await this.readMeta(baseDir, wsRoot, cardId, workspaceId);
    if (read.status === "missing") return null;
    if (read.status === "corrupt") {
      throw new Error(`画布 ${cardId} 元数据已损坏，无法读取。`);
    }
    if (agentId !== undefined && read.meta.agentId !== agentId) return null;
    return this.buildDetail(baseDir, wsRoot, read.meta, version);
  }

  async listCards(workspaceId: string): Promise<CanvasCardSummary[]> {
    const baseDir = await this.requireValidBaseDir();
    const wsRoot = this.workspaceRootFrom(baseDir, workspaceId);
    const cardsRoot = path.join(wsRoot, "cards");
    try {
      await assertNoSymlinkPath(baseDir, cardsRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      throw error;
    }

    let entries;
    try {
      entries = await fs.readdir(cardsRoot, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      throw error;
    }

    const summaries: CanvasCardSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!CARD_ID_REGEX.test(entry.name)) continue;
      try {
        const read = await this.readMeta(baseDir, wsRoot, entry.name, workspaceId);
        if (read.status === "ok") summaries.push(toSummary(read.meta));
      } catch {
        // Skip invalid/symlinked card entries without aborting the workspace listing.
      }
    }
    summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return summaries;
  }

  async patchCard(input: {
    workspaceId: string;
    cardId: string;
    agentId?: string;
    edits?: readonly CanvasPatchEdit[];
    html?: string;
    summary?: string;
    resolvedAnnotationIds?: readonly string[];
  }): Promise<
    CanvasCardDetail & {
      resolvedIds: string[];
      missingAnnotationIds: string[];
      previousVersion: number;
    }
  > {
    const baseDir = await this.requireValidBaseDir();
    const wsRoot = this.workspaceRootFrom(baseDir, input.workspaceId);
    assertCardId(input.cardId);

    return this.withLock(input.workspaceId, input.cardId, async () => {
      const read = await this.readMeta(baseDir, wsRoot, input.cardId, input.workspaceId);
      if (read.status === "missing") throw new Error(`未找到画布 ${input.cardId}。`);
      if (read.status === "corrupt") throw new Error(`画布 ${input.cardId} 元数据已损坏。`);
      const meta = read.meta;
      if (input.agentId !== undefined && meta.agentId !== input.agentId) throw new Error(`未找到画布 ${input.cardId}。`);

      if (meta.versions.length >= MAX_VERSIONS_PER_CARD) {
        throw new Error(`画布 ${input.cardId} 版本数已达上限 (${MAX_VERSIONS_PER_CARD})。`);
      }

      const previousVersion = meta.latestVersion;
      const currentHtml = await this.readVersionHtml(baseDir, wsRoot, input.cardId, previousVersion);
      const patched = applyCanvasPatch({
        currentHtml,
        edits: input.edits,
        html: input.html,
      });
      if (!patched.ok) {
        throw new Error(patched.message);
      }

      const nextVersion = previousVersion + 1;
      const now = new Date().toISOString();
      const requestedResolveIds = [...new Set(input.resolvedAnnotationIds ?? [])];
      const existingIds = new Set(meta.annotations.map((ann) => ann.id));
      const missingAnnotationIds = requestedResolveIds.filter((id) => !existingIds.has(id));
      const resolveSet = new Set(requestedResolveIds);
      const resolvedIds: string[] = [];

      const nextAnnotations: CanvasAnnotation[] = meta.annotations.map((ann) => {
        if (resolveSet.has(ann.id) && ann.status !== "resolved") {
          resolvedIds.push(ann.id);
          return {
            ...ann,
            status: "resolved",
            resolvedInVersion: nextVersion,
            updatedAt: now,
          };
        }
        return ann;
      });

      const nextMeta: StoredCardMeta = {
        ...meta,
        latestVersion: nextVersion,
        versions: [
          ...meta.versions,
          {
            version: nextVersion,
            summary:
              input.summary?.trim() ||
              (patched.mode === "edits" ? `局部更新 (${patched.appliedEdits} 处修改)` : "全量更新"),
            createdAt: now,
            byteLength: patched.byteLength,
          },
        ],
        annotations: nextAnnotations,
        updatedAt: now,
      };

      const vPath = this.versionPath(wsRoot, input.cardId, nextVersion);
      await atomicWriteFile(baseDir, vPath, patched.html);
      try {
        await atomicWriteFile(baseDir, this.metaPath(wsRoot, input.cardId), JSON.stringify(nextMeta, null, 2));
      } catch (error) {
        await fs.rm(vPath, { force: true }).catch(() => undefined);
        throw error;
      }

      const detail = await this.buildDetail(baseDir, wsRoot, nextMeta, nextVersion);
      return { ...detail, resolvedIds, missingAnnotationIds, previousVersion };
    });
  }

  async addAnnotation(input: {
    workspaceId: string;
    cardId: string;
    version: number;
    comment: string;
    target: AnnotationTarget;
    timecodeSec?: number;
    timecodeLabel?: string;
    tag?: string;
    decisionChoice?: DecisionChoice;
  }): Promise<{ card: CanvasCardDetail; annotation: CanvasAnnotation }> {
    const baseDir = await this.requireValidBaseDir();
    const wsRoot = this.workspaceRootFrom(baseDir, input.workspaceId);
    assertCardId(input.cardId);

    return this.withLock(input.workspaceId, input.cardId, async () => {
      const read = await this.readMeta(baseDir, wsRoot, input.cardId, input.workspaceId);
      if (read.status === "missing") throw new Error(`未找到画布 ${input.cardId}。`);
      if (read.status === "corrupt") throw new Error(`画布 ${input.cardId} 元数据已损坏。`);
      const meta = read.meta;

      if (!meta.versions.some((v) => v.version === input.version)) {
        throw new Error(`画布 ${input.cardId} 不存在版本 v${input.version}。`);
      }
      if (meta.annotations.length >= MAX_ANNOTATIONS_PER_CARD) {
        throw new Error(`画布 ${input.cardId} 批注数量已达上限 (${MAX_ANNOTATIONS_PER_CARD})。`);
      }
      const now = new Date().toISOString();
      const trimmedTag = input.tag?.trim();
      const trimmedTimecodeLabel =
        input.timecodeLabel?.trim() ||
        (input.timecodeSec !== undefined ? formatTimecode(input.timecodeSec) : undefined);
      const normalizedDecision = input.decisionChoice
        ? {
            optionId: input.decisionChoice.optionId.trim(),
            optionLabel: input.decisionChoice.optionLabel.trim(),
          }
        : undefined;
      const annotation: CanvasAnnotation = {
        id: generateId("ann"),
        number: meta.nextAnnotationNumber,
        version: input.version,
        status: "open",
        comment: input.comment.trim(),
        target: input.target,
        ...(input.timecodeSec !== undefined ? { timecodeSec: input.timecodeSec } : {}),
        ...(trimmedTimecodeLabel ? { timecodeLabel: trimmedTimecodeLabel } : {}),
        ...(trimmedTag ? { tag: trimmedTag } : {}),
        ...(normalizedDecision ? { decisionChoice: normalizedDecision } : {}),
        createdAt: now,
        updatedAt: now,
      };
      const nextMeta: StoredCardMeta = {
        ...meta,
        nextAnnotationNumber: meta.nextAnnotationNumber + 1,
        annotations: [...meta.annotations, annotation],
        updatedAt: now,
      };
      await atomicWriteFile(baseDir, this.metaPath(wsRoot, input.cardId), JSON.stringify(nextMeta, null, 2));
      const card = await this.buildDetail(baseDir, wsRoot, nextMeta, input.version);
      return { card, annotation };
    });
  }

  async updateAnnotation(input: {
    workspaceId: string;
    cardId: string;
    annotationId: string;
    comment?: string;
    status?: AnnotationStatus;
    tag?: string | null;
  }): Promise<{ card: CanvasCardDetail; annotation: CanvasAnnotation }> {
    const baseDir = await this.requireValidBaseDir();
    const wsRoot = this.workspaceRootFrom(baseDir, input.workspaceId);
    assertCardId(input.cardId);

    return this.withLock(input.workspaceId, input.cardId, async () => {
      const read = await this.readMeta(baseDir, wsRoot, input.cardId, input.workspaceId);
      if (read.status === "missing") throw new Error(`未找到画布 ${input.cardId}。`);
      if (read.status === "corrupt") throw new Error(`画布 ${input.cardId} 元数据已损坏。`);
      const meta = read.meta;

      const now = new Date().toISOString();
      let updated: CanvasAnnotation | null = null;
      const nextAnnotations = meta.annotations.map((ann) => {
        if (ann.id !== input.annotationId) return ann;
        const nextStatus = input.status ?? ann.status;
        const base: CanvasAnnotation = {
          ...ann,
          comment: input.comment !== undefined ? input.comment.trim() : ann.comment,
          status: nextStatus,
          ...(nextStatus === "resolved"
            ? { resolvedInVersion: ann.resolvedInVersion ?? meta.latestVersion }
            : { resolvedInVersion: undefined }),
          updatedAt: now,
        };
        if (input.tag !== undefined) {
          const nextTag = input.tag === null ? "" : input.tag.trim();
          if (nextTag) {
            base.tag = nextTag;
          } else {
            delete base.tag;
          }
        }
        updated = base;
        return updated;
      });
      if (!updated) throw new Error(`未找到批注 ${input.annotationId}。`);
      const nextMeta: StoredCardMeta = {
        ...meta,
        annotations: nextAnnotations,
        updatedAt: now,
      };
      await atomicWriteFile(baseDir, this.metaPath(wsRoot, input.cardId), JSON.stringify(nextMeta, null, 2));
      const card = await this.buildDetail(baseDir, wsRoot, nextMeta);
      return { card, annotation: updated };
    });
  }

  async deleteAnnotation(input: {
    workspaceId: string;
    cardId: string;
    annotationId: string;
  }): Promise<CanvasCardDetail> {
    const baseDir = await this.requireValidBaseDir();
    const wsRoot = this.workspaceRootFrom(baseDir, input.workspaceId);
    assertCardId(input.cardId);

    return this.withLock(input.workspaceId, input.cardId, async () => {
      const read = await this.readMeta(baseDir, wsRoot, input.cardId, input.workspaceId);
      if (read.status === "missing") throw new Error(`未找到画布 ${input.cardId}。`);
      if (read.status === "corrupt") throw new Error(`画布 ${input.cardId} 元数据已损坏。`);
      const meta = read.meta;

      const nextAnnotations = meta.annotations.filter((ann) => ann.id !== input.annotationId);
      if (nextAnnotations.length === meta.annotations.length) {
        throw new Error(`未找到批注 ${input.annotationId}。`);
      }
      const nextMeta: StoredCardMeta = {
        ...meta,
        annotations: nextAnnotations,
        updatedAt: new Date().toISOString(),
      };
      await atomicWriteFile(baseDir, this.metaPath(wsRoot, input.cardId), JSON.stringify(nextMeta, null, 2));
      return this.buildDetail(baseDir, wsRoot, nextMeta);
    });
  }

  async getAnnotations(input: {
    workspaceId: string;
    cardId: string;
    agentId?: string;
    status?: "open" | "resolved" | "all";
  }): Promise<{ cardTitle: string; latestVersion: number; annotations: CanvasAnnotation[] }> {
    const baseDir = await this.requireValidBaseDir();
    const wsRoot = this.workspaceRootFrom(baseDir, input.workspaceId);
    assertCardId(input.cardId);
    const read = await this.readMeta(baseDir, wsRoot, input.cardId, input.workspaceId);
    if (read.status === "missing") throw new Error(`未找到画布 ${input.cardId}。`);
    if (read.status === "corrupt") throw new Error(`画布 ${input.cardId} 元数据已损坏。`);
    const meta = read.meta;
    if (input.agentId !== undefined && meta.agentId !== input.agentId) throw new Error(`未找到画布 ${input.cardId}。`);

    const filter = input.status ?? "open";
    const annotations =
      filter === "all" ? meta.annotations : meta.annotations.filter((ann) => ann.status === filter);
    return {
      cardTitle: meta.title,
      latestVersion: meta.latestVersion,
      annotations,
    };
  }

  async searchAttachmentItems(query: string): Promise<CanvasAttachmentItem[]> {
    const baseDir = await this.requireValidBaseDir();
    try {
      await assertNoSymlinkPath(baseDir, baseDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      throw error;
    }

    let workspaceEntries;
    try {
      workspaceEntries = await fs.readdir(baseDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      throw error;
    }

    const q = query.trim().toLowerCase();
    const metas: StoredCardMeta[] = [];
    for (const wsEntry of workspaceEntries) {
      if (!wsEntry.isDirectory() || wsEntry.isSymbolicLink()) continue;
      const wsDir = path.join(baseDir, wsEntry.name);
      const cardsRoot = path.join(wsDir, "cards");
      try {
        await assertNoSymlinkPath(baseDir, cardsRoot);
      } catch {
        continue;
      }
      let cardEntries;
      try {
        cardEntries = await fs.readdir(cardsRoot, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const cardEntry of cardEntries) {
        if (!cardEntry.isDirectory() || cardEntry.isSymbolicLink()) continue;
        if (!CARD_ID_REGEX.test(cardEntry.name)) continue;
        let read;
        try {
          read = await this.readMeta(baseDir, wsDir, cardEntry.name);
        } catch {
          continue;
        }
        if (read.status !== "ok") continue;
        const meta = read.meta;
        if (!meta.annotations.some((ann) => ann.status === "open")) continue;
        if (
          !q ||
          meta.title.toLowerCase().includes(q) ||
          meta.cardId.toLowerCase().includes(q) ||
          meta.annotations.some(
            (ann) =>
              ann.status === "open" &&
              (ann.comment.toLowerCase().includes(q) ||
                (ann.tag && ann.tag.toLowerCase().includes(q)) ||
                (ann.timecodeLabel && ann.timecodeLabel.toLowerCase().includes(q)) ||
                (ann.decisionChoice && ann.decisionChoice.optionLabel.toLowerCase().includes(q))),
          )
        ) {
          metas.push(meta);
        }
      }
    }

    metas.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return metas.slice(0, 20).map((meta) =>
      buildCanvasAttachmentItem({
        cardId: meta.cardId,
        title: meta.title,
        version: meta.latestVersion,
        annotations: meta.annotations,
      }),
    );
  }
}
