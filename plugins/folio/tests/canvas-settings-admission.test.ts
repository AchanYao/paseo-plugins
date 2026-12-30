import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DEFAULT_FOLIO_CANVAS_SETTINGS } from "../shared/canvas-settings.js";
import { registerCanvas } from "../server/canvas/contribute.js";
import { CanvasSettingsController } from "../server/canvas/settings.js";

let home: string;
beforeEach(async () => { home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "folio-admission-")); });
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

function fixture() {
  const values = { canvas: { ...DEFAULT_FOLIO_CANVAS_SETTINGS } };
  const read = async () => ({ status: "ready" as const, values });
  const settings = new CanvasSettingsController(read, { PASEO_HOME: home });
  return { values, read, settings };
}

it("rejects delayed reads and writes on A→B→A and only reopens once admitted FS settles", async () => {
  const { settings, values, read } = fixture();
  const a = await settings.refresh();
  const admitting = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const held = settings.withStorage(a.storageGeneration, async (storage) => {
    admitting.resolve();
    await finish.promise;
    return storage.baseDir;
  });
  await admitting.promise;
  try {
    values.canvas.storageDir = path.join(home, "other");
    const toB = settings.apply(await read());
    const b = settings.snapshot();
    expect(b).toMatchObject({ state: "unavailable", storageRoot: null });
    expect(b.storageGeneration).not.toBe(a.storageGeneration);
    values.canvas.storageDir = "";
    const backToA = settings.apply(await read());
    const changing = settings.snapshot();
    expect(changing.storageGeneration).not.toBe(a.storageGeneration);
    expect(changing.storageGeneration).not.toBe(b.storageGeneration);
    for (const state of [a, b, changing]) {
      await expect(settings.withStorage(state.storageGeneration, async () => fs.writeFile(path.join(home, "wrong"), "late"))).rejects.toThrow();
    }
    await expect(fs.stat(path.join(home, "wrong"))).rejects.toMatchObject({ code: "ENOENT" });
    finish.resolve();
    expect(await held).toBe(a.storageRoot);
    await Promise.all([toB, backToA]);
    const reopened = settings.snapshot();
    expect(reopened).toMatchObject({ state: "ready", storageRoot: a.storageRoot });
    expect(await settings.withStorage(reopened.storageGeneration, async ({ baseDir }) => baseDir)).toBe(a.storageRoot);
  } finally {
    finish.resolve();
    await settings.stop();
  }
});

it("rejects unsafe ancestors and canonical system roots without creating candidate directories", async () => {
  const { settings } = fixture();
  const repo = path.join(home, "checkout");
  const alias = path.join(home, "alias");
  const plain = path.join(home, "ordinary-file");
  await fs.mkdir(repo);
  await fs.writeFile(path.join(repo, ".git"), "gitdir: somewhere-else\n");
  await fs.writeFile(plain, "not a directory");
  await fs.symlink(repo, alias, "junction");
  const original = await settings.refresh();
  const badPaths = [repo, path.join(repo, "missing"), alias, path.join(alias, "missing"), path.join(plain, "missing"),
    path.parse(home).root + ".", path.parse(home).root, "relative/path", `${home}/../data`, `//host/share`, `${home}\0bad`];
  for (const candidate of badPaths) {
    expect(await settings.validate(candidate)).toMatchObject({ ok: false, resolvedRoot: null, activeBaseDir: original.storageRoot });
  }
  const missing = path.join(home, "prospective", "canvases");
  expect(await settings.validate(missing)).toMatchObject({ ok: true, normalized: missing, resolvedRoot: missing });
  await expect(fs.stat(path.dirname(missing))).rejects.toMatchObject({ code: "ENOENT" });
  await settings.stop();
});

it("rechecks the root before opening an asset or annotation RPC and never falls back to the default", async () => {
  const { settings, values } = fixture();
  const root = path.join(home, "canvas");
  values.canvas.storageDir = root;
  const handlers = new Map<string, (input: unknown, context: { paseo: PluginHandlerContext["paseo"] }) => Promise<unknown>>();
  const canvas = registerCanvas({ handle: ({ name }: { name: string }, fn: never) => handlers.set(name, fn) } as unknown as PluginServerContext, settings);
  const paseo = {} as PluginHandlerContext["paseo"];
  try {
    const { storageGeneration } = await settings.refresh();
    const seed = await canvas.withStore(paseo, storageGeneration, (store) => store.createCard({
      workspaceId: "wks_source", agentId: "agt_owner", html: "<p>draft</p>", title: "Draft",
    }));
    const meta = path.join(root, "wks_source", "cards", seed.cardId, "meta.json");
    const content = await fs.readFile(meta, "utf8");
    const moved = path.join(home, "saved");
    await fs.rename(root, moved);
    await fs.symlink(moved, root, "junction");
    const input = { storageGeneration, workspaceId: seed.workspaceId, cardId: seed.cardId };
    await expect(handlers.get("canvas.asset.get")!({ ...input, assetId: "ast_012345abcdef" }, { paseo })).rejects.toThrow();
    await expect(handlers.get("canvas.annotation.add")!({ ...input, comment: "late" }, { paseo })).rejects.toThrow();
    expect(settings.snapshot()).toMatchObject({ state: "invalid", storageRoot: null });
    expect(await fs.readFile(path.join(moved, path.relative(root, meta)), "utf8")).toBe(content);
    await expect(fs.stat(path.join(home, "canvas-data"))).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    canvas.dispose();
    await settings.stop();
  }
});
