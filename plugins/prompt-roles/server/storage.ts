import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  MAX_CUSTOM_PROMPTS,
  MAX_CUSTOM_ROLES,
  MAX_SESSION_ROLE_BINDINGS,
  entityIdSchema,
  promptTemplateSchema,
  promptUpsertInputSchema,
  rolePresetSchema,
  roleUpsertInputSchema,
  type PromptRolesAttachmentItem,
  type PromptRolesState,
  type PromptRolesStorageInfo,
  type PromptTemplate,
  type PromptUpsertInput,
  type RolePreset,
  type RoleUpsertInput,
} from "../shared/contract.js";
import { BUILTIN_PROMPTS, BUILTIN_ROLES } from "../shared/defaults.js";
import type { RoleMetadataState } from "../shared/role-prompt.js";
import {
  buildPromptAttachmentItem,
  buildRoleAttachmentItem,
  filterPrompts,
  filterRoles,
  validateStorageDir,
  type StoragePlatform,
} from "../shared/template.js";

const STORE_FILENAME = "store.json";

const storedPromptRecordSchema = promptTemplateSchema.omit({
  builtin: true,
  customized: true,
  pinned: true,
});

const storedRoleRecordSchema = rolePresetSchema.omit({
  builtin: true,
  customized: true,
  pinned: true,
});

const sessionRoleBindingSchema = z.object({
  roleId: entityIdSchema,
  updatedAt: z.string(),
});

const persistedStoreSchema = z.object({
  version: z.literal(1).default(1),
  customPrompts: z.array(storedPromptRecordSchema).default([]),
  promptOverrides: z.record(entityIdSchema, storedPromptRecordSchema).default({}),
  customRoles: z.array(storedRoleRecordSchema).default([]),
  roleOverrides: z.record(entityIdSchema, storedRoleRecordSchema).default({}),
  pinnedPromptIds: z.array(entityIdSchema).default([]),
  unpinnedBuiltinPromptIds: z.array(entityIdSchema).default([]),
  pinnedRoleIds: z.array(entityIdSchema).default([]),
  unpinnedBuiltinRoleIds: z.array(entityIdSchema).default([]),
  sessionRoles: z.record(z.string().min(1).max(200), sessionRoleBindingSchema).default({}),
});

type PersistedStore = z.infer<typeof persistedStoreSchema>;

function emptyStore(): PersistedStore {
  return {
    version: 1,
    customPrompts: [],
    promptOverrides: {},
    customRoles: [],
    roleOverrides: {},
    pinnedPromptIds: [],
    unpinnedBuiltinPromptIds: [],
    pinnedRoleIds: [],
    unpinnedBuiltinRoleIds: [],
    sessionRoles: {},
  };
}

export interface ResolvedBaseDir {
  baseDir: string;
  isCustom: boolean;
  error?: string;
}

export function hostStoragePlatform(
  nodePlatform: NodeJS.Platform = process.platform,
): StoragePlatform {
  return nodePlatform === "win32" ? "win32" : "posix";
}

export function resolvePromptRolesBaseDir(input: {
  savedStorageDir: string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  platform?: StoragePlatform;
}): ResolvedBaseDir {
  const env = input.env ?? process.env;
  const home = input.homedir ?? os.homedir();
  const defaultBase = path.join(
    env.PASEO_HOME?.trim() || path.join(home, ".paseo"),
    "prompt-roles-data",
  );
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
  return { baseDir: path.resolve(validation.normalized), isCustom: true };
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
    throw new Error("安全拦截：存储根目录不能是符号链接。");
  }
  if (!baseStat.isDirectory()) {
    throw new Error("存储根目录路径已存在且不是目录，请检查插件存储目录配置。");
  }
  const baseReal = await fs.realpath(baseDir);
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isInsideBase(resolvedBase, resolvedTarget)) {
    throw new Error("安全拦截：目标路径超出插件存储根目录范围。");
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
      throw new Error("安全拦截：目标真实路径逃逸出插件存储根目录。");
    }
  }
}

async function atomicWriteFile(
  baseDir: string,
  targetPath: string,
  content: string,
): Promise<void> {
  const parentDir = path.dirname(targetPath);
  await assertNoSymlinkPath(baseDir, parentDir, true);
  await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
  await assertNoSymlinkPath(baseDir, targetPath, false);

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

function generateCustomId(prefix: "prm" | "rol"): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const trimmed = v.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function pruneSessionRoles(
  sessionRoles: Record<string, { roleId: string; updatedAt: string }>,
): Record<string, { roleId: string; updatedAt: string }> {
  const entries = Object.entries(sessionRoles);
  if (entries.length <= MAX_SESSION_ROLE_BINDINGS) {
    return sessionRoles;
  }
  entries.sort((a, b) => b[1].updatedAt.localeCompare(a[1].updatedAt));
  return Object.fromEntries(entries.slice(0, MAX_SESSION_ROLE_BINDINGS));
}

export class PromptRolesStore {
  private lockTail: Promise<unknown> = Promise.resolve();
  private readonly builtinPromptMap = new Map(BUILTIN_PROMPTS.map((item) => [item.id, item]));
  private readonly builtinRoleMap = new Map(BUILTIN_ROLES.map((item) => [item.id, item]));

  constructor(private readonly getBaseDir: () => Promise<ResolvedBaseDir> | ResolvedBaseDir) {}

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

  private storePath(baseDir: string): string {
    return path.join(baseDir, STORE_FILENAME);
  }

  private async resolveBaseForRead(): Promise<ResolvedBaseDir> {
    return await this.getBaseDir();
  }

  private async requireValidBaseDir(): Promise<ResolvedBaseDir> {
    const resolved = await this.getBaseDir();
    if (resolved.error) {
      throw new Error(`插件存储目录配置无效：${resolved.error}`);
    }
    return resolved;
  }

  private async readPersisted(baseDir: string): Promise<PersistedStore> {
    const filePath = this.storePath(baseDir);
    try {
      await fs.lstat(baseDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return emptyStore();
      }
      throw error;
    }

    await assertNoSymlinkPath(baseDir, filePath, false);

    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return emptyStore();
      }
      throw error;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      throw new Error("提示词与角色存储文件 JSON 已损坏，请检查或重置默认数据。");
    }

    const parsed = persistedStoreSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new Error(`提示词与角色存储文件校验失败：${parsed.error.issues[0]?.message ?? "格式无效"}`);
    }
    return parsed.data;
  }

  private async writePersisted(baseDir: string, store: PersistedStore): Promise<void> {
    const filePath = this.storePath(baseDir);
    const validated = persistedStoreSchema.parse(store);
    await atomicWriteFile(baseDir, filePath, `${JSON.stringify(validated, null, 2)}\n`);
  }

  private materializePrompts(store: PersistedStore): PromptTemplate[] {
    const pinnedSet = new Set(store.pinnedPromptIds);
    const unpinnedBuiltins = new Set(store.unpinnedBuiltinPromptIds);

    const builtins: PromptTemplate[] = BUILTIN_PROMPTS.map((base) => {
      const override = store.promptOverrides[base.id];
      const pinned = pinnedSet.has(base.id) || (base.pinned && !unpinnedBuiltins.has(base.id));
      if (!override) {
        return { ...base, pinned };
      }
      return {
        ...override,
        id: base.id,
        builtin: true,
        customized: true,
        pinned,
      };
    });

    const customs: PromptTemplate[] = store.customPrompts.map((item) => ({
      ...item,
      builtin: false,
      customized: false,
      pinned: pinnedSet.has(item.id),
    }));

    return [...builtins, ...customs];
  }

  private materializeRoles(store: PersistedStore): RolePreset[] {
    const pinnedSet = new Set(store.pinnedRoleIds);
    const unpinnedBuiltins = new Set(store.unpinnedBuiltinRoleIds);

    const builtins: RolePreset[] = BUILTIN_ROLES.map((base) => {
      const override = store.roleOverrides[base.id];
      const pinned = pinnedSet.has(base.id) || (base.pinned && !unpinnedBuiltins.has(base.id));
      if (!override) {
        return { ...base, pinned };
      }
      return {
        ...override,
        id: base.id,
        builtin: true,
        customized: true,
        pinned,
      };
    });

    const customs: RolePreset[] = store.customRoles.map((item) => ({
      ...item,
      builtin: false,
      customized: false,
      pinned: pinnedSet.has(item.id),
    }));

    return [...builtins, ...customs];
  }

  async getStorageInfo(): Promise<PromptRolesStorageInfo> {
    const resolved = await this.resolveBaseForRead();
    return {
      baseDir: resolved.baseDir,
      storeFile: this.storePath(resolved.baseDir),
      isCustom: resolved.isCustom,
      ...(resolved.error ? { error: resolved.error } : {}),
    };
  }

  async getState(agentId?: string): Promise<PromptRolesState> {
    const resolved = await this.resolveBaseForRead();
    const storage: PromptRolesStorageInfo = {
      baseDir: resolved.baseDir,
      storeFile: this.storePath(resolved.baseDir),
      isCustom: resolved.isCustom,
      ...(resolved.error ? { error: resolved.error } : {}),
    };
    const store = await this.readPersisted(resolved.baseDir);
    const prompts = this.materializePrompts(store);
    const roles = this.materializeRoles(store);

    let activeRoleId: string | null = null;
    if (agentId) {
      const bound = store.sessionRoles[agentId]?.roleId ?? null;
      if (bound && roles.some((r) => r.id === bound)) {
        activeRoleId = bound;
      }
    }

    return {
      prompts,
      roles,
      activeRoleId,
      sessionRoleCount: Object.keys(store.sessionRoles).length,
      storage,
    };
  }

  async upsertPrompt(rawInput: PromptUpsertInput): Promise<PromptTemplate> {
    const input = promptUpsertInputSchema.parse(rawInput);
    return this.withLock(async () => {
      const { baseDir } = await this.requireValidBaseDir();
      const store = await this.readPersisted(baseDir);
      const now = new Date().toISOString();

      const targetId = input.id ?? generateCustomId("prm");
      const isBuiltin = this.builtinPromptMap.has(targetId);

      const allCurrent = this.materializePrompts(store);
      const slugLower = input.slug.toLowerCase();
      const duplicateSlug = allCurrent.find(
        (item) => item.id !== targetId && item.slug.toLowerCase() === slugLower,
      );
      if (duplicateSlug) {
        throw new Error(`快捷别名 "${input.slug}" 已被模板「${duplicateSlug.title}」占用。`);
      }

      const cleanTags = dedupeStrings(input.tags);
      if (cleanTags.length === 0) {
        throw new Error("至少需要提供一个有效标签。");
      }

      const record = {
        id: targetId,
        slug: input.slug,
        title: input.title,
        description: input.description,
        tags: cleanTags,
        body: input.body,
        defaultValues: input.defaultValues,
        updatedAt: now,
      };

      if (isBuiltin) {
        store.promptOverrides[targetId] = record;
      } else {
        const idx = store.customPrompts.findIndex((item) => item.id === targetId);
        if (idx >= 0) {
          store.customPrompts[idx] = record;
        } else {
          if (store.customPrompts.length >= MAX_CUSTOM_PROMPTS) {
            throw new Error(`自定义提示词数量已达上限（${MAX_CUSTOM_PROMPTS}）。`);
          }
          store.customPrompts.push(record);
        }
      }

      await this.writePersisted(baseDir, store);
      const saved = this.materializePrompts(store).find((item) => item.id === targetId);
      if (!saved) {
        throw new Error("保存提示词后无法回读结果。");
      }
      return saved;
    });
  }

  async deletePrompt(id: string): Promise<{ deletedId: string; restoredBuiltin: boolean }> {
    const validId = entityIdSchema.parse(id);
    return this.withLock(async () => {
      const { baseDir } = await this.requireValidBaseDir();
      const store = await this.readPersisted(baseDir);

      if (this.builtinPromptMap.has(validId)) {
        if (!store.promptOverrides[validId]) {
          throw new Error("内置提示词不可删除；如需修改可直接编辑或取消置顶。");
        }
        delete store.promptOverrides[validId];
        await this.writePersisted(baseDir, store);
        return { deletedId: validId, restoredBuiltin: true };
      }

      const beforeLen = store.customPrompts.length;
      store.customPrompts = store.customPrompts.filter((item) => item.id !== validId);
      if (store.customPrompts.length === beforeLen) {
        throw new Error(`未找到编号为 ${validId} 的提示词模板。`);
      }
      store.pinnedPromptIds = store.pinnedPromptIds.filter((pid) => pid !== validId);
      await this.writePersisted(baseDir, store);
      return { deletedId: validId, restoredBuiltin: false };
    });
  }

  async togglePinPrompt(
    id: string,
    explicitPinned?: boolean,
  ): Promise<{ id: string; pinned: boolean }> {
    const validId = entityIdSchema.parse(id);
    return this.withLock(async () => {
      const { baseDir } = await this.requireValidBaseDir();
      const store = await this.readPersisted(baseDir);
      const current = this.materializePrompts(store).find((item) => item.id === validId);
      if (!current) {
        throw new Error(`未找到编号为 ${validId} 的提示词模板。`);
      }
      const nextPinned = explicitPinned ?? !current.pinned;
      const isBuiltin = this.builtinPromptMap.has(validId);
      const builtinDefaultPinned = this.builtinPromptMap.get(validId)?.pinned ?? false;

      store.pinnedPromptIds = store.pinnedPromptIds.filter((pid) => pid !== validId);
      store.unpinnedBuiltinPromptIds = store.unpinnedBuiltinPromptIds.filter(
        (pid) => pid !== validId,
      );

      if (nextPinned) {
        if (!isBuiltin || !builtinDefaultPinned) {
          store.pinnedPromptIds.push(validId);
        }
      } else if (isBuiltin && builtinDefaultPinned) {
        store.unpinnedBuiltinPromptIds.push(validId);
      }

      await this.writePersisted(baseDir, store);
      return { id: validId, pinned: nextPinned };
    });
  }

  async upsertRole(rawInput: RoleUpsertInput): Promise<RolePreset> {
    const input = roleUpsertInputSchema.parse(rawInput);
    return this.withLock(async () => {
      const { baseDir } = await this.requireValidBaseDir();
      const store = await this.readPersisted(baseDir);
      const now = new Date().toISOString();

      const targetId = input.id ?? generateCustomId("rol");
      const isBuiltin = this.builtinRoleMap.has(targetId);

      const allCurrent = this.materializeRoles(store);
      const slugLower = input.slug.toLowerCase();
      const duplicateSlug = allCurrent.find(
        (item) => item.id !== targetId && item.slug.toLowerCase() === slugLower,
      );
      if (duplicateSlug) {
        throw new Error(`角色别名 "${input.slug}" 已被角色「${duplicateSlug.name}」占用。`);
      }

      const record = {
        id: targetId,
        slug: input.slug,
        name: input.name,
        summary: input.summary,
        instructions: input.instructions,
        focusAreas: dedupeStrings(input.focusAreas),
        tone: input.tone,
        updatedAt: now,
      };

      if (isBuiltin) {
        store.roleOverrides[targetId] = record;
      } else {
        const idx = store.customRoles.findIndex((item) => item.id === targetId);
        if (idx >= 0) {
          store.customRoles[idx] = record;
        } else {
          if (store.customRoles.length >= MAX_CUSTOM_ROLES) {
            throw new Error(`自定义角色数量已达上限（${MAX_CUSTOM_ROLES}）。`);
          }
          store.customRoles.push(record);
        }
      }

      await this.writePersisted(baseDir, store);
      const saved = this.materializeRoles(store).find((item) => item.id === targetId);
      if (!saved) {
        throw new Error("保存角色后无法回读结果。");
      }
      return saved;
    });
  }

  async deleteRole(
    id: string,
  ): Promise<{
    deletedId: string;
    restoredBuiltin: boolean;
    clearedSessions: number;
    clearedAgentIds: string[];
  }> {
    const validId = entityIdSchema.parse(id);
    return this.withLock(async () => {
      const { baseDir } = await this.requireValidBaseDir();
      const store = await this.readPersisted(baseDir);

      if (this.builtinRoleMap.has(validId)) {
        if (!store.roleOverrides[validId]) {
          throw new Error("内置角色不可删除；如需调整可直接编辑。");
        }
        delete store.roleOverrides[validId];
        await this.writePersisted(baseDir, store);
        return { deletedId: validId, restoredBuiltin: true, clearedSessions: 0, clearedAgentIds: [] };
      }

      const beforeLen = store.customRoles.length;
      store.customRoles = store.customRoles.filter((item) => item.id !== validId);
      if (store.customRoles.length === beforeLen) {
        throw new Error(`未找到编号为 ${validId} 的协作角色。`);
      }

      store.pinnedRoleIds = store.pinnedRoleIds.filter((rid) => rid !== validId);

      const clearedAgentIds: string[] = [];
      for (const [agentKey, binding] of Object.entries(store.sessionRoles)) {
        if (binding.roleId === validId) {
          delete store.sessionRoles[agentKey];
          clearedAgentIds.push(agentKey);
        }
      }

      await this.writePersisted(baseDir, store);
      return {
        deletedId: validId,
        restoredBuiltin: false,
        clearedSessions: clearedAgentIds.length,
        clearedAgentIds,
      };
    });
  }

  async togglePinRole(
    id: string,
    explicitPinned?: boolean,
  ): Promise<{ id: string; pinned: boolean }> {
    const validId = entityIdSchema.parse(id);
    return this.withLock(async () => {
      const { baseDir } = await this.requireValidBaseDir();
      const store = await this.readPersisted(baseDir);
      const current = this.materializeRoles(store).find((item) => item.id === validId);
      if (!current) {
        throw new Error(`未找到编号为 ${validId} 的协作角色。`);
      }
      const nextPinned = explicitPinned ?? !current.pinned;
      const isBuiltin = this.builtinRoleMap.has(validId);
      const builtinDefaultPinned = this.builtinRoleMap.get(validId)?.pinned ?? false;

      store.pinnedRoleIds = store.pinnedRoleIds.filter((rid) => rid !== validId);
      store.unpinnedBuiltinRoleIds = store.unpinnedBuiltinRoleIds.filter((rid) => rid !== validId);

      if (nextPinned) {
        if (!isBuiltin || !builtinDefaultPinned) {
          store.pinnedRoleIds.push(validId);
        }
      } else if (isBuiltin && builtinDefaultPinned) {
        store.unpinnedBuiltinRoleIds.push(validId);
      }

      await this.writePersisted(baseDir, store);
      return { id: validId, pinned: nextPinned };
    });
  }

  async setSessionRole(
    agentId: string,
    roleId: string | null,
  ): Promise<{ agentId: string; activeRoleId: string | null; role: RolePreset | null }> {
    const trimmedAgentId = agentId.trim();
    if (!trimmedAgentId) {
      throw new Error("会话编号不能为空。");
    }

    return this.withLock(async () => {
      const { baseDir } = await this.requireValidBaseDir();
      const store = await this.readPersisted(baseDir);

      if (roleId === null) {
        delete store.sessionRoles[trimmedAgentId];
        await this.writePersisted(baseDir, store);
        return { agentId: trimmedAgentId, activeRoleId: null, role: null };
      }

      const validRoleId = entityIdSchema.parse(roleId);
      const role = this.materializeRoles(store).find((item) => item.id === validRoleId);
      if (!role) {
        throw new Error(`未找到编号为 ${validRoleId} 的协作角色。`);
      }

      store.sessionRoles[trimmedAgentId] = {
        roleId: role.id,
        updatedAt: new Date().toISOString(),
      };
      store.sessionRoles = pruneSessionRoles(store.sessionRoles);
      await this.writePersisted(baseDir, store);

      return { agentId: trimmedAgentId, activeRoleId: role.id, role };
    });
  }

  async getActiveRoleForSession(
    agentId: string,
    metadataState: RoleMetadataState = { kind: "unset" },
  ): Promise<RolePreset | null> {
    if (metadataState.kind === "cleared") return null;

    const resolved = await this.resolveBaseForRead();
    if (resolved.error) return null;
    const store = await this.readPersisted(resolved.baseDir);
    const roles = this.materializeRoles(store);

    const effectiveId =
      metadataState.kind === "set"
        ? metadataState.roleId
        : (store.sessionRoles[agentId]?.roleId ?? null);
    if (!effectiveId) return null;
    return roles.find((item) => item.id === effectiveId) ?? null;
  }

  async resetDefaults(
    scope: "builtins" | "all" = "builtins",
  ): Promise<{ resetScope: "builtins" | "all"; promptCount: number; roleCount: number }> {
    return this.withLock(async () => {
      const { baseDir } = await this.requireValidBaseDir();
      const store = scope === "all" ? emptyStore() : await this.readPersisted(baseDir);

      if (scope === "builtins") {
        store.promptOverrides = {};
        store.roleOverrides = {};
        store.unpinnedBuiltinPromptIds = [];
        store.unpinnedBuiltinRoleIds = [];
      }

      await this.writePersisted(baseDir, store);
      return {
        resetScope: scope,
        promptCount: this.materializePrompts(store).length,
        roleCount: this.materializeRoles(store).length,
      };
    });
  }

  async searchAttachmentItems(query: string): Promise<PromptRolesAttachmentItem[]> {
    const resolved = await this.resolveBaseForRead();
    if (resolved.error) return [];
    const clampedQuery = query.slice(0, 200);
    const store = await this.readPersisted(resolved.baseDir);
    const prompts = filterPrompts(this.materializePrompts(store), { query: clampedQuery }).slice(0, 15);
    const roles = filterRoles(this.materializeRoles(store), clampedQuery).slice(0, 8);

    return [
      ...prompts.map((prompt) => buildPromptAttachmentItem(prompt)),
      ...roles.map((role) => buildRoleAttachmentItem(role)),
    ];
  }
}
