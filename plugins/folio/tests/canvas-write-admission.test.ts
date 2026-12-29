import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createCanvasTakeoverController } from "../server/canvas-takeover.js";
import { CanvasStore } from "../server/canvas/storage.js";
import {
  buildCanvasConfirmationSettings, CANVAS_HANDOFF_FILE, CANVAS_TAKEOVER_CHALLENGE_FILE, CANVAS_WRITER_LEASE_FILE,
  type FolioCanvasSettings,
} from "../shared/canvas-takeover.js";

let home: string;
beforeEach(async () => {
  home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "folio-admission-"));
});
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

function setup(plugins: Record<string, unknown> = {}) {
  const canvas: FolioCanvasSettings = { mode: "unconfigured", storageDir: "", enableAgentTools: true, allowFolioStageAgents: true };
  const paseo = {
    config: { get: async () => ({ config: { plugins } }) },
    hosts: { list: async () => ({ self: { serverId: "host-fixture" }, hosts: [] }) },
  };
  const controller = createCanvasTakeoverController({ env: { PASEO_HOME: home }, readSettings: async () => ({
    status: "ready", revision: canvas.mode, canvas: { ...canvas },
  }) });
  const root = path.join(home, "canvas-data");
  return { canvas, paseo, controller, root, lease: path.join(root, ".runtime", CANVAS_WRITER_LEASE_FILE) };
}

it("requires operator proof with an unresolved runtime path and binds confirmation to the configured slot", async () => {
  const slot = { source: "directory", path: path.join(home, "existing-canvas"), enabled: true };
  const { canvas, paseo, controller, root, lease } = setup({ canvas: slot });
  try {
    expect(await controller.resolveStorage(paseo)).toMatchObject({ ok: false });
    const migration = path.join(root, ".migration");
    const challenge = JSON.parse(await fs.readFile(path.join(migration, CANVAS_TAKEOVER_CHALLENGE_FILE), "utf8"));
    await fs.writeFile(path.join(migration, CANVAS_HANDOFF_FILE), JSON.stringify({
      protocolVersion: 1, kind: "legacy-canvas-handoff", status: "ready", writerDisabled: true,
      sourceSettingsRevision: "old-revision", acknowledgedAt: new Date().toISOString(),
      acknowledgedChallengeId: challenge.challengeId, sourcePath: "unresolved:canvas-slot",
      enableAgentTools: false, allowFolioStageAgents: false, storageDir: "",
    }));
    const runtime = await controller.getRuntimeState(paseo);
    expect(runtime).toMatchObject({ canWrite: false, canConfirmTakeover: true,
      handoffPreview: { fresh: true, pathVerified: null }, candidate: { requiresOperatorCheck: true } });
    expect(buildCanvasConfirmationSettings({ canvas, runtime }).ok).toBe(false);
    const confirmed = buildCanvasConfirmationSettings({ canvas, runtime, confirmations: { operatorChecked: true } });
    if (!confirmed.ok) throw new Error(confirmed.message);
    Object.assign(canvas, confirmed.settings);
    await expect(controller.resolveStorage(paseo)).resolves.toMatchObject({ ok: true,
      effectiveSettings: { enableAgentTools: false, allowFolioStageAgents: false } });
    expect((await fs.stat(lease)).isFile()).toBe(true);
    slot.path = path.join(home, "replacement-source");
    await expect(controller.resolveStorage(paseo)).resolves.toMatchObject({ ok: false });
    await expect(fs.stat(lease)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await controller.stop(); }
});

it.each(["legacy card", "invalid snapshot", "foreign root"])("cannot activate after disabling with %s", async (evidence) => {
  const { canvas, paseo, controller, root, lease } = setup();
  try {
    const migration = path.join(root, ".migration");
    await fs.mkdir(migration, { recursive: true });
    if (evidence === "legacy card") await fs.mkdir(path.join(root, "old-workspace"));
    else await fs.writeFile(path.join(migration, evidence === "invalid snapshot" ? CANVAS_HANDOFF_FILE : "canvas-root-owner.v1.json"), "{}");
    for (const mode of ["unconfigured", "disabled", "active"] as const) {
      canvas.mode = mode;
      const resolution = await controller.resolveStorage(paseo);
      expect(resolution).toMatchObject({ ok: false, state: "takeover_confirmation_required" });
      expect(resolution.runtimeState.candidate?.kind).not.toBe("disabled");
    }
    await expect(fs.stat(lease)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await controller.stop(); }
});

it.each(["root", "parent"])("does not write a card or lease through a symlink at the %s", async (segment) => {
  const { canvas, paseo, controller } = setup();
  const repo = path.join(home, "checkout");
  const alias = path.join(home, "alias");
  await fs.mkdir(path.join(repo, ".git"), { recursive: true });
  await fs.symlink(repo, alias, "junction");
  const baseDir = segment === "root" ? alias : path.join(alias, "drafts");
  canvas.mode = "active";
  canvas.storageDir = baseDir;
  try {
    await expect(controller.resolveStorage(paseo)).resolves.toMatchObject({ ok: false });
    const store = new CanvasStore(() => ({ baseDir, isCustom: true }));
    await expect(store.createCard({ workspaceId: "wks_local", agentId: "agt_local", title: "Draft", html: "<p>Local</p>" }))
      .rejects.toThrow("符号链接");
    expect(await fs.readdir(repo)).toEqual([".git"]);
  } finally { await controller.stop(); }
});

it("keeps its lease through admitted work but refuses a stalled admission from an older settings generation", async () => {
  const { canvas, paseo, controller, lease } = setup();
  const running = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const resumeLookup = Promise.withResolvers<void>();
  const lookupStarted = Promise.withResolvers<void>();
  const admitted = controller.withStorage(paseo, async () => {
    running.resolve();
    await resume.promise;
    expect((await fs.stat(lease)).isFile()).toBe(true);
  });
  try {
    await running.promise;
    const get = paseo.config.get;
    vi.spyOn(paseo.config, "get").mockImplementationOnce(async () => {
      lookupStarted.resolve();
      await resumeLookup.promise;
      return get();
    });
    const action = vi.fn(async () => undefined);
    const refused = expect(controller.withStorage(paseo, action)).rejects.toThrow();
    await lookupStarted.promise;
    canvas.mode = "disabled";
    await controller.onSettingsChanged();
    expect((await fs.stat(lease)).isFile()).toBe(true);
    resumeLookup.resolve();
    await refused;
    expect(action).not.toHaveBeenCalled();
  } finally {
    resume.resolve();
    resumeLookup.resolve();
    await admitted;
    await controller.stop();
  }
  await expect(fs.stat(lease)).rejects.toMatchObject({ code: "ENOENT" });
});
