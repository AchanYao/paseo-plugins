import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { exportDiagramToCanvasStore } from "../server/canvas-bridge.js";

it("never replaces an independently created final card directory", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-diagram-collision-"));
  const id = "crd_a1a1a1a1a1a1";
  const dir = path.join(home, "canvas-data", "wks_demo", "cards", id);
  const original = "<h1>Already there</h1>";
  const random = vi.spyOn(crypto, "randomBytes").mockImplementation(((size: number) => Buffer.alloc(size, 0xa1)) as typeof crypto.randomBytes);
  try {
    await fs.mkdir(path.join(dir, "versions"), { recursive: true });
    await fs.writeFile(path.join(dir, "versions", "v1.html"), original);
    const result = await exportDiagramToCanvasStore({ workspaceId: "wks_demo", agentId: "agent_demo", title: "Second", html: "<h1>Other</h1>", env: { PASEO_HOME: home } });
    expect(result.canvasCardSaved).toBe(false);
    expect(await fs.readFile(path.join(dir, "versions", "v1.html"), "utf8")).toBe(original);
  } finally {
    random.mockRestore();
    await fs.rm(home, { recursive: true, force: true });
  }
});
