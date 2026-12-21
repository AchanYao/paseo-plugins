import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StudioScanner, parseBundleId, parseSha256Manifest, parseTimelineJson } from "../server/scanner.js";
import type { StudioSettingsValues } from "../shared/contract.js";

describe("StudioScanner bundle discovery, readiness badges, timeline, SHA256, and cache", () => {
  let tmpBase = "";
  let dropRoot = "";
  let kitsRoot = "";
  let outsideDir = "";
  let settingsValues: StudioSettingsValues;

  beforeEach(async () => {
    tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), "studio-review-scan-"));
    dropRoot = path.join(tmpBase, "drop");
    kitsRoot = path.join(tmpBase, "kits");
    outsideDir = path.join(tmpBase, "outside");
    await fsp.mkdir(path.join(dropRoot, "content-factory", "kit-01-goodharts"), { recursive: true });
    await fsp.mkdir(path.join(dropRoot, "standalone-video"), { recursive: true });
    await fsp.mkdir(path.join(kitsRoot, "kit-01-goodharts", "voice-out"), { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });

    const mp4Body = "fake-mp4-binary-content";
    const mp4Hash = crypto.createHash("sha256").update(mp4Body).digest("hex");

    // Nested drop bundle with full readiness badges
    const nestedDrop = path.join(dropRoot, "content-factory", "kit-01-goodharts");
    await fsp.writeFile(path.join(nestedDrop, "final-1080p.mp4"), mp4Body);
    await fsp.writeFile(path.join(nestedDrop, "cover-16x9.png"), "png16x9");
    await fsp.writeFile(path.join(nestedDrop, "cover-3x4.png"), "png3x4");
    await fsp.writeFile(
      path.join(nestedDrop, "PUBLISH.md"),
      "# Goodhart's Law Pack\n\nPreview: http://files.private/content-factory/kit-01-goodharts/\n",
    );
    await fsp.writeFile(path.join(nestedDrop, "SHA256SUMS.txt"), `${mp4Hash}  final-1080p.mp4\n`);
    await fsp.writeFile(
      path.join(nestedDrop, "timeline.json"),
      JSON.stringify({
        engine: "edge",
        voice: "zh-CN-YunjianNeural",
        lufs_target: -16,
        sample_rate: 48000,
        total_duration_s: 120.5,
        acts: [
          { id: "act1_hook", start_s: 0, end_s: 30, duration_s: 30, line_ids: ["a1", "a2"] },
          { id: "act2_body", start_s: 30, end_s: 120.5, duration_s: 90.5, line_ids: ["a3"] },
        ],
      }),
    );

    // Top-level standalone drop bundle (missing covers/publish/sha256)
    await fsp.writeFile(path.join(dropRoot, "standalone-video", "demo.mp4"), "demo");

    // Kits bundle with voice-out/timeline.json and PUBLISH.md
    const kitDir = path.join(kitsRoot, "kit-01-goodharts");
    await fsp.writeFile(
      path.join(kitDir, "PUBLISH.md"),
      "# Kit Goodhart Title\n\nhttp://localhost/content-factory/kit-01-goodharts/\n",
    );
    await fsp.writeFile(path.join(kitDir, "cover-16x9.png"), "kit-cover");
    await fsp.writeFile(
      path.join(kitDir, "voice-out", "timeline.json"),
      JSON.stringify({
        total_duration_s: 64.2,
        voice: "narrator",
        acts: [{ id: "intro", start_s: 0, end_s: 64.2, duration_s: 64.2, line_ids: ["l1"] }],
      }),
    );

    // Escaping symlink and disallowed directory names must be skipped
    await fsp.writeFile(path.join(outsideDir, "leaked.mp4"), "secret");
    fs.symlinkSync(outsideDir, path.join(dropRoot, "symlink-escape"));
    await fsp.mkdir(path.join(dropRoot, "-flag-dir"), { recursive: true });
    await fsp.writeFile(path.join(dropRoot, "-flag-dir", "bad.mp4"), "bad");

    settingsValues = {
      dropRoot,
      kitsRoot,
      dropBaseUrl: "http://localhost:8080",
      maxBundles: 40,
      enableAgentTools: true,
    };
  });

  afterEach(async () => {
    if (tmpBase) await fsp.rm(tmpBase, { recursive: true, force: true });
  });

  it("discovers flat drop, nested drop, and kits bundles while skipping symlinks and dash-dirs", async () => {
    const scanner = new StudioScanner({
      loadSettings: async () => ({ values: settingsValues, error: null }),
    });

    const list = await scanner.listDeliverables();
    const ids = list.deliverables.map((d) => d.bundleId).sort();
    expect(ids).toEqual([
      "drop:content-factory/kit-01-goodharts",
      "drop:standalone-video",
      "kits:kit-01-goodharts",
    ]);

    const fullDrop = list.deliverables.find((d) => d.bundleId === "drop:content-factory/kit-01-goodharts")!;
    expect(fullDrop.title).toBe("Goodhart's Law Pack");
    expect(fullDrop.readiness).toEqual({
      mp4: true,
      cover16x9: true,
      cover3x4: true,
      publishMd: true,
      sha256: true,
    });
    expect(fullDrop.previewUrl).toBe("http://localhost:8080/content-factory/kit-01-goodharts/");
    expect(fullDrop.durationSec).toBe(120.5);

    const kitBundle = list.deliverables.find((d) => d.bundleId === "kits:kit-01-goodharts")!;
    expect(kitBundle.title).toBe("Kit Goodhart Title");
    expect(kitBundle.hasTimeline).toBe(true);
    expect(kitBundle.durationSec).toBe(64.2);
    expect(kitBundle.readiness.cover16x9).toBe(true);
    expect(kitBundle.readiness.cover3x4).toBe(false);
    expect(kitBundle.readiness.mp4).toBe(false);
  });

  it("inspects bundles, verifies SHA256 matches and mismatches, and rejects traversal bundleIds", async () => {
    const scanner = new StudioScanner({
      loadSettings: async () => ({ values: settingsValues, error: null }),
    });

    const okInspect = await scanner.inspectDeliverable("drop:content-factory/kit-01-goodharts", true);
    expect(okInspect.found).toBe(true);
    expect(okInspect.detail?.sha256CheckedCount).toBeGreaterThan(0);
    expect(okInspect.detail?.sha256MismatchCount).toBe(0);
    const mp4File = okInspect.detail?.files.find((f) => f.name === "final-1080p.mp4");
    expect(mp4File?.sha256Status).toBe("verified");
    expect(okInspect.detail?.timeline?.acts).toHaveLength(2);
    expect(okInspect.detail?.publishExcerpt).toContain("Goodhart's Law Pack");

    // Tamper file to trigger mismatch and clear readiness.sha256 badge
    await fsp.writeFile(
      path.join(dropRoot, "content-factory", "kit-01-goodharts", "final-1080p.mp4"),
      "tampered-mp4-bytes",
    );
    const mismatchInspect = await scanner.inspectDeliverable("drop:content-factory/kit-01-goodharts", true);
    expect(mismatchInspect.detail?.sha256MismatchCount).toBe(1);
    expect(mismatchInspect.detail?.readiness.sha256).toBe(false);
    expect(mismatchInspect.detail?.files.find((f) => f.name === "final-1080p.mp4")?.sha256Status).toBe("mismatch");

    // Nested file with same basename as root checksummed file must not collide
    const nestedDir = path.join(dropRoot, "content-factory", "kit-01-goodharts", "voice-out");
    await fsp.mkdir(nestedDir, { recursive: true });
    await fsp.writeFile(path.join(nestedDir, "timeline.json"), '{"total_duration_s":10,"acts":[]}');
    const rootTimelineHash = crypto
      .createHash("sha256")
      .update(await fsp.readFile(path.join(dropRoot, "content-factory", "kit-01-goodharts", "timeline.json")))
      .digest("hex");
    await fsp.writeFile(
      path.join(dropRoot, "content-factory", "kit-01-goodharts", "SHA256SUMS.txt"),
      `${rootTimelineHash}  timeline.json\n`,
    );
    const noCollision = await scanner.inspectDeliverable("drop:content-factory/kit-01-goodharts", true);
    expect(noCollision.detail?.sha256MismatchCount).toBe(0);
    expect(noCollision.detail?.files.find((f) => f.relativePath === "timeline.json")?.sha256Status).toBe("verified");
    expect(noCollision.detail?.files.find((f) => f.relativePath === "voice-out/timeline.json")?.sha256Status).toBe(
      "computed",
    );

    // Traversal and escaping symlink bundleIds fail closed
    const badTraversal = await scanner.inspectDeliverable("drop:../outside");
    expect(badTraversal.found).toBe(false);
    const badSymlink = await scanner.inspectDeliverable("drop:symlink-escape");
    expect(badSymlink.found).toBe(false);
    expect(badSymlink.error).toContain("escapes");
  });

  it("fails closed on listDeliverables when settings have an error", async () => {
    const scanner = new StudioScanner({
      loadSettings: async () => ({ values: settingsValues, error: "Corrupted settings file" }),
    });
    const list = await scanner.listDeliverables();
    expect(list.settingsError).toBe("Corrupted settings file");
    expect(list.deliverables).toEqual([]);
  });

  it("respects maxBundles cap and invalidates cache when invalidateCache() is called", async () => {
    const scanner = new StudioScanner({
      loadSettings: async () => ({ values: settingsValues, error: null }),
      cacheTtlMs: 60_000,
    });

    const first = await scanner.listDeliverables();
    expect(first.deliverables).toHaveLength(3);

    // Add a new bundle while cache is warm -> still 3 until invalidated
    await fsp.mkdir(path.join(dropRoot, "new-bundle"), { recursive: true });
    await fsp.writeFile(path.join(dropRoot, "new-bundle", "clip.mp4"), "new");
    const cached = await scanner.listDeliverables();
    expect(cached.deliverables).toHaveLength(3);

    scanner.invalidateCache();
    const fresh = await scanner.listDeliverables();
    expect(fresh.deliverables).toHaveLength(4);

    // Cap with maxBundles = 2
    settingsValues = { ...settingsValues, maxBundles: 2 };
    scanner.invalidateCache();
    const capped = await scanner.listDeliverables();
    expect(capped.deliverables).toHaveLength(2);
  });

  it("parses bundleIds, timeline JSON, and SHA256 manifests cleanly", () => {
    expect(parseBundleId("drop:cat/slug")).toEqual({ source: "drop", relativePath: "cat/slug" });
    expect(parseBundleId("kits:kit-01")).toEqual({ source: "kits", relativePath: "kit-01" });
    expect(parseBundleId("other:foo")).toBeNull();
    expect(parseBundleId("drop:../escape")).toBeNull();

    expect(parseTimelineJson("{bad json", "timeline.json")).toBeNull();
    const manifest = parseSha256Manifest(
      `# comment\n${"a".repeat(64)}  ./video.mp4\n${"b".repeat(64)} *cover.png\n`,
      "SHA256SUMS.txt",
    );
    expect(manifest.get("video.mp4")).toBe("a".repeat(64));
    expect(manifest.get("cover.png")).toBe("b".repeat(64));
  });
});
