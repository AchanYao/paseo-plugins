import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerVisualLensServer, selectLatestTurnItems } from "../index.server.js";
import {
  exportDiagramToCanvasStore,
  PatchAttachmentMemoryStore,
} from "../server/canvas-bridge.js";
import {
  defaultSafeGitExec,
  readWorkspaceGitDiffs,
  validateWorkspaceCwd,
} from "../server/git-diff.js";

const execFileAsync = promisify(execFile);

describe("server/git-diff & server RPC handlers", () => {
  const tempDirs: string[] = [];

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("executes safe read-only git diff in a real temporary git repository (both unborn HEAD and committed HEAD)", async () => {
    const repoDir = await makeTempDir("vl-git-repo-");
    await execFileAsync("git", ["init"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "lens@example.test"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Visual Lens Test"], { cwd: repoDir });

    const fileA = path.join(repoDir, "hello.ts");
    await fs.writeFile(fileA, "export const v = 1;\n", "utf8");
    await execFileAsync("git", ["add", "hello.ts"], { cwd: repoDir });

    // Unborn HEAD branch: staged file is captured cleanly
    const unbornSnap = await readWorkspaceGitDiffs(repoDir);
    expect(unbornSnap.isGitRepo).toBe(true);
    expect(unbornSnap.stagedDiff).toContain("+export const v = 1;");
    expect(unbornSnap.workingDiff).toContain("+export const v = 1;");

    // Commit initial state, then modify working tree (including monorepo subdirectory isolation)
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
    await fs.writeFile(fileA, "export const v = 2;\nexport const extra = true;\n", "utf8");

    const dirtySnap = await readWorkspaceGitDiffs(repoDir);
    expect(dirtySnap.isGitRepo).toBe(true);
    expect(dirtySnap.workingDiff).toContain("-export const v = 1;");
    expect(dirtySnap.workingDiff).toContain("+export const v = 2;");
    expect(dirtySnap.stagedDiff).toBe("");

    // Subdirectory --relative check: changes in sibling packages/other must NOT leak into packages/sub
    const subA = path.join(repoDir, "packages", "sub");
    const subB = path.join(repoDir, "packages", "other");
    await fs.mkdir(subA, { recursive: true });
    await fs.mkdir(subB, { recursive: true });
    await fs.writeFile(path.join(subA, "local.ts"), "export const a = 1;\n", "utf8");
    await fs.writeFile(path.join(subB, "sibling.ts"), "export const b = 1;\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "monorepo"], { cwd: repoDir });

    await fs.writeFile(path.join(subA, "local.ts"), "export const a = 2;\n", "utf8");
    await fs.writeFile(path.join(subB, "sibling.ts"), "export const b = 2;\n", "utf8");

    const subSnap = await readWorkspaceGitDiffs(subA);
    expect(subSnap.workingDiff).toContain("a/local.ts b/local.ts");
    expect(subSnap.workingDiff).not.toContain("sibling.ts");
  });

  it("rejects relative or non-existent cwds and handles non-git directories gracefully without throwing", async () => {
    expect(await validateWorkspaceCwd("relative/path")).toBeNull();
    expect(await validateWorkspaceCwd("/nonexistent-visual-lens-dir-xyz")).toBeNull();

    const plainDir = await makeTempDir("vl-non-git-");
    const snap = await readWorkspaceGitDiffs(plainDir);
    expect(snap.isGitRepo).toBe(false);
    expect(snap.workingDiff).toBe("");
  });

  it("bounds oversized git output gracefully when maxBuffer is exceeded", async () => {
    const repoDir = await makeTempDir("vl-maxbuf-");
    await execFileAsync("git", ["init"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.email", "lens@example.test"], { cwd: repoDir });
    await execFileAsync("git", ["config", "user.name", "Visual Lens Test"], { cwd: repoDir });
    const bigFile = path.join(repoDir, "big.txt");
    await fs.writeFile(bigFile, "seed\n", "utf8");
    await execFileAsync("git", ["add", "big.txt"], { cwd: repoDir });
    await execFileAsync("git", ["commit", "-m", "seed"], { cwd: repoDir });
    await fs.writeFile(bigFile, `${"line-of-diff-content\n".repeat(600)}`, "utf8");

    const res = await defaultSafeGitExec(
      ["diff", "--no-color", "--no-ext-diff", "HEAD", "--"],
      repoDir,
      { maxBufferBytes: 1024 },
    );
    expect(res.truncated).toBe(true);
    expect(res.stdout.length).toBeGreaterThan(0);
  });

  it("exports diagram HTML cards exclusively to daemon-private canvas-data with symlink protection", async () => {
    const fakeHome = await makeTempDir("vl-paseo-home-");
    const saved = await exportDiagramToCanvasStore({
      workspaceId: "wks_demo_1",
      agentId: "agt_1",
      title: "流程图 · 网关鉴权",
      html: "<!doctype html><html><body><svg></svg></body></html>",
      env: { PASEO_HOME: fakeHome },
      homedir: fakeHome,
    });

    expect(saved.canvasCardSaved).toBe(true);
    expect(saved.cardId).toMatch(/^crd_[a-f0-9]{12}$/);

    const cardDir = path.join(fakeHome, "canvas-data", "wks_demo_1", "cards", saved.cardId);
    const metaRaw = await fs.readFile(path.join(cardDir, "meta.json"), "utf8");
    const htmlRaw = await fs.readFile(path.join(cardDir, "versions", "v1.html"), "utf8");
    const meta = JSON.parse(metaRaw) as { title: string; agentId: string };
    expect(meta.title).toBe("流程图 · 网关鉴权");
    expect(meta.agentId).toBe("agt_1");
    expect(htmlRaw).toContain("<svg></svg>");

    // Symlinked <wsKey> intermediate directory must be rejected BEFORE creating any subdirectories outside canvas-data
    const outsideTarget = await makeTempDir("vl-outside-target-");
    await fs.symlink(outsideTarget, path.join(fakeHome, "canvas-data", "wks_symlink"));
    const blocked = await exportDiagramToCanvasStore({
      workspaceId: "wks_symlink",
      agentId: "agt_1",
      title: "Blocked Symlink Export",
      html: "<!doctype html><html><body>blocked</body></html>",
      env: { PASEO_HOME: fakeHome },
      homedir: fakeHome,
    });
    expect(blocked.canvasCardSaved).toBe(false);
    const outsideEntries = await fs.readdir(outsideTarget);
    expect(outsideEntries).toEqual([]);

    const store = new PatchAttachmentMemoryStore();
    store.remember({
      id: "patch-1",
      identifier: "src/auth.ts:L12-L20",
      title: "src/auth.ts (L12-L20)",
      subtitle: "@@ -12,4 +12,8 @@",
      url: "paseo://visual-lens/patch/src%2Fauth.ts",
      text: "diff",
      resourceType: "visual-lens-patch",
    });
    expect(store.search("auth")).toHaveLength(1);
    expect(store.search("nonexistent")).toHaveLength(0);
  });

  it("inspects timeline items, filters rewound retirements, falls back to turn diffs, and rejects cross-workspace mismatches", async () => {
    const plainDir = await makeTempDir("vl-inspect-ws-");
    const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
    const unsubscribeTimeline = vi.fn();

    const mockServer = {
      handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => unknown) => {
        handlers.set(contract.name, handler);
      },
    };

    registerVisualLensServer(mockServer as never);

    const mockPaseo = {
      workspaces: {
        ref: () => ({
          directory: plainDir,
          current: () => ({ workspaceDirectory: plainDir }),
          refresh: async () => ({ workspaceDirectory: plainDir }),
        }),
      },
      agents: {
        ref: () => ({
          timeline: {
            refetch: async () => ({
              agent: { cwd: plainDir, workspaceId: "wks_1" },
              retirements: [{ retireFromSeq: 2, seq: 4 }],
              entries: [
                {
                  seqStart: 1,
                  item: {
                    type: "tool_call",
                    callId: "c1",
                    name: "edit",
                    status: "completed",
                    detail: {
                      type: "edit",
                      filePath: `${plainDir}/src/app.ts`,
                      oldString: "const oldVal = 1;",
                      newString: "const newVal = 2;",
                    },
                  },
                },
                // Retired entry (seqStart 2 in [2, 4)) must be excluded!
                {
                  seqStart: 2,
                  item: {
                    type: "assistant_message",
                    text: "```mermaid\nflowchart TD\n  Ghost --> Node\n```",
                  },
                },
                {
                  seqStart: 5,
                  item: {
                    type: "assistant_message",
                    text: "```mermaid\nflowchart TD\n  Live[活跃节点] --> Ready[就绪]\n```",
                  },
                },
              ],
            }),
            subscribe: () => unsubscribeTimeline,
          },
        }),
      },
    };

    const inspectHandler = handlers.get("visual_lens.inspect")!;
    const res = (await inspectHandler(
      { workspaceId: "wks_1", agentId: "agt_1", diffSource: "auto", timelineLimit: 100 },
      { paseo: mockPaseo },
    )) as {
      activeDiffSource: string;
      patch: { totalFiles: number };
      latestTurnPatch: { totalFiles: number };
      diagrams: Array<{ title: string }>;
      toolLens: { totalCalls: number };
    };

    expect(res.activeDiffSource).toBe("turns");
    expect(res.patch.totalFiles).toBe(1);
    expect(res.latestTurnPatch.totalFiles).toBe(1);
    expect(res.diagrams).toHaveLength(1);
    expect(res.diagrams[0]?.title).toContain("活跃节点");
    expect(res.toolLens.totalCalls).toBe(1);

    // Cross-workspace mismatch rejection (even when timeline.refetch throws and falls back to agentHandle.current())
    await expect(
      inspectHandler(
        { workspaceId: "wks_OTHER", agentId: "agt_1", diffSource: "auto", timelineLimit: 50 },
        { paseo: mockPaseo },
      ),
    ).rejects.toThrow("不匹配");

    const mockPaseoRefetchFailed = {
      ...mockPaseo,
      agents: {
        ref: () => ({
          current: () => ({ cwd: plainDir, workspaceId: "wks_1" }),
          timeline: {
            refetch: async () => {
              throw new Error("draft session");
            },
            subscribe: () => unsubscribeTimeline,
          },
        }),
      },
    };
    await expect(
      inspectHandler(
        { workspaceId: "wks_OTHER", agentId: "agt_1", diffSource: "auto", timelineLimit: 50 },
        { paseo: mockPaseoRefetchFailed },
      ),
    ).rejects.toThrow("不匹配");

    // Watch subscription cleanup
    const watchHandler = handlers.get("visual_lens.agent.watch")!;
    const controller = new AbortController();
    const cleanup = watchHandler(
      { agentId: "agt_1" },
      { paseo: mockPaseo, push: vi.fn(async () => undefined), signal: controller.signal },
    ) as () => void;
    cleanup();
    expect(unsubscribeTimeline).toHaveBeenCalledTimes(1);
  });

  it("selects only the latest turn items by turnId and falls back cleanly after the last user_message", async () => {
    // 1. Multiple turnIds: retired entry at the end must be ignored; only latest active turnId is kept
    const byTurnId = selectLatestTurnItems(
      [
        { seqStart: 1, turnId: "turn-1", item: { type: "tool_call", callId: "t1-a" } },
        { seqStart: 2, turnId: "turn-2", item: { type: "tool_call", callId: "t2-a" } },
        { seqStart: 3, turnId: null, item: { type: "assistant_message", text: "no turn id noise" } },
        { seqStart: 4, turnId: "turn-2", item: { type: "tool_call", callId: "t2-b" } },
        { seqStart: 5, turnId: "turn-3-retired", item: { type: "tool_call", callId: "t3-dead" } },
      ],
      [{ retireFromSeq: 5, seq: 6 }],
    );
    expect(byTurnId.map((item) => (item as { callId?: string }).callId)).toEqual(["t2-a", "t2-b"]);

    // 2. Fallback without turnId: take active entries strictly after last user_message
    const afterUserMsg = selectLatestTurnItems([
      { seqStart: 1, item: { type: "user_message", text: "first" } },
      { seqStart: 2, item: { type: "tool_call", callId: "old-edit" } },
      { seqStart: 3, item: { type: "user_message", text: "second" } },
      { seqStart: 4, item: { type: "tool_call", callId: "new-edit" } },
      { seqStart: 5, item: { type: "assistant_message", text: "done" } },
    ]);
    expect(afterUserMsg.map((item) => item.type)).toEqual(["tool_call", "assistant_message"]);
    expect((afterUserMsg[0] as { callId?: string }).callId).toBe("new-edit");

    // 3. Fallback without turnId or user_message: return all active entries
    const noUserMsg = selectLatestTurnItems([
      { seqStart: 1, item: { type: "tool_call", callId: "only-edit" } },
      { seqStart: 2, item: { type: "assistant_message", text: "ok" } },
    ]);
    expect(noUserMsg).toHaveLength(2);

    // 4. End-to-end RPC returns latestTurnPatch with ONLY latest turn edits while patch keeps full diff
    const plainDir = await makeTempDir("vl-latest-turn-ws-");
    const handlers = new Map<string, (input: unknown, ctx: unknown) => unknown>();
    registerVisualLensServer({
      handle: (contract: { name: string }, handler: (input: unknown, ctx: unknown) => unknown) => {
        handlers.set(contract.name, handler);
      },
    } as never);

    const mockPaseo = {
      workspaces: {
        ref: () => ({
          directory: plainDir,
          current: () => ({ workspaceDirectory: plainDir }),
          refresh: async () => ({ workspaceDirectory: plainDir }),
        }),
      },
      agents: {
        ref: () => ({
          timeline: {
            refetch: async () => ({
              agent: { cwd: plainDir, workspaceId: "wks_lt" },
              retirements: [],
              entries: [
                {
                  seqStart: 1,
                  turnId: "turn-1",
                  item: {
                    type: "tool_call",
                    callId: "c-old",
                    name: "edit",
                    status: "completed",
                    detail: {
                      type: "edit",
                      filePath: `${plainDir}/src/old-turn.ts`,
                      oldString: "export const a = 1;",
                      newString: "export const a = 2;",
                    },
                  },
                },
                {
                  seqStart: 2,
                  turnId: "turn-2",
                  item: {
                    type: "tool_call",
                    callId: "c-new",
                    name: "edit",
                    status: "completed",
                    detail: {
                      type: "edit",
                      filePath: `${plainDir}/src/latest-turn.ts`,
                      oldString: "export const b = 1;",
                      newString: "export const b = 2;",
                    },
                  },
                },
              ],
            }),
            subscribe: () => vi.fn(),
          },
        }),
      },
    };

    const inspectHandler = handlers.get("visual_lens.inspect")!;
    const res = (await inspectHandler(
      { workspaceId: "wks_lt", agentId: "agt_lt", diffSource: "auto", timelineLimit: 100 },
      { paseo: mockPaseo },
    )) as {
      patch: { files: Array<{ displayPath: string }> };
      latestTurnPatch: { files: Array<{ displayPath: string }> };
    };

    expect(res.patch.files.map((f) => f.displayPath)).toEqual([
      "src/old-turn.ts",
      "src/latest-turn.ts",
    ]);
    expect(res.latestTurnPatch.files.map((f) => f.displayPath)).toEqual(["src/latest-turn.ts"]);
  });
});
