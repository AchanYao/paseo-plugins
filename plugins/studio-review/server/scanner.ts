import fsp from "node:fs/promises";
import path from "node:path";
import type {
  DeliverableDetail,
  DeliverableFile,
  DeliverableFileKind,
  DeliverableKind,
  DeliverableSource,
  DeliverableSummary,
  ReadinessBadges,
  RootStatus,
  StudioSettingsValues,
  TimelineActSummary,
  TimelineSummary,
} from "../shared/contract.js";
import {
  DEFAULT_STUDIO_SETTINGS,
  buildDropPreviewUrl,
  sanitizeHttpUrl,
  validateStudioSettingsDraft,
} from "../shared/settings.js";
import {
  MAX_SHA256_FILE_BYTES,
  MAX_TEXT_READ_BYTES,
  computeConfinedSha256,
  isSafeEntryName,
  readConfinedTextFile,
  resolveConfinedPath,
  resolveConfiguredRoot,
  validateRelativePath,
} from "./path-safety.js";

const CACHE_TTL_MS = 5_000;
const MAX_FILES_PER_BUNDLE = 200;
const MAX_SUBDIRS_TO_SCAN = 200;
const MAX_PUBLISH_EXCERPT_CHARS = 2400;
const MAX_SHA256_FILES_PER_INSPECT = 24;

const VIDEO_EXTS = new Set([".mp4", ".mov", ".webm", ".m4v", ".mkv"]);
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"]);
const AUDIO_EXTS = new Set([".mp3", ".wav", ".m4a", ".ogg", ".aac", ".flac"]);
const HTML_EXTS = new Set([".html", ".htm"]);
const SUBTITLE_EXTS = new Set([".srt", ".vtt", ".ass"]);
const WELL_KNOWN_NESTED_DIRS = new Set(["voice-out", "film", "covers", "assets"]);

const CHECKSUM_FILENAME_REGEX = /^(sha256sums(\.txt)?|checksums\.sha256|checksums\.txt|.*\.sha256)$/i;
const HEX_SHA256_REGEX = /\b[a-f0-9]{64}\b/i;

export interface LoadedStudioSettings {
  values: StudioSettingsValues;
  error: string | null;
}

export interface StudioListResult {
  deliverables: DeliverableSummary[];
  roots: RootStatus[];
  dropBaseUrl: string;
  maxBundles: number;
  scannedAt: string;
  settingsError: string | null;
}

export interface StudioInspectResult {
  found: boolean;
  detail: DeliverableDetail | null;
  error: string | null;
}

export interface StudioScannerOptions {
  loadSettings: () => Promise<LoadedStudioSettings>;
  homeDir?: string;
  cacheTtlMs?: number;
  sha256MaxBytes?: number;
}

function classifyFileKind(fileName: string): DeliverableFileKind {
  const lower = fileName.toLowerCase();
  if (CHECKSUM_FILENAME_REGEX.test(lower)) return "checksum";
  const ext = path.extname(lower);
  if (VIDEO_EXTS.has(ext)) return "video";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (AUDIO_EXTS.has(ext)) return "audio";
  if (HTML_EXTS.has(ext)) return "html";
  if (ext === ".md" || ext === ".markdown") return "markdown";
  if (ext === ".json") return "json";
  if (SUBTITLE_EXTS.has(ext)) return "subtitle";
  return "other";
}

function isDeliverableSignalFile(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  const kind = classifyFileKind(lower);
  if (kind === "video" || kind === "image" || kind === "audio" || kind === "html" || kind === "checksum") {
    return true;
  }
  return lower === "publish.md" || lower === "timeline.json" || lower === "storyboard.md" || lower === "script.json";
}

function isCover16x9(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (!IMAGE_EXTS.has(path.extname(lower))) return false;
  return /(16x9|16-9|16_9|landscape|wide-cover|cover-wide)/i.test(lower);
}

function isCover3x4(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (!IMAGE_EXTS.has(path.extname(lower))) return false;
  return /(3x4|3-4|3_4|portrait|vertical-cover|cover-vertical)/i.test(lower);
}

function isCarouselImage(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (!IMAGE_EXTS.has(path.extname(lower))) return false;
  return /^(xhs|slide|card|page|frame|case\d+-compare|compare)[-_]/i.test(lower);
}

function classifyBundleKind(files: readonly DeliverableFile[]): DeliverableKind {
  const hasVideo = files.some((f) => f.kind === "video");
  if (hasVideo) return "video";

  const carouselImages = files.filter((f) => isCarouselImage(f.name));
  const totalImages = files.filter((f) => f.kind === "image");
  if (carouselImages.length >= 2 || totalImages.length >= 4) return "carousel";

  const hasCover = files.some((f) => isCover16x9(f.name) || isCover3x4(f.name));
  if (hasCover) return "cover";

  const hasAudio = files.some((f) => f.kind === "audio");
  if (hasAudio) return "audio";

  const hasHtml = files.some((f) => f.kind === "html");
  if (hasHtml) return "web";

  return "bundle";
}

export function parseTimelineJson(raw: string, sourceFile: string): TimelineSummary | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  const rawActs = Array.isArray(obj.acts) ? obj.acts : [];
  const acts: TimelineActSummary[] = [];
  for (let i = 0; i < Math.min(rawActs.length, 50); i += 1) {
    const item = rawActs[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const act = item as Record<string, unknown>;
    const id = typeof act.id === "string" && act.id.trim() ? act.id.trim() : `act_${i + 1}`;
    const startSec = typeof act.start_s === "number" && Number.isFinite(act.start_s) && act.start_s >= 0 ? act.start_s : 0;
    const endSec = typeof act.end_s === "number" && Number.isFinite(act.end_s) && act.end_s >= startSec ? act.end_s : startSec;
    const durationSec =
      typeof act.duration_s === "number" && Number.isFinite(act.duration_s) && act.duration_s >= 0
        ? act.duration_s
        : Math.max(0, endSec - startSec);
    const lineCount = Array.isArray(act.line_ids)
      ? act.line_ids.length
      : Array.isArray(act.lines)
        ? act.lines.length
        : 0;
    acts.push({ id, startSec, endSec, durationSec, lineCount });
  }

  const candidateDuration =
    typeof obj.total_duration_s === "number" && Number.isFinite(obj.total_duration_s) && obj.total_duration_s >= 0
      ? obj.total_duration_s
      : typeof obj.voice_mp3_duration_s === "number" &&
          Number.isFinite(obj.voice_mp3_duration_s) &&
          obj.voice_mp3_duration_s >= 0
        ? obj.voice_mp3_duration_s
        : acts.length > 0
          ? acts.reduce((max, act) => Math.max(max, act.endSec), 0)
          : 0;

  return {
    sourceFile,
    totalDurationSec: candidateDuration,
    engine: typeof obj.engine === "string" && obj.engine.trim() ? obj.engine.trim() : null,
    voice: typeof obj.voice === "string" && obj.voice.trim() ? obj.voice.trim() : null,
    lufsTarget: typeof obj.lufs_target === "number" && Number.isFinite(obj.lufs_target) ? obj.lufs_target : null,
    sampleRate:
      typeof obj.sample_rate === "number" && Number.isInteger(obj.sample_rate) && obj.sample_rate > 0
        ? obj.sample_rate
        : null,
    actCount: acts.length,
    acts,
  };
}

export function extractMarkdownHeading(markdown: string): string | null {
  const lines = markdown.split(/\r?\n/);
  for (const line of lines.slice(0, 12)) {
    const match = /^\s*#\s+(.+?)\s*$/.exec(line);
    if (match && match[1]) {
      return match[1].replace(/[*_`]+/g, "").trim().slice(0, 160);
    }
  }
  return null;
}

export function extractPublishPreviewUrl(markdown: string): string | null {
  const urlMatches = markdown.match(/https?:\/\/[^\s`'")<>]+/gi);
  if (!urlMatches) return null;
  for (const raw of urlMatches) {
    const cleaned = raw.replace(/[.,;:!?。；，）]+$/, "");
    const safe = sanitizeHttpUrl(cleaned);
    if (safe) return safe;
  }
  return null;
}

export function parseSha256Manifest(content: string, fileName: string): Map<string, string> {
  const map = new Map<string, string>();
  if (fileName.toLowerCase().endsWith(".json")) {
    try {
      const parsed = JSON.parse(content) as unknown;
      if (parsed && typeof parsed === "object") {
        const record = parsed as Record<string, unknown>;
        const files = Array.isArray(record.files) ? record.files : [];
        for (const item of files) {
          if (!item || typeof item !== "object") continue;
          const entry = item as Record<string, unknown>;
          const name = typeof entry.name === "string" ? entry.name : typeof entry.path === "string" ? entry.path : null;
          const sha = typeof entry.sha256 === "string" ? entry.sha256.trim().toLowerCase() : null;
          if (name && sha && /^[a-f0-9]{64}$/.test(sha)) {
            map.set(name.replace(/^\.\//, ""), sha);
          }
        }
      }
    } catch {
      return map;
    }
    return map;
  }

  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(trimmed);
    if (match && match[1] && match[2]) {
      map.set(match[2].trim().replace(/^\.\//, ""), match[1].toLowerCase());
    }
  }
  return map;
}

export function parseBundleId(bundleId: string): { source: DeliverableSource; relativePath: string } | null {
  const sep = bundleId.indexOf(":");
  if (sep <= 0) return null;
  const source = bundleId.slice(0, sep);
  const relativePath = bundleId.slice(sep + 1);
  if (source !== "drop" && source !== "kits") return null;
  try {
    const segments = validateRelativePath(relativePath);
    return { source, relativePath: segments.join("/") };
  } catch {
    return null;
  }
}

interface ScannedBundleRaw {
  summary: DeliverableSummary;
  detail: DeliverableDetail;
}

export class StudioScanner {
  private readonly loadSettings: () => Promise<LoadedStudioSettings>;
  private readonly homeDir?: string;
  private readonly cacheTtlMs: number;
  private readonly sha256MaxBytes: number;
  private readonly cache = new Map<string, { expiresAt: number; result: StudioListResult }>();

  constructor(options: StudioScannerOptions) {
    this.loadSettings = options.loadSettings;
    this.homeDir = options.homeDir;
    this.cacheTtlMs = options.cacheTtlMs ?? CACHE_TTL_MS;
    this.sha256MaxBytes = options.sha256MaxBytes ?? MAX_SHA256_FILE_BYTES;
  }

  invalidateCache(): void {
    this.cache.clear();
  }

  private async resolveEffectiveSettings(): Promise<{ values: StudioSettingsValues; settingsError: string | null }> {
    const loaded = await this.loadSettings();
    if (loaded.error) {
      return { values: DEFAULT_STUDIO_SETTINGS, settingsError: loaded.error };
    }
    const validated = validateStudioSettingsDraft(loaded.values);
    if (!validated.ok) {
      return { values: DEFAULT_STUDIO_SETTINGS, settingsError: validated.message };
    }
    return { values: validated.value, settingsError: null };
  }

  async getRootsInfo(): Promise<{
    roots: RootStatus[];
    dropBaseUrl: string;
    maxBundles: number;
    settingsError: string | null;
  }> {
    const { values, settingsError } = await this.resolveEffectiveSettings();
    const dropResolved = resolveConfiguredRoot(values.dropRoot, "Drop root", this.homeDir);
    const kitsResolved = resolveConfiguredRoot(values.kitsRoot, "Kits root", this.homeDir);
    return {
      roots: [
        {
          source: "drop",
          configured: values.dropRoot,
          resolvedPath: dropResolved.resolvedPath,
          exists: dropResolved.exists,
          error: dropResolved.error,
        },
        {
          source: "kits",
          configured: values.kitsRoot,
          resolvedPath: kitsResolved.resolvedPath,
          exists: kitsResolved.exists,
          error: kitsResolved.error,
        },
      ],
      dropBaseUrl: values.dropBaseUrl,
      maxBundles: values.maxBundles,
      settingsError,
    };
  }

  async listDeliverables(options?: {
    source?: "all" | "drop" | "kits";
    forceRefresh?: boolean;
  }): Promise<StudioListResult> {
    const sourceFilter = options?.source ?? "all";
    const { values, settingsError } = await this.resolveEffectiveSettings();
    const cacheKey = JSON.stringify({
      sourceFilter,
      dropRoot: values.dropRoot,
      kitsRoot: values.kitsRoot,
      dropBaseUrl: values.dropBaseUrl,
      maxBundles: values.maxBundles,
      settingsError,
    });

    const now = Date.now();
    if (!options?.forceRefresh) {
      const hit = this.cache.get(cacheKey);
      if (hit && hit.expiresAt > now) {
        return hit.result;
      }
    }

    const dropResolved = resolveConfiguredRoot(values.dropRoot, "Drop root", this.homeDir);
    const kitsResolved = resolveConfiguredRoot(values.kitsRoot, "Kits root", this.homeDir);

    const roots: RootStatus[] = [
      {
        source: "drop",
        configured: values.dropRoot,
        resolvedPath: dropResolved.resolvedPath,
        exists: dropResolved.exists,
        error: dropResolved.error,
      },
      {
        source: "kits",
        configured: values.kitsRoot,
        resolvedPath: kitsResolved.resolvedPath,
        exists: kitsResolved.exists,
        error: kitsResolved.error,
      },
    ];

    const bundles: DeliverableSummary[] = [];

    if (!settingsError) {
      if ((sourceFilter === "all" || sourceFilter === "drop") && dropResolved.ok && dropResolved.resolvedPath) {
        const dropRelPaths = await this.discoverBundleDirectories(dropResolved.resolvedPath, true);
        for (const relPath of dropRelPaths) {
          const scanned = await this.scanSingleBundle(dropResolved.resolvedPath, "drop", relPath, values.dropBaseUrl, false);
          if (scanned) bundles.push(scanned.summary);
        }
      }

      if ((sourceFilter === "all" || sourceFilter === "kits") && kitsResolved.ok && kitsResolved.resolvedPath) {
        const kitsRelPaths = await this.discoverBundleDirectories(kitsResolved.resolvedPath, false);
        for (const relPath of kitsRelPaths) {
          const scanned = await this.scanSingleBundle(kitsResolved.resolvedPath, "kits", relPath, values.dropBaseUrl, false);
          if (scanned) bundles.push(scanned.summary);
        }
      }
    }

    bundles.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.bundleId.localeCompare(b.bundleId));
    const capped = bundles.slice(0, values.maxBundles);

    const result: StudioListResult = {
      deliverables: capped,
      roots,
      dropBaseUrl: values.dropBaseUrl,
      maxBundles: values.maxBundles,
      scannedAt: new Date().toISOString(),
      settingsError,
    };

    this.cache.set(cacheKey, { expiresAt: now + this.cacheTtlMs, result });
    return result;
  }

  async inspectDeliverable(bundleId: string, verifySha256 = false): Promise<StudioInspectResult> {
    const parsed = parseBundleId(bundleId);
    if (!parsed) {
      return { found: false, detail: null, error: "Invalid bundleId format or disallowed path characters." };
    }

    const { values, settingsError } = await this.resolveEffectiveSettings();
    if (settingsError) {
      return { found: false, detail: null, error: `Invalid settings: ${settingsError}` };
    }

    const rootRaw = parsed.source === "drop" ? values.dropRoot : values.kitsRoot;
    const rootLabel = parsed.source === "drop" ? "Drop root" : "Kits root";
    const resolvedRoot = resolveConfiguredRoot(rootRaw, rootLabel, this.homeDir);
    if (!resolvedRoot.ok || !resolvedRoot.resolvedPath) {
      return {
        found: false,
        detail: null,
        error: resolvedRoot.error ?? `${rootLabel} does not exist on this host.`,
      };
    }

    try {
      const targetDir = resolveConfinedPath(resolvedRoot.resolvedPath, parsed.relativePath);
      const stat = await fsp.stat(targetDir);
      if (!stat.isDirectory()) {
        return { found: false, detail: null, error: "Deliverable target is not a directory." };
      }
    } catch (err) {
      return {
        found: false,
        detail: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const scanned = await this.scanSingleBundle(
      resolvedRoot.resolvedPath,
      parsed.source,
      parsed.relativePath,
      values.dropBaseUrl,
      verifySha256,
    );
    if (!scanned) {
      return { found: false, detail: null, error: "Bundle could not be read safely." };
    }
    return { found: true, detail: scanned.detail, error: null };
  }

  private async hasConfinedSignalFile(
    rootRealPath: string,
    dirRelPath: string,
    entries: readonly import("node:fs").Dirent[],
  ): Promise<boolean> {
    for (const entry of entries) {
      if (!isSafeEntryName(entry.name) || entry.isDirectory()) continue;
      if (!isDeliverableSignalFile(entry.name)) continue;
      try {
        const fileReal = resolveConfinedPath(rootRealPath, `${dirRelPath}/${entry.name}`);
        const stat = await fsp.stat(fileReal);
        if (stat.isFile()) return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  private async discoverBundleDirectories(rootRealPath: string, allowTwoLevels: boolean): Promise<string[]> {
    const results: string[] = [];
    let topEntries: import("node:fs").Dirent[];
    try {
      topEntries = await fsp.readdir(rootRealPath, { withFileTypes: true });
    } catch {
      return results;
    }

    let inspected = 0;
    for (const entry of topEntries) {
      if (inspected >= MAX_SUBDIRS_TO_SCAN || results.length >= MAX_SUBDIRS_TO_SCAN) break;
      if (!isSafeEntryName(entry.name)) continue;

      let dirReal: string;
      try {
        dirReal = resolveConfinedPath(rootRealPath, entry.name);
        const stat = await fsp.stat(dirReal);
        if (!stat.isDirectory()) continue;
      } catch {
        continue;
      }
      inspected += 1;

      if (!allowTwoLevels) {
        results.push(entry.name);
        continue;
      }

      let children: import("node:fs").Dirent[];
      try {
        children = await fsp.readdir(dirReal, { withFileTypes: true });
      } catch {
        continue;
      }

      const hasDirectSignal = await this.hasConfinedSignalFile(rootRealPath, entry.name, children);
      const nestedBundleRelPaths: string[] = [];

      for (const child of children) {
        if (results.length + nestedBundleRelPaths.length >= MAX_SUBDIRS_TO_SCAN) break;
        if (!isSafeEntryName(child.name)) continue;
        const childRel = `${entry.name}/${child.name}`;
        let childReal: string;
        try {
          childReal = resolveConfinedPath(rootRealPath, childRel);
          const childStat = await fsp.stat(childReal);
          if (!childStat.isDirectory()) continue;
        } catch {
          continue;
        }
        // Skip internal nested asset dirs of a direct bundle
        if (hasDirectSignal && WELL_KNOWN_NESTED_DIRS.has(child.name.toLowerCase())) continue;

        try {
          const grandChildren = await fsp.readdir(childReal, { withFileTypes: true });
          const childHasSignal = await this.hasConfinedSignalFile(rootRealPath, childRel, grandChildren);
          if (childHasSignal) {
            nestedBundleRelPaths.push(childRel);
          }
        } catch {
          continue;
        }
      }

      if (hasDirectSignal && results.length < MAX_SUBDIRS_TO_SCAN) {
        results.push(entry.name);
      }
      for (const nested of nestedBundleRelPaths) {
        if (results.length >= MAX_SUBDIRS_TO_SCAN) break;
        results.push(nested);
      }
    }

    return results;
  }

  private async scanSingleBundle(
    rootRealPath: string,
    source: DeliverableSource,
    relativePath: string,
    dropBaseUrl: string,
    verifySha256: boolean,
  ): Promise<ScannedBundleRaw | null> {
    let bundleRealDir: string;
    let dirStat: import("node:fs").Stats;
    try {
      bundleRealDir = resolveConfinedPath(rootRealPath, relativePath);
      dirStat = await fsp.stat(bundleRealDir);
      if (!dirStat.isDirectory()) return null;
    } catch {
      return null;
    }

    const files: DeliverableFile[] = [];
    let latestMtimeMs = dirStat.mtimeMs;

    const collectFromDir = async (subPrefix: string) => {
      const dirRel = subPrefix ? `${relativePath}/${subPrefix}` : relativePath;
      let dirReal: string;
      try {
        dirReal = resolveConfinedPath(rootRealPath, dirRel);
      } catch {
        return;
      }
      let entries: import("node:fs").Dirent[];
      try {
        entries = await fsp.readdir(dirReal, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        if (files.length >= MAX_FILES_PER_BUNDLE) break;
        if (!isSafeEntryName(entry.name)) continue;

        const fileRelInBundle = subPrefix ? `${subPrefix}/${entry.name}` : entry.name;
        const fileRelFromRoot = `${relativePath}/${fileRelInBundle}`;

        let fileReal: string;
        let stat: import("node:fs").Stats;
        try {
          fileReal = resolveConfinedPath(rootRealPath, fileRelFromRoot);
          stat = await fsp.stat(fileReal);
        } catch {
          continue;
        }

        if (stat.isDirectory()) {
          if (!subPrefix && WELL_KNOWN_NESTED_DIRS.has(entry.name.toLowerCase())) {
            await collectFromDir(entry.name);
          }
          continue;
        }

        if (!stat.isFile()) continue;
        if (stat.mtimeMs > latestMtimeMs) latestMtimeMs = stat.mtimeMs;

        const previewUrl =
          source === "drop" ? buildDropPreviewUrl(dropBaseUrl, relativePath, fileRelInBundle) : null;

        files.push({
          relativePath: fileRelInBundle,
          name: entry.name,
          sizeBytes: stat.size,
          mtimeIso: stat.mtime.toISOString(),
          kind: classifyFileKind(entry.name),
          previewUrl,
        });
      }
    };

    await collectFromDir("");

    files.sort((a, b) => a.relativePath.localeCompare(b.relativePath));

    const totalBytes = files.reduce((sum, f) => sum + f.sizeBytes, 0);

    // Detect timeline.json (root first, then voice-out/timeline.json)
    const timelineFile =
      files.find((f) => f.relativePath.toLowerCase() === "timeline.json") ??
      files.find((f) => f.relativePath.toLowerCase() === "voice-out/timeline.json") ??
      null;

    let timeline: TimelineSummary | null = null;
    if (timelineFile) {
      try {
        const text = await readConfinedTextFile(
          rootRealPath,
          `${relativePath}/${timelineFile.relativePath}`,
          MAX_TEXT_READ_BYTES,
        );
        timeline = parseTimelineJson(text.content, timelineFile.relativePath);
      } catch {
        timeline = null;
      }
    }

    // Detect PUBLISH.md
    const publishFile = files.find((f) => f.relativePath.toLowerCase() === "publish.md") ?? null;
    let publishExcerpt: string | null = null;
    let publishTruncated = false;
    let publishTitle: string | null = null;
    let publishPreviewUrl: string | null = null;

    if (publishFile) {
      try {
        const text = await readConfinedTextFile(
          rootRealPath,
          `${relativePath}/${publishFile.relativePath}`,
          MAX_TEXT_READ_BYTES,
        );
        publishTitle = extractMarkdownHeading(text.content);
        publishPreviewUrl = extractPublishPreviewUrl(text.content);
        if (text.content.length > MAX_PUBLISH_EXCERPT_CHARS) {
          publishExcerpt = `${text.content.slice(0, MAX_PUBLISH_EXCERPT_CHARS).trimEnd()}\n…`;
          publishTruncated = true;
        } else {
          publishExcerpt = text.content;
          publishTruncated = text.truncated;
        }
      } catch {
        publishExcerpt = null;
      }
    }

    // Detect SHA256 manifest or embedded digest metadata
    const checksumFile =
      files.find((f) => f.kind === "checksum") ??
      files.find((f) => f.relativePath.toLowerCase() === "manifest.json") ??
      null;

    let expectedHashes = new Map<string, string>();
    let hasSha256Evidence = false;
    let sha256ManifestFile: string | null = null;

    if (checksumFile) {
      try {
        const text = await readConfinedTextFile(
          rootRealPath,
          `${relativePath}/${checksumFile.relativePath}`,
          MAX_TEXT_READ_BYTES,
        );
        expectedHashes = parseSha256Manifest(text.content, checksumFile.name);
        if (checksumFile.kind === "checksum" || expectedHashes.size > 0) {
          hasSha256Evidence = true;
          sha256ManifestFile = checksumFile.relativePath;
        }
      } catch {
        expectedHashes = new Map();
      }
    }

    if (!hasSha256Evidence) {
      const indexHtml = files.find((f) => f.relativePath.toLowerCase() === "index.html");
      if (indexHtml) {
        try {
          const text = await readConfinedTextFile(
            rootRealPath,
            `${relativePath}/${indexHtml.relativePath}`,
            MAX_TEXT_READ_BYTES,
          );
          if (/sha256/i.test(text.content) && HEX_SHA256_REGEX.test(text.content)) {
            hasSha256Evidence = true;
            sha256ManifestFile = indexHtml.relativePath;
          }
        } catch {
          // ignore unreadable index.html
        }
      }
    }

    let sha256CheckedCount = 0;
    let sha256MismatchCount = 0;

    if (verifySha256) {
      let computedCount = 0;
      for (const file of files) {
        if (computedCount >= MAX_SHA256_FILES_PER_INSPECT) break;
        if (file.kind === "checksum") continue;
        try {
          const res = await computeConfinedSha256(
            rootRealPath,
            `${relativePath}/${file.relativePath}`,
            this.sha256MaxBytes,
          );
          computedCount += 1;
          if (res.status === "skipped-too-large") {
            file.sha256 = null;
            file.sha256Status = "skipped-too-large";
            continue;
          }
          file.sha256 = res.sha256;
          sha256CheckedCount += 1;
          const expected =
            expectedHashes.get(file.relativePath) ??
            (file.relativePath === file.name ? expectedHashes.get(file.name) : undefined);
          if (expected) {
            if (expected === res.sha256) {
              file.sha256Status = "verified";
            } else {
              file.sha256Status = "mismatch";
              sha256MismatchCount += 1;
            }
          } else {
            file.sha256Status = "computed";
          }
        } catch {
          file.sha256 = null;
          file.sha256Status = "unverified";
        }
      }
      if (sha256MismatchCount > 0) {
        hasSha256Evidence = false;
      } else if (sha256CheckedCount > 0) {
        hasSha256Evidence = true;
      }
    }

    const readiness: ReadinessBadges = {
      mp4: files.some((f) => path.extname(f.name).toLowerCase() === ".mp4"),
      cover16x9: files.some((f) => isCover16x9(f.name)),
      cover3x4: files.some((f) => isCover3x4(f.name)),
      publishMd: publishFile !== null,
      sha256: hasSha256Evidence,
    };

    const slug = relativePath.split("/").at(-1) ?? relativePath;
    const title = publishTitle || slug;
    const bundleId = `${source}:${relativePath}`;
    const previewUrl = source === "drop" ? buildDropPreviewUrl(dropBaseUrl, relativePath) : publishPreviewUrl;

    const primaryVideo = files.find((f) => f.kind === "video" && f.previewUrl);
    const primaryAudio = files.find((f) => f.kind === "audio" && f.previewUrl);
    const cover16x9File = files.find((f) => isCover16x9(f.name) && f.previewUrl);
    const cover3x4File = files.find((f) => isCover3x4(f.name) && f.previewUrl);
    const compareImageUrls = files
      .filter((f) => f.kind === "image" && f.previewUrl)
      .slice(0, 8)
      .map((f) => ({
        label: f.name,
        relativePath: f.relativePath,
        url: f.previewUrl as string,
      }));

    const summary: DeliverableSummary = {
      bundleId,
      source,
      relativePath,
      slug,
      title,
      kind: classifyBundleKind(files),
      fileCount: files.length,
      totalBytes,
      updatedAt: new Date(latestMtimeMs).toISOString(),
      previewUrl,
      readiness,
      hasTimeline: timeline !== null,
      durationSec: timeline?.totalDurationSec ?? null,
    };

    const detail: DeliverableDetail = {
      ...summary,
      files,
      timeline,
      publishExcerpt,
      publishTruncated,
      primaryVideoUrl: primaryVideo?.previewUrl ?? null,
      primaryAudioUrl: primaryAudio?.previewUrl ?? null,
      cover16x9Url: cover16x9File?.previewUrl ?? null,
      cover3x4Url: cover3x4File?.previewUrl ?? null,
      compareImageUrls,
      sha256ManifestFile,
      sha256CheckedCount,
      sha256MismatchCount,
    };

    return { summary, detail };
  }
}
