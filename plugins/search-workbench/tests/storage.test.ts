import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ArchivedWorkspaceStore,
  SavedViewsStore,
  resolveSearchDataDir,
} from "../server/storage.js";

describe("SavedViewsStore & ArchivedWorkspaceStore", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-search-wb-"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("resolves storage directory under PASEO_HOME or ~/.paseo", () => {
    expect(
      resolveSearchDataDir({
        env: { PASEO_HOME: "/custom/paseo-home" },
        homedir: "/Users/demo",
      }),
    ).toBe(path.join("/custom/paseo-home", "search-workbench-data"));

    expect(
      resolveSearchDataDir({
        env: {},
        homedir: "/Users/demo",
      }),
    ).toBe(path.join("/Users/demo", ".paseo", "search-workbench-data"));
  });

  it("saves, lists, renames, deletes, and reloads custom views atomically", async () => {
    const store = new SavedViewsStore(() => tmpDir);
    expect(await store.listViews()).toEqual([]);

    const created1 = await store.saveView({
      name: "Folio 近期任务",
      query: "project:folio updated:7d",
      sort: "updated_desc",
    });
    const created2 = await store.saveView({
      name: "Gemini 归档排障",
      query: "state:archived model:gemini-4-neon status:error",
      sort: "updated_desc",
    });

    expect(created1.view.id).toMatch(/^view_/);
    expect(created2.views.map((v) => v.name)).toEqual(["Folio 近期任务", "Gemini 归档排障"]);

    // Rename existing view
    const renamed = await store.saveView({
      id: created1.view.id,
      name: "Folio 近 7 天任务",
      query: "project:folio updated:7d",
      sort: "title_asc",
    });
    expect(renamed.view.name).toBe("Folio 近 7 天任务");
    expect(renamed.view.sort).toBe("title_asc");

    // Delete second view
    const deleted = await store.deleteView(created2.view.id);
    expect(deleted.deletedId).toBe(created2.view.id);
    expect(deleted.views).toHaveLength(1);

    // Reload with fresh store instance to simulate plugin restart
    const reloaded = new SavedViewsStore(() => tmpDir);
    const listAfterRestart = await reloaded.listViews();
    expect(listAfterRestart).toHaveLength(1);
    expect(listAfterRestart[0]?.name).toBe("Folio 近 7 天任务");
    expect(listAfterRestart[0]?.query).toBe("project:folio updated:7d");
    expect(listAfterRestart[0]?.sort).toBe("title_asc");
  });

  it("rejects modifying or deleting builtin preset IDs and duplicate names", async () => {
    const store = new SavedViewsStore(() => tmpDir);
    await store.saveView({ name: "我的视图", query: "state:archived", sort: "updated_desc" });

    await expect(
      store.saveView({ name: "我的视图", query: "state:active", sort: "updated_desc" }),
    ).rejects.toThrow(/已存在/);

    await expect(
      store.saveView({ name: "全部记录", query: "state:active", sort: "updated_desc" }),
    ).rejects.toThrow(/内置/);

    await expect(
      store.saveView({ id: "preset:all", name: "改内置", query: "", sort: "updated_desc" }),
    ).rejects.toThrow(/内置/);

    await expect(store.deleteView("preset:active")).rejects.toThrow(/内置/);
  });

  it("blocks symlink escapes in views.json", async () => {
    const outside = path.join(tmpDir, "outside.json");
    const subDir = path.join(tmpDir, "data");
    await fs.mkdir(subDir, { recursive: true });
    await fs.writeFile(outside, "{}", "utf8");
    await fs.symlink(outside, path.join(subDir, "views.json"));

    const store = new SavedViewsStore(() => subDir);
    await expect(store.listViews()).rejects.toThrow(/符号链接/);
  });

  it("persists and reloads hook-captured archived workspaces", async () => {
    const store = new ArchivedWorkspaceStore(() => tmpDir);
    await store.recordArchivedWorkspace({
      id: "ws-empty-1",
      name: "empty-spike",
      projectId: "prj_1",
      projectName: "paseo-plugins",
      cwd: "/tmp/empty-spike",
      branch: "feat/empty",
      archivedAt: "2026-12-22T11:00:00.000Z",
    });

    const reloaded = new ArchivedWorkspaceStore(() => tmpDir);
    const records = await reloaded.listRecords();
    expect(records).toHaveLength(1);
    expect(records[0]?.id).toBe("ws-empty-1");
    expect(records[0]?.projectName).toBe("paseo-plugins");
    expect(records[0]?.branch).toBe("feat/empty");
    expect(records[0]?.cwdName).toBe("empty-spike");
    // Data minimization: full path should not be persisted
    const rawDisk = await fs.readFile(path.join(tmpDir, "archive-workspaces.json"), "utf8");
    expect(rawDisk).not.toContain("/tmp/empty-spike");
  });

  it("serializes concurrent saves cleanly and reports corrupt views.json while degrading corrupt archive cache", async () => {
    const viewStore = new SavedViewsStore(() => tmpDir);
    await Promise.all([
      viewStore.saveView({ name: "视图 A", query: "type:agent", sort: "updated_desc" }),
      viewStore.saveView({ name: "视图 B", query: "type:workspace", sort: "updated_desc" }),
      viewStore.saveView({ name: "视图 C", query: "state:archived", sort: "updated_desc" }),
    ]);
    const all = await viewStore.listViews();
    expect(all.map((v) => v.name).sort()).toEqual(["视图 A", "视图 B", "视图 C"]);

    await fs.writeFile(path.join(tmpDir, "views.json"), "{not-valid-json", "utf8");
    await expect(viewStore.listViews()).rejects.toThrow(/已损坏/);

    await fs.writeFile(path.join(tmpDir, "archive-workspaces.json"), "{broken", "utf8");
    const archiveStore = new ArchivedWorkspaceStore(() => tmpDir);
    expect(await archiveStore.listRecords()).toEqual([]);
  });
});
