import crypto from "node:crypto";
import {
  assetExtensionForMime,
  detectImageMimeType,
  validateImageStructure,
} from "./canvas/assets.js";
import {
  getHtmlAttribute,
  hasHtmlAttribute,
  isHtmlElement,
  parseHtmlDocument,
  walkHtmlNodes,
  type HtmlNode,
} from "./html-parser/index.js";

export const MAX_HTML_BYTES = 2 * 1024 * 1024;
export const MAX_ASSET_BYTES = 8 * 1024 * 1024;
export const MAX_SNAPSHOT_BYTES = 24 * 1024 * 1024;
export const MAX_SNAPSHOT_CARDS = 32;
export const MAX_SNAPSHOT_ITEMS = 64;
export const MAX_FILENAME_CODEPOINTS = 150;
export const MAX_FILENAME_STEM_CODEPOINTS = 80;

const CARD_ID_REGEX = /^crd_[a-zA-Z0-9_-]{4,48}$/;
const ASSET_ID_REGEX = /^ast_[a-f0-9]{12}$/;
const WINDOWS_FORBIDDEN_FILENAME_RE = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export type CanvasSnapshotAssetMimeType =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif"
  | "image/avif";

const ALLOWED_ASSET_MIMES: Record<string, true> = {
  "image/png": true,
  "image/jpeg": true,
  "image/webp": true,
  "image/gif": true,
  "image/avif": true,
};

export interface CanvasSnapshotAssetMeta {
  assetId: string;
  mimeType: CanvasSnapshotAssetMimeType;
  byteLength: number;
  width?: number;
  height?: number;
}

export interface CanvasSnapshotAnnotationTarget {
  kind: "semantic" | "dom" | "box" | string;
  label: string;
  semanticId?: string;
  semanticRole?: string;
  semanticMeta?: Readonly<Record<string, string | number | boolean>>;
  selector?: string;
  tagName?: string;
  textExcerpt?: string;
  rect: { x: number; y: number; width: number; height: number };
}

export interface CanvasSnapshotAnnotation {
  id: string;
  number: number;
  version: number;
  status: "open" | "resolved" | string;
  resolvedInVersion?: number;
  comment: string;
  target: CanvasSnapshotAnnotationTarget;
  timecodeSec?: number;
  timecodeLabel?: string;
  tag?: string;
  decisionChoice?: { optionId: string; optionLabel: string };
  createdAt: string;
  updatedAt: string;
}

export interface CanvasSnapshotVersionSummary {
  version: number;
  summary?: string;
  createdAt?: string;
  byteLength?: number;
}

export interface CanvasSnapshotCardMeta {
  cardId: string;
  workspaceId: string;
  agentId: string;
  title: string;
  folioTaskId?: string;
  latestVersion: number;
  versions: readonly CanvasSnapshotVersionSummary[];
  assets?: readonly CanvasSnapshotAssetMeta[];
  annotations: readonly CanvasSnapshotAnnotation[];
}

export type CanvasSnapshotReadErrorCode = "missing" | "invalid" | "too_large";

export interface CanvasSnapshotReadError {
  code: CanvasSnapshotReadErrorCode;
  message?: string;
}

export type CanvasSnapshotReadResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: CanvasSnapshotReadError };

/**
 * Structural store port implemented by the merged Folio CanvasStore adapter.
 *
 * Contract:
 * - `readCardMeta` returns validated `meta.json` for `(workspaceId, cardId)` or a typed
 *   missing/invalid result. It must never return another card's or workspace's metadata.
 * - `readVersionBytes` / `readAssetBytes` return the EXACT raw file bytes read through an
 *   fd-verified, non-symlink path confined to the canvas private root (equivalent to
 *   `openVerifiedRegularFileInsideRoot`). They must not decode UTF-8 or truncate; files over
 *   `maxBytes` return `too_large`.
 */
export interface CanvasSnapshotStore {
  readCardMeta(input: {
    workspaceId: string;
    cardId: string;
  }): Promise<CanvasSnapshotReadResult<CanvasSnapshotCardMeta>>;
  readVersionBytes(input: {
    workspaceId: string;
    cardId: string;
    version: number;
    maxBytes: number;
  }): Promise<CanvasSnapshotReadResult<{ bytes: Uint8Array }>>;
  readAssetBytes(input: {
    workspaceId: string;
    cardId: string;
    assetId: string;
    mimeType: CanvasSnapshotAssetMimeType;
    maxBytes: number;
  }): Promise<CanvasSnapshotReadResult<{ bytes: Uint8Array }>>;
}

export interface CanvasSelection {
  cardId: string;
  version: number;
  /** Absent means self-contained HTML mode. Non-empty list selects original images only. */
  assetIds?: readonly string[];
  includeAnnotations: boolean;
}

export interface FreezeCanvasSelectionInput {
  store: CanvasSnapshotStore;
  workspaceId: string;
  agentId: string;
  selections: readonly CanvasSelection[];
}

export interface FreezeSingleCardSelectionInput {
  store: CanvasSnapshotStore;
  workspaceId: string;
  agentId: string;
  cardId: string;
  version: number;
  /** Stage helper accepts a single original image only; omitted means HTML mode. */
  assetId?: string;
  includeAnnotations: boolean;
}

export type CanvasSnapshotItemKind = "html" | "image" | "annotations";

export interface CanvasSnapshotItemManifest {
  kind: CanvasSnapshotItemKind;
  cardId: string;
  version: number;
  filename: string;
  mimeType: string;
  byteLength: number;
  sha256: string;
  includesHtml: boolean;
  assetId?: string;
  annotationCount?: number;
  inlinedAssetIds?: string[];
}

export interface CanvasAssetAlternative {
  cardId: string;
  version: number;
  assetId: string;
  index: number;
  filename: string;
  mimeType: CanvasSnapshotAssetMimeType;
  byteLength: number;
  width?: number;
  height?: number;
  includesHtml: false;
}

export interface FrozenCanvasSelection {
  /** Metadata-only manifests; parallel to `bytes` by index. */
  manifests: CanvasSnapshotItemManifest[];
  /** Frozen exact item bytes; parallel to `manifests` by index. */
  bytes: Buffer[];
  totalBytes: number;
  /** SHA-256 over `{ workspaceId, agentId, manifests }` binding source/version/mode/bytes. */
  snapshotDigest: string;
}

export type CanvasSnapshotErrorCode =
  | "invalid_input"
  | "empty_html"
  | "invalid_utf8"
  | "invalid_markup"
  | "invalid_reference"
  | "card_not_found"
  | "card_scope_mismatch"
  | "stage_bound_card"
  | "version_not_found"
  | "missing_asset"
  | "invalid_asset"
  | "too_large"
  | "snapshot_too_large"
  | "store_error";

export class CanvasSnapshotError extends Error {
  constructor(
    public readonly code: CanvasSnapshotErrorCode,
    message: string,
    public readonly alternatives?: CanvasAssetAlternative[],
    public readonly cardId?: string,
    public readonly version?: number,
  ) {
    super(message);
    this.name = "CanvasSnapshotError";
  }
}

interface ValidatedAsset {
  assetId: string;
  mimeType: CanvasSnapshotAssetMimeType;
  bytes: Buffer;
  byteLength: number;
  width?: number;
  height?: number;
}

interface ManagedImageOccurrence {
  node: HtmlNode;
  assetId: string;
}

interface ValidatedSelection {
  cardId: string;
  version: number;
  assetIds?: readonly string[];
  includeAnnotations: boolean;
}

interface SourceEdit {
  start: number;
  end: number;
  kind: "remove" | "src" | "insert";
  assetId?: string;
}

function fail(
  code: CanvasSnapshotErrorCode,
  message: string,
  options: { alternatives?: CanvasAssetAlternative[]; cardId?: string; version?: number } = {},
): never {
  throw new CanvasSnapshotError(code, message, options.alternatives, options.cardId, options.version);
}

function validateSelection(
  raw: CanvasSelection,
  seenCardIds: Set<string>,
): ValidatedSelection {
  if (!raw || typeof raw !== "object") {
    fail("invalid_input", "画布选择项格式非法。");
  }
  if (typeof raw.cardId !== "string" || !CARD_ID_REGEX.test(raw.cardId)) {
    fail("invalid_input", "画布编号格式非法。");
  }
  if (seenCardIds.has(raw.cardId)) {
    fail("invalid_input", `画布选择项重复：${raw.cardId}`);
  }
  seenCardIds.add(raw.cardId);
  if (!Number.isInteger(raw.version) || raw.version < 1) {
    fail("invalid_input", "画布版本必须为正整数。", { cardId: raw.cardId });
  }
  if (typeof raw.includeAnnotations !== "boolean") {
    fail("invalid_input", "批注选择开关格式非法。", { cardId: raw.cardId });
  }
  if (raw.assetIds !== undefined) {
    if (!Array.isArray(raw.assetIds) || raw.assetIds.length === 0) {
      fail("invalid_input", "原图模式必须至少选择一张托管图片。", { cardId: raw.cardId });
    }
    const seenAssets = new Set<string>();
    for (const assetId of raw.assetIds) {
      if (typeof assetId !== "string" || !ASSET_ID_REGEX.test(assetId)) {
        fail("invalid_input", "托管图片编号格式非法。", { cardId: raw.cardId });
      }
      if (seenAssets.has(assetId)) {
        fail("invalid_input", `原图选择重复：${assetId}`, { cardId: raw.cardId });
      }
      seenAssets.add(assetId);
    }
  }
  return {
    cardId: raw.cardId,
    version: raw.version,
    ...(raw.assetIds !== undefined ? { assetIds: [...raw.assetIds] } : {}),
    includeAnnotations: raw.includeAnnotations,
  };
}

function decodeStrictHtmlBytes(bytes: Uint8Array, cardId: string, version: number): string {
  if (bytes.byteLength === 0) {
    fail("empty_html", "画布版本 HTML 内容为空。", { cardId, version });
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    fail("invalid_utf8", "画布版本 HTML 不是有效 UTF-8，无法导出。", { cardId, version });
  }
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  if (text.includes("\u0000")) {
    fail("invalid_utf8", "画布版本 HTML 包含非法空字节（NUL），无法导出。", { cardId, version });
  }
  if (text.trim().length === 0) {
    fail("empty_html", "画布版本 HTML 内容为空。", { cardId, version });
  }
  return text;
}

function sha256Hex(bytes: Uint8Array | string): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function utf8ByteLengthRange(text: string, start: number, end: number): number {
  let bytes = 0;
  for (let index = start; index < end; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < end ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function editReplacementByteLength(edit: SourceEdit, assets: Map<string, ValidatedAsset>): number {
  if (edit.kind === "remove") return 0;
  const asset = assets.get(edit.assetId!)!;
  // `data:<mime>;base64,<base64>`: whitelisted ASCII MIME types and the base64
  // alphabet contain no characters that HTML attribute serialization escapes,
  // so the serialized attribute value has exactly this UTF-8 byte length.
  const dataUriBytes = `data:${asset.mimeType};base64,`.length + Math.ceil(asset.byteLength / 3) * 4;
  const attrBytes = 5 + dataUriBytes + 1; // src="..."
  return edit.kind === "insert" ? 1 + attrBytes : attrBytes;
}

function buildSourceReplacement(
  edit: SourceEdit,
  assets: Map<string, ValidatedAsset>,
  dataUris: Map<string, string>,
): string {
  if (edit.kind === "remove") return "";
  const asset = assets.get(edit.assetId!)!;
  let dataUri = dataUris.get(asset.assetId);
  if (dataUri === undefined) {
    dataUri = `data:${asset.mimeType};base64,${asset.bytes.toString("base64")}`;
    dataUris.set(asset.assetId, dataUri);
  }
  const escaped = dataUri.replace(/&/g, "&amp;").replace(/\u00a0/g, "&nbsp;").replace(/"/g, "&quot;");
  const attr = `src="${escaped}"`;
  return edit.kind === "insert" ? ` ${attr}` : attr;
}

function sanitizeFilenameStem(raw: string, maxCodePoints: number): string {
  const cleaned = raw
    .replace(WINDOWS_FORBIDDEN_FILENAME_RE, "-")
    .replace(/\.\.+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.\-\s]+|[.\-\s]+$/g, "");
  const sliced = Array.from(cleaned).slice(0, maxCodePoints).join("");
  if (!sliced || WINDOWS_RESERVED_NAME_RE.test(sliced)) return "canvas";
  return sliced;
}

function buildItemFilename(input: {
  title: string;
  cardId: string;
  version: number;
  suffix: string;
}): string {
  const fixedTail = `-${input.cardId}-v${input.version}${input.suffix}`;
  const tailCodePoints = Array.from(fixedTail).length;
  const maxStem = Math.max(
    1,
    Math.min(MAX_FILENAME_STEM_CODEPOINTS, MAX_FILENAME_CODEPOINTS - tailCodePoints),
  );
  const stem = sanitizeFilenameStem(input.title, maxStem);
  return `${stem}${fixedTail}`;
}

function formatTimecode(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const tenthsTotal = Math.round(safe * 10);
  const tenths = tenthsTotal % 10;
  const wholeSeconds = Math.floor(tenthsTotal / 10);
  const secs = wholeSeconds % 60;
  const totalMinutes = Math.floor(wholeSeconds / 60);
  const mins = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  if (hours > 0) {
    return `${pad2(hours)}:${pad2(mins)}:${pad2(secs)}.${tenths}`;
  }
  return `${pad2(mins)}:${pad2(secs)}.${tenths}`;
}

function oneLine(value: string): string {
  return value.replace(/\u0000/g, "").replace(/[\r\n\t]+/g, " ").trim();
}

function buildAnnotationsTxt(
  meta: CanvasSnapshotCardMeta,
  version: number,
): { text: string; count: number } | null {
  const selected = meta.annotations
    .filter((annotation) => annotation.version === version && annotation.status === "open")
    .slice()
    .sort((a, b) => a.number - b.number || a.id.localeCompare(b.id));
  if (selected.length === 0) return null;

  const lines: string[] = [
    `画布批注 · ${oneLine(meta.title)}`,
    `cardId: ${meta.cardId}`,
    `version: v${version}`,
    `count: ${selected.length}`,
    "",
  ];
  for (const annotation of selected) {
    const target = annotation.target;
    const rect = target.rect;
    lines.push(`#${annotation.number} [${target.kind}] ${oneLine(target.label)}`);
    lines.push(
      `  定位: 区域=(${Math.round(rect.x)},${Math.round(rect.y)} ${Math.round(rect.width)}×${Math.round(rect.height)})`,
    );
    if (target.semanticId) {
      lines.push(`  语义: data-canvas-id="${oneLine(target.semanticId)}"`);
    }
    if (target.semanticRole) {
      lines.push(`  语义: role="${oneLine(target.semanticRole)}"`);
    }
    if (target.semanticMeta && Object.keys(target.semanticMeta).length > 0) {
      lines.push(`  语义: meta=${JSON.stringify(target.semanticMeta)}`);
    }
    if (target.selector) lines.push(`  选择器: ${oneLine(target.selector)}`);
    if (target.tagName) lines.push(`  标签: <${oneLine(target.tagName)}>`);
    if (target.textExcerpt) lines.push(`  文本: "${oneLine(target.textExcerpt)}"`);
    const effectiveTimecode =
      annotation.timecodeLabel ??
      (annotation.timecodeSec !== undefined ? formatTimecode(annotation.timecodeSec) : undefined);
    if (effectiveTimecode !== undefined || annotation.timecodeSec !== undefined) {
      const suffix =
        annotation.timecodeSec !== undefined ? ` (${annotation.timecodeSec}s)` : "";
      lines.push(`  时码: ${oneLine(effectiveTimecode ?? "")}${suffix}`.trimEnd());
    }
    if (annotation.tag) lines.push(`  标注: ${oneLine(annotation.tag)}`);
    if (annotation.decisionChoice) {
      lines.push(
        `  决策: ${oneLine(annotation.decisionChoice.optionLabel)} (${annotation.decisionChoice.optionId})`,
      );
    }
    lines.push(`  正文: ${annotation.comment.replace(/\u0000/g, "")}`);
    lines.push("");
  }
  return { text: lines.join("\n"), count: selected.length };
}

async function loadValidatedAsset(input: {
  store: CanvasSnapshotStore;
  workspaceId: string;
  cardId: string;
  version: number;
  assetId: string;
  meta: CanvasSnapshotCardMeta;
}): Promise<ValidatedAsset> {
  const assetMeta = (input.meta.assets ?? []).find((asset) => asset.assetId === input.assetId);
  if (!assetMeta) {
    fail("missing_asset", `未找到画布托管图片 ${input.assetId}，拒绝生成不完整附件。`, {
      cardId: input.cardId,
      version: input.version,
    });
  }
  if (!Object.hasOwn(ALLOWED_ASSET_MIMES, assetMeta.mimeType)) {
    fail("invalid_asset", `托管图片 ${input.assetId} 的 MIME 不在白名单内。`, {
      cardId: input.cardId,
      version: input.version,
    });
  }
  const result = await input.store.readAssetBytes({
    workspaceId: input.workspaceId,
    cardId: input.cardId,
    assetId: input.assetId,
    mimeType: assetMeta.mimeType,
    maxBytes: MAX_ASSET_BYTES,
  });
  if (!result || typeof result !== "object") {
    fail("store_error", "画布资产存储读取结果非法。", {
      cardId: input.cardId,
      version: input.version,
    });
  }
  if (!result.ok) {
    if (result.error.code === "missing") {
      fail("missing_asset", `未找到画布托管图片 ${input.assetId}，拒绝生成不完整附件。`, {
        cardId: input.cardId,
        version: input.version,
      });
    }
    if (result.error.code === "too_large") {
      fail("invalid_asset", `托管图片 ${input.assetId} 体积超出 8 MiB 上限。`, {
        cardId: input.cardId,
        version: input.version,
      });
    }
    fail("store_error", result.error.message ?? "画布资产存储读取失败。", {
      cardId: input.cardId,
      version: input.version,
    });
  }
  const rawBytes = result.value?.bytes;
  if (!(rawBytes instanceof Uint8Array) || rawBytes.byteLength < 1 || rawBytes.byteLength > MAX_ASSET_BYTES) {
    fail("invalid_asset", `托管图片 ${input.assetId} 字节长度非法或超出 8 MiB 上限。`, {
      cardId: input.cardId,
      version: input.version,
    });
  }
  if (assetMeta.byteLength !== rawBytes.byteLength) {
    fail("invalid_asset", `托管图片 ${input.assetId} 实际字节数与元数据不一致。`, {
      cardId: input.cardId,
      version: input.version,
    });
  }
  const detected = detectImageMimeType(rawBytes);
  if (detected !== assetMeta.mimeType) {
    fail("invalid_asset", `托管图片 ${input.assetId} 魔数 MIME 与声明不一致。`, {
      cardId: input.cardId,
      version: input.version,
    });
  }
  const structure = validateImageStructure(rawBytes, assetMeta.mimeType);
  if (!structure.valid) {
    fail("invalid_asset", `托管图片 ${input.assetId} 容器结构校验失败：${structure.reason}`, {
      cardId: input.cardId,
      version: input.version,
    });
  }
  const bytes = Buffer.from(rawBytes);
  const width = assetMeta.width ?? structure.width;
  const height = assetMeta.height ?? structure.height;
  return {
    assetId: input.assetId,
    mimeType: assetMeta.mimeType,
    bytes,
    byteLength: bytes.byteLength,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

function buildAlternative(input: {
  title: string;
  cardId: string;
  version: number;
  validated: ValidatedAsset;
  index: number;
}): CanvasAssetAlternative {
  return {
    cardId: input.cardId,
    version: input.version,
    assetId: input.validated.assetId,
    index: input.index,
    filename: buildItemFilename({
      title: input.title,
      cardId: input.cardId,
      version: input.version,
      suffix: `-${input.index}-${input.validated.assetId}.${assetExtensionForMime(input.validated.mimeType)}`,
    }),
    mimeType: input.validated.mimeType,
    byteLength: input.validated.byteLength,
    ...(input.validated.width !== undefined ? { width: input.validated.width } : {}),
    ...(input.validated.height !== undefined ? { height: input.validated.height } : {}),
    includesHtml: false,
  };
}

async function freezeValidatedCard(input: {
  store: CanvasSnapshotStore;
  workspaceId: string;
  agentId: string;
  selection: ValidatedSelection;
  allowStageBound: boolean;
}): Promise<{ meta: CanvasSnapshotCardMeta; items: Array<{ manifest: CanvasSnapshotItemManifest; bytes: Buffer }> }> {
  const { store, workspaceId, agentId, selection } = input;
  const { cardId, version } = selection;

  const metaResult = await store.readCardMeta({ workspaceId, cardId });
  if (!metaResult || typeof metaResult !== "object") {
    fail("store_error", "画布元数据存储读取结果非法。", { cardId, version });
  }
  if (!metaResult.ok) {
    if (metaResult.error.code === "missing") {
      fail("card_not_found", `未找到画布 ${cardId}。`, { cardId, version });
    }
    if (metaResult.error.code === "too_large") {
      fail("snapshot_too_large", `画布 ${cardId} 元数据超出读取上限。`, { cardId, version });
    }
    fail("store_error", metaResult.error.message ?? `画布 ${cardId} 元数据读取失败。`, {
      cardId,
      version,
    });
  }
  const meta = metaResult.value;
  if (
    !meta ||
    meta.cardId !== cardId ||
    meta.workspaceId !== workspaceId ||
    meta.agentId !== agentId
  ) {
    fail("card_scope_mismatch", `画布 ${cardId} 不属于锁定的工作区/会话来源。`, { cardId, version });
  }
  if (!input.allowStageBound && typeof meta.folioTaskId === "string" && meta.folioTaskId.trim()) {
    fail("stage_bound_card", `画布 ${cardId} 已绑定 Folio 阶段任务，不能走普通交稿。`, {
      cardId,
      version,
    });
  }
  if (!Array.isArray(meta.versions) || !meta.versions.some((item) => item.version === version)) {
    fail("version_not_found", `画布 ${cardId} 不存在版本 v${version}。`, { cardId, version });
  }

  const versionResult = await store.readVersionBytes({
    workspaceId,
    cardId,
    version,
    maxBytes: MAX_SNAPSHOT_BYTES,
  });
  if (!versionResult || typeof versionResult !== "object") {
    fail("store_error", "画布版本存储读取结果非法。", { cardId, version });
  }
  if (!versionResult.ok) {
    if (versionResult.error.code === "missing") {
      fail("version_not_found", `画布 ${cardId} 不存在版本 v${version} 的 HTML 文件。`, {
        cardId,
        version,
      });
    }
    if (versionResult.error.code === "too_large") {
      fail("snapshot_too_large", `画布 ${cardId} v${version} HTML 超出批次读取上限。`, {
        cardId,
        version,
      });
    }
    fail("store_error", versionResult.error.message ?? "画布版本读取失败。", { cardId, version });
  }
  const rawVersionBytes = versionResult.value?.bytes;
  if (!(rawVersionBytes instanceof Uint8Array)) {
    fail("store_error", "画布版本读取结果缺少字节。", { cardId, version });
  }
  const htmlText = decodeStrictHtmlBytes(rawVersionBytes, cardId, version);

  const parseErrors: string[] = [];
  const document = parseHtmlDocument(htmlText, {
    sourceCodeLocationInfo: true,
    onParseError: (error) => {
      if (error.code === "duplicate-attribute") parseErrors.push(error.code);
    },
  });
  if (parseErrors.length > 0) {
    fail("invalid_markup", "画布 HTML 存在重复属性等非法标记，拒绝导出。", { cardId, version });
  }

  const referencedOrder: string[] = [];
  const seenReferences = new Set<string>();
  const occurrences: ManagedImageOccurrence[] = [];
  const pictureSources = new Set<HtmlNode>();

  walkHtmlNodes(document, (node, ancestors) => {
    if (!isHtmlElement(node, "img")) return;
    if (!hasHtmlAttribute(node, "data-canvas-asset")) return;
    const rawId = getHtmlAttribute(node, "data-canvas-asset") ?? "";
    const assetId = rawId.trim();
    if (!ASSET_ID_REGEX.test(assetId)) {
      fail("invalid_reference", "画布 HTML 中存在空或非法的 data-canvas-asset 引用，拒绝导出。", {
        cardId,
        version,
      });
    }
    occurrences.push({ node, assetId });
    if (!seenReferences.has(assetId)) {
      seenReferences.add(assetId);
      referencedOrder.push(assetId);
    }
    const parent = ancestors[ancestors.length - 1];
    if (parent && isHtmlElement(parent, "picture")) {
      for (const child of parent.childNodes ?? []) {
        if (isHtmlElement(child, "source")) pictureSources.add(child);
      }
    }
  });

  const assets = new Map<string, ValidatedAsset>();
  const items: Array<{ manifest: CanvasSnapshotItemManifest; bytes: Buffer }> = [];
  const title = typeof meta.title === "string" ? meta.title : "canvas";

  if (selection.assetIds !== undefined) {
    for (let index = 0; index < selection.assetIds.length; index += 1) {
      const assetId = selection.assetIds[index]!;
      if (!seenReferences.has(assetId)) {
        fail("invalid_reference", `所选原图 ${assetId} 未被画布 v${version} 引用。`, {
          cardId,
          version,
        });
      }
      const validated = await loadValidatedAsset({
        store,
        workspaceId,
        cardId,
        version,
        assetId,
        meta,
      });
      const bytes = Buffer.from(validated.bytes);
      items.push({
        manifest: {
          kind: "image",
          cardId,
          version,
          filename: buildItemFilename({
            title,
            cardId,
            version,
            suffix: `-${index + 1}-${validated.assetId}.${assetExtensionForMime(validated.mimeType)}`,
          }),
          mimeType: validated.mimeType,
          byteLength: bytes.byteLength,
          sha256: sha256Hex(bytes),
          includesHtml: false,
          assetId,
        },
        bytes,
      });
    }
  } else {
    for (const assetId of referencedOrder) {
      const validated = await loadValidatedAsset({
        store,
        workspaceId,
        cardId,
        version,
        assetId,
        meta,
      });
      assets.set(assetId, validated);
    }

    const edits = new Map<string, SourceEdit>();
    const addEdit = (edit: SourceEdit) => {
      const key = `${edit.start}:${edit.end}`;
      const existing = edits.get(key);
      if (existing) {
        const same =
          existing.kind === edit.kind &&
          (existing.kind === "remove" || existing.assetId === edit.assetId);
        if (!same) fail("invalid_markup", "画布 HTML 重写区间冲突，拒绝导出。", { cardId, version });
      }
      if (!existing) edits.set(key, edit);
    };

    for (const occurrence of occurrences) {
      const validated = assets.get(occurrence.assetId);
      if (!validated) {
        fail("missing_asset", `未找到画布托管图片 ${occurrence.assetId}。`, { cardId, version });
      }
      const location = occurrence.node.sourceCodeLocation;
      const startTag = location?.startTag;
      if (!startTag) {
        fail("invalid_markup", "画布 HTML 托管图片缺少源码位置，拒绝导出。", { cardId, version });
      }
      const attrs = startTag.attrs ?? {};
      const hasAttr = (name: string): boolean =>
        (occurrence.node.attrs ?? []).some((attr) => !attr.namespace && attr.name === name);

      if (hasAttr("src")) {
        const span = attrs.src;
        if (!span) {
          fail("invalid_markup", "画布 HTML 托管图片 src 属性缺少源码位置。", { cardId, version });
        }
        addEdit({ start: span.startOffset, end: span.endOffset, kind: "src", assetId: occurrence.assetId });
      } else {
        let insertPos = startTag.endOffset - 1;
        if (insertPos < startTag.startOffset || htmlText[insertPos] !== ">") {
          fail("invalid_markup", "画布 HTML 托管图片起始标签不完整。", { cardId, version });
        }
        if (insertPos - 1 >= startTag.startOffset && htmlText[insertPos - 1] === "/") {
          insertPos -= 1;
        }
        addEdit({ start: insertPos, end: insertPos, kind: "insert", assetId: occurrence.assetId });
      }
      if (hasAttr("srcset")) {
        const span = attrs.srcset;
        if (!span) {
          fail("invalid_markup", "画布 HTML 托管图片 srcset 属性缺少源码位置。", { cardId, version });
        }
        addEdit({ start: span.startOffset, end: span.endOffset, kind: "remove" });
      }
    }

    for (const sourceNode of pictureSources) {
      const span = sourceNode.sourceCodeLocation?.startTag;
      if (!span) {
        fail("invalid_markup", "画布 HTML picture source 缺少源码位置。", { cardId, version });
      }
      addEdit({ start: span.startOffset, end: span.endOffset, kind: "remove" });
    }

    const sortedEdits = [...edits.values()].sort((a, b) => a.start - b.start || a.end - b.end);
    let previousEnd = 0;
    for (const edit of sortedEdits) {
      if (edit.start < previousEnd || edit.end < edit.start || edit.end > htmlText.length) {
        fail("invalid_markup", "画布 HTML 重写区间重叠或越界，拒绝导出。", { cardId, version });
      }
      previousEnd = edit.end;
    }

    let finalByteLength = 0;
    let cursor = 0;
    let overLimit = false;
    for (const edit of sortedEdits) {
      finalByteLength += utf8ByteLengthRange(htmlText, cursor, edit.start);
      finalByteLength += editReplacementByteLength(edit, assets);
      if (finalByteLength > MAX_HTML_BYTES) {
        overLimit = true;
        break;
      }
      cursor = edit.end;
    }
    if (!overLimit) {
      finalByteLength += utf8ByteLengthRange(htmlText, cursor, htmlText.length);
      overLimit = finalByteLength > MAX_HTML_BYTES;
    }
    if (overLimit) {
      fail(
        "too_large",
        "内联托管图片后的自包含 HTML 超过 2 MiB 上限，请改选原图模式（不含 HTML 交互稿）。",
        {
          cardId,
          version,
          alternatives: referencedOrder.map((assetId, index) =>
            buildAlternative({ title, cardId, version, validated: assets.get(assetId)!, index: index + 1 }),
          ),
        },
      );
    }

    const dataUris = new Map<string, string>();
    const parts: string[] = [];
    cursor = 0;
    for (const edit of sortedEdits) {
      if (edit.start > cursor) parts.push(htmlText.slice(cursor, edit.start));
      const replacement = buildSourceReplacement(edit, assets, dataUris);
      if (replacement) parts.push(replacement);
      cursor = edit.end;
    }
    if (cursor < htmlText.length) parts.push(htmlText.slice(cursor));
    const finalHtml = parts.join("");
    const htmlBytes = Buffer.from(finalHtml, "utf8");

    items.push({
      manifest: {
        kind: "html",
        cardId,
        version,
        filename: buildItemFilename({ title, cardId, version, suffix: ".html" }),
        mimeType: "text/html",
        byteLength: htmlBytes.byteLength,
        sha256: sha256Hex(htmlBytes),
        includesHtml: true,
        inlinedAssetIds: [...referencedOrder],
      },
      bytes: htmlBytes,
    });
  }

  if (selection.includeAnnotations) {
    const annotations = buildAnnotationsTxt(meta, version);
    if (annotations) {
      const bytes = Buffer.from(annotations.text, "utf8");
      items.push({
        manifest: {
          kind: "annotations",
          cardId,
          version,
          filename: buildItemFilename({
            title,
            cardId,
            version,
            suffix: "-annotations.txt",
          }),
          mimeType: "text/plain",
          byteLength: bytes.byteLength,
          sha256: sha256Hex(bytes),
          includesHtml: false,
          annotationCount: annotations.count,
        },
        bytes,
      });
    }
  }

  return { meta, items };
}

async function freezeSelections(input: {
  store: CanvasSnapshotStore;
  workspaceId: string;
  agentId: string;
  selections: readonly CanvasSelection[];
  allowStageBound: boolean;
}): Promise<FrozenCanvasSelection> {
  if (
    !input.store ||
    typeof input.store.readCardMeta !== "function" ||
    typeof input.store.readVersionBytes !== "function" ||
    typeof input.store.readAssetBytes !== "function"
  ) {
    fail("invalid_input", "画布快照存储端口缺失。");
  }
  if (typeof input.workspaceId !== "string" || input.workspaceId.trim().length === 0) {
    fail("invalid_input", "workspaceId 不能为空。");
  }
  if (typeof input.agentId !== "string" || input.agentId.trim().length === 0) {
    fail("invalid_input", "agentId 不能为空。");
  }
  if (!Array.isArray(input.selections) || input.selections.length === 0) {
    fail("invalid_input", "至少需要选择一张画布卡片。");
  }
  if (input.selections.length > MAX_SNAPSHOT_CARDS) {
    fail("snapshot_too_large", `一次最多冻结 ${MAX_SNAPSHOT_CARDS} 张画布卡片。`);
  }

  const seenCardIds = new Set<string>();
  const selections = input.selections.map((selection) => validateSelection(selection, seenCardIds));

  const manifests: CanvasSnapshotItemManifest[] = [];
  const bytes: Buffer[] = [];
  let totalBytes = 0;

  for (const selection of selections) {
    const frozen = await freezeValidatedCard({
      store: input.store,
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      selection,
      allowStageBound: input.allowStageBound,
    });
    for (const item of frozen.items) {
      if (manifests.length >= MAX_SNAPSHOT_ITEMS) {
        fail("snapshot_too_large", `冻结附件数量超出上限（最多 ${MAX_SNAPSHOT_ITEMS} 件）。`, {
          cardId: selection.cardId,
          version: selection.version,
        });
      }
      if (totalBytes + item.bytes.byteLength > MAX_SNAPSHOT_BYTES) {
        fail("snapshot_too_large", "冻结附件总字节数超出 24 MiB 内存上限。", {
          cardId: selection.cardId,
          version: selection.version,
        });
      }
      totalBytes += item.bytes.byteLength;
      manifests.push(item.manifest);
      bytes.push(item.bytes);
    }
  }

  const snapshotDigest = sha256Hex(
    JSON.stringify({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      selections,
      manifests,
    }),
  );
  return { manifests, bytes, totalBytes, snapshotDigest };
}

/**
 * Freezes an immutable multi-card selection for ordinary Folio handoff: explicit card versions,
 * strict UTF-8/HTML parsing, exact inlined managed raster bytes, optional open annotations TXT,
 * <= 2 MiB per HTML item, <= 8 MiB per image item, and <= 24 MiB total frozen bytes.
 */
export async function freezeCanvasSelection(
  input: FreezeCanvasSelectionInput,
): Promise<FrozenCanvasSelection> {
  return freezeSelections({ ...input, allowStageBound: false });
}

/**
 * Reusable single-card payload builder for stage exports with the same strict parser/validator.
 * Accepts at most one original image via `assetId`; omitted means self-contained HTML mode.
 */
export async function freezeSingleCardSelection(
  input: FreezeSingleCardSelectionInput,
): Promise<FrozenCanvasSelection> {
  const assetIds = input.assetId !== undefined ? [input.assetId] : undefined;
  return freezeSelections({
    store: input.store,
    workspaceId: input.workspaceId,
    agentId: input.agentId,
    allowStageBound: true,
    selections: [
      {
        cardId: input.cardId,
        version: input.version,
        ...(assetIds !== undefined ? { assetIds } : {}),
        includeAnnotations: input.includeAnnotations,
      },
    ],
  });
}
