import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { IMAGE_ID_UUID_REGEX, MAX_CACHED_IMAGES } from "../shared/contract.js";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface CachedImageEntry {
  imageId: string;
  filePath: string;
  width: number;
  height: number;
  byteLength: number;
  createdAt: number;
  seq: number;
}

export interface ChatCardImageCacheOptions {
  cacheDir?: string;
  maxImages?: number;
}

function isConfinedPath(realRoot: string, realCandidate: string): boolean {
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return realCandidate.startsWith(prefix);
}

export class ChatCardImageCache {
  readonly cacheDir: string;
  readonly maxImages: number;
  private readonly entries = new Map<string, CachedImageEntry>();
  private nextSeq = 0;

  constructor(options: ChatCardImageCacheOptions = {}) {
    this.cacheDir = path.resolve(
      options.cacheDir ?? path.join(os.tmpdir(), "paseo-chat-card"),
    );
    this.maxImages = Math.max(1, options.maxImages ?? MAX_CACHED_IMAGES);
  }

  private async ensureCacheDir(): Promise<string> {
    await fsp.mkdir(this.cacheDir, { recursive: true, mode: 0o700 });
    const lstat = await fsp.lstat(this.cacheDir);
    if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
      throw new Error("聊天长图缓存目录异常（不是普通目录）");
    }
    return fs.realpathSync(this.cacheDir);
  }

  async savePng(
    buffer: Buffer,
    meta: { width: number; height: number },
  ): Promise<CachedImageEntry> {
    if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_MAGIC)) {
      throw new Error("生成的图像不是有效的 PNG 文件");
    }

    const realCacheDir = await this.ensureCacheDir();
    const imageId = crypto.randomUUID();
    const filePath = path.join(realCacheDir, `${imageId}.png`);

    const openFlags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0);

    const handle = await fsp.open(filePath, openFlags, 0o600);
    try {
      await handle.writeFile(buffer);
    } finally {
      await handle.close();
    }

    const entry: CachedImageEntry = {
      imageId,
      filePath,
      width: meta.width,
      height: meta.height,
      byteLength: buffer.length,
      createdAt: Date.now(),
      seq: ++this.nextSeq,
    };
    this.entries.set(imageId, entry);

    await this.prune(realCacheDir);
    return entry;
  }

  /**
   * Resolve a previously generated imageId to a verified regular PNG file strictly confined
   * inside the plugin's cache directory (rejects symlinks, traversal, or unknown IDs).
   */
  async resolveSafeImagePath(imageId: string): Promise<string | null> {
    if (!IMAGE_ID_UUID_REGEX.test(imageId)) {
      return null;
    }
    const entry = this.entries.get(imageId);
    if (!entry) {
      return null;
    }

    let realCacheDir: string;
    let realFile: string;
    try {
      const dirStat = await fsp.lstat(this.cacheDir);
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return null;
      }
      realCacheDir = fs.realpathSync(this.cacheDir);

      const fileLstat = await fsp.lstat(entry.filePath);
      if (fileLstat.isSymbolicLink() || !fileLstat.isFile()) {
        return null;
      }
      realFile = fs.realpathSync(entry.filePath);
    } catch {
      this.entries.delete(imageId);
      return null;
    }

    if (
      !isConfinedPath(realCacheDir, realFile) ||
      !realFile.toLowerCase().endsWith(".png") ||
      path.basename(realFile) !== `${imageId}.png`
    ) {
      return null;
    }

    let handle: fsp.FileHandle | null = null;
    try {
      const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
      handle = await fsp.open(realFile, openFlags);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size < 24) {
        return null;
      }
      const header = Buffer.alloc(8);
      await handle.read(header, 0, 8, 0);
      if (!header.equals(PNG_MAGIC)) {
        return null;
      }
      return realFile;
    } catch {
      return null;
    } finally {
      if (handle) {
        await handle.close().catch(() => undefined);
      }
    }
  }

  async prune(realCacheDir?: string): Promise<void> {
    const dir = realCacheDir ?? (await this.ensureCacheDir().catch(() => null));
    if (!dir) return;

    // 1. Prune in-memory map to latest maxImages entries (tie-break by monotonic seq)
    if (this.entries.size > this.maxImages) {
      const ordered = [...this.entries.values()].sort(
        (a, b) => b.createdAt - a.createdAt || b.seq - a.seq,
      );
      const toRemove = ordered.slice(this.maxImages);
      for (const stale of toRemove) {
        this.entries.delete(stale.imageId);
        await this.safeUnlink(dir, stale.filePath);
      }
    }

    // 2. Also prune leftover .png files on disk (e.g., from prior plugin runs)
    try {
      const names = await fsp.readdir(dir);
      const pngFiles: Array<{ fullPath: string; mtimeMs: number }> = [];
      for (const name of names) {
        if (!name.toLowerCase().endsWith(".png")) continue;
        const fullPath = path.join(dir, name);
        try {
          const st = await fsp.lstat(fullPath);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          pngFiles.push({ fullPath, mtimeMs: st.mtimeMs });
        } catch {
          // ignore race
        }
      }
      if (pngFiles.length > this.maxImages) {
        pngFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
        const keepPaths = new Set(
          [...this.entries.values()].map((item) => item.filePath),
        );
        for (const item of pngFiles.slice(this.maxImages)) {
          if (keepPaths.has(item.fullPath)) continue;
          await this.safeUnlink(dir, item.fullPath);
        }
      }
    } catch {
      // ignore disk cleanup errors
    }
  }

  private async safeUnlink(realCacheDir: string, targetPath: string): Promise<void> {
    try {
      const lstat = await fsp.lstat(targetPath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) return;
      const realTarget = fs.realpathSync(targetPath);
      if (!isConfinedPath(realCacheDir, realTarget)) return;
      await fsp.unlink(realTarget);
    } catch {
      // ignore already-removed files
    }
  }

  getStats(): { cacheDir: string; cachedImageCount: number } {
    return {
      cacheDir: this.cacheDir,
      cachedImageCount: this.entries.size,
    };
  }
}
