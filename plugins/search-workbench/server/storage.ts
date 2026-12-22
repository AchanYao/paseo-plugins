import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  BUILTIN_PRESET_VIEWS,
  MAX_SAVED_VIEWS,
  savedViewSchema,
  sortOrderSchema,
  type SavedView,
  type SortOrder,
} from "../shared/contract.js";

const VIEWS_FILENAME = "views.json";
const ARCHIVED_WORKSPACES_FILENAME = "archive-workspaces.json";
const MAX_ARCHIVED_WORKSPACE_RECORDS = 5_000;

const persistedViewsSchema = z.object({
  version: z.literal(1).default(1),
  views: z.array(savedViewSchema).default([]),
});

export const archivedWorkspaceRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().nullable().default(null),
  projectId: z.string().nullable().default(null),
  projectName: z.string().nullable().default(null),
  /** Basename only (data minimization); legacy `cwd` field accepted on read only. */
  cwdName: z.string().nullable().default(null),
  cwd: z.string().nullable().optional(),
  branch: z.string().nullable().default(null),
  archivedAt: z.string(),
  capturedAt: z.string(),
});
export type ArchivedWorkspaceRecord = z.infer<typeof archivedWorkspaceRecordSchema>;

const persistedArchivedWorkspacesSchema = z.object({
  version: z.literal(1).default(1),
  workspaces: z.record(z.string(), archivedWorkspaceRecordSchema).default({}),
});

export function resolveSearchDataDir(input?: {
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}): string {
  const env = input?.env ?? process.env;
  const home = input?.homedir ?? os.homedir();
  const paseoHome = env.PASEO_HOME?.trim() || path.join(home, ".paseo");
  return path.join(paseoHome, "search-workbench-data");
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
    throw new Error("安全拦截：搜索工作台存储目录不能是符号链接。");
  }
  if (!baseStat.isDirectory()) {
    throw new Error("搜索工作台存储路径已存在且不是目录。");
  }
  const baseReal = await fs.realpath(baseDir);
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isInsideBase(resolvedBase, resolvedTarget)) {
    throw new Error("安全拦截：目标路径超出插件存储目录范围。");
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
      throw new Error("安全拦截：目标真实路径逃逸出插件存储目录。");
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

function isBuiltinViewId(id: string): boolean {
  return id.startsWith("preset:") || BUILTIN_PRESET_VIEWS.some((p) => p.id === id);
}

function isBuiltinViewName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return BUILTIN_PRESET_VIEWS.some(
    (p) => p.name.toLowerCase() === lower || p.compactName.toLowerCase() === lower,
  );
}

export class SavedViewsStore {
  private lockTail: Promise<unknown> = Promise.resolve();

  constructor(private readonly getBaseDir: () => string = () => resolveSearchDataDir()) {}

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lockTail;
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.then(() => current);
    this.lockTail = next;
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private filePath(baseDir: string): string {
    return path.join(baseDir, VIEWS_FILENAME);
  }

  private async readAll(baseDir: string): Promise<SavedView[]> {
    const raw = await readJsonIfExists(baseDir, this.filePath(baseDir));
    if (raw === null) return [];

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      throw new Error("常用筛选视图存储文件 views.json 已损坏，请检查或清理该文件。");
    }

    const parsed = persistedViewsSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new Error(
        `常用筛选视图存储格式无效：${parsed.error.issues[0]?.message ?? "schema mismatch"}`,
      );
    }
    return parsed.data.views.filter((v) => !isBuiltinViewId(v.id));
  }

  private async writeAll(baseDir: string, views: SavedView[]): Promise<void> {
    const payload = persistedViewsSchema.parse({ version: 1, views });
    await atomicWriteJson(baseDir, this.filePath(baseDir), payload);
  }

  async listViews(): Promise<SavedView[]> {
    return this.withLock(async () => {
      const baseDir = this.getBaseDir();
      return this.readAll(baseDir);
    });
  }

  async saveView(input: {
    id?: string;
    name: string;
    query: string;
    sort?: SortOrder;
  }): Promise<{ view: SavedView; views: SavedView[] }> {
    const trimmedName = input.name.trim();
    if (!trimmedName) {
      throw new Error("视图名称不能为空。");
    }
    if (trimmedName.length > 60) {
      throw new Error("视图名称不能超过 60 个字符。");
    }
    if (input.id && isBuiltinViewId(input.id)) {
      throw new Error("内置预设视图为只读，不能修改或覆盖。");
    }
    if (isBuiltinViewName(trimmedName)) {
      throw new Error(`名称「${trimmedName}」与内置预设视图冲突，请使用其他名称。`);
    }

    const sort = sortOrderSchema.parse(input.sort ?? "updated_desc");
    const query = input.query.trim().slice(0, 500);

    return this.withLock(async () => {
      const baseDir = this.getBaseDir();
      const views = await this.readAll(baseDir);
      const lowerName = trimmedName.toLowerCase();
      const now = new Date().toISOString();

      const conflict = views.find(
        (v) => v.id !== input.id && v.name.trim().toLowerCase() === lowerName,
      );
      if (conflict) {
        throw new Error(`已存在名为「${trimmedName}」的常用筛选视图，请更换名称或编辑原视图。`);
      }

      if (input.id) {
        const idx = views.findIndex((v) => v.id === input.id);
        if (idx < 0) {
          throw new Error(`未找到编号为 ${input.id} 的自定义视图。`);
        }
        const updated: SavedView = {
          ...views[idx]!,
          name: trimmedName,
          query,
          sort,
          builtin: false,
          updatedAt: now,
        };
        const nextViews = [...views];
        nextViews[idx] = updated;
        await this.writeAll(baseDir, nextViews);
        return { view: updated, views: nextViews };
      }

      if (views.length >= MAX_SAVED_VIEWS) {
        throw new Error(`自定义筛选视图数量已达上限（${MAX_SAVED_VIEWS} 个）。`);
      }

      const created: SavedView = {
        id: `view_${crypto.randomBytes(6).toString("hex")}`,
        name: trimmedName,
        query,
        sort,
        builtin: false,
        createdAt: now,
        updatedAt: now,
      };
      const nextViews = [...views, created];
      await this.writeAll(baseDir, nextViews);
      return { view: created, views: nextViews };
    });
  }

  async deleteView(id: string): Promise<{ deletedId: string; views: SavedView[] }> {
    const trimmedId = id.trim();
    if (!trimmedId) {
      throw new Error("视图编号不能为空。");
    }
    if (isBuiltinViewId(trimmedId)) {
      throw new Error("内置预设视图不可删除。");
    }

    return this.withLock(async () => {
      const baseDir = this.getBaseDir();
      const views = await this.readAll(baseDir);
      const nextViews = views.filter((v) => v.id !== trimmedId);
      if (nextViews.length === views.length) {
        throw new Error(`未找到编号为 ${trimmedId} 的自定义视图。`);
      }
      await this.writeAll(baseDir, nextViews);
      return { deletedId: trimmedId, views: nextViews };
    });
  }
}

export class ArchivedWorkspaceStore {
  private lockTail: Promise<unknown> = Promise.resolve();

  constructor(private readonly getBaseDir: () => string = () => resolveSearchDataDir()) {}

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lockTail;
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = previous.then(() => current);
    this.lockTail = next;
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private filePath(baseDir: string): string {
    return path.join(baseDir, ARCHIVED_WORKSPACES_FILENAME);
  }

  private async readMap(baseDir: string): Promise<Record<string, ArchivedWorkspaceRecord>> {
    const raw = await readJsonIfExists(baseDir, this.filePath(baseDir));
    if (raw === null) return {};

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      console.error("[search-workbench] archive-workspaces.json JSON invalid; ignoring corrupt archive cache.");
      return {};
    }

    const parsed = persistedArchivedWorkspacesSchema.safeParse(parsedJson);
    if (!parsed.success) {
      console.error("[search-workbench] archive-workspaces.json schema invalid; ignoring corrupt archive cache.");
      return {};
    }
    return parsed.data.workspaces;
  }

  async listRecords(): Promise<ArchivedWorkspaceRecord[]> {
    return this.withLock(async () => {
      const baseDir = this.getBaseDir();
      const map = await this.readMap(baseDir);
      return Object.values(map);
    });
  }

  async recordArchivedWorkspace(input: {
    id: string;
    name: string | null;
    projectId: string | null;
    projectName: string | null;
    cwdName?: string | null;
    cwd?: string | null;
    branch: string | null;
    archivedAt: string;
  }): Promise<ArchivedWorkspaceRecord> {
    const id = input.id.trim();
    if (!id) {
      throw new Error("Workspace id is required.");
    }

    const derivedCwdName =
      input.cwdName?.trim() ||
      (input.cwd ? path.basename(input.cwd.replace(/[\\/]+$/, "")) || null : null);

    return this.withLock(async () => {
      const baseDir = this.getBaseDir();
      const map = await this.readMap(baseDir);
      const now = new Date().toISOString();
      const existing = map[id];
      const existingCwdName =
        existing?.cwdName ??
        (existing?.cwd ? path.basename(existing.cwd.replace(/[\\/]+$/, "")) || null : null);
      const record: ArchivedWorkspaceRecord = archivedWorkspaceRecordSchema.parse({
        id,
        name: input.name ?? existing?.name ?? null,
        projectId: input.projectId ?? existing?.projectId ?? null,
        projectName: input.projectName ?? existing?.projectName ?? null,
        cwdName: derivedCwdName ?? existingCwdName ?? null,
        branch: input.branch ?? existing?.branch ?? null,
        archivedAt: input.archivedAt || existing?.archivedAt || now,
        capturedAt: now,
      });

      map[id] = record;

      const entries = Object.entries(map);
      let nextMap = map;
      if (entries.length > MAX_ARCHIVED_WORKSPACE_RECORDS) {
        entries.sort((a, b) => b[1].archivedAt.localeCompare(a[1].archivedAt));
        nextMap = Object.fromEntries(entries.slice(0, MAX_ARCHIVED_WORKSPACE_RECORDS));
      }

      await atomicWriteJson(baseDir, this.filePath(baseDir), {
        version: 1,
        workspaces: nextMap,
      });
      return record;
    });
  }
}
