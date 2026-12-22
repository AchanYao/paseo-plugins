import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  MAX_TEXT_READ_BYTES,
  PathConfinementError,
  computeConfinedSha256,
  expandTildePath,
  readConfinedTextFile,
  resolveConfinedPath,
  resolveConfiguredRoot,
  validateRelativePath,
} from "../server/path-safety.js";

describe("path-safety confinement and bounded I/O", () => {
  let tmpBase = "";
  let rootDir = "";
  let outsideDir = "";

  beforeEach(async () => {
    tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), "studio-review-safety-"));
    rootDir = path.join(tmpBase, "root");
    outsideDir = path.join(tmpBase, "outside");
    await fsp.mkdir(path.join(rootDir, "bundle-a", "voice-out"), { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });
    await fsp.writeFile(path.join(rootDir, "bundle-a", "PUBLISH.md"), "# Hello\nBody text", "utf8");
    await fsp.writeFile(path.join(outsideDir, "secret.txt"), "TOP_SECRET_DATA", "utf8");
  });

  afterEach(async () => {
    if (tmpBase) await fsp.rm(tmpBase, { recursive: true, force: true });
  });

  it("rejects path traversal, NUL bytes, leading dash, backslashes, and absolute paths", () => {
    const badInputs = [
      "",
      "   ",
      "..",
      "../outside/secret.txt",
      "bundle-a/../../secret.txt",
      "bundle-a/\u0000evil",
      "-leading-dash/file.txt",
      "bundle-a/-flag.mp4",
      "/etc/passwd",
      "C:\\Windows\\System32",
      "bundle-a\\file.txt",
      "bundle-a//file.txt",
      "./bundle-a",
      ".git",
      "bundle-a/.env",
    ];
    for (const bad of badInputs) {
      expect(() => validateRelativePath(bad), `should reject ${JSON.stringify(bad)}`).toThrow(
        PathConfinementError,
      );
    }
  });

  it("blocks file and directory symlinks escaping root via fs.realpathSync", async () => {
    const escapeFileLink = path.join(rootDir, "bundle-a", "escape.txt");
    const escapeDirLink = path.join(rootDir, "escape-dir");
    fs.symlinkSync(path.join(outsideDir, "secret.txt"), escapeFileLink);
    fs.symlinkSync(outsideDir, escapeDirLink);

    expect(() => resolveConfinedPath(rootDir, "bundle-a/escape.txt")).toThrow(
      /Symlink target escapes configured root/,
    );
    expect(() => resolveConfinedPath(rootDir, "escape-dir/secret.txt")).toThrow(
      /Symlink target escapes configured root/,
    );

    // Legitimate path inside root succeeds
    const valid = resolveConfinedPath(rootDir, "bundle-a/PUBLISH.md");
    expect(valid).toBe(fs.realpathSync(path.join(rootDir, "bundle-a", "PUBLISH.md")));
  });

  it("reads text files with strict 64 KiB cap and marks truncation", async () => {
    const bigText = "A".repeat(MAX_TEXT_READ_BYTES + 2048);
    await fsp.writeFile(path.join(rootDir, "bundle-a", "large.md"), bigText, "utf8");

    const res = await readConfinedTextFile(rootDir, "bundle-a/large.md");
    expect(res.truncated).toBe(true);
    expect(res.byteLength).toBe(MAX_TEXT_READ_BYTES + 2048);
    expect(Buffer.byteLength(res.content, "utf8")).toBe(MAX_TEXT_READ_BYTES);
  });

  it("computes SHA256 via Node crypto and respects file size cap", async () => {
    const payload = "studio-review-sha256-payload";
    await fsp.writeFile(path.join(rootDir, "bundle-a", "clip.mp4"), payload, "utf8");
    const expected = crypto.createHash("sha256").update(payload).digest("hex");

    const computed = await computeConfinedSha256(rootDir, "bundle-a/clip.mp4", 1024);
    expect(computed).toEqual({
      status: "computed",
      sha256: expected,
      byteLength: Buffer.byteLength(payload, "utf8"),
    });

    const skipped = await computeConfinedSha256(rootDir, "bundle-a/clip.mp4", 4);
    expect(skipped).toEqual({
      status: "skipped-too-large",
      sha256: null,
      byteLength: Buffer.byteLength(payload, "utf8"),
    });
  });

  it("expands portable tilde paths with injected homeDir and handles missing roots gracefully", () => {
    expect(expandTildePath("~/Public/drop", "/fake/home")).toBe(path.join("/fake/home", "Public/drop"));
    const missing = resolveConfiguredRoot("~/does-not-exist-studio", "Drop root", tmpBase);
    expect(missing.ok).toBe(true);
    expect(missing.exists).toBe(false);
    expect(missing.resolvedPath).toBeNull();

    const invalid = resolveConfiguredRoot("/tmp/../etc", "Drop root", tmpBase);
    expect(invalid.ok).toBe(false);
    expect(invalid.error).toContain("..");
  });
});
