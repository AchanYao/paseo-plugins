import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PatchAttachmentItem } from "../shared/diff-parser.js";

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const MAX_REMEMBERED_ATTACHMENTS = 80;

export class PatchAttachmentMemoryStore {
  private readonly byId = new Map<string, PatchAttachmentItem>();

  remember(item: PatchAttachmentItem): void {
    if (this.byId.has(item.id)) {
      this.byId.delete(item.id);
    }
    this.byId.set(item.id, item);
    while (this.byId.size > MAX_REMEMBERED_ATTACHMENTS) {
      const oldestKey = this.byId.keys().next().value;
      if (!oldestKey) break;
      this.byId.delete(oldestKey);
    }
  }

  search(rawQuery: string): PatchAttachmentItem[] {
    const q = rawQuery.trim().toLowerCase();
    const items = Array.from(this.byId.values()).reverse();
    if (!q) return items.slice(0, 25);
    return items
      .filter(
        (item) =>
          item.title.toLowerCase().includes(q) ||
          item.identifier.toLowerCase().includes(q) ||
          (item.subtitle?.toLowerCase().includes(q) ?? false),
      )
      .slice(0, 25);
  }
}

export function sanitizeWorkspaceKey(workspaceId: string): string {
  const trimmed = workspaceId.trim();
  if (!trimmed) throw new Error("workspaceId 不能为空");
  const safe = trimmed
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/\.\.+/g, "_")
    .replace(/^\.+/, "")
    .replace(/\.+$/, "");
  const isReserved = WINDOWS_RESERVED_NAME_RE.test(safe);
  if (safe === trimmed && !isReserved && safe.length <= 80 && safe.length > 0) {
    return safe;
  }
  const hash = crypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 12);
  const prefix = (safe && !isReserved ? safe : "wks").slice(0, 32);
  return `${prefix}_${hash}`;
}

function isInsideBase(baseReal: string, candidateReal: string): boolean {
  const rel = path.relative(baseReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Walks every path segment from `baseDir` -> `targetPath` using `fs.lstat` BEFORE creating
 * subdirectories, rejecting symlinks at `baseDir` or any intermediate segment (`<wsKey>`, `cards`,
 * `<cardId>`, `versions`) and verifying `fs.realpath` never escapes `baseReal`.
 */
async function assertNoSymlinkPath(
  baseDir: string,
  targetPath: string,
  createBase: boolean,
): Promise<void> {
  if (createBase) {
    await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
  }
  const baseStat = await fs.lstat(baseDir);
  if (baseStat.isSymbolicLink()) {
    throw new Error("安全拦截：画布数据根目录不能是符号链接");
  }
  const baseReal = await fs.realpath(baseDir);
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isInsideBase(resolvedBase, resolvedTarget)) {
    throw new Error("安全拦截：目标路径超出画布数据根目录");
  }

  const rel = path.relative(resolvedBase, resolvedTarget);
  if (!rel) return;

  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = baseReal;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let stat;
    try {
      stat = await fs.lstat(cursor);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        // Remaining segments do not exist yet and are already verified relative without `..`
        return;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new Error("安全拦截：检测到符号链接，拒绝越界读写");
    }
    const segReal = await fs.realpath(cursor);
    if (!isInsideBase(baseReal, segReal)) {
      throw new Error("安全拦截：目标真实路径逃逸出画布存储根目录");
    }
  }
}

async function atomicWritePrivateFile(
  baseDir: string,
  targetPath: string,
  content: string,
): Promise<void> {
  const parentDir = path.dirname(targetPath);
  await assertNoSymlinkPath(baseDir, parentDir, true);
  await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
  await assertNoSymlinkPath(baseDir, targetPath, false);

  const tmpPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(tmpPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

/**
 * Saves an offline-safe diagram HTML document into Paseo's daemon-private `canvas-data` store
 * matching the exact `plugins/canvas` layout:
 * - `${PASEO_HOME:-~/.paseo}/canvas-data/<workspaceKey>/cards/<cardId>/versions/v1.html`
 * - `${PASEO_HOME:-~/.paseo}/canvas-data/<workspaceKey>/cards/<cardId>/meta.json`
 * so `canvas/canvas-review` can load and annotate the exported diagram immediately without
 * writing anything into the user's Git repository.
 */
export async function exportDiagramToCanvasStore(input: {
  workspaceId: string;
  agentId: string;
  title: string;
  html: string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}): Promise<{ cardId: string; version: number; canvasCardSaved: boolean }> {
  const cardId = `crd_${crypto.randomBytes(6).toString("hex")}`;
  const env = input.env ?? process.env;
  const home = input.homedir ?? os.homedir();
  const baseDir = path.join(env.PASEO_HOME?.trim() || path.join(home, ".paseo"), "canvas-data");
  const wsKey = sanitizeWorkspaceKey(input.workspaceId);
  const cardDir = path.join(baseDir, wsKey, "cards", cardId);
  const versionOnePath = path.join(cardDir, "versions", "v1.html");
  const metaPath = path.join(cardDir, "meta.json");

  let ownsCard = false;
  try {
    const parent = path.dirname(cardDir);
    await assertNoSymlinkPath(baseDir, parent, true);
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    await assertNoSymlinkPath(baseDir, parent, false);
    await fs.mkdir(cardDir, { mode: 0o700 });
    ownsCard = true;
    const now = new Date().toISOString();
    const htmlBytes = Buffer.byteLength(input.html, "utf8");
    const meta = {
      cardId,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      title: input.title,
      sourceType: "html",
      latestVersion: 1,
      nextAnnotationNumber: 1,
      versions: [
        {
          version: 1,
          summary: "由透视镜 Visual Lens 导出图表预览",
          createdAt: now,
          byteLength: htmlBytes,
        },
      ],
      annotations: [],
      createdAt: now,
      updatedAt: now,
    };

    await atomicWritePrivateFile(baseDir, versionOnePath, input.html);
    await atomicWritePrivateFile(baseDir, metaPath, JSON.stringify(meta, null, 2));

    return { cardId, version: 1, canvasCardSaved: true };
  } catch {
    if (ownsCard) await fs.rm(cardDir, { recursive: true, force: true });
    return { cardId, version: 1, canvasCardSaved: false };
  }
}
