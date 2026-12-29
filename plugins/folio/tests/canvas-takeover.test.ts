import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CANVAS_HANDOFF_FILE,
  CANVAS_TAKEOVER_CHALLENGE_FILE,
  CANVAS_WRITER_LEASE_FILE,
  buildCanvasConfirmationSettings,
  canvasHandoffSnapshotSchema,
  canvasTakeoverDraftResetKey,
  canvasWriterLeaseSchema,
  initialCanvasTakeoverDraft,
  type CanvasRuntimeState,
  type FolioCanvasSettings,
} from "../shared/canvas-takeover.js";
import {
  CanvasTakeoverBlockedError,
  createCanvasTakeoverController as createController,
  type CanvasTakeoverControllerOptions,
  type CanvasTakeoverSettingsRead,
} from "../server/canvas-takeover.js";
import { CanvasStore } from "../server/canvas/storage.js";
import { normalizeFolioCanvasSettings } from "../shared/canvas-takeover.js";

function createCanvasTakeoverController(
  options: Omit<CanvasTakeoverControllerOptions, "now"> & { now?: () => Date },
) {
  return createController({
    ...options,
    now: options.now ?? (() => new Date("2026-12-28T00:00:00.000Z")),
  });
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeContext(options?: {
  plugins?: Record<string, unknown>;
  canvas?: Partial<FolioCanvasSettings>;
  revision?: string;
  hostId?: string;
}) {
  const home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "folio-canvas-takeover-"));
  tempDirs.push(home);
  const paseoHome = path.join(home, "paseo-home");
  const defaultRoot = path.join(paseoHome, "canvas-data");
  const migrationDir = path.join(defaultRoot, ".migration");
  const customRoot = path.join(home, "custom-canvas-root");
  let plugins = options?.plugins ?? {};
  let revision = options?.revision ?? "rev-1";
  let canvas: FolioCanvasSettings = {
    mode: "unconfigured",
    storageDir: "",
    ...options?.canvas,
  };
  const readSettings = async (): Promise<CanvasTakeoverSettingsRead> => ({
    status: "ready",
    revision,
    canvas,
  });
  let hostId = options?.hostId ?? "host-install-1";
  const paseo = {
    config: {
      get: async () => ({ requestId: "config-1", config: { plugins } }),
    },
    hosts: {
      list: async () => ({ self: { serverId: hostId, label: "Test Host" }, hosts: [] }),
    },
  };
  const env = { PASEO_HOME: paseoHome } as NodeJS.ProcessEnv;
  const setHostId = (next: string) => {
    hostId = next;
  };
  const setSettings = (next: Partial<FolioCanvasSettings>, nextRevision?: string) => {
    canvas = { ...canvas, ...next };
    if (nextRevision) revision = nextRevision;
  };
  const setPlugins = (next: Record<string, unknown>) => {
    plugins = next;
  };
  return {
    home,
    paseoHome,
    defaultRoot,
    migrationDir,
    customRoot,
    env,
    paseo,
    readSettings,
    setSettings,
    setPlugins,
    setHostId,
  };
}

async function writeChallenge(
  dir: string,
  challengeId: string,
  sourcePath?: string,
  kind: "directory" | "managed" | "none" = sourcePath ? "directory" : "none",
) {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, CANVAS_TAKEOVER_CHALLENGE_FILE),
    JSON.stringify({
      protocolVersion: 1,
      kind: "canvas-takeover-challenge",
      challengeId,
      createdAt: "2026-12-28T00:00:00.000Z",
      sourceBinding: sourcePath
        ? { kind, path: sourcePath }
        : { kind: "none", path: null },
    }),
    "utf8",
  );
}

async function writeSnapshot(
  dir: string,
  overrides: Record<string, unknown> = {},
) {
  await fs.mkdir(dir, { recursive: true });
  const snapshot = canvasHandoffSnapshotSchema.parse({
    protocolVersion: 1,
    kind: "legacy-canvas-handoff",
    status: "ready",
    writerDisabled: true,
    sourceSettingsRevision: "rev-1",
    acknowledgedAt: "2026-12-28T00:00:01.000Z",
    acknowledgedChallengeId: null,
    sourcePath: "/opt/plugins/canvas",
    enableAgentTools: false,
    allowFolioStageAgents: false,
    storageDir: "",
    ...overrides,
  });
  await fs.writeFile(
    path.join(dir, CANVAS_HANDOFF_FILE),
    JSON.stringify(snapshot),
    "utf8",
  );
}

describe("canvas takeover handoff replay and candidate handshake", () => {
  it("rejects a replayed handoff acknowledged for an older challenge and accepts only a fresh acknowledgement", async () => {
    const ctx = await makeContext({
      plugins: {
        canvas: { source: "directory", path: "/opt/plugins/canvas", enabled: true },
      },
    });
    await writeChallenge(ctx.migrationDir, "11111111-1111-4111-8111-111111111111", "/opt/plugins/canvas");
    await writeSnapshot(ctx.migrationDir, {
      acknowledgedChallengeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      acknowledgedAt: "2026-12-27T00:00:00.000Z",
    });
    const controller = createCanvasTakeoverController({ readSettings: ctx.readSettings, env: ctx.env });
    try {
      const stale = await controller.getRuntimeState(ctx.paseo);
      expect(stale.state).toBe("takeover_confirmation_required");
      expect(stale.candidate?.canConfirm).toBe(false);
      expect(stale.candidate?.requiresFreshAcknowledgement).toBe(true);
      expect(stale.reason).toBe("transition_acknowledgement_stale");

      // Transition did not re-run with the current challenge: stale snapshot must not authorize takeover.
      const blocked = await controller.resolveStorage(ctx.paseo);
      expect(blocked.ok).toBe(false);

      const challengeId = stale.candidate?.challengeId;
      expect(challengeId).toBe("11111111-1111-4111-8111-111111111111");
      await writeSnapshot(ctx.migrationDir, {
        acknowledgedChallengeId: challengeId,
        storageDir: ctx.customRoot,
      });
      const fresh = await controller.getRuntimeState(ctx.paseo);
      expect(fresh.candidate?.canConfirm).toBe(true);
      expect(fresh.handoffPreview).toMatchObject({
        enableAgentTools: false,
        allowFolioStageAgents: false,
        storageDir: ctx.customRoot,
        sourceSettingsRevision: "rev-1",
      });
    } finally {
      await controller.stop();
    }
  });

  it("distinguishes managed upgrades from directory upgrades and requires the public operator check", async () => {
    const ctx = await makeContext({ plugins: {} });
    await fs.mkdir(path.join(ctx.defaultRoot, "wks_1", "cards", "crd_legacy"), { recursive: true });
    const controller = createCanvasTakeoverController({ readSettings: ctx.readSettings, env: ctx.env });
    try {
      const before = await controller.getRuntimeState(ctx.paseo);
      expect(before.state).toBe("takeover_confirmation_required");
      expect(before.candidate?.kind).toBe("managed_upgrade");
      expect(before.candidate?.requiresOperatorCheck).toBe(true);
      expect(before.candidate?.pathBinding).toBe("unverified_managed_source");
      expect(before.candidate?.operatorCheckCommand).toBe("paseo plugin ls canvas");
      expect(before.candidate?.canConfirm).toBe(false);

      const challengeId = before.candidate?.challengeId;
      expect(challengeId).toBeTruthy();
      await writeSnapshot(ctx.migrationDir, {
        acknowledgedChallengeId: challengeId,
        sourcePath: "/managed/cache/canvas/abc123",
      });
      const after = await controller.getRuntimeState(ctx.paseo);
      expect(after.candidate?.kind).toBe("managed_upgrade");
      expect(after.candidate?.canConfirm).toBe(true);
      expect(after.candidate?.requiresOperatorCheck).toBe(true);
      expect(after.handoffPreview).not.toBeNull();
    } finally {
      await controller.stop();
    }
  });

  it("supports a standalone new install with defaults and preserves explicit false flags after confirmation", async () => {
    const freshCtx = await makeContext({ plugins: {} });
    const freshController = createCanvasTakeoverController({ readSettings: freshCtx.readSettings, env: freshCtx.env });
    try {
      const state = await freshController.getRuntimeState(freshCtx.paseo);
      expect(state.state).toBe("active");
      expect(state.effectiveSettings).toMatchObject({
        enableAgentTools: true,
        allowFolioStageAgents: true,
        storageDir: "",
      });
      const resolved = await freshController.resolveStorage(freshCtx.paseo);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) expect(resolved.baseDir).toBe(freshCtx.defaultRoot);
    } finally {
      await freshController.stop();
    }

    const ctx = await makeContext({
      plugins: {
        canvas: { source: "directory", path: "/opt/plugins/canvas", enabled: true },
      },
    });
    const challengeId = "22222222-2222-4222-8222-222222222222";
    await writeChallenge(ctx.migrationDir, challengeId, "/opt/plugins/canvas");
    await writeSnapshot(ctx.migrationDir, {
      acknowledgedChallengeId: challengeId,
      storageDir: ctx.customRoot,
    });
    ctx.setSettings(
      {
        mode: "active",
        enableAgentTools: false,
        allowFolioStageAgents: false,
        storageDir: ctx.customRoot,
        takeoverChallengeId: challengeId,
        takeoverSourceRevision: "rev-1",
        takeoverSourceKind: "directory",
        takeoverSourcePath: "/opt/plugins/canvas",
        takeoverOperatorChecked: true,
        takeoverCompletedAt: "2026-12-28T00:00:02.000Z",
      },
      "rev-2",
    );
    const controller = createCanvasTakeoverController({ readSettings: ctx.readSettings, env: ctx.env });
    try {
      const state = await controller.getRuntimeState(ctx.paseo);
      expect(state.state).toBe("active");
      expect(state.effectiveSettings).toMatchObject({
        enableAgentTools: false,
        allowFolioStageAgents: false,
        storageDir: ctx.customRoot,
      });
      const resolved = await controller.resolveStorage(ctx.paseo);
      expect(resolved.ok).toBe(true);
      if (resolved.ok) expect(resolved.baseDir).toBe(path.resolve(ctx.customRoot));
    } finally {
      await controller.stop();
    }
  });



  it("rotates the challenge after a confirmed active cycle so resetting to unconfigured cannot replay the old acknowledgement", async () => {
    const ctx = await makeContext({
      plugins: {
        canvas: { source: "directory", path: "/opt/plugins/canvas", enabled: true },
      },
    });
    const oldChallengeId = "66666666-6666-4666-8666-666666666666";
    await writeChallenge(ctx.migrationDir, oldChallengeId, "/opt/plugins/canvas");
    await writeSnapshot(ctx.migrationDir, {
      acknowledgedChallengeId: oldChallengeId,
      storageDir: "",
    });
    ctx.setSettings(
      {
        mode: "active",
        enableAgentTools: false,
        allowFolioStageAgents: false,
        storageDir: "",
        takeoverChallengeId: oldChallengeId,
        takeoverSourceRevision: "rev-1",
        takeoverSourceKind: "directory",
        takeoverSourcePath: "/opt/plugins/canvas",
        takeoverOperatorChecked: true,
        takeoverCompletedAt: "2026-12-28T00:00:02.000Z",
      },
      "rev-2",
    );
    const controller = createCanvasTakeoverController({ readSettings: ctx.readSettings, env: ctx.env });
    try {
      const active = await controller.getRuntimeState(ctx.paseo);
      expect(active.state).toBe("active");
      expect(active.canWrite).toBe(true);

      // Reset to unconfigured while preserving the old snapshot/challenge and takeover fields.
      ctx.setSettings({ mode: "unconfigured" }, "rev-3");
      const reset = await controller.getRuntimeState(ctx.paseo);
      expect(reset.state).toBe("takeover_confirmation_required");
      expect(reset.candidate?.canConfirm).toBe(false);
      expect(reset.candidate?.challengeId).not.toBe(oldChallengeId);
      expect(reset.reason).toBe("transition_acknowledgement_stale");
    } finally {
      await controller.stop();
    }
  });

  it("accepts a managed install path only with a fresh acknowledgement and the operator check", async () => {
    const managedPath = (paseoHome: string) =>
      path.join(
        paseoHome,
        "plugins",
        "canvas",
        "11111111-2222-4333-8444-555555555555",
        "checkout",
        "plugins",
        "canvas",
      );
    const ctx = await makeContext({ plugins: {} });
    const managed = managedPath(ctx.paseoHome);
    ctx.setPlugins({
      canvas: { source: "directory", path: managed, enabled: true },
    });
    const challengeId = "44444444-4444-4444-8444-444444444444";
    await writeChallenge(ctx.migrationDir, challengeId, managed, "managed");
    await writeSnapshot(ctx.migrationDir, {
      acknowledgedChallengeId: "55555555-5555-4555-8555-555555555555",
      sourcePath: managed,
    });
    const controller = createCanvasTakeoverController({ readSettings: ctx.readSettings, env: ctx.env });
    try {
      const pending = await controller.getRuntimeState(ctx.paseo);
      expect(pending.state).toBe("takeover_confirmation_required");
      expect(pending.reason).toBe("transition_acknowledgement_stale");
      expect(pending.candidate?.kind).toBe("transition_pending_ack");
      expect(pending.candidate?.canConfirm).toBe(false);
      expect(pending.candidate?.pathBinding).toBe("verified_managed_path");
      expect(pending.candidate?.challengeId).toBe(challengeId);
      await writeSnapshot(ctx.migrationDir, {
        acknowledgedChallengeId: challengeId,
        sourcePath: managed,
      });
      const ready = await controller.getRuntimeState(ctx.paseo);
      expect(ready.candidate?.kind).toBe("managed_upgrade");
      expect(ready.candidate?.sourceKind).toBe("managed");
      expect(ready.candidate?.pathBinding).toBe("verified_managed_path");
      expect(ready.candidate?.requiresOperatorCheck).toBe(true);
      expect(ready.candidate?.canConfirm).toBe(true);
    } finally {
      await controller.stop();
    }
  });

  it("fails closed when config.get is unavailable unless first activation records operator-verified absence", async () => {
    const ctx = await makeContext({ plugins: {} });
    ctx.paseo.config.get = async () => {
      throw new Error("config rpc offline");
    };
    const controller = createCanvasTakeoverController({ readSettings: ctx.readSettings, env: ctx.env });
    try {
      const blocked = await controller.getRuntimeState(ctx.paseo);
      expect(blocked.state).toBe("takeover_confirmation_required");
      expect(blocked.reason).toBe("config_unavailable");
      expect(blocked.candidate?.kind).toBe("new_install_unverified");
      expect(blocked.candidate?.requiresOperatorCheck).toBe(true);
      expect(blocked.candidate?.canConfirm).toBe(true);
      expect((await controller.resolveStorage(ctx.paseo)).ok).toBe(false);

      ctx.setSettings(
        {
          mode: "active",
          enableAgentTools: true,
          allowFolioStageAgents: true,
          storageDir: "",
          takeoverSourceKind: "new_install",
          takeoverOperatorConfirmedAbsence: true,
        },
        "rev-2",
      );
      const gated = await controller.getRuntimeState(ctx.paseo);
      expect(gated.state).toBe("active");
      expect(gated.canWrite).toBe(true);
      const resolved = await controller.resolveStorage(ctx.paseo);
      expect(resolved.ok).toBe(true);
    } finally {
      await controller.stop();
    }

    const unverifiedCtx = await makeContext({ plugins: {} });
    unverifiedCtx.paseo.config.get = async () => {
      throw new Error("config rpc offline");
    };
    unverifiedCtx.setSettings(
      {
        mode: "active",
        enableAgentTools: true,
        allowFolioStageAgents: true,
        storageDir: "",
        takeoverSourceKind: "new_install",
      },
      "rev-2",
    );
    const unverified = createCanvasTakeoverController({
      readSettings: unverifiedCtx.readSettings,
      env: unverifiedCtx.env,
    });
    try {
      const state = await unverified.getRuntimeState(unverifiedCtx.paseo);
      expect(state.state).toBe("legacy_canvas_active");
      expect(state.reason).toBe("config_unavailable");
      expect((await unverified.resolveStorage(unverifiedCtx.paseo)).ok).toBe(false);
    } finally {
      await unverified.stop();
    }
  });

  it("blocks legacy active canvas, disabled slots and invalid storage roots", async () => {
    const legacyCtx = await makeContext({
      plugins: {
        canvas: { source: "directory", path: "/opt/plugins/canvas", enabled: true },
      },
    });
    const legacy = createCanvasTakeoverController({ readSettings: legacyCtx.readSettings, env: legacyCtx.env });
    try {
      const state = await legacy.getRuntimeState(legacyCtx.paseo);
      expect(state.state).toBe("legacy_canvas_active");
      expect(state.canWrite).toBe(false);
      expect((await legacy.resolveStorage(legacyCtx.paseo)).ok).toBe(false);
    } finally {
      await legacy.stop();
    }

    const disabledSlotCtx = await makeContext({
      plugins: {
        canvas: { source: "directory", path: "/opt/plugins/canvas", enabled: false },
      },
    });
    const disabledSlot = createCanvasTakeoverController({
      readSettings: disabledSlotCtx.readSettings,
      env: disabledSlotCtx.env,
    });
    try {
      const state = await disabledSlot.getRuntimeState(disabledSlotCtx.paseo);
      expect(state.state).toBe("takeover_confirmation_required");
      expect(state.reason).toBe("legacy_canvas_disabled_transition_stale");
      expect(state.candidate?.canConfirm).toBe(false);
    } finally {
      await disabledSlot.stop();
    }

    const badRootCtx = await makeContext({
      plugins: {},
      canvas: {
        mode: "active",
        enableAgentTools: true,
        allowFolioStageAgents: true,
        storageDir: "../relative-root",
      },
    });
    const badRoot = createCanvasTakeoverController({ readSettings: badRootCtx.readSettings, env: badRootCtx.env });
    try {
      const state = await badRoot.getRuntimeState(badRootCtx.paseo);
      expect(state.canWrite).toBe(false);
      expect(state.effectiveSettings.enableAgentTools).toBe(false);
      expect((await badRoot.resolveStorage(badRootCtx.paseo)).ok).toBe(false);
    } finally {
      await badRoot.stop();
    }
  });
});

describe("canvas writer lease", () => {
  it("enforces one writer per canonical root, never steals a competing lease, and drains on stop", async () => {
    const ctx = await makeContext({ plugins: {} });
    const a = createCanvasTakeoverController({
      readSettings: ctx.readSettings,
      env: ctx.env,
      instanceId: "instance-aaaaaaaa",
    });
    const b = createCanvasTakeoverController({
      readSettings: ctx.readSettings,
      env: ctx.env,
      instanceId: "instance-bbbbbbbb",
    });
    try {
      const resolvedA = await a.resolveStorage(ctx.paseo);
      expect(resolvedA.ok).toBe(true);
      const leasePath = path.join(ctx.defaultRoot, ".runtime", CANVAS_WRITER_LEASE_FILE);
      const lease = canvasWriterLeaseSchema.parse(JSON.parse(await fs.readFile(leasePath, "utf8")));
      expect(lease.ownerInstanceId).toBe("instance-aaaaaaaa");
      expect(lease.rootGeneration).toBeTruthy();
      expect(lease.settingsRevision).toBe("rev-1");

      const resolvedB = await b.resolveStorage(ctx.paseo);
      expect(resolvedB.ok).toBe(false);
      if (!resolvedB.ok) expect(resolvedB.reason).toBe("writer_lease_conflict");
      // Competing writer must not remove or overwrite the lease.
      expect(JSON.parse(await fs.readFile(leasePath, "utf8")).ownerInstanceId).toBe("instance-aaaaaaaa");

      let releaseAction!: () => void;
      const actionStarted = new Promise<void>((resolve) => {
        void a.withStorage(ctx.paseo, async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseAction = done;
          });
          return "done";
        });
      });
      await actionStarted;
      let stopSettled = false;
      const stopPromise = a.stop().then(() => {
        stopSettled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(stopSettled).toBe(false);
      await expect(a.withStorage(ctx.paseo, async () => "late")).rejects.toBeInstanceOf(
        CanvasTakeoverBlockedError,
      );
      releaseAction();
      await stopPromise;
      expect(stopSettled).toBe(true);
      await expect(fs.stat(leasePath)).rejects.toMatchObject({ code: "ENOENT" });

      const resolvedBB = await b.resolveStorage(ctx.paseo);
      expect(resolvedBB.ok).toBe(true);
    } finally {
      await a.stop();
      await b.stop();
    }
  });

  it("refuses a zombie lease left by another process instead of stealing by pid or age", async () => {
    const ctx = await makeContext({ plugins: {} });
    const runtimeDir = path.join(ctx.defaultRoot, ".runtime");
    await fs.mkdir(runtimeDir, { recursive: true });
    const zombieLease = canvasWriterLeaseSchema.parse({
      protocolVersion: 1,
      kind: "canvas-writer-lease",
      ownerInstanceId: "instance-zombie",
      writerEpoch: "epoch-zombie",
      pid: process.pid,
      storageRoot: ctx.defaultRoot,
      rootGeneration: "root-gen-old",
      settingsRevision: "rev-old",
      settingsGeneration: "settings-gen-old",
      acquiredAt: "2026-12-27T00:00:00.000Z",
    });
    const leasePath = path.join(runtimeDir, CANVAS_WRITER_LEASE_FILE);
    await fs.writeFile(leasePath, JSON.stringify(zombieLease), "utf8");
    const controller = createCanvasTakeoverController({ readSettings: ctx.readSettings, env: ctx.env });
    try {
      const resolved = await controller.resolveStorage(ctx.paseo);
      expect(resolved.ok).toBe(false);
      if (!resolved.ok) {
        expect(resolved.reason).toBe("writer_lease_conflict");
        expect(resolved.runtimeState.state).toBe("legacy_canvas_active");
      }
      expect(JSON.parse(await fs.readFile(leasePath, "utf8")).ownerInstanceId).toBe("instance-zombie");
    } finally {
      await controller.stop();
    }
  });
});

describe("canvas confirmation settings builder", () => {
  function runtimeStateFor(overrides: Partial<CanvasRuntimeState>): CanvasRuntimeState {
    return {
      state: "takeover_confirmation_required",
      reason: "takeover_unconfirmed",
      message: "confirm",
      canWrite: false,
      canConfirmTakeover: true,
      effectiveSettings: {
        enableAgentTools: false,
        allowFolioStageAgents: false,
        storageDir: "",
        storageRoot: "/tmp/canvas-data",
        isCustom: false,
        storageError: null,
      },
      conflictPlugins: [],
      handoffPreview: null,
      candidate: null,
      lease: null,
      updatedAt: "2026-12-28T00:00:02.000Z",
      ...overrides,
    };
  }

  it("preserves false switches, custom absolute root and records fresh takeover binding", () => {
    const runtime = runtimeStateFor({
      candidate: {
        kind: "directory_upgrade",
        sourceKind: "directory",
        pathBinding: "verified_directory_path",
        configuredSourcePath: "/opt/plugins/canvas",
        configEvidence: "authoritative",
        requiresFreshAcknowledgement: false,
        requiresOperatorCheck: true,
        operatorCheckCommand: "paseo plugin ls canvas",
        canConfirm: true,
        challengeId: "77777777-7777-4777-8777-777777777777",
        handoff: null,
        message: "ready",
        steps: [],
      },
      handoffPreview: {
        status: "ready",
        sourceSettingsRevision: "rev-old",
        enableAgentTools: false,
        allowFolioStageAgents: false,
        storageDir: "/tmp/custom-root-123",
        storageRoot: "/tmp/custom-root-123",
        acknowledgedAt: "2026-12-28T00:00:01.000Z",
        acknowledgedChallengeId: "77777777-7777-4777-8777-777777777777",
        sourcePath: "/opt/plugins/canvas",
        sourceKind: "directory",
        pathVerified: true,
        freshness: "fresh",
        fresh: true,
        error: null,
      },
    });
    const built = buildCanvasConfirmationSettings({
      canvas: { mode: "unconfigured", storageDir: "" },
      runtime,
      confirmations: { operatorChecked: true },
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.settings).toMatchObject({
      mode: "active",
      enableAgentTools: false,
      allowFolioStageAgents: false,
      storageDir: "/tmp/custom-root-123",
      takeoverSourceRevision: "rev-old",
      takeoverSourceKind: "directory",
      takeoverSourcePath: "/opt/plugins/canvas",
      takeoverChallengeId: "77777777-7777-4777-8777-777777777777",
    });
  });

  it("keeps active settings edits on saved takeover fields and rejects relative roots", () => {
    const runtime = runtimeStateFor({
      state: "active",
      reason: "none",
      canWrite: true,
      canConfirmTakeover: false,
      candidate: {
        kind: "already_active",
        sourceKind: "none",
        pathBinding: "not_applicable",
        configEvidence: "authoritative",
        requiresFreshAcknowledgement: false,
        requiresOperatorCheck: false,
        operatorCheckCommand: "paseo plugin ls canvas",
        canConfirm: false,
        challengeId: null,
        handoff: null,
        message: "active",
        steps: [],
      },
    });
    const saved: FolioCanvasSettings = {
      mode: "active",
      enableAgentTools: false,
      allowFolioStageAgents: true,
      storageDir: "/tmp/custom-root-123",
      takeoverSourceKind: "directory",
      takeoverSourcePath: "/opt/plugins/canvas",
      takeoverChallengeId: "88888888-8888-4888-8888-888888888888",
    };
    const built = buildCanvasConfirmationSettings({
      canvas: saved,
      runtime,
      draft: { enableAgentTools: false, allowFolioStageAgents: false, storageDir: "/tmp/custom-root-123" },
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.settings).toMatchObject({
        mode: "active",
        enableAgentTools: false,
        allowFolioStageAgents: false,
        takeoverSourceKind: "directory",
        takeoverSourcePath: "/opt/plugins/canvas",
        takeoverChallengeId: "88888888-8888-4888-8888-888888888888",
      });
    }
    const invalid = buildCanvasConfirmationSettings({
      canvas: saved,
      runtime,
      draft: { storageDir: "../relative" },
    });
    expect(invalid.ok).toBe(false);
  });

  it("keeps active saved fields over stale legacy preview while pending entry still uses the fresh handoff", () => {
    const preview = {
      status: "ready" as const,
      sourceSettingsRevision: "rev-old",
      enableAgentTools: false,
      allowFolioStageAgents: true,
      storageDir: "/tmp/legacy-root-123",
      storageRoot: "/tmp/legacy-root-123",
      acknowledgedAt: "2026-12-28T00:00:01.000Z",
      acknowledgedChallengeId: "77777777-7777-4777-8777-777777777777",
      sourcePath: "/opt/plugins/canvas",
      sourceKind: "directory" as const,
      pathVerified: true,
      freshness: "fresh" as const,
      fresh: true,
      error: null,
    };
    const saved: FolioCanvasSettings = {
      mode: "active",
      enableAgentTools: true,
      allowFolioStageAgents: false,
      storageDir: "/tmp/saved-root-456",
    };
    const activeRuntime = runtimeStateFor({
      state: "active",
      reason: "none",
      canWrite: true,
      canConfirmTakeover: false,
      handoffPreview: preview,
      candidate: {
        kind: "already_active",
        sourceKind: "directory",
        pathBinding: "verified_directory_path",
        configEvidence: "authoritative",
        requiresFreshAcknowledgement: false,
        requiresOperatorCheck: false,
        operatorCheckCommand: "paseo plugin ls canvas",
        canConfirm: false,
        challengeId: null,
        handoff: preview,
        message: "active",
        steps: [],
      },
    });
    const activeBuilt = buildCanvasConfirmationSettings({
      canvas: saved,
      runtime: activeRuntime,
      draft: {},
    });
    expect(activeBuilt.ok).toBe(true);
    if (activeBuilt.ok) {
      expect(activeBuilt.settings).toMatchObject({
        mode: "active",
        enableAgentTools: true,
        allowFolioStageAgents: false,
        storageDir: "/tmp/saved-root-456",
      });
    }

    const pendingRuntime = runtimeStateFor({
      candidate: {
        kind: "directory_upgrade",
        sourceKind: "directory",
        pathBinding: "verified_directory_path",
        configEvidence: "authoritative",
        requiresFreshAcknowledgement: false,
        requiresOperatorCheck: false,
        operatorCheckCommand: "paseo plugin ls canvas",
        canConfirm: true,
        challengeId: "77777777-7777-4777-8777-777777777777",
        handoff: preview,
        message: "ready",
        steps: [],
      },
      handoffPreview: preview,
    });
    const pendingBuilt = buildCanvasConfirmationSettings({
      canvas: { mode: "unconfigured", storageDir: "" },
      runtime: pendingRuntime,
      draft: {},
    });
    expect(pendingBuilt.ok).toBe(true);
    if (pendingBuilt.ok) {
      expect(pendingBuilt.settings).toMatchObject({
        mode: "active",
        enableAgentTools: false,
        allowFolioStageAgents: true,
        storageDir: "/tmp/legacy-root-123",
      });
    }
  });

  it("refuses to build active takeover settings for a disabled old slot without confirmation proof", () => {
    const runtime = runtimeStateFor({
      state: "disabled",
      reason: "legacy_canvas_disabled_transition_stale",
      canConfirmTakeover: false,
      candidate: {
        kind: "disabled_slot",
        sourceKind: "directory",
        pathBinding: "verified_directory_path",
        configEvidence: "authoritative",
        requiresFreshAcknowledgement: true,
        requiresOperatorCheck: true,
        operatorCheckCommand: "paseo plugin ls canvas",
        canConfirm: false,
        challengeId: "77777777-7777-4777-8777-777777777777",
        handoff: null,
        message: "需要同槽过渡版运行与新交接",
        steps: [],
      },
    });
    const built = buildCanvasConfirmationSettings({
      canvas: { mode: "disabled", enableAgentTools: false, allowFolioStageAgents: false, storageDir: "" },
      runtime,
      draft: { enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" },
    });
    expect(built.ok).toBe(false);
  });

  it("seeds the form from saved fields once active and keeps unrelated runtime pushes from resetting edits", () => {
    const preview = {
      status: "ready" as const,
      sourceSettingsRevision: "rev-old",
      enableAgentTools: false,
      allowFolioStageAgents: true,
      storageDir: "/tmp/legacy-root-123",
      storageRoot: "/tmp/legacy-root-123",
      acknowledgedAt: "2026-12-28T00:00:01.000Z",
      acknowledgedChallengeId: "77777777-7777-4777-8777-777777777777",
      sourcePath: "/opt/plugins/canvas",
      sourceKind: "directory" as const,
      pathVerified: true,
      freshness: "fresh" as const,
      fresh: true,
      error: null,
    };
    const saved = normalizeFolioCanvasSettings({
      mode: "active",
      enableAgentTools: true,
      allowFolioStageAgents: false,
      storageDir: "/tmp/saved-root-456",
    });
    const activeRuntime = runtimeStateFor({
      state: "active",
      reason: "none",
      canWrite: true,
      handoffPreview: preview,
      updatedAt: "2026-12-28T00:00:02.000Z",
    });
    expect(initialCanvasTakeoverDraft(activeRuntime, saved)).toEqual({
      enableAgentTools: true,
      allowFolioStageAgents: false,
      storageDir: "/tmp/saved-root-456",
    });

    const pendingRuntime = runtimeStateFor({
      state: "takeover_confirmation_required",
      reason: "takeover_unconfirmed",
      canConfirmTakeover: true,
      handoffPreview: preview,
      candidate: {
        kind: "directory_upgrade",
        sourceKind: "directory",
        pathBinding: "verified_directory_path",
        configEvidence: "authoritative",
        requiresFreshAcknowledgement: false,
        requiresOperatorCheck: false,
        operatorCheckCommand: "paseo plugin ls canvas",
        canConfirm: true,
        challengeId: "77777777-7777-4777-8777-777777777777",
        handoff: preview,
        message: "ready",
        steps: [],
      },
      updatedAt: "2026-12-28T00:00:02.000Z",
    });
    const unconfigured = normalizeFolioCanvasSettings({ mode: "unconfigured", storageDir: "" });
    expect(initialCanvasTakeoverDraft(pendingRuntime, unconfigured)).toEqual({
      enableAgentTools: false,
      allowFolioStageAgents: true,
      storageDir: "/tmp/legacy-root-123",
    });

    const pushed: CanvasRuntimeState = {
      ...activeRuntime,
      reason: "lease_rebind_draining",
      message: "runtime push",
      updatedAt: "2026-12-28T00:00:09.000Z",
      lease: {
        ownerInstanceId: "instance-1",
        storageRoot: "/tmp/canvas-data",
        rootGeneration: "root-gen",
        settingsRevision: "rev-1",
        acquiredAt: "2026-12-28T00:00:02.000Z",
      },
    };
    expect(canvasTakeoverDraftResetKey(pushed, saved)).toBe(
      canvasTakeoverDraftResetKey(activeRuntime, saved),
    );
    expect(
      canvasTakeoverDraftResetKey(
        { ...pendingRuntime, updatedAt: "2026-12-28T00:00:09.000Z", message: "runtime push" },
        unconfigured,
      ),
    ).toBe(canvasTakeoverDraftResetKey(pendingRuntime, unconfigured));
    expect(
      canvasTakeoverDraftResetKey(activeRuntime, normalizeFolioCanvasSettings({ ...saved, enableAgentTools: false })),
    ).not.toBe(canvasTakeoverDraftResetKey(activeRuntime, saved));
    expect(
      canvasTakeoverDraftResetKey(
        {
          ...pendingRuntime,
          handoffPreview: { ...preview, acknowledgedChallengeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
        },
        unconfigured,
      ),
    ).not.toBe(canvasTakeoverDraftResetKey(pendingRuntime, unconfigured));
  });
});

describe("fresh install root ownership", () => {
  it("keeps an empty-root new install writable after the first card and plugin restart", async () => {
    const ctx = await makeContext({ plugins: {} });
    const first = createCanvasTakeoverController({
      readSettings: ctx.readSettings,
      env: ctx.env,
      instanceId: "instance-fresh-1",
    });
    const store = new CanvasStore(() => ({ baseDir: ctx.defaultRoot, isCustom: false }));
    let cardId = "";
    try {
      const resolved = await first.resolveStorage(ctx.paseo);
      expect(resolved.ok).toBe(true);
      const ownerFile = path.join(ctx.migrationDir, "canvas-root-owner.v1.json");
      const owner = JSON.parse(await fs.readFile(ownerFile, "utf8")) as Record<string, unknown>;
      expect(owner.hostId).toBe("host-install-1");
      expect(typeof owner.installId).toBe("string");
      expect(owner.storageRoot).toBe(ctx.defaultRoot);

      const created = await store.createCard({
        workspaceId: "wks_fresh",
        agentId: "agent-1",
        title: "First",
        html: "<div>first</div>",
      });
      cardId = created.cardId;

      const afterWrite = await first.getRuntimeState(ctx.paseo);
      expect(afterWrite.state).toBe("active");
      expect(afterWrite.reason).toBe("none");
      expect(afterWrite.canWrite).toBe(true);
      expect(afterWrite.candidate?.kind).toBe("new_install");
      const reResolved = await first.resolveStorage(ctx.paseo);
      expect(reResolved.ok).toBe(true);
    } finally {
      await first.stop();
    }

    const second = createCanvasTakeoverController({
      readSettings: ctx.readSettings,
      env: ctx.env,
      instanceId: "instance-fresh-2",
    });
    try {
      const restarted = await second.resolveStorage(ctx.paseo);
      expect(restarted.ok).toBe(true);
      if (restarted.ok) expect(restarted.baseDir).toBe(ctx.defaultRoot);
      const card = await store.getCard("wks_fresh", cardId);
      expect(card?.cardId).toBe(cardId);
      const runtime = await second.getRuntimeState(ctx.paseo);
      expect(runtime.state).toBe("active");
      expect(runtime.candidate?.kind).toBe("new_install");
    } finally {
      await second.stop();
    }
  });

  it("does not claim a preexisting legacy data directory as a new install root", async () => {
    const ctx = await makeContext({ plugins: {} });
    await fs.mkdir(path.join(ctx.defaultRoot, "wks_legacy", "cards", "crd_old"), { recursive: true });
    const controller = createCanvasTakeoverController({ readSettings: ctx.readSettings, env: ctx.env });
    try {
      const state = await controller.getRuntimeState(ctx.paseo);
      expect(state.state).toBe("takeover_confirmation_required");
      expect(state.reason).toBe("legacy_canvas_data_without_ack");
      expect((await controller.resolveStorage(ctx.paseo)).ok).toBe(false);
      await expect(
        fs.stat(path.join(ctx.migrationDir, "canvas-root-owner.v1.json")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await controller.stop();
    }
  });

  it("binds root ownership to host identity and rechecks old slots even while unconfigured", async () => {
    const ctx = await makeContext({ plugins: {} });
    const first = createCanvasTakeoverController({ readSettings: ctx.readSettings, env: ctx.env });
    try {
      expect((await first.resolveStorage(ctx.paseo)).ok).toBe(true);
      await fs.mkdir(path.join(ctx.defaultRoot, "wks_seed", "cards", "crd_seed"), { recursive: true });
      expect((await first.getRuntimeState(ctx.paseo)).state).toBe("active");
    } finally {
      await first.stop();
    }

    ctx.setHostId("other-host-install");
    const foreignHost = createCanvasTakeoverController({ readSettings: ctx.readSettings, env: ctx.env });
    try {
      const state = await foreignHost.getRuntimeState(ctx.paseo);
      expect(state.state).toBe("takeover_confirmation_required");
      expect(state.reason).toBe("legacy_canvas_data_without_ack");
      expect((await foreignHost.resolveStorage(ctx.paseo)).ok).toBe(false);
    } finally {
      await foreignHost.stop();
    }

    ctx.setHostId("host-install-1");
    ctx.setPlugins({ canvas: { source: "directory", path: "/opt/plugins/canvas", enabled: false } });
    const oldSlot = createCanvasTakeoverController({ readSettings: ctx.readSettings, env: ctx.env });
    try {
      const state = await oldSlot.getRuntimeState(ctx.paseo);
      expect(state.state).toBe("takeover_confirmation_required");
      expect(state.reason).toBe("legacy_canvas_disabled_transition_stale");
      expect(state.candidate?.kind).toBe("disabled_slot");
      expect((await oldSlot.resolveStorage(ctx.paseo)).ok).toBe(false);
    } finally {
      await oldSlot.stop();
    }
  });
});

describe("disabled old slot takeover proof", () => {
  it("blocks the panel disable-then-enable shortcut for a disabled old Canvas slot", async () => {
    const ctx = await makeContext({
      plugins: {
        canvas: { source: "directory", path: "/opt/plugins/canvas", enabled: false },
      },
    });
    const controller = createCanvasTakeoverController({ readSettings: ctx.readSettings, env: ctx.env });
    try {
      const pending = await controller.getRuntimeState(ctx.paseo);
      expect(pending.state).toBe("takeover_confirmation_required");
      expect(pending.reason).toBe("legacy_canvas_disabled_transition_stale");
      expect(pending.candidate?.kind).toBe("disabled_slot");
      expect(pending.candidate?.canConfirm).toBe(false);

      ctx.setSettings(
        { mode: "disabled", enableAgentTools: false, allowFolioStageAgents: false, storageDir: "" },
        "rev-2",
      );
      const disabled = await controller.getRuntimeState(ctx.paseo);
      expect(disabled.state).toBe("disabled");
      expect(disabled.candidate?.kind).toBe("disabled_slot");
      expect(disabled.canConfirmTakeover).toBe(false);
      const savedDisabled = normalizeFolioCanvasSettings({
        mode: "disabled",
        enableAgentTools: false,
        allowFolioStageAgents: false,
        storageDir: "",
      });
      const built = buildCanvasConfirmationSettings({
        canvas: savedDisabled,
        runtime: disabled,
        draft: { enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" },
      });
      expect(built.ok).toBe(false);

      ctx.setSettings(
        { mode: "active", enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" },
        "rev-3",
      );
      const bypassed = await controller.getRuntimeState(ctx.paseo);
      expect(bypassed.state).not.toBe("active");
      expect(bypassed.canWrite).toBe(false);
      expect(bypassed.reason).toBe("legacy_canvas_disabled_transition_stale");
      expect((await controller.resolveStorage(ctx.paseo)).ok).toBe(false);
    } finally {
      await controller.stop();
    }
  });

  it("accepts a disabled old slot only with saved current same-slot transition proof plus fresh path and ack", async () => {
    const ctx = await makeContext({
      plugins: {
        canvas: { source: "directory", path: "/opt/plugins/canvas", enabled: false },
      },
    });
    const challengeId = "99999999-9999-4999-8999-999999999999";
    await writeChallenge(ctx.migrationDir, challengeId, "/opt/plugins/canvas");
    await writeSnapshot(ctx.migrationDir, {
      acknowledgedChallengeId: challengeId,
      sourcePath: "/opt/plugins/canvas",
      storageDir: "",
    });
    ctx.setSettings(
      {
        mode: "active",
        enableAgentTools: false,
        allowFolioStageAgents: false,
        storageDir: "",
        takeoverChallengeId: challengeId,
        takeoverSourceRevision: "rev-1",
        takeoverSourceKind: "directory",
        takeoverSourcePath: "/opt/plugins/canvas",
        takeoverOperatorChecked: true,
        takeoverCompletedAt: "2026-12-28T00:00:02.000Z",
      },
      "rev-2",
    );
    const controller = createCanvasTakeoverController({ readSettings: ctx.readSettings, env: ctx.env });
    try {
      const active = await controller.getRuntimeState(ctx.paseo);
      expect(active.state).toBe("active");
      expect(active.canWrite).toBe(true);
      expect(active.effectiveSettings).toMatchObject({
        enableAgentTools: false,
        allowFolioStageAgents: false,
        storageDir: "",
      });

      ctx.setSettings({ mode: "disabled" }, "rev-3");
      const disabled = await controller.getRuntimeState(ctx.paseo);
      expect(disabled.state).toBe("disabled");
      expect(disabled.candidate?.kind).toBe("disabled");
      const built = buildCanvasConfirmationSettings({
        canvas: normalizeFolioCanvasSettings({
          mode: "disabled",
          enableAgentTools: false,
          allowFolioStageAgents: false,
          storageDir: "",
          takeoverChallengeId: challengeId,
          takeoverSourceRevision: "rev-1",
          takeoverSourceKind: "directory",
          takeoverSourcePath: "/opt/plugins/canvas",
          takeoverOperatorChecked: true,
          takeoverCompletedAt: "2026-12-28T00:00:02.000Z",
        }),
        runtime: disabled,
        draft: { enableAgentTools: false, allowFolioStageAgents: false, storageDir: "" },
      });
      expect(built.ok).toBe(true);
      if (built.ok) {
        expect(built.settings).toMatchObject({
          mode: "active",
          enableAgentTools: false,
          allowFolioStageAgents: false,
          takeoverChallengeId: challengeId,
          takeoverSourceKind: "directory",
          takeoverSourcePath: "/opt/plugins/canvas",
        });
      }

      await writeSnapshot(ctx.migrationDir, {
        acknowledgedChallengeId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        sourcePath: "/opt/plugins/canvas",
        storageDir: "",
      });
      ctx.setSettings({ mode: "active" }, "rev-4");
      const stale = await controller.getRuntimeState(ctx.paseo);
      expect(stale.state).toBe("takeover_confirmation_required");
      expect(stale.reason).toBe("legacy_canvas_disabled_transition_stale");
      expect(stale.canWrite).toBe(false);
      expect((await controller.resolveStorage(ctx.paseo)).ok).toBe(false);
    } finally {
      await controller.stop();
    }
  });
});
