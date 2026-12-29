import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { writeCanvasTransitionHandoff } from "../server/transition.js";

it("refuses a migration directory whose ancestor aliases a checkout", async () => {
  const home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "transition-root-"));
  try {
    const repo = path.join(home, "checkout");
    const alias = path.join(home, "alias");
    await fs.mkdir(path.join(repo, ".git"), { recursive: true });
    await fs.symlink(repo, alias, "junction");
    await expect(writeCanvasTransitionHandoff({
      env: { PASEO_HOME: path.join(alias, "private") },
      settings: { status: "ready", revision: "test", values: { storageDir: "", enableAgentTools: false, allowFolioStageAgents: false } },
    })).rejects.toThrow("符号链接");
    expect(await fs.readdir(repo)).toEqual([".git"]);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});
