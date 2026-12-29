import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CANVAS_HANDOFF_FILE,
  CANVAS_TAKEOVER_CHALLENGE_FILE,
  CANVAS_TAKEOVER_DIR,
} from "../shared/contract.js";
import { writeCanvasTransitionHandoff } from "../server/transition.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("canvas transition handoff snapshot", () => {
  it("preserves explicit false flags and a validated absolute root while acknowledging the current challenge", async () => {
    const home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "canvas-transition-"));
    dirs.push(home);
    const paseoHome = path.join(home, "paseo");
    const migrationDir = path.join(paseoHome, "canvas-data", CANVAS_TAKEOVER_DIR);
    await fs.mkdir(migrationDir, { recursive: true });
    await fs.writeFile(
      path.join(migrationDir, CANVAS_TAKEOVER_CHALLENGE_FILE),
      JSON.stringify({
        protocolVersion: 1,
        kind: "canvas-takeover-challenge",
        challengeId: "33333333-3333-4333-8333-333333333333",
        createdAt: "2026-12-28T00:00:00.000Z",
        sourceBinding: { kind: "directory", path: "/opt/plugins/canvas" },
      }),
      "utf8",
    );
    const snapshot = await writeCanvasTransitionHandoff({
      settings: {
        status: "ready",
        revision: "rev-9",
        values: {
          enableAgentTools: false,
          allowFolioStageAgents: false,
          storageDir: `${path.join(home, "custom-root")}/`,
        },
      },
      env: { PASEO_HOME: paseoHome } as NodeJS.ProcessEnv,
      platform: "posix",
      now: () => new Date("2026-12-28T00:00:01.000Z"),
      processNonce: "canvas-transition-test-nonce",
    });
    expect(snapshot).toMatchObject({
      status: "ready",
      writerDisabled: true,
      sourceSettingsRevision: "rev-9",
      acknowledgedChallengeId: "33333333-3333-4333-8333-333333333333",
      sourcePath: "unresolved:canvas-slot",
      enableAgentTools: false,
      allowFolioStageAgents: false,
      storageDir: path.join(home, "custom-root"),
    });
    const written = JSON.parse(
      await fs.readFile(path.join(migrationDir, CANVAS_HANDOFF_FILE), "utf8"),
    ) as Record<string, unknown>;
    expect(written.writerDisabled).toBe(true);
    expect(written.enableAgentTools).toBe(false);
  });

  it("fails closed on invalid settings or invalid storage roots without inventing defaults", async () => {
    const home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "canvas-transition-invalid-"));
    dirs.push(home);
    const paseoHome = path.join(home, "paseo");
    const invalidRead = await writeCanvasTransitionHandoff({
      settings: { status: "invalid", revision: "missing", error: "boom" },
      env: { PASEO_HOME: paseoHome } as NodeJS.ProcessEnv,
      platform: "posix",
      processNonce: "canvas-transition-test-nonce",
    });
    expect(invalidRead).toMatchObject({
      status: "invalid",
      writerDisabled: true,
      enableAgentTools: null,
      allowFolioStageAgents: null,
      storageDir: null,
    });
    const invalidRoot = await writeCanvasTransitionHandoff({
      settings: {
        status: "ready",
        revision: "rev-2",
        values: { enableAgentTools: true, allowFolioStageAgents: true, storageDir: "../escape" },
      },
      env: { PASEO_HOME: paseoHome } as NodeJS.ProcessEnv,
      platform: "posix",
      processNonce: "canvas-transition-test-nonce",
    });
    expect(invalidRoot.status).toBe("invalid");
    expect(invalidRoot.storageDir).toBeNull();
  });
});
