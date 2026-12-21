import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildStudioTools,
  shouldAttachStudioTools,
  studioToolsAndPromptForSession,
} from "../server/agent-tools.js";
import { StudioScanner } from "../server/scanner.js";

const FAKE_CONTEXT = {
  agent: {
    id: "agent_1",
    workspaceId: "wks_1",
    parentAgentId: null,
    provider: "codex",
    cwd: "/tmp",
    title: "Studio Review",
    background: false,
    metadata: {},
  },
  paseo: {},
  notifications: {},
  signal: new AbortController().signal,
} as unknown as AgentToolContext;

describe("studio agent tools and session gating", () => {
  let tmpBase = "";
  let dropRoot = "";
  let kitsRoot = "";

  beforeEach(async () => {
    tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), "studio-review-tools-"));
    dropRoot = path.join(tmpBase, "drop");
    kitsRoot = path.join(tmpBase, "kits");
    await fsp.mkdir(path.join(dropRoot, "reel-a"), { recursive: true });
    await fsp.mkdir(path.join(dropRoot, "reel-b"), { recursive: true });
    await fsp.mkdir(kitsRoot, { recursive: true });

    await fsp.writeFile(path.join(dropRoot, "reel-a", "video.mp4"), "mp4-a");
    await fsp.writeFile(path.join(dropRoot, "reel-a", "cover-16x9.png"), "c16");
    await fsp.writeFile(path.join(dropRoot, "reel-a", "cover-3x4.png"), "c34");
    await fsp.writeFile(path.join(dropRoot, "reel-a", "PUBLISH.md"), "# Reel Alpha\nPublish copy.");

    await fsp.writeFile(path.join(dropRoot, "reel-b", "cover-16x9.png"), "c16-b");
  });

  afterEach(async () => {
    if (tmpBase) await fsp.rm(tmpBase, { recursive: true, force: true });
  });

  it("gates tool attachment strictly to interactive non-background non-Folio sessions", async () => {
    const scanner = new StudioScanner({
      loadSettings: async () => ({
        values: { dropRoot, kitsRoot, dropBaseUrl: "http://localhost", maxBundles: 40, enableAgentTools: true },
        error: null,
      }),
    });
    const tools = buildStudioTools({ scanner });

    expect(
      shouldAttachStudioTools({ purpose: "interactive", background: false, labels: {} }),
    ).toBe(true);
    expect(
      shouldAttachStudioTools({ purpose: "history", background: false, labels: {} }),
    ).toBe(false);
    expect(
      shouldAttachStudioTools({ purpose: "interactive", background: true, labels: {} }),
    ).toBe(false);
    expect(
      shouldAttachStudioTools({
        purpose: "interactive",
        background: false,
        labels: { "folio.task_id": "tsk_123" },
      }),
    ).toBe(false);

    const attached = await studioToolsAndPromptForSession({
      request: {
        purpose: "interactive",
        background: false,
        labels: {},
        capabilities: { disabledTools: ["studio_list_deliverables"], appendSystemPrompt: false },
      },
      readEnabled: async () => true,
      tools,
    });
    expect(attached?.tools.map((t) => t.name)).toEqual(["studio_build_review_card"]);
    expect(attached?.systemPrompt).toBeNull();
  });

  it("lists deliverables with filters and builds Canvas v2 review cards via agent tools", async () => {
    const scanner = new StudioScanner({
      loadSettings: async () => ({
        values: { dropRoot, kitsRoot, dropBaseUrl: "http://localhost", maxBundles: 40, enableAgentTools: true },
        error: null,
      }),
    });
    const tools = buildStudioTools({ scanner });
    const listTool = tools.find((t) => t.name === "studio_list_deliverables")!;
    const buildTool = tools.find((t) => t.name === "studio_build_review_card")!;

    const listed = await listTool.execute({ readiness: "complete" }, FAKE_CONTEXT);
    expect(listed.isError).toBeUndefined();
    const listStructured = listed.structuredContent as { deliverables: Array<{ bundleId: string }> };
    expect(listStructured.deliverables.map((d) => d.bundleId)).toEqual(["drop:reel-a"]);

    const built = await buildTool.execute(
      {
        bundleId: "drop:reel-a",
        compareBundleId: "drop:reel-b",
        focusTags: ["Hook / Pacing"],
        reviewerNotes: "Compare hero covers.",
      },
      FAKE_CONTEXT,
    );
    expect(built.isError).toBeUndefined();
    const builtStructured = built.structuredContent as {
      suggestedCanvasCreateArgs: { title: string; html: string; summary: string };
    };
    expect(builtStructured.suggestedCanvasCreateArgs.title).toContain("Reel Alpha");
    expect(builtStructured.suggestedCanvasCreateArgs.html).toContain("Compare hero covers.");
    expect(builtStructured.suggestedCanvasCreateArgs.html).toContain("studio-ab-compare");

    const bad = await buildTool.execute({ bundleId: "drop:../outside" }, FAKE_CONTEXT);
    expect(bad.isError).toBe(true);
  });
});
