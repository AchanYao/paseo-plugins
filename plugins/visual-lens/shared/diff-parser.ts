export type DiffFileStatus = "added" | "modified" | "deleted" | "renamed" | "binary";
export type DiffLineKind = "context" | "add" | "del" | "meta";

export interface DiffLine {
  kind: DiffLineKind;
  content: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
}

export interface DiffHunk {
  id: string;
  header: string;
  contextLabel: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  additions: number;
  deletions: number;
  lines: DiffLine[];
  truncatedLines: number;
}

export interface DiffFileEntry {
  id: string;
  oldPath: string;
  newPath: string;
  displayPath: string;
  status: DiffFileStatus;
  isBinary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  truncatedHunks: number;
}

export interface ParsedUnifiedDiff {
  files: DiffFileEntry[];
  totalFiles: number;
  totalAdditions: number;
  totalDeletions: number;
  truncated: boolean;
}

export interface ParseDiffOptions {
  maxFiles?: number;
  maxHunksPerFile?: number;
  maxLinesPerHunk?: number;
  maxTotalLines?: number;
}

export interface PatchAttachmentItem {
  id: string;
  identifier: string;
  title: string;
  subtitle?: string;
  url: string;
  text: string;
  resourceType: string;
}

export interface TimelineDiffCarrier {
  type: string;
  text?: string;
  name?: string;
  detail?: {
    type?: string;
    filePath?: string;
    oldString?: string;
    newString?: string;
    unifiedDiff?: string;
    content?: string;
    input?: unknown;
    output?: unknown;
  };
}

const DEFAULT_MAX_FILES = 80;
const DEFAULT_MAX_HUNKS_PER_FILE = 60;
const DEFAULT_MAX_LINES_PER_HUNK = 300;
const DEFAULT_MAX_TOTAL_LINES = 4500;
const MAX_LINE_CONTENT_CHARS = 600;
const MAX_ATTACHMENT_SNIPPET_LINES = 40;

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;
const FENCED_DIFF_BLOCK_RE = /```(?:diff|patch|udiff)\s*\r?\n([\s\S]*?)```/gi;

const utf8Decoder = typeof TextDecoder === "function" ? new TextDecoder("utf-8", { fatal: false }) : null;

function clampLineContent(line: string): string {
  if (line.length <= MAX_LINE_CONTENT_CHARS) return line;
  return `${line.slice(0, MAX_LINE_CONTENT_CHARS)} …`;
}

/**
 * Unquotes a Git diff path (including C-style escapes and octal UTF-8 byte sequences for non-ASCII paths).
 */
export function decodeGitDiffPath(raw: string): string {
  let trimmed = raw.trim();
  const tabIdx = trimmed.indexOf("\t");
  if (tabIdx !== -1 && !trimmed.startsWith('"')) {
    trimmed = trimmed.slice(0, tabIdx).trim();
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    const bytes: number[] = [];
    let out = "";
    const flushBytes = () => {
      if (bytes.length === 0) return;
      if (utf8Decoder) {
        out += utf8Decoder.decode(new Uint8Array(bytes));
      } else {
        out += String.fromCharCode(...bytes);
      }
      bytes.length = 0;
    };

    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch !== "\\" || i + 1 >= inner.length) {
        flushBytes();
        out += ch;
        continue;
      }
      const next = inner[i + 1]!;
      if (next >= "0" && next <= "7") {
        let oct = next;
        let step = 1;
        while (step < 3 && i + 1 + step < inner.length) {
          const digit = inner[i + 1 + step]!;
          if (digit < "0" || digit > "7") break;
          oct += digit;
          step += 1;
        }
        bytes.push(Number.parseInt(oct, 8) & 0xff);
        i += step;
        continue;
      }
      flushBytes();
      i += 1;
      switch (next) {
        case "n":
          out += "\n";
          break;
        case "t":
          out += "\t";
          break;
        case "r":
          out += "\r";
          break;
        case '"':
          out += '"';
          break;
        case "\\":
          out += "\\";
          break;
        default:
          out += next;
          break;
      }
    }
    flushBytes();
    trimmed = out;
  }

  if (trimmed === "/dev/null") return "/dev/null";
  if (trimmed.startsWith("a/") || trimmed.startsWith("b/")) {
    return trimmed.slice(2);
  }
  return trimmed;
}

function parseDiffGitHeaderPaths(line: string): { oldPath: string; newPath: string } | null {
  if (!line.startsWith("diff --git ")) return null;
  const rest = line.slice("diff --git ".length).trim();
  if (!rest) return null;

  if (rest.startsWith('"')) {
    let i = 1;
    while (i < rest.length) {
      if (rest[i] === "\\" && i + 1 < rest.length) {
        i += 2;
        continue;
      }
      if (rest[i] === '"') break;
      i += 1;
    }
    if (i < rest.length) {
      const first = rest.slice(0, i + 1);
      const second = rest.slice(i + 1).trim();
      if (second) {
        return {
          oldPath: decodeGitDiffPath(first),
          newPath: decodeGitDiffPath(second),
        };
      }
    }
  }

  const bMarker = rest.indexOf(" b/");
  if (bMarker !== -1) {
    return {
      oldPath: decodeGitDiffPath(rest.slice(0, bMarker)),
      newPath: decodeGitDiffPath(rest.slice(bMarker + 1)),
    };
  }

  const parts = rest.split(/\s+/);
  if (parts.length >= 2) {
    const mid = Math.floor(parts.length / 2);
    return {
      oldPath: decodeGitDiffPath(parts.slice(0, mid).join(" ")),
      newPath: decodeGitDiffPath(parts.slice(mid).join(" ")),
    };
  }
  return null;
}

function resolveDisplayPath(oldPath: string, newPath: string): string {
  if (newPath && newPath !== "/dev/null") return newPath;
  if (oldPath && oldPath !== "/dev/null") return oldPath;
  return "unnamed.patch";
}

function inferFileStatus(file: {
  explicitStatus: DiffFileStatus | null;
  isBinary: boolean;
  oldPath: string;
  newPath: string;
}): DiffFileStatus {
  if (file.isBinary) return "binary";
  if (file.explicitStatus) return file.explicitStatus;
  if (file.oldPath === "/dev/null" && file.newPath !== "/dev/null") return "added";
  if (file.newPath === "/dev/null" && file.oldPath !== "/dev/null") return "deleted";
  if (file.oldPath && file.newPath && file.oldPath !== file.newPath) return "renamed";
  return "modified";
}

/**
 * Pure unified-diff parser supporting git diff output, plain `---`/`+++` patches,
 * quoted UTF-8 filenames, binary markers, rename headers, and bounded hunk/line slices.
 */
export function parseUnifiedDiff(rawDiff: string, options: ParseDiffOptions = {}): ParsedUnifiedDiff {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxHunksPerFile = options.maxHunksPerFile ?? DEFAULT_MAX_HUNKS_PER_FILE;
  const maxLinesPerHunk = options.maxLinesPerHunk ?? DEFAULT_MAX_LINES_PER_HUNK;
  const maxTotalLines = options.maxTotalLines ?? DEFAULT_MAX_TOTAL_LINES;

  if (!rawDiff || !rawDiff.trim()) {
    return {
      files: [],
      totalFiles: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      truncated: false,
    };
  }

  const normalized = rawDiff.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const rawLines = normalized.split("\n");
  // Drop trailing empty line caused by final newline
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const files: DiffFileEntry[] = [];
  let totalFiles = 0;
  let totalAdditions = 0;
  let totalDeletions = 0;
  let storedLinesCount = 0;
  let truncated = false;

  interface WorkingFile {
    entry: DiffFileEntry | null;
    explicitStatus: DiffFileStatus | null;
    oldPath: string;
    newPath: string;
    isBinary: boolean;
    seenPlusHeader: boolean;
    hunkIndex: number;
  }

  let currentFile: WorkingFile | null = null;
  let currentHunk: {
    target: DiffHunk | null;
    oldCursor: number;
    newCursor: number;
    oldRemaining: number;
    newRemaining: number;
  } | null = null;

  const finalizeCurrentFile = () => {
    if (!currentFile) return;
    if (currentFile.entry) {
      currentFile.entry.oldPath = currentFile.oldPath || currentFile.entry.oldPath;
      currentFile.entry.newPath = currentFile.newPath || currentFile.entry.newPath;
      currentFile.entry.displayPath = resolveDisplayPath(
        currentFile.entry.oldPath,
        currentFile.entry.newPath,
      );
      currentFile.entry.isBinary = currentFile.isBinary;
      currentFile.entry.status = inferFileStatus(currentFile);
    }
    currentFile = null;
    currentHunk = null;
  };

  const startNewFile = (oldPath: string, newPath: string): WorkingFile => {
    finalizeCurrentFile();
    totalFiles += 1;
    const index = totalFiles;
    const canStore = files.length < maxFiles;
    if (!canStore) truncated = true;

    const entry: DiffFileEntry | null = canStore
      ? {
          id: `file-${index}`,
          oldPath,
          newPath,
          displayPath: resolveDisplayPath(oldPath, newPath),
          status: "modified",
          isBinary: false,
          additions: 0,
          deletions: 0,
          hunks: [],
          truncatedHunks: 0,
        }
      : null;

    if (entry) files.push(entry);
    const created: WorkingFile = {
      entry,
      explicitStatus: null,
      oldPath,
      newPath,
      isBinary: false,
      seenPlusHeader: false,
      hunkIndex: 0,
    };
    currentFile = created;
    return created;
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;

    const gitHeader = parseDiffGitHeaderPaths(line);
    if (gitHeader) {
      currentFile = startNewFile(gitHeader.oldPath, gitHeader.newPath);
      continue;
    }

    if (line.startsWith("--- ") && (!currentHunk || (currentHunk.oldRemaining <= 0 && currentHunk.newRemaining <= 0))) {
      const nextLine = i + 1 < rawLines.length ? rawLines[i + 1]! : "";
      const hasFollowingPlusHeader = nextLine.startsWith("+++ ");
      if (!currentFile) {
        const parsedOld = decodeGitDiffPath(line.slice(4));
        const parsedNew = hasFollowingPlusHeader ? decodeGitDiffPath(nextLine.slice(4)) : parsedOld;
        currentFile = startNewFile(parsedOld, parsedNew);
        continue;
      }
      if (!currentFile.seenPlusHeader && currentFile.hunkIndex === 0) {
        currentFile.oldPath = decodeGitDiffPath(line.slice(4));
        continue;
      }
      if (hasFollowingPlusHeader) {
        const parsedOld = decodeGitDiffPath(line.slice(4));
        const parsedNew = decodeGitDiffPath(nextLine.slice(4));
        currentFile = startNewFile(parsedOld, parsedNew);
        continue;
      }
    }

    if (line.startsWith("+++ ") && currentFile && (!currentHunk || (currentHunk.oldRemaining <= 0 && currentHunk.newRemaining <= 0))) {
      currentFile.newPath = decodeGitDiffPath(line.slice(4));
      currentFile.seenPlusHeader = true;
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      if (!currentFile) {
        currentFile = startNewFile("snippet.patch", "snippet.patch");
      }
      const activeFile = currentFile;
      activeFile.hunkIndex += 1;
      const oldStart = Number.parseInt(hunkMatch[1]!, 10);
      const oldLines = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3]!, 10);
      const newLines = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      const contextLabel = (hunkMatch[5] ?? "").trim();
      const canonicalHeader = contextLabel
        ? `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@ ${contextLabel}`
        : `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`;

      let hunkTarget: DiffHunk | null = null;
      if (activeFile.entry) {
        if (activeFile.entry.hunks.length < maxHunksPerFile && storedLinesCount < maxTotalLines) {
          hunkTarget = {
            id: `${activeFile.entry.id}-hunk-${activeFile.hunkIndex}`,
            header: clampLineContent(canonicalHeader),
            contextLabel: clampLineContent(contextLabel),
            oldStart,
            oldLines,
            newStart,
            newLines,
            additions: 0,
            deletions: 0,
            lines: [],
            truncatedLines: 0,
          };
          activeFile.entry.hunks.push(hunkTarget);
        } else {
          activeFile.entry.truncatedHunks += 1;
          truncated = true;
        }
      }

      currentHunk = {
        target: hunkTarget,
        oldCursor: oldStart,
        newCursor: newStart,
        oldRemaining: oldLines,
        newRemaining: newLines,
      };
      continue;
    }

    if (currentFile && !currentHunk) {
      if (line.startsWith("new file mode ")) {
        currentFile.explicitStatus = "added";
      } else if (line.startsWith("deleted file mode ")) {
        currentFile.explicitStatus = "deleted";
      } else if (line.startsWith("rename from ")) {
        currentFile.explicitStatus = "renamed";
        currentFile.oldPath = decodeGitDiffPath(line.slice("rename from ".length));
      } else if (line.startsWith("rename to ")) {
        currentFile.explicitStatus = "renamed";
        currentFile.newPath = decodeGitDiffPath(line.slice("rename to ".length));
      } else if (
        line.startsWith("Binary files ") ||
        line === "GIT binary patch"
      ) {
        currentFile.isBinary = true;
        currentFile.explicitStatus = "binary";
      }
      continue;
    }

    if (currentFile && currentHunk) {
      const prefix = line[0];
      if (prefix === "+") {
        totalAdditions += 1;
        if (currentFile.entry) currentFile.entry.additions += 1;
        const newLineNo = currentHunk.newCursor;
        currentHunk.newCursor += 1;
        currentHunk.newRemaining -= 1;
        if (currentHunk.target) {
          currentHunk.target.additions += 1;
          if (currentHunk.target.lines.length < maxLinesPerHunk && storedLinesCount < maxTotalLines) {
            currentHunk.target.lines.push({
              kind: "add",
              content: clampLineContent(line.slice(1)),
              oldLineNumber: null,
              newLineNumber: newLineNo,
            });
            storedLinesCount += 1;
          } else {
            currentHunk.target.truncatedLines += 1;
            truncated = true;
          }
        }
      } else if (prefix === "-") {
        totalDeletions += 1;
        if (currentFile.entry) currentFile.entry.deletions += 1;
        const oldLineNo = currentHunk.oldCursor;
        currentHunk.oldCursor += 1;
        currentHunk.oldRemaining -= 1;
        if (currentHunk.target) {
          currentHunk.target.deletions += 1;
          if (currentHunk.target.lines.length < maxLinesPerHunk && storedLinesCount < maxTotalLines) {
            currentHunk.target.lines.push({
              kind: "del",
              content: clampLineContent(line.slice(1)),
              oldLineNumber: oldLineNo,
              newLineNumber: null,
            });
            storedLinesCount += 1;
          } else {
            currentHunk.target.truncatedLines += 1;
            truncated = true;
          }
        }
      } else if (prefix === "\\") {
        if (currentHunk.target) {
          if (currentHunk.target.lines.length < maxLinesPerHunk && storedLinesCount < maxTotalLines) {
            currentHunk.target.lines.push({
              kind: "meta",
              content: clampLineContent(line),
              oldLineNumber: null,
              newLineNumber: null,
            });
            storedLinesCount += 1;
          } else {
            currentHunk.target.truncatedLines += 1;
            truncated = true;
          }
        }
      } else if (
        prefix === " " ||
        (line === "" && (currentHunk.oldRemaining > 0 || currentHunk.newRemaining > 0))
      ) {
        const oldLineNo = currentHunk.oldCursor;
        const newLineNo = currentHunk.newCursor;
        currentHunk.oldCursor += 1;
        currentHunk.newCursor += 1;
        currentHunk.oldRemaining -= 1;
        currentHunk.newRemaining -= 1;
        if (currentHunk.target) {
          if (currentHunk.target.lines.length < maxLinesPerHunk && storedLinesCount < maxTotalLines) {
            currentHunk.target.lines.push({
              kind: "context",
              content: clampLineContent(prefix === " " ? line.slice(1) : ""),
              oldLineNumber: oldLineNo,
              newLineNumber: newLineNo,
            });
            storedLinesCount += 1;
          } else {
            currentHunk.target.truncatedLines += 1;
            truncated = true;
          }
        }
      } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        currentFile.isBinary = true;
        currentFile.explicitStatus = "binary";
        currentHunk = null;
      } else {
        // Non-diff trailing text outside hunk counts
        currentHunk = null;
      }
    }
  }

  finalizeCurrentFile();

  return {
    files,
    totalFiles,
    totalAdditions,
    totalDeletions,
    truncated,
  };
}

export function normalizeDisplayRelativePath(
  filePath: string,
  workspaceDir?: string | null,
): string {
  const cleaned = filePath.trim().replace(/\\/g, "/");
  if (!cleaned) return "unnamed";
  if (workspaceDir) {
    const base = workspaceDir.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (base && cleaned.startsWith(`${base}/`)) {
      return cleaned.slice(base.length + 1);
    }
  }
  return cleaned.replace(/^\.\//, "");
}

/**
 * Synthesizes a compact unified diff from a structured `edit` or `write` tool call
 * when the provider did not supply `unifiedDiff` directly.
 */
export function synthesizeUnifiedDiffFromEdit(input: {
  filePath: string;
  oldString?: string;
  newString?: string;
  workspaceDir?: string | null;
  isNewFile?: boolean;
}): string {
  const relPath = normalizeDisplayRelativePath(input.filePath, input.workspaceDir);
  const oldNormalized =
    input.oldString !== undefined ? input.oldString.replace(/\r\n/g, "\n").replace(/\n$/, "") : "";
  const newNormalized =
    input.newString !== undefined ? input.newString.replace(/\r\n/g, "\n").replace(/\n$/, "") : "";
  const oldLines = oldNormalized.length > 0 ? oldNormalized.split("\n") : [];
  const newLines = newNormalized.length > 0 ? newNormalized.split("\n") : [];

  if (oldLines.length === 0 && newLines.length === 0) return "";

  let prefixLen = 0;
  const maxPrefix = Math.min(oldLines.length, newLines.length);
  while (prefixLen < maxPrefix && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < oldLines.length - prefixLen &&
    suffixLen < newLines.length - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const contextBeforeStart = Math.max(0, prefixLen - 2);
  const contextAfterCount = Math.min(2, suffixLen);
  const oldChangedEnd = oldLines.length - suffixLen;
  const newChangedEnd = newLines.length - suffixLen;

  const hunkLines: string[] = [];
  for (let i = contextBeforeStart; i < prefixLen; i += 1) {
    hunkLines.push(` ${oldLines[i]!}`);
  }
  for (let i = prefixLen; i < oldChangedEnd; i += 1) {
    hunkLines.push(`-${oldLines[i]!}`);
  }
  for (let i = prefixLen; i < newChangedEnd; i += 1) {
    hunkLines.push(`+${newLines[i]!}`);
  }
  for (let i = 0; i < contextAfterCount; i += 1) {
    hunkLines.push(` ${oldLines[oldChangedEnd + i]!}`);
  }

  if (hunkLines.every((l) => l.startsWith(" "))) return "";

  const oldCount = (prefixLen - contextBeforeStart) + (oldChangedEnd - prefixLen) + contextAfterCount;
  const newCount = (prefixLen - contextBeforeStart) + (newChangedEnd - prefixLen) + contextAfterCount;
  const oldStart = oldCount === 0 ? 0 : contextBeforeStart + 1;
  const newStart = newCount === 0 ? 0 : contextBeforeStart + 1;

  const oldHeader = input.isNewFile && oldLines.length === 0 ? "/dev/null" : `a/${relPath}`;
  const headerLines = [
    `diff --git a/${relPath} b/${relPath}`,
    ...(input.isNewFile && oldLines.length === 0 ? ["new file mode 100644"] : []),
    `--- ${oldHeader}`,
    `+++ b/${relPath}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
    ...hunkLines,
  ];
  return headerLines.join("\n");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extracts unified diffs from recent timeline entries:
 * 1) fenced ```diff / ```patch blocks in assistant/user messages, and
 * 2) `edit` / `write` / `apply_patch` tool calls in the agent timeline.
 */
export function extractDiffFromTimelineItems(
  items: readonly TimelineDiffCarrier[],
  workspaceDir?: string | null,
): string {
  const chunks: string[] = [];

  for (const item of items) {
    if (!item) continue;
    if ((item.type === "assistant_message" || item.type === "user_message") && typeof item.text === "string") {
      FENCED_DIFF_BLOCK_RE.lastIndex = 0;
      let match: RegExpExecArray | null = FENCED_DIFF_BLOCK_RE.exec(item.text);
      while (match) {
        const body = (match[1] ?? "").replace(/^\r?\n+|\r?\n+$/g, "");
        if (body.trim() && (body.includes("@@ ") || body.startsWith("diff --git ") || body.startsWith("--- "))) {
          chunks.push(body);
        }
        match = FENCED_DIFF_BLOCK_RE.exec(item.text);
      }
      continue;
    }

    if (item.type === "tool_call" && item.detail) {
      const detail = item.detail;
      if (detail.type === "edit" && typeof detail.filePath === "string") {
        if (typeof detail.unifiedDiff === "string" && detail.unifiedDiff.trim()) {
          const raw = detail.unifiedDiff.replace(/^\r?\n+|\r?\n+$/g, "");
          if (raw.startsWith("diff --git ") || raw.startsWith("--- ")) {
            chunks.push(raw);
          } else {
            const rel = normalizeDisplayRelativePath(detail.filePath, workspaceDir);
            chunks.push(`diff --git a/${rel} b/${rel}\n--- a/${rel}\n+++ b/${rel}\n${raw}`);
          }
        } else {
          const synth = synthesizeUnifiedDiffFromEdit({
            filePath: detail.filePath,
            oldString: detail.oldString,
            newString: detail.newString,
            workspaceDir,
          });
          if (synth) chunks.push(synth);
        }
      } else if (detail.type === "write" && typeof detail.filePath === "string" && typeof detail.content === "string") {
        const normalizedContent = detail.content.replace(/\r\n/g, "\n").replace(/\n$/, "");
        const previewLines = normalizedContent.split("\n").slice(0, 120).join("\n");
        const synth = synthesizeUnifiedDiffFromEdit({
          filePath: detail.filePath,
          oldString: "",
          newString: previewLines,
          workspaceDir,
          isNewFile: true,
        });
        if (synth) chunks.push(synth);
      } else if (detail.type === "unknown" && isPlainRecord(detail.input)) {
        const inp = detail.input;
        const patchText =
          typeof inp.patch === "string"
            ? inp.patch
            : typeof inp.diff === "string"
              ? inp.diff
              : undefined;
        if (patchText && (patchText.includes("@@ ") || patchText.includes("*** Begin Patch"))) {
          if (patchText.includes("@@ ")) chunks.push(patchText.trim());
        } else {
          const filePath =
            (typeof inp.Path === "string" && inp.Path) ||
            (typeof inp.path === "string" && inp.path) ||
            (typeof inp.file_path === "string" && inp.file_path) ||
            (typeof inp.filePath === "string" && inp.filePath) ||
            "";
          if (filePath && (typeof inp.Target === "string" || typeof inp.Replacement === "string")) {
            const synth = synthesizeUnifiedDiffFromEdit({
              filePath,
              oldString: typeof inp.Target === "string" ? inp.Target : "",
              newString: typeof inp.Replacement === "string" ? inp.Replacement : "",
              workspaceDir,
            });
            if (synth) chunks.push(synth);
          } else if (filePath && typeof inp.Content === "string") {
            const normalizedContent = inp.Content.replace(/\r\n/g, "\n").replace(/\n$/, "");
            const synth = synthesizeUnifiedDiffFromEdit({
              filePath,
              oldString: "",
              newString: normalizedContent.split("\n").slice(0, 120).join("\n"),
              workspaceDir,
              isNewFile: true,
            });
            if (synth) chunks.push(synth);
          }
        }
      }
    }
  }

  return chunks.join("\n");
}

export function formatHunkLineRange(
  hunk: Pick<DiffHunk, "oldStart" | "oldLines" | "newStart" | "newLines">,
): string {
  if (hunk.newLines > 0) {
    const end = hunk.newStart + hunk.newLines - 1;
    return hunk.newLines === 1 ? `L${hunk.newStart}` : `L${hunk.newStart}-L${end}`;
  }
  if (hunk.oldLines > 0) {
    const end = hunk.oldStart + hunk.oldLines - 1;
    return hunk.oldLines === 1 ? `旧 L${hunk.oldStart}` : `旧 L${hunk.oldStart}-L${end}`;
  }
  return `L${hunk.newStart}`;
}

function stableHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Formats a precise composer attachment & fallback prompt for 1-click「针对此改动提意见」.
 */
export function buildHunkReviewAttachment(input: {
  file: Pick<DiffFileEntry, "displayPath" | "status">;
  hunk: DiffHunk;
}): PatchAttachmentItem {
  const lineRange = formatHunkLineRange(input.hunk);
  const digest = stableHash(`${input.file.displayPath}:${input.hunk.header}:${input.hunk.additions}:${input.hunk.deletions}`);
  const snippetLines = input.hunk.lines.slice(0, MAX_ATTACHMENT_SNIPPET_LINES).map((line) => {
    const sign = line.kind === "add" ? "+" : line.kind === "del" ? "-" : line.kind === "meta" ? "" : " ";
    return `${sign}${line.content}`;
  });
  if (input.hunk.lines.length > MAX_ATTACHMENT_SNIPPET_LINES) {
    snippetLines.push(`…（其余 ${input.hunk.lines.length - MAX_ATTACHMENT_SNIPPET_LINES} 行已省略）`);
  }

  const promptLines = [
    `请审视并调整以下代码改动片段：`,
    `- 文件：\`${input.file.displayPath}\``,
    `- 行号范围：${lineRange}（+${input.hunk.additions} / -${input.hunk.deletions}）`,
    `- Hunk 头：\`${input.hunk.header}\``,
    "```diff",
    input.hunk.header,
    ...snippetLines,
    "```",
  ];

  return {
    id: `patch-${digest}`,
    identifier: `${input.file.displayPath}:${lineRange}`,
    title: `${input.file.displayPath} (${lineRange})`,
    subtitle: `${input.hunk.header} · +${input.hunk.additions} / -${input.hunk.deletions}`,
    url: `paseo://visual-lens/patch/${encodeURIComponent(input.file.displayPath)}?range=${encodeURIComponent(lineRange)}`,
    text: promptLines.join("\n"),
    resourceType: "visual-lens-patch",
  };
}
