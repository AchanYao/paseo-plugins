import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PromptRolesStore, resolvePromptRolesBaseDir } from "../server/storage.js";
import { BUILTIN_PROMPTS, BUILTIN_ROLES } from "../shared/defaults.js";

describe("PromptRolesStore atomic JSON persistence and CRUD", () => {
  let tmpDir = "";
  let store: PromptRolesStore;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-prompt-roles-store-"));
    store = new PromptRolesStore(() => ({ baseDir: tmpDir, isCustom: true }));
  });

  afterEach(async () => {
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("returns curated built-in prompts and roles on fresh store without creating files prematurely", async () => {
    const state = await store.getState("agent_1");
    expect(state.prompts.length).toBe(BUILTIN_PROMPTS.length);
    expect(state.roles.length).toBe(BUILTIN_ROLES.length);
    expect(state.activeRoleId).toBeNull();

    const files = await fs.readdir(tmpDir);
    expect(files).toEqual([]);
  });

  it("creates, edits, pins, reloads, and deletes custom prompts atomically", async () => {
    const created = await store.upsertPrompt({
      slug: "sql-audit",
      title: "SQL 慢查询审计",
      description: "检查索引与锁冲突",
      tags: ["排障根因", "代码审查"],
      body: "请审计 {{table}} 的慢查询 {{sql}}",
      defaultValues: { table: "orders" },
    });
    expect(created.builtin).toBe(false);
    expect(created.id.startsWith("prm_")).toBe(true);

    const pinRes = await store.togglePinPrompt(created.id, true);
    expect(pinRes.pinned).toBe(true);

    // Reload from fresh instance to verify JSON persistence on disk
    const freshStore = new PromptRolesStore(() => ({ baseDir: tmpDir, isCustom: true }));
    const reloaded = await freshStore.getState();
    const found = reloaded.prompts.find((item) => item.id === created.id);
    expect(found?.title).toBe("SQL 慢查询审计");
    expect(found?.pinned).toBe(true);

    // Edit existing custom prompt
    const edited = await freshStore.upsertPrompt({
      id: created.id,
      slug: "sql-audit",
      title: "SQL 索引与锁审计",
      description: "更新简介",
      tags: ["排障根因"],
      body: "审查 {{sql}}",
      defaultValues: {},
    });
    expect(edited.title).toBe("SQL 索引与锁审计");

    // Delete custom prompt
    const del = await freshStore.deletePrompt(created.id);
    expect(del).toEqual({ deletedId: created.id, restoredBuiltin: false });

    const afterDelete = await freshStore.getState();
    expect(afterDelete.prompts.some((item) => item.id === created.id)).toBe(false);
  });

  it("rejects duplicate slugs and protects unmodified built-in prompts from deletion", async () => {
    await expect(
      store.upsertPrompt({
        slug: "REVIEW", // collides with built-in "review"
        title: "重复别名",
        description: "",
        tags: ["代码审查"],
        body: "body",
        defaultValues: {},
      }),
    ).rejects.toThrow("已被模板");

    await expect(store.deletePrompt("builtin-code-review")).rejects.toThrow("内置提示词不可删除");

    // Editing a built-in creates an override, and deleting restores the built-in default
    const overridden = await store.upsertPrompt({
      id: "builtin-code-review",
      slug: "review",
      title: "定制版代码审查",
      description: "定制简介",
      tags: ["代码审查"],
      body: "请审查 {{file}}",
      defaultValues: {},
    });
    expect(overridden.builtin).toBe(true);
    expect(overridden.customized).toBe(true);

    const restored = await store.deletePrompt("builtin-code-review");
    expect(restored.restoredBuiltin).toBe(true);

    const state = await store.getState();
    const backToDefault = state.prompts.find((p) => p.id === "builtin-code-review");
    expect(backToDefault?.customized).toBe(false);
    expect(backToDefault?.title).toBe(BUILTIN_PROMPTS[0]!.title);
  });

  it("persists per-session active roles and clears session bindings when custom role is deleted", async () => {
    const customRole = await store.upsertRole({
      slug: "db-guru",
      name: "数据库性能顾问",
      summary: "专注执行计划与锁竞争",
      instructions: "优先分析索引选择性与事务隔离级别。",
      focusAreas: ["执行计划", "事务锁"],
      tone: "严谨",
    });

    const bound = await store.setSessionRole("agent_alpha", customRole.id);
    expect(bound.activeRoleId).toBe(customRole.id);
    expect(bound.role?.name).toBe("数据库性能顾问");

    const active = await store.getActiveRoleForSession("agent_alpha");
    expect(active?.id).toBe(customRole.id);

    const delRes = await store.deleteRole(customRole.id);
    expect(delRes.clearedSessions).toBe(1);

    const afterDel = await store.getActiveRoleForSession("agent_alpha");
    expect(afterDel).toBeNull();
  });

  it("supports resetting built-in overrides while keeping custom items, or full reset", async () => {
    await store.upsertPrompt({
      id: "builtin-arch-decision",
      slug: "adr",
      title: "临时修改的架构拍板",
      description: "",
      tags: ["架构拍板"],
      body: "临时正文",
      defaultValues: {},
    });
    const custom = await store.upsertPrompt({
      slug: "my-custom",
      title: "我的专属模板",
      description: "",
      tags: ["内容创作"],
      body: "写 {{topic}}",
      defaultValues: {},
    });
    await store.setSessionRole("agent_keep", "strict-architect");

    await store.resetDefaults("builtins");
    const afterBuiltinsReset = await store.getState("agent_keep");
    expect(
      afterBuiltinsReset.prompts.find((p) => p.id === "builtin-arch-decision")?.customized,
    ).toBe(false);
    expect(afterBuiltinsReset.prompts.some((p) => p.id === custom.id)).toBe(true);
    expect(afterBuiltinsReset.activeRoleId).toBe("strict-architect");

    await store.resetDefaults("all");
    const afterAllReset = await store.getState("agent_keep");
    expect(afterAllReset.prompts.some((p) => p.id === custom.id)).toBe(false);
    expect(afterAllReset.activeRoleId).toBeNull();
  });

  it("rejects symlinked storage root or store.json file", async () => {
    const realTarget = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-pr-real-"));
    const symlinkPath = path.join(tmpDir, "store.json");
    const decoyFile = path.join(realTarget, "decoy.json");
    await fs.writeFile(decoyFile, "{}", "utf8");
    await fs.symlink(decoyFile, symlinkPath);

    try {
      await expect(store.getState()).rejects.toThrow("符号链接");
    } finally {
      await fs.rm(realTarget, { recursive: true, force: true });
    }
  });

  it("resolves default base dir using PASEO_HOME when custom dir is empty", () => {
    const resolved = resolvePromptRolesBaseDir({
      savedStorageDir: "",
      env: { PASEO_HOME: "/tmp/custom-paseo-home" },
      homedir: "/tmp/fallback-home",
      platform: "posix",
    });
    expect(resolved.isCustom).toBe(false);
    expect(resolved.baseDir).toBe(path.join("/tmp/custom-paseo-home", "prompt-roles-data"));
  });

  it("reports corrupted store.json clearly and allows recovery via resetDefaults('all')", async () => {
    await fs.writeFile(path.join(tmpDir, "store.json"), "{ not-valid-json", "utf8");
    await expect(store.getState()).rejects.toThrow("JSON 已损坏");

    const recovered = await store.resetDefaults("all");
    expect(recovered.promptCount).toBe(BUILTIN_PROMPTS.length);

    const state = await store.getState();
    expect(state.prompts.length).toBe(BUILTIN_PROMPTS.length);
  });

  it("rejects writes when storageDir config is invalid or points to a regular file", async () => {
    const invalidStore = new PromptRolesStore(() => ({
      baseDir: tmpDir,
      isCustom: false,
      error: "存储目录不能包含 `..` 路径穿越段",
    }));
    await expect(
      invalidStore.upsertPrompt({
        slug: "blocked",
        title: "Blocked",
        description: "",
        tags: ["代码审查"],
        body: "body",
        defaultValues: {},
      }),
    ).rejects.toThrow("插件存储目录配置无效");

    const filePath = path.join(tmpDir, "not-a-directory");
    await fs.writeFile(filePath, "hello", "utf8");
    const fileBackedStore = new PromptRolesStore(() => ({
      baseDir: filePath,
      isCustom: true,
    }));
    await expect(fileBackedStore.getState()).rejects.toThrow("不是目录");
  });

  it("serializes concurrent Promise.all writes cleanly via withLock without losing items", async () => {
    const count = 8;
    await Promise.all(
      Array.from({ length: count }, (_, idx) =>
        store.upsertPrompt({
          slug: `concurrent-${idx}`,
          title: `并发模板 ${idx}`,
          description: "",
          tags: ["架构拍板"],
          body: `检查模块 {{m_${idx}}}`,
          defaultValues: {},
        }),
      ),
    );

    const state = await store.getState();
    for (let idx = 0; idx < count; idx += 1) {
      expect(state.prompts.some((item) => item.slug === `concurrent-${idx}`)).toBe(true);
    }
  });
});
