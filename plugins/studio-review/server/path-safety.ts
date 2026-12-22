import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { validateConfiguredPath } from "../shared/settings.js";

export const MAX_TEXT_READ_BYTES = 64 * 1024; // 64 KiB strict cap for text/JSON/Markdown reads
export const MAX_SHA256_FILE_BYTES = 128 * 1024 * 1024; // 128 MiB cap for on-demand SHA256 hashing

const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;
const WINDOWS_DRIVE_REGEX = /^[A-Za-z]:/;

export class PathConfinementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathConfinementError";
  }
}

export function isPathWithinRoot(rootRealPath: string, candidateRealPath: string): boolean {
  const normalizedRoot = path.resolve(rootRealPath);
  const normalizedCandidate = path.resolve(candidateRealPath);
  if (normalizedCandidate === normalizedRoot) return true;
  const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`;
  return normalizedCandidate.startsWith(prefix);
}

export function validateRelativePath(relativePath: string): string[] {
  if (typeof relativePath !== "string") {
    throw new PathConfinementError("Relative path must be a string.");
  }
  const trimmed = relativePath.trim();
  if (!trimmed) {
    throw new PathConfinementError("Relative path cannot be empty.");
  }
  if (CONTROL_CHAR_REGEX.test(trimmed)) {
    throw new PathConfinementError("Relative path contains control or NUL characters.");
  }
  if (trimmed.startsWith("-")) {
    throw new PathConfinementError("Relative path must not start with '-'.");
  }
  if (trimmed.includes("\\")) {
    throw new PathConfinementError("Relative path must not contain backslashes.");
  }
  if (path.isAbsolute(trimmed) || trimmed.startsWith("/") || WINDOWS_DRIVE_REGEX.test(trimmed)) {
    throw new PathConfinementError("Relative path must not be absolute.");
  }
  if (trimmed.length > 300) {
    throw new PathConfinementError("Relative path exceeds maximum allowed length.");
  }

  const rawSegments = trimmed.split("/");
  const segments: string[] = [];
  for (const segment of rawSegments) {
    if (!segment) {
      throw new PathConfinementError("Relative path contains empty path segments.");
    }
    if (segment === "." || segment === "..") {
      throw new PathConfinementError("Relative path must not contain '.' or '..' traversal segments.");
    }
    if (segment.startsWith(".")) {
      throw new PathConfinementError("Path segment must not start with '.'.");
    }
    if (segment.startsWith("-")) {
      throw new PathConfinementError("Path segment must not start with '-'.");
    }
    segments.push(segment);
  }
  if (segments.length > 8) {
    throw new PathConfinementError("Relative path exceeds maximum nesting depth.");
  }
  return segments;
}

export function isSafeEntryName(name: string): boolean {
  if (!name || name === "." || name === "..") return false;
  if (name.startsWith(".") || name.startsWith("-")) return false;
  if (name.includes("/") || name.includes("\\") || CONTROL_CHAR_REGEX.test(name)) return false;
  return true;
}

export interface ResolvedRootResult {
  ok: boolean;
  configured: string;
  expandedPath: string | null;
  resolvedPath: string | null;
  exists: boolean;
  error: string | null;
}

export function expandTildePath(configuredPath: string, homeDir?: string): string {
  const resolvedHome = homeDir ?? os.homedir();
  if (configuredPath === "~") return resolvedHome;
  if (configuredPath.startsWith("~/")) {
    return path.join(resolvedHome, configuredPath.slice(2));
  }
  return configuredPath;
}

export function resolveConfiguredRoot(
  rawPath: string,
  fieldLabel: string,
  homeDir?: string,
): ResolvedRootResult {
  const checked = validateConfiguredPath(rawPath, fieldLabel);
  if (!checked.ok) {
    return {
      ok: false,
      configured: rawPath,
      expandedPath: null,
      resolvedPath: null,
      exists: false,
      error: checked.message,
    };
  }

  const expanded = path.resolve(expandTildePath(checked.value, homeDir));
  try {
    const real = fs.realpathSync(expanded);
    const stat = fs.statSync(real);
    if (!stat.isDirectory()) {
      return {
        ok: false,
        configured: checked.value,
        expandedPath: expanded,
        resolvedPath: null,
        exists: true,
        error: `${fieldLabel} exists but is not a directory.`,
      };
    }
    return {
      ok: true,
      configured: checked.value,
      expandedPath: expanded,
      resolvedPath: real,
      exists: true,
      error: null,
    };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      return {
        ok: true,
        configured: checked.value,
        expandedPath: expanded,
        resolvedPath: null,
        exists: false,
        error: null,
      };
    }
    return {
      ok: false,
      configured: checked.value,
      expandedPath: expanded,
      resolvedPath: null,
      exists: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function resolveConfinedPath(rootRealPath: string, relativePath: string): string {
  const normalizedRoot = fs.realpathSync(rootRealPath);
  const segments = validateRelativePath(relativePath);
  const candidate = path.resolve(normalizedRoot, ...segments);

  if (!isPathWithinRoot(normalizedRoot, candidate)) {
    throw new PathConfinementError("Resolved path escapes configured root.");
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new PathConfinementError(`Path does not exist: ${relativePath}`);
    }
    throw new PathConfinementError(
      `Failed to resolve path safely: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!isPathWithinRoot(normalizedRoot, realTarget)) {
    throw new PathConfinementError("Symlink target escapes configured root.");
  }
  return realTarget;
}

export interface BoundedTextReadResult {
  content: string;
  truncated: boolean;
  byteLength: number;
}

const OPEN_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

export async function readConfinedTextFile(
  rootRealPath: string,
  relativePath: string,
  maxBytes: number = MAX_TEXT_READ_BYTES,
): Promise<BoundedTextReadResult> {
  const safeCap = Math.max(1, Math.min(maxBytes, MAX_TEXT_READ_BYTES));
  const targetReal = resolveConfinedPath(rootRealPath, relativePath);

  const handle = await fsp.open(targetReal, OPEN_READ_FLAGS);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new PathConfinementError("Target is not a regular file.");
    }
    const toRead = Math.min(stat.size, safeCap);
    const buffer = Buffer.alloc(toRead);
    let offset = 0;
    while (offset < toRead) {
      const { bytesRead } = await handle.read(buffer, offset, toRead - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return {
      content: buffer.subarray(0, offset).toString("utf8"),
      truncated: stat.size > safeCap,
      byteLength: stat.size,
    };
  } finally {
    await handle.close();
  }
}

export type BoundedSha256Result =
  | { status: "computed"; sha256: string; byteLength: number }
  | { status: "skipped-too-large"; sha256: null; byteLength: number };

export async function computeConfinedSha256(
  rootRealPath: string,
  relativePath: string,
  maxBytes: number = MAX_SHA256_FILE_BYTES,
): Promise<BoundedSha256Result> {
  const safeCap = Math.max(1, Math.min(maxBytes, MAX_SHA256_FILE_BYTES));
  const targetReal = resolveConfinedPath(rootRealPath, relativePath);
  const handle = await fsp.open(targetReal, OPEN_READ_FLAGS);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new PathConfinementError("Target is not a regular file.");
    }
    if (stat.size > safeCap) {
      return { status: "skipped-too-large", sha256: null, byteLength: stat.size };
    }

    const hash = crypto.createHash("sha256");
    const chunkSize = 64 * 1024;
    const buffer = Buffer.alloc(Math.min(chunkSize, Math.max(1, safeCap)));
    let totalRead = 0;

    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      if (totalRead > safeCap) {
        return { status: "skipped-too-large", sha256: null, byteLength: totalRead };
      }
      hash.update(buffer.subarray(0, bytesRead));
    }

    return {
      status: "computed",
      sha256: hash.digest("hex"),
      byteLength: totalRead,
    };
  } finally {
    await handle.close();
  }
}
