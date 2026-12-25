import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ASSET_ID_REGEX,
  FOLIO_TASK_ID_LABEL,
  MAX_ASSET_BYTES,
  MAX_HTML_BYTES,
  type CanvasAssetMimeType,
  type CanvasCardAsset,
} from "../shared/contract.js";
import { assetExtensionForMime } from "./assets.js";

export const FOLIO_PLUGIN_URL_ENV = "FOLIO_PLUGIN_URL";
export const FOLIO_BASE_URL_ENV = "FOLIO_BASE_URL";
export const FOLIO_PLUGIN_TOKEN_ENV = "FOLIO_PLUGIN_TOKEN";
export const FOLIO_TOKEN_ENV = "FOLIO_TOKEN";
export const FOLIO_CONFIG_PATH_ENV = "FOLIO_CONFIG_PATH";

export const MAX_FOLIO_CONFIG_BYTES = 256 * 1024;
export const FOLIO_UPLOAD_TIMEOUT_MS = 20_000;
const MAX_TASK_ID_LEN = 160;
const MAX_FILENAME_BASE_CHARS = 80;
const MAX_ERROR_BODY_BYTES = 16 * 1024;
const MAX_ERROR_MESSAGE_CHARS = 500;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const TOKEN_CHAR_INVALID_RE = /[\u0000\r\n]/;
const WINDOWS_FORBIDDEN_FILENAME_RE = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const BEARER_TOKEN_RE = /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const FOLIO_TOKEN_PREFIX_RE = /(?:folio_run_|desk_)[A-Za-z0-9._-]+/gi;

export type FolioExportErrorCode =
  | "missing_task"
  | "task_mismatch"
  | "missing_config"
  | "missing_token"
  | "invalid_payload"
  | "too_large"
  | "redirect"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "payload_too_large"
  | "timeout"
  | "network"
  | "server_error";

export class FolioExportError extends Error {
  constructor(
    public readonly code: FolioExportErrorCode,
    message: string,
    public readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "FolioExportError";
  }
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; message: string };

export function validateFolioTaskId(raw: string | null | undefined): ValidationResult<string> {
  if (typeof raw !== "string") {
    return { ok: false, message: "当前画布未绑定 Folio 任务，无法入库附件。" };
  }
  if (CONTROL_CHAR_RE.test(raw)) {
    return { ok: false, message: "Folio 任务编号格式非法（包含控制字符）。" };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, message: "当前画布未绑定 Folio 任务，无法入库附件。" };
  }
  if (
    trimmed.length > MAX_TASK_ID_LEN ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    /[/\\?#\s]/.test(trimmed)
  ) {
    return { ok: false, message: "Folio 任务编号格式非法。" };
  }
  return { ok: true, value: trimmed };
}

export function normalizeFolioBaseUrl(raw: string | null | undefined, label = "Folio 地址"): ValidationResult<string> {
  if (typeof raw !== "string") {
    return { ok: false, message: `${label}不能为空。` };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, message: `${label}不能为空。` };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, message: `${label}不是合法的 URL。` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, message: `${label}必须使用 http:// 或 https://。` };
  }
  if (url.username || url.password) {
    return { ok: false, message: `${label}不能包含用户名或密码。` };
  }
  if (url.search || url.href.includes("?")) {
    return { ok: false, message: `${label}不能包含查询参数。` };
  }
  if (url.hash || url.href.includes("#")) {
    return { ok: false, message: `${label}不能包含片段。` };
  }
  const pathname = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return { ok: true, value: `${url.origin}${pathname}` };
}

export function cleanFolioToken(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || TOKEN_CHAR_INVALID_RE.test(trimmed)) return null;
  return trimmed;
}

export function redactFolioSecrets(text: string, knownToken?: string): string {
  let out = String(text ?? "");
  const trimmedKnown = knownToken?.trim();
  if (trimmedKnown && trimmedKnown.length >= 4) {
    out = out.split(trimmedKnown).join("[已脱敏]");
  }
  out = out.replace(BEARER_TOKEN_RE, "Bearer [已脱敏]");
  out = out.replace(FOLIO_TOKEN_PREFIX_RE, "[已脱敏]");
  if (out.length > MAX_ERROR_MESSAGE_CHARS) {
    out = `${out.slice(0, MAX_ERROR_MESSAGE_CHARS)}…`;
  }
  return out;
}

export interface FolioCredentials {
  baseUrl: string;
  token: string;
  source: "stage_env" | "host_env" | "config";
}

interface StageSessionEntry {
  taskId?: string;
  credentials?: { baseUrl: string; token: string };
}

/**
 * In-memory-only registry of Folio stage bindings and paired stage credentials captured during
 * `agent.open.before`. Never persisted to disk, never logged, and never exposed to clients.
 */
export class FolioStageSessionRegistry {
  private readonly sessions = new Map<string, StageSessionEntry>();

  recordFromOpen(request: {
    agentId?: string;
    labels: Readonly<Record<string, string>>;
    env?: Readonly<Record<string, string>>;
  }): void {
    const agentId = typeof request.agentId === "string" ? request.agentId.trim() : "";
    if (!agentId) return;

    const rawTaskId = request.labels[FOLIO_TASK_ID_LABEL];
    const parsedTaskId = validateFolioTaskId(rawTaskId);

    const rawBaseUrl = request.env?.[FOLIO_BASE_URL_ENV];
    const rawToken = request.env?.[FOLIO_TOKEN_ENV];
    const normalizedBase = normalizeFolioBaseUrl(rawBaseUrl, FOLIO_BASE_URL_ENV);
    const cleanedToken = cleanFolioToken(rawToken);
    const credentials =
      normalizedBase.ok && cleanedToken
        ? { baseUrl: normalizedBase.value, token: cleanedToken }
        : undefined;

    if (!parsedTaskId.ok && !credentials) {
      this.sessions.delete(agentId);
      return;
    }

    this.sessions.set(agentId, {
      ...(parsedTaskId.ok ? { taskId: parsedTaskId.value } : {}),
      ...(credentials ? { credentials } : {}),
    });
  }

  getTaskId(agentId: string | null | undefined): string | undefined {
    const key = typeof agentId === "string" ? agentId.trim() : "";
    if (!key) return undefined;
    return this.sessions.get(key)?.taskId;
  }

  getCredentials(agentId: string | null | undefined, expectedTaskId: string): { baseUrl: string; token: string } | null {
    const key = typeof agentId === "string" ? agentId.trim() : "";
    if (!key) return null;
    const entry = this.sessions.get(key);
    if (!entry?.credentials) return null;
    // Never reuse a stage token across a different taskId.
    if (entry.taskId && entry.taskId !== expectedTaskId) return null;
    if (!entry.taskId) return null;
    return entry.credentials;
  }

  delete(agentId: string | null | undefined): void {
    const key = typeof agentId === "string" ? agentId.trim() : "";
    if (!key) return;
    this.sessions.delete(key);
  }

  clear(): void {
    this.sessions.clear();
  }
}

export function folioPersonalConfigPath(env: NodeJS.ProcessEnv, home = os.homedir()): string | null {
  const custom = env[FOLIO_CONFIG_PATH_ENV];
  if (typeof custom === "string" && custom.trim()) return custom.trim();
  if (!home) return null;
  return path.join(home, ".config", "folio", "config.json");
}

async function readBoundedTextFile(filePath: string, maxBytes: number): Promise<string | null> {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, flags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) {
      return null;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(32 * 1024, maxBytes + 1));
    while (true) {
      const remaining = maxBytes + 1 - total;
      const { bytesRead } = await handle.read(scratch, 0, Math.min(scratch.byteLength, remaining), total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return null;
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch {
    return null;
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
  }
}

function present(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Resolves Folio endpoint and bearer token with zero duplicate Canvas settings:
 * 1. Paired `FOLIO_BASE_URL` + `FOLIO_TOKEN` from the active stage session's `agent.open.before` env.
 * 2. Host env (`FOLIO_PLUGIN_URL` / `FOLIO_BASE_URL` and `FOLIO_PLUGIN_TOKEN` / `FOLIO_TOKEN`),
 *    filling missing items from `FOLIO_CONFIG_PATH` or `~/.config/folio/config.json` (<= 256 KiB).
 *    Config `token` is only accepted when its normalized `baseUrl` matches the target `baseUrl`.
 * 3. Never guesses `127.0.0.1:47321`, never reads `mcp_servers.json`, cookies, or passphrase files.
 */
export async function resolveFolioCredentials(input: {
  stageCredentials?: { baseUrl: string; token: string } | null;
  env?: NodeJS.ProcessEnv;
  home?: string;
  readConfigFile?: (filePath: string) => Promise<string | null>;
}): Promise<{ ok: true; credentials: FolioCredentials } | { ok: false; error: FolioExportError }> {
  if (input.stageCredentials) {
    const normalized = normalizeFolioBaseUrl(input.stageCredentials.baseUrl, FOLIO_BASE_URL_ENV);
    const cleaned = cleanFolioToken(input.stageCredentials.token);
    if (normalized.ok && cleaned) {
      return {
        ok: true,
        credentials: {
          baseUrl: normalized.value,
          token: cleaned,
          source: "stage_env",
        },
      };
    }
  }

  const env = input.env ?? process.env;
  const envUrl = present(env[FOLIO_PLUGIN_URL_ENV]) ?? present(env[FOLIO_BASE_URL_ENV]);
  const envToken = cleanFolioToken(env[FOLIO_PLUGIN_TOKEN_ENV]) ?? cleanFolioToken(env[FOLIO_TOKEN_ENV]);

  let configBaseUrl: string | undefined;
  let configToken: string | undefined;
  if (!envUrl || !envToken) {
    const cfgPath = folioPersonalConfigPath(env, input.home ?? os.homedir());
    if (cfgPath) {
      const raw = input.readConfigFile
        ? await input.readConfigFile(cfgPath).catch(() => null)
        : await readBoundedTextFile(cfgPath, MAX_FOLIO_CONFIG_BYTES);
      if (typeof raw === "string" && Buffer.byteLength(raw, "utf8") <= MAX_FOLIO_CONFIG_BYTES) {
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const record = parsed as Record<string, unknown>;
            if (typeof record.baseUrl === "string") {
              const norm = normalizeFolioBaseUrl(record.baseUrl, "config.baseUrl");
              if (norm.ok) configBaseUrl = norm.value;
            }
            if (typeof record.token === "string") {
              const tok = cleanFolioToken(record.token);
              if (tok) configToken = tok;
            }
          }
        } catch {
          // Malformed personal config is treated as absent without exposing contents.
        }
      }
    }
  }

  const targetUrlRaw = envUrl ?? configBaseUrl;
  if (!targetUrlRaw) {
    return {
      ok: false,
      error: new FolioExportError(
        "missing_config",
        "未配置 Folio 站点地址，无法入库附件（请配置 FOLIO_PLUGIN_URL / FOLIO_BASE_URL 或 ~/.config/folio/config.json）。",
      ),
    };
  }
  const normalizedTarget = normalizeFolioBaseUrl(targetUrlRaw, "Folio 站点地址");
  if (!normalizedTarget.ok) {
    return {
      ok: false,
      error: new FolioExportError(
        "missing_config",
        `Folio 站点地址配置无效：${normalizedTarget.message}`,
      ),
    };
  }

  if (envToken) {
    return {
      ok: true,
      credentials: {
        baseUrl: normalizedTarget.value,
        token: envToken,
        source: "host_env",
      },
    };
  }

  if (configToken && configBaseUrl && configBaseUrl === normalizedTarget.value) {
    return {
      ok: true,
      credentials: {
        baseUrl: normalizedTarget.value,
        token: configToken,
        source: "config",
      },
    };
  }

  return {
    ok: false,
    error: new FolioExportError(
      "missing_token",
      "未找到匹配的 Folio 访问令牌，无法入库附件（请配置 FOLIO_PLUGIN_TOKEN / FOLIO_TOKEN 或与站点一致的 ~/.config/folio/config.json）。",
    ),
  };
}

function sanitizeFilenameStem(raw: string): string {
  const cleaned = raw
    .replace(WINDOWS_FORBIDDEN_FILENAME_RE, "-")
    .replace(/\.\.+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.\-\s]+|[.\-\s]+$/g, "");
  const sliced = Array.from(cleaned).slice(0, MAX_FILENAME_BASE_CHARS).join("");
  if (!sliced || WINDOWS_RESERVED_NAME_RE.test(sliced)) return "";
  return sliced;
}

export function buildSafeExportFilename(input: {
  explicitFilename?: string;
  title: string;
  cardId: string;
  kind: "html" | "image";
  version?: number;
  assetId?: string;
  mimeType?: CanvasAssetMimeType;
}): ValidationResult<string> {
  const requiredExt =
    input.kind === "html"
      ? ".html"
      : `.${assetExtensionForMime(input.mimeType ?? "image/png")}`;

  if (input.explicitFilename !== undefined) {
    const raw = input.explicitFilename;
    if (CONTROL_CHAR_RE.test(raw)) {
      return { ok: false, message: "导出文件名包含非法控制字符。" };
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: false, message: "导出文件名不能为空。" };
    }
    if (trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
      return { ok: false, message: "导出文件名禁止包含路径分隔符或目录穿越片段。" };
    }
    const extMatch = /\.([a-zA-Z0-9]+)$/.exec(trimmed);
    const stemRaw = extMatch ? trimmed.slice(0, -extMatch[0].length) : trimmed;
    const stem = sanitizeFilenameStem(stemRaw);
    if (!stem) {
      return { ok: false, message: "导出文件名不合法，请使用不含特殊符号的文件名。" };
    }
    const existingExt = extMatch?.[0].toLowerCase() ?? "";
    const finalExt =
      input.kind === "html"
        ? existingExt === ".html" || existingExt === ".htm"
          ? existingExt
          : requiredExt
        : existingExt === requiredExt || (requiredExt === ".jpg" && existingExt === ".jpeg")
          ? existingExt
          : requiredExt;
    return { ok: true, value: `${stem}${finalExt}` };
  }

  const stem = sanitizeFilenameStem(input.title) || `canvas-${input.cardId}`;
  if (input.kind === "html") {
    return { ok: true, value: `${stem}-v${input.version ?? 1}.html` };
  }
  return { ok: true, value: `${stem}-${input.assetId ?? "image"}${requiredExt}` };
}

interface ParsedAttr {
  name: string;
  nameStart: number;
  valueStart: number;
  valueEnd: number;
  end: number;
  value: string;
}

function parseTagAttributes(tagText: string, tagNameEnd: number): ParsedAttr[] {
  const attrs: ParsedAttr[] = [];
  const len = tagText.length;
  let i = tagNameEnd;
  while (i < len) {
    while (i < len && /[\s/]/.test(tagText[i]!)) i += 1;
    if (i >= len || tagText[i] === ">") break;

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(tagText[i]!)) i += 1;
    const nameEnd = i;
    const name = tagText.slice(nameStart, nameEnd).toLowerCase();
    if (!name) break;

    while (i < len && /\s/.test(tagText[i]!)) i += 1;
    if (tagText[i] !== "=") {
      attrs.push({ name, nameStart, valueStart: i, valueEnd: i, end: i, value: "" });
      continue;
    }
    i += 1;
    while (i < len && /\s/.test(tagText[i]!)) i += 1;
    let valueStart = i;
    let valueEnd = i;
    let value = "";
    const quote = tagText[i];
    if (quote === '"' || quote === "'") {
      valueStart = i + 1;
      const closeIdx = tagText.indexOf(quote, valueStart);
      if (closeIdx === -1) break;
      valueEnd = closeIdx;
      value = tagText.slice(valueStart, valueEnd);
      i = closeIdx + 1;
    } else {
      valueStart = i;
      while (i < len && !/[\s>]/.test(tagText[i]!)) i += 1;
      valueEnd = i;
      value = tagText.slice(valueStart, valueEnd);
    }
    attrs.push({ name, nameStart, valueStart, valueEnd, end: i, value });
  }
  return attrs;
}

function findTagEnd(html: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < html.length; i += 1) {
    const ch = html[i]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return -1;
}

function findClosingTagIndex(htmlLower: string, tagName: string, from: number): number {
  const lowerTarget = `</${tagName}`;
  let idx = from;
  while (idx < htmlLower.length) {
    const pos = htmlLower.indexOf(lowerTarget, idx);
    if (pos === -1) return htmlLower.length;
    const after = htmlLower[pos + lowerTarget.length];
    if (!after || /[\s>]/.test(after)) {
      const end = htmlLower.indexOf(">", pos);
      return end === -1 ? htmlLower.length : end + 1;
    }
    idx = pos + lowerTarget.length;
  }
  return htmlLower.length;
}

export interface PreparedExportPayload {
  kind: "html" | "image";
  filename: string;
  mimeType: string;
  bytes: Uint8Array;
  inlinedAssetCount?: number;
}

/**
 * Validates UTF-8 HTML (no NUL bytes, <= 2 MiB) and safely inlines any `<img data-canvas-asset="ast_...">`
 * references as `src="data:<mime>;base64,..."` using trusted server-side asset MIME types.
 * Linear-time scanner; no backtracking regexes.
 */
export async function prepareHtmlExportPayload(input: {
  html: string;
  title: string;
  cardId: string;
  version: number;
  explicitFilename?: string;
  loadAsset: (assetId: string) => Promise<{ bytes: Uint8Array; asset: CanvasCardAsset } | null>;
}): Promise<{ ok: true; payload: PreparedExportPayload } | { ok: false; error: FolioExportError }> {
  if (input.html.includes("\0")) {
    return {
      ok: false,
      error: new FolioExportError("invalid_payload", "HTML 草稿包含非法空字节（NUL），无法导出为 Folio 附件。"),
    };
  }
  const baseBytes = Buffer.byteLength(input.html, "utf8");
  if (baseBytes === 0) {
    return {
      ok: false,
      error: new FolioExportError("invalid_payload", "HTML 草稿内容为空，无法导出。"),
    };
  }
  if (baseBytes > MAX_HTML_BYTES) {
    return {
      ok: false,
      error: new FolioExportError(
        "too_large",
        `HTML 草稿体积（${(baseBytes / (1024 * 1024)).toFixed(2)} MiB）超过 2 MiB 上限，无法作为自包含 HTML 入库。`,
      ),
    };
  }

  const filenameCheck = buildSafeExportFilename({
    explicitFilename: input.explicitFilename,
    title: input.title,
    cardId: input.cardId,
    kind: "html",
    version: input.version,
  });
  if (!filenameCheck.ok) {
    return { ok: false, error: new FolioExportError("invalid_payload", filenameCheck.message) };
  }

  const assetCache = new Map<string, { dataUri: string }>();
  const outParts: string[] = [];
  let cursor = 0;
  let runningBytes = baseBytes;
  let inlinedAssetCount = 0;
  let htmlLower: string | null = null;
  const getHtmlLower = () => {
    if (htmlLower === null) htmlLower = input.html.toLowerCase();
    return htmlLower;
  };
  const html = input.html;
  const len = html.length;

  while (cursor < len) {
    const lt = html.indexOf("<", cursor);
    if (lt === -1) {
      outParts.push(html.slice(cursor));
      break;
    }
    if (lt > cursor) {
      outParts.push(html.slice(cursor, lt));
    }

    if (html.startsWith("<!--", lt)) {
      const commentEnd = html.indexOf("-->", lt + 4);
      const next = commentEnd === -1 ? len : commentEnd + 3;
      outParts.push(html.slice(lt, next));
      cursor = next;
      continue;
    }

    const head = html.slice(lt + 1, lt + 8).toLowerCase();
    if (head.startsWith("script") && (!html[lt + 7] || /[\s/>]/.test(html[lt + 7]!))) {
      const next = findClosingTagIndex(getHtmlLower(), "script", lt + 7);
      outParts.push(html.slice(lt, next));
      cursor = next;
      continue;
    }
    if (head.startsWith("style") && (!html[lt + 6] || /[\s/>]/.test(html[lt + 6]!))) {
      const next = findClosingTagIndex(getHtmlLower(), "style", lt + 6);
      outParts.push(html.slice(lt, next));
      cursor = next;
      continue;
    }

    if (head.startsWith("img") && (!html[lt + 4] || /[\s/>]/.test(html[lt + 4]!))) {
      const tagEnd = findTagEnd(html, lt + 4);
      if (tagEnd === -1) {
        outParts.push(html.slice(lt));
        break;
      }
      const tagText = html.slice(lt, tagEnd + 1);
      const attrs = parseTagAttributes(tagText, 4);
      const assetAttr = attrs.find((a) => a.name === "data-canvas-asset");
      const assetId = assetAttr?.value.trim() ?? "";

      if (assetId && ASSET_ID_REGEX.test(assetId)) {
        let cached = assetCache.get(assetId);
        if (!cached) {
          const loaded = await input.loadAsset(assetId);
          if (!loaded) {
            return {
              ok: false,
              error: new FolioExportError(
                "invalid_payload",
                `未找到画布托管图片 ${assetId}，无法内联导出 HTML。请检查图片资产是否完整。`,
              ),
            };
          }
          const estimatedB64Len = Math.ceil(loaded.bytes.byteLength / 3) * 4;
          const prefixLen = `data:${loaded.asset.mimeType};base64,`.length;
          if (runningBytes + estimatedB64Len + prefixLen > MAX_HTML_BYTES) {
            return {
              ok: false,
              error: new FolioExportError(
                "too_large",
                "内联托管图片后的自包含 HTML 超过 2 MiB（Folio HTML 预览上限）。请改为单独导出各张托管图片。",
              ),
            };
          }
          const b64 = Buffer.from(loaded.bytes).toString("base64");
          const dataUri = `data:${loaded.asset.mimeType};base64,${b64}`;
          cached = { dataUri };
          assetCache.set(assetId, cached);
        }

        const srcAttr = attrs.find((a) => a.name === "src");
        let rewrittenTag: string;
        if (srcAttr) {
          const prevAttrLen = Buffer.byteLength(tagText.slice(srcAttr.nameStart, srcAttr.end), "utf8");
          const replacement = `src="${cached.dataUri}"`;
          runningBytes += Buffer.byteLength(replacement, "utf8") - prevAttrLen;
          rewrittenTag = tagText.slice(0, srcAttr.nameStart) + replacement + tagText.slice(srcAttr.end);
        } else {
          const isSelfClosing = tagText.endsWith("/>");
          const insertPos = tagText.length - (isSelfClosing ? 2 : 1);
          const insertion = ` src="${cached.dataUri}"`;
          runningBytes += Buffer.byteLength(insertion, "utf8");
          rewrittenTag = tagText.slice(0, insertPos) + insertion + tagText.slice(insertPos);
        }

        if (runningBytes > MAX_HTML_BYTES) {
          return {
            ok: false,
            error: new FolioExportError(
              "too_large",
              "内联托管图片后的自包含 HTML 超过 2 MiB（Folio HTML 预览上限）。请改为单独导出各张托管图片。",
            ),
          };
        }

        outParts.push(rewrittenTag);
        inlinedAssetCount += 1;
        cursor = tagEnd + 1;
        continue;
      }

      outParts.push(tagText);
      cursor = tagEnd + 1;
      continue;
    }

    outParts.push("<");
    cursor = lt + 1;
  }

  const finalHtml = outParts.join("");
  const finalBuf = Buffer.from(finalHtml, "utf8");
  if (finalBuf.byteLength > MAX_HTML_BYTES) {
    return {
      ok: false,
      error: new FolioExportError(
        "too_large",
        "内联托管图片后的自包含 HTML 超过 2 MiB（Folio HTML 预览上限）。请改为单独导出各张托管图片。",
      ),
    };
  }

  return {
    ok: true,
    payload: {
      kind: "html",
      filename: filenameCheck.value,
      mimeType: "text/html",
      bytes: new Uint8Array(finalBuf.buffer, finalBuf.byteOffset, finalBuf.byteLength),
      inlinedAssetCount,
    },
  };
}

export async function prepareImageExportPayload(input: {
  title: string;
  cardId: string;
  assetId: string;
  explicitFilename?: string;
  loadAsset: (assetId: string) => Promise<{ bytes: Uint8Array; asset: CanvasCardAsset } | null>;
}): Promise<{ ok: true; payload: PreparedExportPayload } | { ok: false; error: FolioExportError }> {
  const loaded = await input.loadAsset(input.assetId);
  if (!loaded) {
    return {
      ok: false,
      error: new FolioExportError("not_found", `未找到画布托管图片 ${input.assetId}。`),
    };
  }
  if (loaded.bytes.byteLength <= 0 || loaded.bytes.byteLength > MAX_ASSET_BYTES) {
    return {
      ok: false,
      error: new FolioExportError(
        "too_large",
        `托管图片 ${input.assetId} 体积超过 8 MiB 上限，无法上传为 Folio 附件。`,
      ),
    };
  }
  const filenameCheck = buildSafeExportFilename({
    explicitFilename: input.explicitFilename,
    title: input.title,
    cardId: input.cardId,
    kind: "image",
    assetId: input.assetId,
    mimeType: loaded.asset.mimeType,
  });
  if (!filenameCheck.ok) {
    return { ok: false, error: new FolioExportError("invalid_payload", filenameCheck.message) };
  }
  return {
    ok: true,
    payload: {
      kind: "image",
      filename: filenameCheck.value,
      mimeType: loaded.asset.mimeType,
      bytes: loaded.bytes,
    },
  };
}

export interface UploadFolioAttachmentResult {
  taskId: string;
  attachmentId: string;
  filename: string;
  mimeType: string;
  byteLength: number;
  kind: "html" | "image";
  version?: number;
  assetId?: string;
  inlinedAssetCount?: number;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new ArrayBuffer(bytes.byteLength);
  const view = new Uint8Array(copy);
  view.set(bytes);
  return view;
}

function cancelResponseBody(response: Response): void {
  const body = response.body as { cancel?: () => Promise<unknown> } | null | undefined;
  if (body && typeof body.cancel === "function") {
    void body.cancel().catch(() => undefined);
  }
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const body = response.body as {
    getReader?: () => {
      read: () => Promise<{ done: boolean; value?: Uint8Array }>;
      cancel: () => Promise<unknown>;
    };
  } | null | undefined;
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        const remaining = maxBytes - total;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        chunks.push(slice);
        total += slice.byteLength;
        if (value.byteLength >= remaining) {
          void reader.cancel().catch(() => undefined);
          break;
        }
      }
    } finally {
      void reader.cancel().catch(() => undefined);
    }
    if (total === 0) return "";
    return Buffer.concat(chunks, total).toString("utf8");
  }
  const raw = await response.text();
  return Buffer.from(raw, "utf8").subarray(0, maxBytes).toString("utf8");
}

async function readSafeErrorDetail(response: Response, token: string): Promise<string> {
  try {
    const raw = await readBoundedResponseText(response, MAX_ERROR_BODY_BYTES);
    if (!raw.trim()) return "";
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const msg =
          typeof rec.message === "string"
            ? rec.message
            : typeof rec.error === "string"
              ? rec.error
              : "";
        if (msg.trim()) return redactFolioSecrets(msg.trim(), token);
      }
    } catch {
      // Plain text or truncated JSON body
    }
    return redactFolioSecrets(raw.trim().slice(0, 240), token);
  } catch {
    return "";
  }
}

/**
 * Uploads a prepared HTML or image payload directly to Folio via native `fetch` + `FormData`,
 * zero temp files written to the workspace, `redirect: "manual"`, `credentials: "omit"`, 20s timeout.
 * Never retries 401/403 with another identity and never calls any Folio approval/advance API.
 */
export async function uploadFolioAttachment(input: {
  credentials: FolioCredentials;
  taskId: string;
  payload: PreparedExportPayload;
  version?: number;
  assetId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ ok: true; result: UploadFolioAttachmentResult } | { ok: false; error: FolioExportError }> {
  const taskCheck = validateFolioTaskId(input.taskId);
  if (!taskCheck.ok) {
    return { ok: false, error: new FolioExportError("missing_task", taskCheck.message) };
  }
  const baseCheck = normalizeFolioBaseUrl(input.credentials.baseUrl, "Folio 站点地址");
  if (!baseCheck.ok) {
    return { ok: false, error: new FolioExportError("missing_config", baseCheck.message) };
  }
  const token = cleanFolioToken(input.credentials.token);
  if (!token) {
    return { ok: false, error: new FolioExportError("missing_token", "Folio 访问令牌为空或格式非法。") };
  }

  const endpoint = `${baseCheck.value}/api/agent/v1/tasks/${encodeURIComponent(taskCheck.value)}/attachments`;
  const form = new FormData();
  const BlobCtor = Blob as unknown as new (parts: Uint8Array<ArrayBuffer>[], options: { type: string }) => Blob;
  (form as unknown as { append: (name: string, value: Blob, filename: string) => void }).append(
    "file",
    new BlobCtor([toArrayBufferView(input.payload.bytes)], { type: input.payload.mimeType }),
    input.payload.filename,
  );

  const fetchFn = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? FOLIO_UPLOAD_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      body: form,
      redirect: "manual",
      credentials: "omit",
      signal: controller.signal,
    });
  } catch (err) {
    const isAbort =
      controller.signal.aborted ||
      (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));
    if (isAbort) {
      return {
        ok: false,
        error: new FolioExportError(
          "timeout",
          `上传 Folio 附件超时（${Math.round(timeoutMs / 1000)} 秒），请检查 Folio 站点连通性。当前画布草稿与批注未受影响。`,
        ),
      };
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redactFolioSecrets(rawMsg, token);
    return {
      ok: false,
      error: new FolioExportError(
        "network",
        `无法连接到 Folio 站点，上传未完成（${safeMsg || "网络错误"}）。当前画布草稿与批注未受影响。`,
      ),
    };
  } finally {
    clearTimeout(timer);
  }

  if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
    cancelResponseBody(response);
    return {
      ok: false,
      error: new FolioExportError(
        "redirect",
        `Folio 返回重定向（HTTP ${response.status || "3xx"}），出于凭据安全已中止上传。请检查站点地址是否为最终地址。`,
        response.status || undefined,
      ),
    };
  }

  if (response.status === 401) {
    cancelResponseBody(response);
    return {
      ok: false,
      error: new FolioExportError(
        "unauthorized",
        "Folio 认证失败（HTTP 401）：当前令牌无效或已过期，已停止且未更换身份重试。",
        401,
      ),
    };
  }
  if (response.status === 403) {
    cancelResponseBody(response);
    return {
      ok: false,
      error: new FolioExportError(
        "forbidden",
        "Folio 拒绝访问（HTTP 403）：当前令牌无权向该任务上传附件，已停止且未更换身份重试。",
        403,
      ),
    };
  }
  if (response.status === 404) {
    cancelResponseBody(response);
    return {
      ok: false,
      error: new FolioExportError(
        "not_found",
        `未找到目标 Folio 任务 ${taskCheck.value} 或附件上传接口（HTTP 404）。`,
        404,
      ),
    };
  }
  if (response.status === 413) {
    cancelResponseBody(response);
    return {
      ok: false,
      error: new FolioExportError(
        "payload_too_large",
        "附件体积超出 Folio 服务端上限（HTTP 413）。HTML 草稿上限 2 MiB，单张图片上限 8 MiB。",
        413,
      ),
    };
  }
  if (!response.ok) {
    const detail = await readSafeErrorDetail(response, token);
    const suffix = detail ? `：${detail}` : "";
    return {
      ok: false,
      error: new FolioExportError(
        "server_error",
        `Folio 附件上传失败（HTTP ${response.status}）${suffix}`,
        response.status,
      ),
    };
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch {
    return {
      ok: false,
      error: new FolioExportError(
        "server_error",
        "Folio 附件上传响应无法解析为 JSON，请检查 Folio 服务版本。",
        response.status,
      ),
    };
  }

  const record =
    json && typeof json === "object" && !Array.isArray(json)
      ? (json as Record<string, unknown>)
      : null;
  const attachmentObj =
    record?.attachment && typeof record.attachment === "object" && !Array.isArray(record.attachment)
      ? (record.attachment as Record<string, unknown>)
      : record;

  const rawId = typeof attachmentObj?.id === "string" ? attachmentObj.id.trim() : "";
  if (!rawId) {
    return {
      ok: false,
      error: new FolioExportError(
        "server_error",
        "Folio 响应缺少附件编号（attachment.id），请确认附件是否已入库。",
        response.status,
      ),
    };
  }

  const returnedFilename =
    typeof attachmentObj?.filename === "string" && attachmentObj.filename.trim()
      ? redactFolioSecrets(attachmentObj.filename.trim(), token)
      : input.payload.filename;
  const returnedBytes =
    typeof attachmentObj?.sizeBytes === "number" &&
    Number.isFinite(attachmentObj.sizeBytes) &&
    attachmentObj.sizeBytes > 0
      ? Math.round(attachmentObj.sizeBytes)
      : input.payload.bytes.byteLength;

  return {
    ok: true,
    result: {
      taskId: taskCheck.value,
      attachmentId: redactFolioSecrets(rawId, token),
      filename: returnedFilename,
      mimeType: input.payload.mimeType,
      byteLength: returnedBytes,
      kind: input.payload.kind,
      ...(input.version !== undefined ? { version: input.version } : {}),
      ...(input.assetId !== undefined ? { assetId: input.assetId } : {}),
      ...(input.payload.inlinedAssetCount !== undefined
        ? { inlinedAssetCount: input.payload.inlinedAssetCount }
        : {}),
    },
  };
}
