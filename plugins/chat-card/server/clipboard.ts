import { execFile } from "node:child_process";

export const MACOS_CLIPBOARD_PNG_SCRIPT =
  "on run argv\nset the clipboard to (read (POSIX file (item 1 of argv)) as «class PNGf»)\nend run";

export interface ExecFileOptions {
  timeout?: number;
  maxBuffer?: number;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface CopyClipboardDeps {
  platform?: NodeJS.Platform;
  execFileFn?: ExecFileFn;
}

export interface CopyClipboardResult {
  copied: boolean;
  reason: "ok" | "unsupported_platform" | "clipboard_failed";
  filePath: string;
  error?: string;
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: ExecFileOptions,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: options.timeout ?? 10_000,
        maxBuffer: options.maxBuffer ?? 64 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(error);
          return;
        }
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

/**
 * Copy a verified PNG file into the macOS system clipboard using `osascript` argv passing.
 * Never interpolates file paths into AppleScript strings and never invokes a shell.
 */
export async function copyPngToClipboard(
  safePngPath: string,
  deps: CopyClipboardDeps = {},
): Promise<CopyClipboardResult> {
  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") {
    return {
      copied: false,
      reason: "unsupported_platform",
      filePath: safePngPath,
    };
  }

  const runExecFile = deps.execFileFn ?? defaultExecFile;
  try {
    await runExecFile(
      "osascript",
      ["-e", MACOS_CLIPBOARD_PNG_SCRIPT, "--", safePngPath],
      { timeout: 10_000, maxBuffer: 64 * 1024 },
    );
    return {
      copied: true,
      reason: "ok",
      filePath: safePngPath,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      copied: false,
      reason: "clipboard_failed",
      filePath: safePngPath,
      error: message,
    };
  }
}
