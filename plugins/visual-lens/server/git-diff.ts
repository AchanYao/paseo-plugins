import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

export interface ExecFileResult {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  truncated: boolean;
}

export type SafeGitExecutor = (
  args: readonly string[],
  cwd: string,
  options?: { timeoutMs?: number; maxBufferBytes?: number },
) => Promise<ExecFileResult>;

export interface WorkspaceGitDiffSnapshot {
  isGitRepo: boolean;
  workingDiff: string;
  stagedDiff: string;
  workingTruncated: boolean;
  stagedTruncated: boolean;
  truncated: boolean;
  error?: string;
}

const DEFAULT_GIT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_STRING_CHARS = 512_000;

/**
 * Safe `execFile("git", args, ...)` wrapper:
 * - Strictly `shell: false` (zero shell interpolation)
 * - Confined to an existing, real absolute directory (`cwd`)
 * - Read-only Git flags (`GIT_OPTIONAL_LOCKS=0`, `GIT_TERMINAL_PROMPT=0`) so `.git/index.lock` is never touched
 * - Bounded `timeout` and `maxBuffer` (preserving bounded prefix if stdout exceeds `maxBuffer`)
 */
export async function defaultSafeGitExec(
  args: readonly string[],
  cwd: string,
  options: { timeoutMs?: number; maxBufferBytes?: number } = {},
): Promise<ExecFileResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;

  return new Promise<ExecFileResult>((resolve, reject) => {
    execFile(
      "git",
      [...args],
      {
        cwd,
        shell: false,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: maxBufferBytes,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
          LC_ALL: "C",
        },
      },
      (err, stdout, stderr) => {
        const outStr = typeof stdout === "string" ? stdout : String(stdout ?? "");
        const errStr = typeof stderr === "string" ? stderr : String(stderr ?? "");
        if (!err) {
          const clipped = outStr.length > MAX_DIFF_STRING_CHARS;
          resolve({
            stdout: clipped ? outStr.slice(0, MAX_DIFF_STRING_CHARS) : outStr,
            stderr: errStr,
            exitCode: 0,
            truncated: clipped,
          });
          return;
        }

        const code = (err as NodeJS.ErrnoException & { code?: string | number }).code;
        if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve({
            stdout: outStr.slice(0, MAX_DIFF_STRING_CHARS),
            stderr: errStr,
            exitCode: 0,
            truncated: true,
          });
          return;
        }

        if (typeof code === "number") {
          resolve({
            stdout: outStr.slice(0, MAX_DIFF_STRING_CHARS),
            stderr: errStr,
            exitCode: code,
            truncated: outStr.length > MAX_DIFF_STRING_CHARS,
          });
          return;
        }

        if ((err as { killed?: boolean }).killed) {
          reject(new Error(`Git diff 执行超时（>${timeoutMs}ms）`));
          return;
        }

        reject(err);
      },
    );
  });
}

export async function validateWorkspaceCwd(rawCwd: string | null | undefined): Promise<string | null> {
  if (!rawCwd || typeof rawCwd !== "string") return null;
  const trimmed = rawCwd.trim();
  if (!trimmed || trimmed.includes("\0") || !path.isAbsolute(trimmed)) return null;
  try {
    const stat = await fs.stat(trimmed);
    if (!stat.isDirectory()) return null;
    return await fs.realpath(trimmed);
  } catch {
    return null;
  }
}

/**
 * Reads both uncommitted working-tree diff (vs `HEAD`, falling back cleanly on unborn branches)
 * and staged diff (`--cached`) confined strictly to `workspaceCwd`.
 */
export async function readWorkspaceGitDiffs(
  workspaceCwd: string | null | undefined,
  gitExec: SafeGitExecutor = defaultSafeGitExec,
): Promise<WorkspaceGitDiffSnapshot> {
  const validCwd = await validateWorkspaceCwd(workspaceCwd);
  if (!validCwd) {
    return {
      isGitRepo: false,
      workingDiff: "",
      stagedDiff: "",
      workingTruncated: false,
      stagedTruncated: false,
      truncated: false,
    };
  }

  try {
    const probe = await gitExec(["rev-parse", "--is-inside-work-tree"], validCwd, {
      timeoutMs: 4_000,
      maxBufferBytes: 64 * 1024,
    });
    if (probe.exitCode !== 0 || probe.stdout.trim() !== "true") {
      return {
        isGitRepo: false,
        workingDiff: "",
        stagedDiff: "",
        workingTruncated: false,
        stagedTruncated: false,
        truncated: false,
      };
    }
  } catch (err) {
    return {
      isGitRepo: false,
      workingDiff: "",
      stagedDiff: "",
      workingTruncated: false,
      stagedTruncated: false,
      truncated: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  let workingTruncated = false;
  let stagedTruncated = false;
  let stagedDiff = "";
  let workingDiff = "";
  let gitError: string | undefined;

  try {
    const stagedRes = await gitExec(
      ["diff", "--cached", "--relative", "--no-color", "--no-ext-diff", "--unified=3", "--"],
      validCwd,
    );
    if (stagedRes.exitCode === 0) {
      stagedDiff = stagedRes.stdout;
      if (stagedRes.truncated) stagedTruncated = true;
    }

    const headRes = await gitExec(
      ["diff", "--relative", "--no-color", "--no-ext-diff", "--unified=3", "HEAD", "--"],
      validCwd,
    );
    if (headRes.exitCode === 0) {
      workingDiff = headRes.stdout;
      if (headRes.truncated) workingTruncated = true;
    } else {
      // Unborn HEAD (initial commit not yet made): combine staged + unstaged diffs relative to validCwd
      const unstagedRes = await gitExec(
        ["diff", "--relative", "--no-color", "--no-ext-diff", "--unified=3", "--"],
        validCwd,
      );
      if (unstagedRes.exitCode === 0) {
        workingDiff = [stagedDiff, unstagedRes.stdout].filter(Boolean).join("\n");
        if (stagedTruncated || unstagedRes.truncated) workingTruncated = true;
      } else if (headRes.stderr.trim()) {
        gitError = headRes.stderr.trim().slice(0, 240);
      }
    }
  } catch (err) {
    gitError = err instanceof Error ? err.message : String(err);
  }

  return {
    isGitRepo: true,
    workingDiff,
    stagedDiff,
    workingTruncated,
    stagedTruncated,
    truncated: workingTruncated || stagedTruncated,
    ...(gitError ? { error: gitError } : {}),
  };
}
