#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Install-time Canvas settings migration and rollback for the merged Folio plugin.
 *
 * This is a pure-Node, dependency-free local command. It is invoked explicitly by the
 * deployment agent on the target daemon host after the old Canvas and old Folio writers
 * have been stopped and their exit/settled writes were verified. It never starts, stops,
 * enables, disables, installs, updates, or removes plugin slots; it only reads/atomically
 * updates the protected host settings documents under the explicit Paseo home.
 */

const MAX_SETTINGS_BYTES = 256 * 1024;
const SETTINGS_RELATIVE = path.join("plugin-settings");
const BACKUP_RELATIVE = path.join("folio-data", "canvas-settings-migration");
const CURRENT_CANVAS_KEYS = ["enabled", "enableAgentTools", "allowFolioStageAgents", "storageDir"];
const LEGACY_FOLIO_CANVAS_KEYS = new Set([
  ...CURRENT_CANVAS_KEYS,
  "mode",
  "takeoverCompletedAt",
  "takeoverSourceRevision",
  "takeoverSourceKind",
  "takeoverSourcePath",
  "takeoverChallengeId",
  "takeoverOperatorChecked",
  "takeoverOperatorConfirmedAbsence",
]);
const LEGACY_CANVAS_KEYS = new Set(["enableAgentTools", "allowFolioStageAgents", "storageDir"]);
const RUNTIME_ROLES = new Set(["canvas-writer", "canvas-retirement", "folio", "other"]);
const RUNTIME_ID = /^[a-z][a-z0-9_-]*$/;
const ROLLBACK_KINDS = new Set(["git-ref", "local-artifact"]);
const STOP_PHASES = new Set(["migration", "rollback-trial", "rollback-old-writable"]);
const STOP_METHOD = "verified-exit-and-settled-writes";

export class MigrationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MigrationError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new MigrationError(code, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sha256(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function nowIso(runtime) {
  return runtime.now().toISOString();
}

function normalizePosixPlatform(platform) {
  return platform === "win32" ? "win32" : "posix";
}

function platformPath(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function samePath(left, right, platform) {
  if (platform === "win32") {
    return platformPath(platform).resolve(left).toLowerCase() === platformPath(platform).resolve(right).toLowerCase();
  }
  return path.resolve(left) === path.resolve(right);
}

function isWindowsAbsolute(raw) {
  return /^[A-Za-z]:[\\/]/.test(raw);
}

function isUnc(raw) {
  return /^(?:\\\\|\/\/)/.test(raw);
}

/** Pure syntax validation for a Canvas storage directory value. */
export function validateStorageDirSyntax(raw, platform = "posix") {
  if (typeof raw !== "string") {
    return { ok: false, message: "存储目录必须是字符串。" };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, normalized: "", isCustom: false };
  if (trimmed.includes("\0")) return { ok: false, message: "存储目录不能包含空字符。" };
  if (isUnc(trimmed)) return { ok: false, message: "不支持 UNC 网络路径作为画布存储目录。" };
  if (platform === "posix" && trimmed.includes("\\")) {
    return { ok: false, message: "POSIX 存储目录不能包含反斜杠。" };
  }
  const rawSegments = trimmed.split(platform === "win32" ? /[\\/]/ : "/").filter(Boolean);
  for (const segment of rawSegments) {
    if (segment === "..") {
      return { ok: false, message: "存储目录不能包含 `..` 路径段。" };
    }
    if (segment.toLowerCase() === ".git") {
      return { ok: false, message: "存储目录不能位于 Git 检出目录。" };
    }
  }
  if (platform === "win32") {
    if (!isWindowsAbsolute(trimmed)) {
      return { ok: false, message: "Windows 存储目录必须是带盘符的绝对路径。" };
    }
    if (/^[A-Za-z]:[\\/]*$/.test(trimmed)) {
      return { ok: false, message: "不能使用盘符根目录作为画布存储目录。" };
    }
    const rest = trimmed.slice(2);
    if (rest.split(/[\\/]+/).some((segment) => segment &&
        (/[<>:"|?*]|[. ]$/.test(segment) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)))) {
      return { ok: false, message: "Windows 存储目录不能包含设备名、备用数据流或路径别名。" };
    }
  } else {
    if (!trimmed.startsWith("/")) {
      return { ok: false, message: "POSIX 存储目录必须是以 `/` 开头的绝对路径。" };
    }
    if (/^\/+$/.test(trimmed)) {
      return { ok: false, message: "不能使用系统根目录作为画布存储目录。" };
    }
  }
  const pathApi = platformPath(platform);
  let normalized = pathApi.normalize(trimmed);
  if (normalized === pathApi.parse(normalized).root) return { ok: false, message: "不能使用系统根目录作为画布存储目录。" };
  if (platform === "win32") {
    normalized = normalized.replace(/[\\/]+$/, "");
    if (!normalized || /^[A-Za-z]:$/.test(normalized)) {
      return { ok: false, message: "不能使用盘符根目录作为画布存储目录。" };
    }
  } else {
    normalized = normalized.replace(/\/+$/, "");
    if (!normalized) return { ok: false, message: "不能使用系统根目录作为画布存储目录。" };
  }
  const segments = normalized.split(platform === "win32" ? /[\\/]/ : "/").filter(Boolean);
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      return { ok: false, message: "存储目录不能包含 `.` 或 `..` 路径段。" };
    }
    if (segment.toLowerCase() === ".git") {
      return { ok: false, message: "存储目录不能位于 Git 检出目录。" };
    }
  }
  return { ok: true, normalized, isCustom: true };
}

/** Pure schema-equivalent validation of the ordinary Folio settings values (v11 shape). */
export function validateFolioSettingsValues(values) {
  if (!isPlainObject(values)) return { ok: false, message: "Folio 设置 values 必须是对象。" };
  if (!isJsonSafe(values)) return { ok: false, message: "Folio 设置必须只包含纯 JSON 值。" };
  const keys = Object.keys(values);
  if (keys.length === 0) return { ok: true };
  if (typeof values.url !== "undefined" && typeof values.url !== "string") {
    return { ok: false, message: "Folio 设置 url 类型无效。" };
  }
  if (typeof values.healthUrl !== "undefined" && typeof values.healthUrl !== "string") {
    return { ok: false, message: "Folio 设置 healthUrl 类型无效。" };
  }
  if (typeof values.token !== "undefined" && typeof values.token !== "string") {
    return { ok: false, message: "Folio 设置 token 类型无效。" };
  }
  if (typeof values.enableAgentTools !== "undefined" && typeof values.enableAgentTools !== "boolean") {
    return { ok: false, message: "Folio 设置 enableAgentTools 类型无效。" };
  }
  if (typeof values.templateShortcuts !== "undefined") {
    if (!Array.isArray(values.templateShortcuts)) {
      return { ok: false, message: "Folio 设置 templateShortcuts 必须是数组。" };
    }
    for (const entry of values.templateShortcuts) {
      const checked = validateTemplateShortcutShape(entry);
      if (!checked.ok) return checked;
    }
  }
  if (!Object.prototype.hasOwnProperty.call(values, "canvas")) {
    return { ok: false, message: "Folio 设置缺少完整的 canvas 配置。" };
  }
  return validateCanvasBlockExact(values.canvas);
}

function validateTemplateShortcutShape(entry) {
  if (!isPlainObject(entry)) return { ok: false, message: "templateShortcuts 条目必须是对象。" };
  if (typeof entry.id !== "string" || typeof entry.toolName !== "string" || typeof entry.templateId !== "string") {
    return { ok: false, message: "templateShortcuts 条目缺少必需的字符串字段。" };
  }
  for (const field of ["templateName", "triggerHint", "slashCommand", "defaultProjectId"]) {
    if (typeof entry[field] !== "undefined" && typeof entry[field] !== "string") {
      return { ok: false, message: `templateShortcuts 字段 ${field} 类型无效。` };
    }
  }
  for (const field of ["enabled", "autoStart"]) {
    if (typeof entry[field] !== "undefined" && typeof entry[field] !== "boolean") {
      return { ok: false, message: `templateShortcuts 字段 ${field} 类型无效。` };
    }
  }
  return { ok: true };
}

function validateCanvasBlockExact(canvas) {
  if (!isPlainObject(canvas)) return { ok: false, message: "canvas 必须是完整四字段对象。" };
  const keys = Object.keys(canvas);
  if (keys.length !== CURRENT_CANVAS_KEYS.length || !CURRENT_CANVAS_KEYS.every((key) => keys.includes(key))) {
    return { ok: false, message: "canvas 必须恰好包含 enabled、enableAgentTools、allowFolioStageAgents、storageDir 四字段。" };
  }
  for (const key of ["enabled", "enableAgentTools", "allowFolioStageAgents"]) {
    if (typeof canvas[key] !== "boolean") {
      return { ok: false, message: `canvas.${key} 必须是布尔值。` };
    }
  }
  if (typeof canvas.storageDir !== "string") {
    return { ok: false, message: "canvas.storageDir 必须是字符串。" };
  }
  return { ok: true };
}

function isJsonSafe(value) {
  if (value === null) return true;
  if (typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJsonSafe(item));
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (!isJsonSafe(value[key])) return false;
    }
    return true;
  }
  return false;
}

/** Tolerant validation for an existing Folio document that may still hold a pre-v11 canvas block. */
function validateLegacyFolioInputValues(values) {
  if (!isPlainObject(values)) fail("invalid_folio_settings", "Folio 设置的 values 必须是对象。");
  if (!isJsonSafe(values)) fail("invalid_folio_settings", "Folio 设置必须只包含纯 JSON 值。");
  const cleaned = { ...values };
  const canvas = cleaned.canvas;
  delete cleaned.canvas;
  const noCanvasCheck = validateFolioSettingsValues({ ...cleaned, canvas: { enabled: true, enableAgentTools: true, allowFolioStageAgents: true, storageDir: "" } });
  if (!noCanvasCheck.ok) fail("invalid_folio_settings", noCanvasCheck.message);
  if (!Object.prototype.hasOwnProperty.call(values, "canvas")) return;
  if (!isPlainObject(canvas)) fail("invalid_folio_settings", "Folio 的 canvas 配置损坏或为 null。");
  for (const key of Object.keys(canvas)) {
    if (!LEGACY_FOLIO_CANVAS_KEYS.has(key)) {
      fail("invalid_folio_settings", `Folio 的 canvas 配置含未知字段：${key}`);
    }
  }
  if (typeof canvas.mode !== "undefined" && !["unconfigured", "active", "disabled"].includes(canvas.mode)) {
    fail("invalid_folio_settings", "Folio 的旧 canvas.mode 值无效。");
  }
  for (const key of ["enabled", "enableAgentTools", "allowFolioStageAgents", "takeoverOperatorChecked", "takeoverOperatorConfirmedAbsence"]) {
    if (typeof canvas[key] !== "undefined" && typeof canvas[key] !== "boolean") {
      fail("invalid_folio_settings", `Folio 的 canvas.${key} 类型无效。`);
    }
  }
  if (typeof canvas.storageDir !== "undefined" && typeof canvas.storageDir !== "string") {
    fail("invalid_folio_settings", "Folio 的 canvas.storageDir 类型无效。");
  }
  if (typeof canvas.takeoverSourceKind !== "undefined" && !["new_install", "directory", "managed"].includes(canvas.takeoverSourceKind)) {
    fail("invalid_folio_settings", "Folio 的 canvas.takeoverSourceKind 类型无效。");
  }
  for (const key of ["takeoverCompletedAt", "takeoverSourceRevision", "takeoverSourcePath", "takeoverChallengeId"]) {
    if (typeof canvas[key] !== "undefined" && typeof canvas[key] !== "string") {
      fail("invalid_folio_settings", `Folio 的 canvas.${key} 类型无效。`);
    }
  }
}

/** Legacy standalone Canvas settings schema (v1: enableAgentTools, allowFolioStageAgents, storageDir). */
export function validateLegacyCanvasSettingsValues(values) {
  if (!isPlainObject(values)) return { ok: false, message: "旧 Canvas 设置 values 必须是对象。" };
  if (!isJsonSafe(values)) return { ok: false, message: "旧 Canvas 设置必须只包含纯 JSON 值。" };
  for (const key of Object.keys(values)) {
    if (!LEGACY_CANVAS_KEYS.has(key)) {
      return { ok: false, message: `旧 Canvas 设置含未知字段：${key}` };
    }
  }
  for (const key of ["enableAgentTools", "allowFolioStageAgents"]) {
    if (typeof values[key] !== "undefined" && typeof values[key] !== "boolean") {
      return { ok: false, message: `旧 Canvas 设置 ${key} 必须是布尔值。` };
    }
  }
  if (typeof values.storageDir !== "undefined" && typeof values.storageDir !== "string") {
    return { ok: false, message: "旧 Canvas 设置 storageDir 必须是字符串。" };
  }
  return {
    ok: true,
    values: {
      enableAgentTools: typeof values.enableAgentTools === "boolean" ? values.enableAgentTools : true,
      allowFolioStageAgents: typeof values.allowFolioStageAgents === "boolean" ? values.allowFolioStageAgents : true,
      storageDir: typeof values.storageDir === "string" ? values.storageDir : "",
    },
  };
}

/** Legacy old Folio schema (pre-merge a14e7194) has no canvas key. */
export function validatePremergeFolioSettingsValues(values) {
  if (!isPlainObject(values) || !isJsonSafe(values)) {
    return { ok: false, message: "旧 Folio 设置 values 必须是纯 JSON 对象。" };
  }
  if (typeof values.url !== "undefined" && typeof values.url !== "string") {
    return { ok: false, message: "旧 Folio 设置 url 类型无效。" };
  }
  if (typeof values.healthUrl !== "undefined" && typeof values.healthUrl !== "string") {
    return { ok: false, message: "旧 Folio 设置 healthUrl 类型无效。" };
  }
  if (typeof values.token !== "undefined" && typeof values.token !== "string") {
    return { ok: false, message: "旧 Folio 设置 token 类型无效。" };
  }
  if (typeof values.enableAgentTools !== "undefined" && typeof values.enableAgentTools !== "boolean") {
    return { ok: false, message: "旧 Folio 设置 enableAgentTools 类型无效。" };
  }
  if (typeof values.templateShortcuts !== "undefined") {
    if (!Array.isArray(values.templateShortcuts)) {
      return { ok: false, message: "旧 Folio 设置 templateShortcuts 必须是数组。" };
    }
    for (const entry of values.templateShortcuts) {
      const checked = validateTemplateShortcutShape(entry);
      if (!checked.ok) return checked;
    }
  }
  return { ok: true };
}

/** Legacy takeover-era Folio schema (5d35b83b) with optional mode/enable fields. */
export function validateLegacyTakeoverFolioSettingsValues(values) {
  const base = validatePremergeFolioSettingsValues(values);
  if (!base.ok) return base;
  if (typeof values.canvas === "undefined") return { ok: true };
  if (!isPlainObject(values.canvas) || !isJsonSafe(values.canvas)) {
    return { ok: false, message: "旧 Folio canvas 配置类型无效。" };
  }
  const canvas = values.canvas;
  if (typeof canvas.mode !== "undefined" && !["unconfigured", "active", "disabled"].includes(canvas.mode)) {
    return { ok: false, message: "旧 Folio canvas.mode 无效。" };
  }
  for (const key of ["enableAgentTools", "allowFolioStageAgents", "enabled", "takeoverOperatorChecked", "takeoverOperatorConfirmedAbsence"]) {
    if (typeof canvas[key] !== "undefined" && typeof canvas[key] !== "boolean") {
      return { ok: false, message: `旧 Folio canvas.${key} 类型无效。` };
    }
  }
  if (typeof canvas.storageDir !== "undefined" && typeof canvas.storageDir !== "string") {
    return { ok: false, message: "旧 Folio canvas.storageDir 类型无效。" };
  }
  return { ok: true };
}

function parseEnvelope(raw, label) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail("invalid_json", `${label} 不是有效的 JSON。`);
  }
  if (!isPlainObject(parsed)) fail("invalid_envelope", `${label} 的 envelope 必须是对象。`);
  if (parsed.version !== 1) fail("invalid_envelope", `${label} 的 envelope version 必须为 1。`);
  if (!isPlainObject(parsed.values)) fail("invalid_envelope", `${label} 的 envelope values 必须是对象。`);
  return parsed;
}

/** Minimal JSON span scanner; preserves every byte outside the edited canvas value. */
function scanJson(text) {
  let index = 0;
  const skipWs = () => {
    while (index < text.length && /[\t\n\r ]/.test(text[index])) index += 1;
  };
  const parseString = () => {
    const start = index;
    if (text[index] !== '"') throw new Error("expected string");
    index += 1;
    while (index < text.length) {
      const char = text[index];
      index += 1;
      if (char === "\\") {
        if (index >= text.length) throw new Error("unterminated escape");
        index += 1;
      } else if (char === '"') {
        return { start, end: index, value: JSON.parse(text.slice(start, index)) };
      }
    }
    throw new Error("unterminated string");
  };
  const parseValue = () => {
    skipWs();
    const char = text[index];
    if (char === "{") return parseObject();
    if (char === "[") {
      const start = index;
      index += 1;
      skipWs();
      if (text[index] === "]") {
        index += 1;
        return { start, end: index, type: "array" };
      }
      for (;;) {
        parseValue();
        skipWs();
        if (text[index] === ",") {
          index += 1;
          continue;
        }
        if (text[index] === "]") {
          index += 1;
          return { start, end: index, type: "array" };
        }
        throw new Error("invalid array");
      }
    }
    if (char === '"') {
      const str = parseString();
      return { start: str.start, end: str.end, type: "string", value: str.value };
    }
    const start = index;
    while (index < text.length && !/[\s,\]}]/.test(text[index])) index += 1;
    if (start === index) throw new Error("invalid value");
    return { start, end: index, type: "primitive", value: JSON.parse(text.slice(start, index)) };
  };
  const parseObject = () => {
    const start = index;
    index += 1;
    const properties = [];
    skipWs();
    if (text[index] === "}") {
      index += 1;
      return { start, end: index, type: "object", properties };
    }
    for (;;) {
      skipWs();
      const key = parseString();
      skipWs();
      if (text[index] !== ":") throw new Error("invalid object");
      index += 1;
      const value = parseValue();
      properties.push({ key: key.value, keyStart: key.start, keyEnd: key.end, valueStart: value.start, valueEnd: value.end, value });
      skipWs();
      if (text[index] === ",") {
        index += 1;
        continue;
      }
      if (text[index] === "}") {
        index += 1;
        return { start, end: index, type: "object", properties };
      }
      throw new Error("invalid object");
    }
  };
  skipWs();
  const root = parseValue();
  skipWs();
  if (index !== text.length) throw new Error("trailing json");
  return root;
}

function findProperty(objectNode, key) {
  return objectNode.properties.find((entry) => entry.key === key) ?? null;
}

function replaceOrInsertFolioCanvas(raw, canvasBlock) {
  let root;
  try {
    root = scanJson(raw);
  } catch {
    fail("invalid_json", "Folio 设置 JSON 结构无法定位 values.canvas。");
  }
  if (root.type !== "object") fail("invalid_envelope", "Folio 设置 envelope 必须是对象。");
  const valuesProp = findProperty(root, "values");
  if (!valuesProp || valuesProp.value.type !== "object") fail("invalid_envelope", "Folio 设置缺少 values 对象。");
  const valuesNode = valuesProp.value;
  const canvasProp = findProperty(valuesNode, "canvas");
  const serialized = JSON.stringify(canvasBlock);
  if (canvasProp) {
    return raw.slice(0, canvasProp.valueStart) + serialized + raw.slice(canvasProp.valueEnd);
  }
  const closeBrace = valuesNode.end - 1;
  return raw.slice(0, closeBrace) + `${valuesNode.properties.length ? "," : ""}"canvas":${serialized}` + raw.slice(closeBrace);
}

function removeFolioCanvas(raw) {
  let root;
  try {
    root = scanJson(raw);
  } catch {
    fail("invalid_json", "Folio 设置 JSON 结构无法定位 values.canvas。");
  }
  if (root.type !== "object") fail("invalid_envelope", "Folio 设置 envelope 必须是对象。");
  const valuesProp = findProperty(root, "values");
  if (!valuesProp || valuesProp.value.type !== "object") fail("invalid_envelope", "Folio 设置缺少 values 对象。");
  const valuesNode = valuesProp.value;
  const props = valuesNode.properties;
  const canvasIndex = props.findIndex((entry) => entry.key === "canvas");
  if (canvasIndex < 0) return { raw, removed: false };
  let start;
  let end;
  if (props.length === 1) {
    start = props[0].keyStart;
    end = props[0].valueEnd;
  } else if (canvasIndex === props.length - 1) {
    start = props[canvasIndex - 1].valueEnd;
    end = props[canvasIndex].valueEnd;
  } else {
    start = props[canvasIndex].keyStart;
    end = props[canvasIndex + 1].keyStart;
  }
  return { raw: raw.slice(0, start) + raw.slice(end), removed: true };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function effectiveRootFor(home, storageDir, platform) {
  const pathApi = platformPath(platform);
  if (storageDir === "") return pathApi.join(home, "canvas-data");
  return storageDir;
}

function normalizeRootForCompare(root, platform) {
  const pathApi = platformPath(platform);
  const normalized = pathApi.normalize(root).replace(/[\\/]+$/, "");
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** Validate a storage root against the real filesystem: no symlink/junction, no .git, directory. */
async function validateStorageRootOnDisk(root, platform, runtime, label) {
  if (platform !== runtime.actualPlatform || runtime.skipFsPlatformCheck) return;
  const pathApi = platformPath(platform);
  const normalized = pathApi.normalize(root);
  const { root: fsRoot } = pathApi.parse(normalized);
  const segments = normalized.slice(fsRoot.length).split(/[\\/]/).filter(Boolean);
  for (const segment of segments) {
    if (segment.toLowerCase() === ".git") {
      fail("invalid_storage_dir", `${label} 不能位于 Git 检出目录。`);
    }
  }
  let current = fsRoot;
  for (const segment of segments) {
    current = pathApi.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") break;
      fail("invalid_storage_dir", `${label} 无法检查：${error instanceof Error ? error.message : String(error)}`);
    }
    if (stat.isSymbolicLink()) {
      fail("invalid_storage_dir", `${label} 不能包含符号链接或 junction。`);
    }
    if (!stat.isDirectory()) {
      fail("invalid_storage_dir", `${label} 必须是目录路径，现有路径段不是目录。`);
    }
    let gitStat;
    try {
      gitStat = await fs.lstat(pathApi.join(current, ".git"));
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") gitStat = null;
      else fail("invalid_storage_dir", `${label} 无法检查 Git 检出标记。`);
    }
    if (gitStat) {
      fail("invalid_storage_dir", `${label} 位于 Git 检出目录（存在 .git 文件或目录）。`);
    }
  }
}

function assertPosixPrivateStat(stat, kind, label, runtime) {
  if (runtime.platform !== "posix") return;
  if (runtime.uid === null || runtime.uid === undefined) {
    fail("unsupported_os", "无法取得当前 POSIX 用户 ID。");
  }
  if (stat.uid !== runtime.uid) {
    fail("unsafe_owner", `${label} 不属于当前 OS 用户。`);
  }
  const mode = stat.mode & 0o777;
  if (kind === "file" && mode !== 0o600) {
    fail("unsafe_mode", `${label} 必须为 0600（当前为 0${mode.toString(8)}）。`);
  }
  if (kind === "dir" && (mode & 0o022) !== 0) {
    fail("unsafe_mode", `${label} 目录不能允许组或其他用户写入。`);
  }
}

/** Verify a Windows ACL result from the local authorized path; Node POSIX modes are never used. */
export function validateWindowsAclResult(target, acl) {
  if (!isWindowsAbsolute(target) || isUnc(target)) {
    fail("invalid_acl_path", "Windows ACL 校验只接受本机带盘符的绝对路径。");
  }
  if (!isPlainObject(acl) || typeof acl.currentUser !== "string" || typeof acl.owner !== "string" || !Array.isArray(acl.rules)) {
    fail("acl_unverified", "无法读取 Windows ACL 结果。");
  }
  const normalizeIdentity = (value) => value.trim().toLowerCase();
  const currentUser = normalizeIdentity(acl.currentUser);
  const allowed = new Set([
    currentUser,
    "nt authority\\system",
    "builtin\\administrators",
    "c:\\windows\\system32\\system",
  ]);
  const owner = normalizeIdentity(acl.owner);
  if (!allowed.has(owner)) {
    fail("unsafe_acl", "Windows ACL owner 不是当前用户、SYSTEM 或 Administrators。");
  }
  let currentUserCanWrite = false;
  for (const rule of acl.rules) {
    if (!isPlainObject(rule) || typeof rule.identity !== "string" || typeof rule.type !== "string" || typeof rule.rights !== "string") {
      fail("acl_unverified", "Windows ACL 规则结构无效。");
    }
    if (rule.type.toLowerCase() !== "allow") {
      fail("unsafe_acl", "Windows ACL 不得包含拒绝或非 allow 规则。");
    }
    const identity = normalizeIdentity(rule.identity);
    if (!allowed.has(identity)) {
      fail("unsafe_acl", `Windows ACL 包含未授权的 principal：${rule.identity}`);
    }
    if (identity === currentUser && /fullcontrol|modify|write/i.test(rule.rights)) {
      currentUserCanWrite = true;
    }
  }
  if (!currentUserCanWrite) {
    fail("unsafe_acl", "当前 Windows 用户没有设置文件所需的写权限。");
  }
}

async function runProcess(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      env: options.env ?? process.env,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new MigrationError("acl_timeout", "Windows ACL 检查超时。"));
    }, options.timeoutMs ?? 15000);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.length > 256 * 1024) {
        clearTimeout(timer);
        child.kill();
        reject(new MigrationError("acl_too_large", "Windows ACL 检查输出超出上限。"));
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new MigrationError("acl_unavailable", `无法执行 Windows ACL 检查：${error.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new MigrationError("acl_unavailable", `Windows ACL 检查失败（exit ${code}）：${stderr.trim().slice(0, 200)}`));
        return;
      }
      resolve(stdout);
    });
  });
}

async function defaultWindowsAcl(target) {
  if (process.platform !== "win32") {
    fail("unsupported_platform", "Windows ACL 检查必须在目标 Windows 主机的本机终端执行。");
  }
  if (!isWindowsAbsolute(target) || isUnc(target)) {
    fail("invalid_acl_path", "Windows ACL 检查只接受本机带盘符的绝对路径。");
  }
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isWindowsAbsolute(systemRoot)) fail("acl_unavailable", "无法核实 Windows 本机 PowerShell 路径。");
  const script =
    "$ErrorActionPreference='Stop';" +
    "$p=$env:PASEO_CANVAS_ACL_TARGET;" +
    "$acl=Get-Acl -LiteralPath $p;" +
    "$me=[System.Security.Principal.WindowsIdentity]::GetCurrent();" +
    "$rules=@($acl.Access | ForEach-Object { [pscustomobject]@{ identity=$_.IdentityReference.Value; type=$_.AccessControlType.ToString(); rights=$_.FileSystemRights.ToString(); inherited=$_.IsInherited } });" +
    "[pscustomobject]@{ owner=$acl.Owner; currentUser=$me.Name; rules=$rules } | ConvertTo-Json -Depth 5 -Compress";
  const stdout = await runProcess(
    path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
    { env: { SystemRoot: systemRoot, PASEO_CANVAS_ACL_TARGET: target } },
  );
  let parsed;
  try {
    parsed = JSON.parse(stdout.replace(/^\uFEFF/, ""));
  } catch {
    fail("acl_unverified", "Windows ACL 检查返回了无效结果。");
  }
  validateWindowsAclResult(target, parsed);
  return parsed;
}

function resolveRuntime(overrides = {}) {
  const actualPlatform = normalizePosixPlatform(process.platform);
  const platform = overwritePlatform(overrides.platform, actualPlatform);
  return {
    platform,
    actualPlatform,
    uid: overwritesUid(overrides)
      ? overrides.uid
      : typeof process.getuid === "function"
        ? process.getuid()
        : null,
    homedir: typeof overrides.homedir === "string" ? overrides.homedir : os.homedir(),
    now: typeof overrides.now === "function" ? overrides.now : () => new Date(),
    getWindowsAcl: typeof overrides.getWindowsAcl === "function" ? overrides.getWindowsAcl : defaultWindowsAcl,
    beforeCommit: typeof overrides.beforeCommit === "function" ? overrides.beforeCommit : async () => {},
    skipFsPlatformCheck: Boolean(overrides.skipFsPlatformCheck),
  };
}

function overwritePlatform(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (value !== "posix" && value !== "win32") fail("invalid_platform", "不支持的平台。");
  return value;
}

function overwritesUid(overrides) {
  return Object.prototype.hasOwnProperty.call(overrides, "uid");
}

async function verifyWindowsAclFor(target, runtime) {
  const acl = await runtime.getWindowsAcl(target);
  validateWindowsAclResult(target, acl);
  return acl;
}

async function validateExplicitHome(paseoHome, runtime) {
  if (typeof paseoHome !== "string" || !paseoHome.trim()) {
    fail("invalid_home", "必须通过 --home 提供显式 Paseo home 绝对路径。");
  }
  if (paseoHome.includes("\0")) fail("invalid_home", "home 路径含空字符。");
  const platform = runtime.platform;
  const pathApi = platformPath(platform);
  if (isUnc(paseoHome) || !pathApi.isAbsolute(paseoHome)) {
    fail("invalid_home", "Paseo home 必须是本机绝对路径（拒绝 UNC/相对路径）。");
  }
  if (platform === "win32" && !isWindowsAbsolute(paseoHome)) {
    fail("invalid_home", "Windows home 必须是带盘符的本机绝对路径。");
  }
  if (typeof runtime.homedir !== "string" || !runtime.homedir.trim()) {
    fail("invalid_os_home", "无法从真实 OS 取得用户 home。");
  }
  if (!platformPath(platform).isAbsolute(runtime.homedir)) {
    fail("invalid_os_home", "真实 OS 用户 home 必须是绝对路径。");
  }
  let resolved;
  try {
    resolved = await fs.realpath(paseoHome);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      fail("invalid_home", "显式 Paseo home 不存在。");
    }
    fail("invalid_home", "无法读取显式 Paseo home。");
  }
  const expected = platform === "win32" ? path.win32.normalize(paseoHome) : path.posix.normalize(paseoHome);
  if (platform === "win32" ? resolved.toLowerCase() !== expected.toLowerCase() : resolved !== expected) {
    fail("invalid_home", "Paseo home 真实路径与给定路径不一致（存在符号链接/junction 或路径别名）。");
  }
  let stat;
  try {
    stat = await fs.lstat(resolved);
  } catch {
    fail("invalid_home", "无法检查显式 Paseo home。");
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fail("invalid_home", "显式 Paseo home 必须是真实目录。");
  }
  if (platform === "posix") {
    assertPosixPrivateStat(stat, "dir", "Paseo home", runtime);
  } else {
    await verifyWindowsAclFor(resolved, runtime);
  }
  await validateStorageRootOnDisk(resolved, platform, runtime, "Paseo home");
  return { home: resolved, rendered: resolved };
}

function relativeWithin(base, target) {
  const relative = path.relative(base, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return relative;
}

async function assertExistingAncestorsSafe(target, home, runtime) {
  const relative = relativeWithin(home, target);
  if (relative === null) {
    fail("invalid_path", "受保护设置路径必须位于显式 Paseo home 下。");
  }
  const segments = relative.split(path.sep).filter(Boolean);
  let current = home;
  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return;
      fail("settings_unreadable", `无法检查设置父目录：${current}`);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      fail("unsafe_path", "设置父路径不能是符号链接/junction 或非目录。");
    }
    if (runtime.platform === "posix") {
      assertPosixPrivateStat(stat, "dir", `设置父目录 ${current}`, runtime);
    } else {
      await verifyWindowsAclFor(current, runtime);
    }
  }
}

async function ensureDirectoryChainForWrite(baseHome, targetDir, runtime) {
  const relative = relativeWithin(baseHome, targetDir);
  if (relative === null) fail("invalid_path", "目标目录必须位于显式 Paseo home 下。");
  const segments = relative.split(path.sep).filter(Boolean);
  let current = baseHome;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat = null;
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
        fail("settings_unwritable", `无法检查目录：${current}`);
      }
    }
    if (!stat) {
      try {
        await fs.mkdir(current, { mode: 0o700 });
      } catch (error) {
        if (!(error && typeof error === "object" && "code" in error && error.code === "EEXIST")) {
          fail("settings_unwritable", `无法创建受保护目录：${current}`);
        }
      }
      try {
        stat = await fs.lstat(current);
      } catch {
        fail("settings_unwritable", `无法验证新建目录：${current}`);
      }
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      fail("unsafe_path", "设置目录不能是符号链接/junction 或非目录。");
    }
    if (runtime.platform === "posix") {
      assertPosixPrivateStat(stat, "dir", `目录 ${current}`, runtime);
    } else {
      await verifyWindowsAclFor(current, runtime);
    }
  }
}

async function readProtectedFile(filePath, home, runtime, options = {}) {
  const label = options.label ?? "settings";
  const maxBytes = options.maxBytes ?? MAX_SETTINGS_BYTES;
  await assertExistingAncestorsSafe(filePath, home, runtime);
  let listing;
  try {
    listing = await fs.lstat(filePath);
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { exists: false, raw: null, digest: null };
    }
    fail("settings_unreadable", `${label} 不可读（不是确证的 ENOENT）。`);
  }
  if (listing.isSymbolicLink() || !listing.isFile()) {
    fail("unsafe_settings_file", `${label} 必须是普通文件，不能是符号链接/junction 或非普通文件。`);
  }
  if (listing.nlink !== 1) {
    fail("unsafe_settings_file", `${label} 不能是硬链接文件。`);
  }
  if (listing.size > maxBytes) {
    fail("settings_too_large", `${label} 超过 ${maxBytes} 字节上限。`);
  }
  if (runtime.platform === "posix") {
    assertPosixPrivateStat(listing, "file", label, runtime);
  } else {
    await verifyWindowsAclFor(filePath, runtime);
  }
  let handle;
  try {
    handle = await fs.open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { exists: false, raw: null, digest: null };
    }
    fail("settings_unreadable", `${label} 无法打开。`);
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > maxBytes || opened.ino !== listing.ino || opened.dev !== listing.dev) {
      fail("unsafe_settings_file", `${label} 在检查与打开之间发生变化。`);
    }
    const buffer = Buffer.alloc(opened.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== opened.size || bytesRead > maxBytes) {
      fail("unsafe_settings_file", `${label} 在读取期间发生变化或超出上限。`);
    }
    const bytes = buffer.subarray(0, bytesRead);
    let raw;
    try {
      raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      fail("invalid_utf8", `${label} 不是严格 UTF-8。`);
    }
    if (raw.includes("\0")) fail("invalid_content", `${label} 包含 NUL。`);
    return { exists: true, raw, digest: sha256(bytes), stat: opened };
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readRecordFile(recordPath, home, runtime) {
  if (!path.isAbsolute(recordPath)) fail("invalid_record", "--record 必须是绝对路径。");
  const { exists, raw, digest } = await readProtectedFile(recordPath, home, runtime, { label: "部署记录" });
  if (!exists) fail("invalid_record", "部署记录文件不存在。");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail("invalid_record", "部署记录不是有效的 JSON。");
  }
  return { record: parsed, digest };
}

async function readManifestFile(manifestPath, home, runtime) {
  if (typeof manifestPath !== "string" || !path.isAbsolute(manifestPath)) {
    fail("invalid_manifest", "--manifest 必须是绝对路径。");
  }
  const { exists, raw } = await readProtectedFile(manifestPath, home, runtime, { label: "备份 manifest" });
  if (!exists) fail("invalid_manifest", "备份 manifest 不存在。");
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch {
    fail("invalid_manifest", "备份 manifest 不是有效 JSON。");
  }
  if (!isPlainObject(manifest) || manifest.version !== 1) fail("invalid_manifest", "备份 manifest 版本无效。");
  return { manifest, dir: path.dirname(manifestPath) };
}

async function writeProtectedAtomic(filePath, content, home, runtime, options = {}) {
  const label = options.label ?? "file";
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const maxBytes = options.maxBytes ?? MAX_SETTINGS_BYTES;
  if (bytes.length > maxBytes) fail("too_large", `${label} 超过 ${maxBytes} 字节上限。`);
  const dir = path.dirname(filePath);
  await ensureDirectoryChainForWrite(home, dir, runtime);
  const tempPath = path.join(dir, `.${path.basename(filePath)}.tmp-${crypto.randomUUID()}`);
  let handle = null;
  let ownsTemp = false;
  try {
    handle = await fs.open(tempPath, "wx", 0o600);
    ownsTemp = true;
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close();
    handle = null;
    const tempStat = await fs.lstat(tempPath);
    if (runtime.platform === "posix") assertPosixPrivateStat(tempStat, "file", `临时文件 ${label}`, runtime);
    else await verifyWindowsAclFor(tempPath, runtime);
    await runtime.beforeCommit(filePath);
    if (options.mustNotExist || options.compareDigest !== undefined) {
      const current = await readProtectedFile(filePath, home, runtime, { label, maxBytes });
      if (options.mustNotExist && current.exists) fail("write_conflict", `${label} 已存在，拒绝覆盖。`);
      if (options.compareDigest !== undefined && current.digest !== options.compareDigest) {
        fail("concurrent_change", `${label} 在检查后发生变化，拒绝覆盖。`);
      }
    }
    await fs.rename(tempPath, filePath);
    ownsTemp = false;
    if (runtime.platform === "posix") {
      const dirHandle = await fs.open(dir, fsConstants.O_RDONLY).catch(() => null);
      if (dirHandle) {
        await dirHandle.sync().catch(() => {});
        await dirHandle.close().catch(() => {});
      }
    }
    const digest = sha256(bytes);
    const readback = await readProtectedFile(filePath, home, runtime, { label, maxBytes });
    if (readback.digest !== digest) {
      fail("readback_mismatch", `${label} 写入后回读摘要不一致。`);
    }
    return { digest, bytes: bytes.length };
  } catch (error) {
    await handle?.close().catch(() => {});
    if (ownsTemp) await fs.unlink(tempPath).catch(() => {});
    throw error;
  }
}

function ensurePlainString(value, label, code = "invalid_record") {
  if (typeof value !== "string" || !value.trim()) fail(code, `${label} 必须是非空字符串。`);
  return value;
}

function validateRollbackEntries(rollback, runtimes, platform, options = {}) {
  if (!Array.isArray(rollback)) fail("invalid_record", "部署记录 rollback 必须是数组。");
  const byId = new Map();
  for (const entry of rollback) {
    if (!isPlainObject(entry)) fail("invalid_record", "rollback 条目必须是对象。");
    const id = ensurePlainString(entry.id, "rollback.id");
    if (!ROLLBACK_KINDS.has(entry.kind)) fail("invalid_record", "rollback.kind 必须是 git-ref 或 local-artifact。");
    ensurePlainString(entry.source, "rollback.source");
    ensurePlainString(entry.revision, "rollback.revision");
    ensurePlainString(entry.channel, "rollback.channel");
    if (entry.available !== true) fail("rollback_unavailable", `回退通道不可用：${id}`);
    if (typeof entry.canvasWriter !== "undefined" && typeof entry.canvasWriter !== "boolean") {
      fail("invalid_record", "rollback.canvasWriter 必须是布尔值。");
    }
    ensurePlainString(entry.artifactPath, "rollback.artifactPath");
    const pathApi = platformPath(platform);
    if (!pathApi.isAbsolute(entry.artifactPath) || isUnc(entry.artifactPath) || !/^[a-f0-9]{64}$/.test(entry.artifactSha256 ?? "")) {
      fail("rollback_unavailable", "回退必须有本机绝对构件路径及 SHA-256 校验值，不能只记录 Git ref 或受管目录。");
    }
    if (byId.has(id)) fail("invalid_record", `rollback.id 重复：${id}`);
    byId.set(id, entry);
  }
  if (options.requireForRuntimes) {
    for (const runtimeEntry of runtimes) {
      if (runtimeEntry.role === "other") continue;
      if (!byId.has(runtimeEntry.id)) {
        fail("rollback_unavailable", `部署记录缺少 ${runtimeEntry.id} 的已核回退通道。`);
      }
    }
  }
  return byId;
}

function validateDeploymentRecord(record, context) {
  const { home, platform, phase, confirmStopped } = context;
  if (!isPlainObject(record)) fail("invalid_record", "部署记录必须是对象。");
  if (record.version !== 1) fail("invalid_record", "部署记录 version 必须为 1。");
  const recordedHome = ensurePlainString(record.paseoHome, "record.paseoHome");
  if (!samePath(recordedHome, home, platform)) {
    fail("record_home_mismatch", "部署记录的 paseoHome 与 --home 不一致。");
  }
  ensurePlainString(record.recordedAt, "record.recordedAt");
  if (!Array.isArray(record.runtimes)) fail("invalid_record", "部署记录 runtimes 必须是数组。");
  const runtimes = [];
  const ids = new Set();
  for (const entry of record.runtimes) {
    if (!isPlainObject(entry)) fail("invalid_record", "runtimes 条目必须是对象。");
    const id = ensurePlainString(entry.id, "runtimes.id");
    if (!RUNTIME_ID.test(id) || ids.has(id)) fail("invalid_record", "runtimes.id 无效或重复。");
    ids.add(id);
    if (!Array.isArray(entry.legacyAliases) || entry.legacyAliases.some((alias) => typeof alias !== "string" || !RUNTIME_ID.test(alias))) {
      fail("invalid_record", `runtimes.${id}.legacyAliases 必须是有效的插件槽 ID 数组。`);
    }
    if (!RUNTIME_ROLES.has(entry.role)) fail("invalid_record", `runtimes.${id}.role 无效。`);
    ensurePlainString(entry.source, `runtimes.${id}.source`);
    ensurePlainString(entry.revision, `runtimes.${id}.revision`);
    if (typeof entry.enabledBeforeDisable !== "boolean") {
      fail("invalid_record", `runtimes.${id}.enabledBeforeDisable 必须是布尔值。`);
    }
    if (typeof entry.requiredBeforeDisable !== "boolean") {
      fail("invalid_record", `runtimes.${id}.requiredBeforeDisable 必须是布尔值。`);
    }
    if (typeof entry.storageDir !== "undefined") {
      const checked = validateStorageDirSyntax(entry.storageDir, platform);
      if (!checked.ok) fail("invalid_record", `runtimes.${id}.storageDir 无效：${checked.message}`);
    }
    if (typeof entry.equivalentRoot !== "undefined") {
      ensurePlainString(entry.equivalentRoot, `runtimes.${id}.equivalentRoot`);
      const pathApi = platformPath(platform);
      if (!pathApi.isAbsolute(entry.equivalentRoot) || isUnc(entry.equivalentRoot)) {
        fail("invalid_record", `runtimes.${id}.equivalentRoot 必须是绝对路径。`);
      }
    }
    if (entry.role === "canvas-writer" || (entry.role === "folio" && entry.canvasWriter === true)) {
      if (typeof entry.storageDir !== "string" || typeof entry.equivalentRoot !== "string") {
        fail("invalid_record", `原 Canvas 写者 ${id} 必须记录 storageDir 与 equivalentRoot。`);
      }
    }
    runtimes.push(entry);
  }
  const actualWriters = runtimes.filter((entry) => entry.role === "canvas-writer" || (entry.role === "folio" && entry.canvasWriter === true));
  if (actualWriters.length > 1) {
    const roots = new Set(actualWriters.map((entry) => normalizeRootForCompare(entry.equivalentRoot, platform)));
    if (roots.size > 1) fail("inequivalent_old_roots", "记录的原 Canvas 写者指向多个不等价旧根，中止该机切换。");
  }
  for (const writer of actualWriters) {
    const syntax = validateStorageDirSyntax(writer.storageDir, platform);
    if (!syntax.ok) fail("invalid_record", `原 Canvas 写者 ${writer.id} 的 storageDir 无效。`);
    const computed = effectiveRootFor(home, syntax.normalized, platform);
    if (normalizeRootForCompare(computed, platform) !== normalizeRootForCompare(writer.equivalentRoot, platform)) {
      fail("inequivalent_old_roots", `原 Canvas 写者 ${writer.id} 的 equivalentRoot 与记录的 storageDir 不一致。`);
    }
  }
  const rollback = validateRollbackEntries(record.rollback, runtimes, platform, { requireForRuntimes: phase !== "rollback-trial" });
  if (phase === "rollback-old-writable") {
    const folioEntry = rollback.get("folio");
    if (folioEntry?.canvasWriter !== false) {
      fail("rollback_unavailable", "恢复可写旧组合时，Folio 回退目标必须确证不含 Canvas 写者（pre-merge）。");
    }
    const canvasEntry = rollback.get("canvas") ?? rollback.get(runtimes.find((entry) => entry.role === "canvas-writer")?.id ?? "");
    if (canvasEntry?.canvasWriter !== true) {
      fail("rollback_unavailable", "恢复可写旧组合必须记录可写旧 Canvas 的有效回退通道。");
    }
  }
  if (confirmStopped !== true) {
    fail("stop_not_confirmed", "必须显式传 --confirm-stopped，确认已核实旧写者退出与写入落定。");
  }
  const stop = record.stop;
  if (!isPlainObject(stop)) fail("invalid_record", "部署记录缺少 stop 确认。");
  if (stop.confirmed !== true) fail("stop_not_confirmed", "部署记录中的停止确认未成立。");
  if (stop.phase !== phase) fail("stop_not_confirmed", `部署记录停止确认的 phase 必须为 ${phase}。`);
  ensurePlainString(stop.confirmedAt, "record.stop.confirmedAt");
  if (stop.method !== STOP_METHOD) {
    fail(
      "stop_not_confirmed",
      "停止确认必须基于进程已退出与写入已落定；disabled 标志、PID、timeout 或 kill 不是停止证明。",
    );
  }
  if (!isPlainObject(stop.exited) || stop.exited.canvas !== true || stop.exited.folio !== true ||
    runtimes.some((entry) => entry.role !== "other" && stop.exited[entry.id] !== true)) {
    fail("stop_not_confirmed", "停止确认必须明确记录 canvas 与 folio 均已退出。");
  }
  if (stop.settledWrites !== true) {
    fail("stop_not_confirmed", "停止确认必须明确记录在途写入已落定。");
  }
  return { runtimes, actualWriters, rollback };
}

async function verifyRollbackLocalArtifacts(rollbackEntries, home, runtime) {
  for (const entry of rollbackEntries.values()) {
    const filename = entry.artifactPath;
    await assertExistingAncestorsSafe(filename, home, runtime);
    let handle;
    try {
      const stat = await fs.lstat(filename);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !stat.size) throw new Error("not a protected artifact");
      if (runtime.platform === "posix") assertPosixPrivateStat(stat, "file", "回退构件", runtime);
      else await verifyWindowsAclFor(filename, runtime);
      handle = await fs.open(filename, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      const opened = await handle.stat();
      if (!opened.isFile() || stat.ino !== opened.ino || stat.dev !== opened.dev || stat.size !== opened.size) throw new Error("artifact replaced");
      const digest = crypto.createHash("sha256");
      let size = 0;
      for await (const chunk of handle.createReadStream({ autoClose: false, end: opened.size - 1 })) {
        size += chunk.length;
        digest.update(chunk);
      }
      if (size !== opened.size || digest.digest("hex") !== entry.artifactSha256) throw new Error("digest mismatch");
    } catch {
      fail("rollback_unavailable", `回退本地构件缺失、未受保护或摘要不匹配：${entry.id}`);
    } finally {
      await handle?.close();
    }
  }
}

function normalizeOldCanvasValues(oldValues, platform) {
  const syntax = validateStorageDirSyntax(oldValues.storageDir, platform);
  if (!syntax.ok) fail("invalid_storage_dir", `旧 Canvas 存储目录无效：${syntax.message}`);
  return {
    enableAgentTools: oldValues.enableAgentTools,
    allowFolioStageAgents: oldValues.allowFolioStageAgents,
    storageDir: syntax.normalized,
  };
}

async function readLegacyCanvasSettings(home, runtime, runtimes) {
  const slots = runtimes.filter((entry) => entry.role === "canvas-writer" || entry.role === "canvas-retirement");
  const declared = new Set(slots.flatMap((entry) => [entry.id, ...entry.legacyAliases]));
  const reads = new Map();
  for (const id of new Set(["canvas", ...declared])) {
    const settingsPath = path.join(home, SETTINGS_RELATIVE, id, "canvas.json");
    const read = await readProtectedFile(settingsPath, home, runtime, { label: "旧 Canvas 设置" });
    if (!read.exists) continue;
    if (slots.length === 0) fail("unrecorded_old_writer", "发现 canvas 设置文件但部署记录未登记旧 Canvas 运行时。");
    const checked = validateLegacyCanvasSettingsValues(parseEnvelope(read.raw, "旧 Canvas 设置").values);
    if (!checked.ok) fail("invalid_canvas_settings", checked.message);
    const values = normalizeOldCanvasValues(checked.values, runtime.platform);
    const root = effectiveRootFor(home, values.storageDir, runtime.platform);
    await validateStorageRootOnDisk(root, runtime.platform, runtime, "旧 Canvas 存储目录");
    reads.set(id, { read, values, root });
  }
  const first = reads.values().next().value;
  if ([...reads.values()].some(({ values, root }) => first && (
    !samePath(root, first.root, runtime.platform) || values.enableAgentTools !== first.values.enableAgentTools ||
    values.allowFolioStageAgents !== first.values.allowFolioStageAgents
  ))) fail("inequivalent_old_roots", "本机旧 Canvas 槽的目录或功能设置不一致，中止切换。");
  for (const writer of slots) {
    if (writer.role !== "canvas-writer") continue;
    const snapshot = reads.get(writer.id) ?? writer.legacyAliases.map((id) => reads.get(id)).find(Boolean);
    if (!samePath(snapshot?.root ?? effectiveRootFor(home, "", runtime.platform), writer.equivalentRoot, runtime.platform)) {
      fail("inequivalent_old_roots", "部署记录的原 Canvas 根与对应本机槽设置不一致。");
    }
  }
  return { reads, ids: [...new Set(["canvas", ...declared])], values: first?.values ?? null };
}

function deriveCanvasBlock({ existingCanvas, oldCanvas, actualWriters, platform }) {
  const explicit = {};
  if (isPlainObject(existingCanvas)) {
    if (typeof existingCanvas.enabled === "boolean") explicit.enabled = existingCanvas.enabled;
    else if (existingCanvas.mode === "active") explicit.enabled = true;
    else if (existingCanvas.mode === "disabled") explicit.enabled = false;
    if (typeof existingCanvas.enableAgentTools === "boolean") explicit.enableAgentTools = existingCanvas.enableAgentTools;
    if (typeof existingCanvas.allowFolioStageAgents === "boolean") explicit.allowFolioStageAgents = existingCanvas.allowFolioStageAgents;
    if (typeof existingCanvas.storageDir === "string") {
      const trimmed = existingCanvas.storageDir.trim();
      if (trimmed !== "") {
        explicit.storageDir = trimmed;
      } else if (
        existingCanvas.mode === "active" ||
        existingCanvas.mode === "disabled" ||
        typeof existingCanvas.enabled === "boolean"
      ) {
        // A user-configured old Folio block with empty storageDir is a real "default root" choice.
        explicit.storageDir = "";
      }
      // An unconfigured empty directory is only a placeholder, not a user selection.
    }
  }
  let enabled;
  if (Object.prototype.hasOwnProperty.call(explicit, "enabled")) {
    enabled = explicit.enabled;
  } else if (actualWriters.length > 0) {
    // All identified original writers were disabled before the migration stop => merged Canvas stays off.
    enabled = actualWriters.some((entry) => entry.enabledBeforeDisable === true);
  } else {
    // Transition/retirement slot disabled state is not a user choice; genuinely absent defaults true.
    enabled = true;
  }
  const enableAgentTools =
    Object.prototype.hasOwnProperty.call(explicit, "enableAgentTools")
      ? explicit.enableAgentTools
      : oldCanvas
        ? oldCanvas.enableAgentTools
        : true;
  const allowFolioStageAgents =
    Object.prototype.hasOwnProperty.call(explicit, "allowFolioStageAgents")
      ? explicit.allowFolioStageAgents
      : oldCanvas
        ? oldCanvas.allowFolioStageAgents
        : true;
  const rawStorageDir =
    Object.prototype.hasOwnProperty.call(explicit, "storageDir")
      ? explicit.storageDir
      : oldCanvas
        ? oldCanvas.storageDir
        : "";
  const syntax = validateStorageDirSyntax(rawStorageDir, platform);
  if (!syntax.ok) fail("invalid_storage_dir", `Canvas 存储目录无效：${syntax.message}`);
  return {
    enabled,
    enableAgentTools,
    allowFolioStageAgents,
    storageDir: syntax.normalized,
  };
}

async function validateFinalStorageDir(block, home, platform, runtime) {
  const syntax = validateStorageDirSyntax(block.storageDir, platform);
  if (!syntax.ok) fail("invalid_storage_dir", `Canvas 存储目录无效：${syntax.message}`);
  await validateStorageRootOnDisk(effectiveRootFor(home, syntax.normalized, platform), platform, runtime, "Canvas 存储目录");
}

function assertCleanCanvasBlock(canvas) {
  const checked = validateCanvasBlockExact(canvas);
  if (!checked.ok) return false;
  return true;
}

function sameCanvasBlock(left, right) {
  return (
    left.enabled === right.enabled &&
    left.enableAgentTools === right.enableAgentTools &&
    left.allowFolioStageAgents === right.allowFolioStageAgents &&
    left.storageDir === right.storageDir
  );
}

function backupRootFor(home) {
  return path.join(home, BACKUP_RELATIVE);
}

async function createBackupDir(home, runtime) {
  const root = backupRootFor(home);
  await ensureDirectoryChainForWrite(home, root, runtime);
  const stamp = nowIso(runtime).replace(/[:.]/g, "-");
  const dir = path.join(root, `${stamp}-${crypto.randomUUID().slice(0, 8)}`);
  try {
    await fs.mkdir(dir, { mode: 0o700 });
  } catch {
    fail("backup_failed", "无法创建私有备份目录。");
  }
  const stat = await fs.lstat(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) fail("backup_failed", "备份目录无效。");
  if (runtime.platform === "posix") assertPosixPrivateStat(stat, "dir", "备份目录", runtime);
  else await verifyWindowsAclFor(dir, runtime);
  return dir;
}

function sanitizedRollback(rollback) {
  return rollback.map((entry) => ({
    id: entry.id,
    kind: entry.kind,
    source: entry.source,
    revision: entry.revision,
    available: entry.available,
    ...(typeof entry.canvasWriter === "boolean" ? { canvasWriter: entry.canvasWriter } : {}),
    ...(typeof entry.artifactPath === "string" ? { artifactPath: entry.artifactPath } : {}),
    artifactSha256: entry.artifactSha256,
  }));
}

/** Migrate/complete Folio values.canvas from recorded legacy writer state. */
export async function migrateCanvasSettings(options) {
  const runtime = resolveRuntime(options.runtime);
  const { home } = await validateExplicitHome(options.paseoHome, runtime);
  const recordCheck = validateDeploymentRecord(options.record, {
    home,
    platform: runtime.platform,
    phase: "migration",
    confirmStopped: options.confirmStopped,
  });
  await verifyRollbackLocalArtifacts(recordCheck.rollback, home, runtime);
  const folioPath = path.join(home, SETTINGS_RELATIVE, "folio", "folio.json");
  const folioRead = await readProtectedFile(folioPath, home, runtime, { label: "Folio 设置" });
  let folioDoc = null;
  if (folioRead.exists) {
    folioDoc = parseEnvelope(folioRead.raw, "Folio 设置");
    validateLegacyFolioInputValues(folioDoc.values);
    if (Object.prototype.hasOwnProperty.call(folioDoc.values, "canvas") && assertCleanCanvasBlock(folioDoc.values.canvas)) {
      const finalCheck = validateFolioSettingsValues(folioDoc.values);
      if (!finalCheck.ok) fail("invalid_folio_settings", finalCheck.message);
      await validateFinalStorageDir(folioDoc.values.canvas, home, runtime.platform, runtime);
      return {
        ok: true,
        action: "already-migrated",
        changed: false,
        beforeDigest: folioRead.digest,
        afterDigest: folioRead.digest,
        backupDir: null,
        manifestPath: null,
        canvas: { ...folioDoc.values.canvas },
      };
    }
  }
  const folioWriter = recordCheck.actualWriters.find((entry) => entry.role === "folio");
  if (folioWriter) {
    const syntax = validateStorageDirSyntax(folioDoc?.values.canvas?.storageDir ?? "", runtime.platform);
    if (!syntax.ok || !samePath(effectiveRootFor(home, syntax.normalized, runtime.platform), folioWriter.equivalentRoot, runtime.platform)) {
      fail("inequivalent_old_roots", "旧 Folio 实际画布根与部署记录不一致。");
    }
  } else if (folioDoc?.values.canvas?.mode === "active" && recordCheck.runtimes.some((entry) =>
    entry.role === "folio" && entry.revision.startsWith("5d35b83b")
  )) {
    fail("invalid_record", "请记录旧合并 Folio 的 Canvas 写者和实际画布根。");
  }
  const legacy = await readLegacyCanvasSettings(home, runtime, recordCheck.runtimes);
  const hasOldCanvasSignal =
    legacy.reads.size > 0 ||
    recordCheck.actualWriters.length > 0 ||
    recordCheck.runtimes.some((entry) => entry.role === "canvas-writer" || entry.role === "canvas-retirement");
  if (!folioRead.exists && !hasOldCanvasSignal) {
    return {
      ok: true,
      action: "fresh-noop",
      changed: false,
      beforeDigest: null,
      afterDigest: null,
      backupDir: null,
      manifestPath: null,
      canvas: null,
    };
  }
  const existingValues = folioDoc?.values ?? {};
  const block = deriveCanvasBlock({
    existingCanvas: existingValues.canvas,
    oldCanvas: legacy.values,
    actualWriters: recordCheck.actualWriters,
    platform: runtime.platform,
  });
  await validateFinalStorageDir(block, home, runtime.platform, runtime);
  if (folioRead.exists && isPlainObject(existingValues.canvas) && assertCleanCanvasBlock(existingValues.canvas) && sameCanvasBlock(existingValues.canvas, block)) {
    return {
      ok: true,
      action: "already-migrated",
      changed: false,
      beforeDigest: folioRead.digest,
      afterDigest: folioRead.digest,
      backupDir: null,
      manifestPath: null,
      canvas: block,
    };
  }
  let newRaw;
  if (!folioRead.exists) {
    const candidateValues = { canvas: block };
    const checked = validateFolioSettingsValues(candidateValues);
    if (!checked.ok) fail("invalid_folio_settings", checked.message);
    newRaw = JSON.stringify({ version: 1, values: candidateValues });
  } else {
    const expectedValues = { ...existingValues, canvas: block };
    const checked = validateFolioSettingsValues(expectedValues);
    if (!checked.ok) fail("invalid_folio_settings", checked.message);
    newRaw = replaceOrInsertFolioCanvas(folioRead.raw, block);
    const reparsed = parseEnvelope(newRaw, "迁移后的 Folio 设置");
    const finalCheck = validateFolioSettingsValues(reparsed.values);
    if (!finalCheck.ok) fail("invalid_folio_settings", finalCheck.message);
    if (!sameCanvasBlock(reparsed.values.canvas, block)) {
      fail("write_failed", "迁移后的 canvas 配置与预期不一致。");
    }
  }
  validateFolioSettingsValues(parseEnvelope(newRaw, "迁移后的 Folio 设置").values);
  if (Buffer.byteLength(newRaw, "utf8") > MAX_SETTINGS_BYTES) {
    fail("settings_too_large", "迁移后的 Folio 设置超过 256 KiB 上限。");
  }
  const afterDigest = sha256(Buffer.from(newRaw, "utf8"));
  const backupDir = await createBackupDir(home, runtime);
  const operationId = path.basename(backupDir);
  const manifestPath = path.join(backupDir, "manifest.json");
  const backupEntries = {};
  if (folioRead.exists) {
    const backupPath = path.join(backupDir, "folio.before.json");
    await writeProtectedAtomic(backupPath, folioRead.raw, home, runtime, {
      label: "Folio 迁移前备份",
      mustNotExist: true,
    });
    if (sha256(Buffer.from(folioRead.raw, "utf8")) !== folioRead.digest) {
      fail("backup_failed", "Folio 迁移前备份摘要不一致。");
    }
    backupEntries.folio = path.basename(backupPath);
  }
  const legacyBackups = [];
  for (const id of legacy.ids) {
    const read = legacy.reads.get(id)?.read;
    if (!read) {
      legacyBackups.push({ id, file: null, digest: null });
      continue;
    }
    const file = id === "canvas" ? "canvas.before.json" : `canvas-${id}.before.json`;
    await writeProtectedAtomic(path.join(backupDir, file), read.raw, home, runtime, {
      label: "旧 Canvas 设置备份",
      mustNotExist: true,
    });
    legacyBackups.push({ id, file, digest: read.digest });
  }
  const manifest = {
    version: 1,
    operationId,
    createdAt: nowIso(runtime),
    paseoHome: home,
    platform: runtime.platform,
    beforeExists: folioRead.exists,
    beforeDigest: folioRead.digest,
    legacyBackups,
    afterDigest,
    changed: true,
    status: "prepared",
    backupEntries,
    oldWriters: recordCheck.runtimes.map((entry) => ({
      id: entry.id,
      role: entry.role,
      source: entry.source,
      revision: entry.revision,
      enabledBeforeDisable: entry.enabledBeforeDisable,
      requiredBeforeDisable: entry.requiredBeforeDisable,
      equivalentRoot: entry.equivalentRoot ?? null,
    })),
    rollback: sanitizedRollback(options.record.rollback),
    recordDigest: options.recordDigest ?? null,
  };
  const manifestWrite = await writeProtectedAtomic(manifestPath, `${JSON.stringify(manifest)}\n`, home, runtime, {
    label: "迁移 manifest",
    mustNotExist: true,
  });
  await writeProtectedAtomic(folioPath, newRaw, home, runtime, {
    label: "Folio 设置",
    compareDigest: folioRead.exists ? folioRead.digest : undefined,
    ...(folioRead.exists ? {} : { mustNotExist: true }),
  });
  const committedManifest = {
    ...manifest,
    status: "migrated",
    committedAt: nowIso(runtime),
    afterDigest,
  };
  await writeProtectedAtomic(manifestPath, `${JSON.stringify(committedManifest)}\n`, home, runtime, {
    label: "迁移 manifest",
    compareDigest: manifestWrite.digest,
  });
  return {
    ok: true,
    action: "migrated",
    changed: true,
    beforeDigest: folioRead.digest,
    afterDigest,
    backupDir,
    manifestPath,
    canvas: block,
  };
}

function readBackupRaw(manifest, manifestDir, key, home, runtime) {
  const relative = manifest.backupEntries && manifest.backupEntries[key];
  if (typeof relative !== "string" || relative.includes("/") || relative.includes("\\") || relative === "." || relative === "..") {
    fail("invalid_manifest", `备份 manifest 缺少有效的 ${key} 备份记录。`);
  }
  const filePath = path.join(manifestDir, relative);
  return readProtectedFile(filePath, home, runtime, { label: `${key} 备份` });
}

function validateManifestHome(manifest, home, platform) {
  if (!isPlainObject(manifest) || manifest.version !== 1) fail("invalid_manifest", "备份 manifest 版本无效。");
  if (typeof manifest.operationId !== "string" || !manifest.operationId.trim()) {
    fail("invalid_manifest", "备份 manifest 缺少 operationId。");
  }
  if (typeof manifest.paseoHome !== "string" || !samePath(manifest.paseoHome, home, platform)) {
    fail("manifest_home_mismatch", "备份 manifest 的 paseoHome 与 --home 不一致。");
  }
  if (manifest.platform !== platform) fail("manifest_platform_mismatch", "备份 manifest 的平台与当前 OS 不一致。");
  if (!isPlainObject(manifest.backupEntries)) fail("invalid_manifest", "备份 manifest 缺少备份索引。");
  if (typeof manifest.beforeExists !== "boolean" || typeof manifest.afterDigest !== "string") {
    fail("invalid_manifest", "备份 manifest 缺少迁移前后状态或摘要。");
  }
  if (manifest.beforeExists && typeof manifest.beforeDigest !== "string") {
    fail("invalid_manifest", "备份 manifest 缺少迁移前摘要。");
  }
  if (!Array.isArray(manifest.legacyBackups) || !manifest.legacyBackups.some((entry) => entry?.id === "canvas")) {
    fail("invalid_manifest", "备份 manifest 缺少旧 Canvas 槽快照。");
  }
  if (!Array.isArray(manifest.oldWriters) || manifest.oldWriters.some((entry) => !entry || !RUNTIME_ID.test(entry.id ?? "") ||
    !RUNTIME_ROLES.has(entry.role) || typeof entry.source !== "string" || typeof entry.revision !== "string")) {
    fail("invalid_manifest", "备份 manifest 缺少有效的迁移前安装清单。");
  }
}

async function verifyLegacySettingsSnapshot(manifest, manifestDir, record, home, runtime) {
  const seen = new Set();
  for (const entry of manifest.legacyBackups) {
    if (!entry || typeof entry.id !== "string" || !RUNTIME_ID.test(entry.id) || seen.has(entry.id) ||
        (entry.file === null ? entry.digest !== null : (entry.file !== (entry.id === "canvas" ? "canvas.before.json" : `canvas-${entry.id}.before.json`) ||
          typeof entry.digest !== "string" || !/^[a-f0-9]{64}$/.test(entry.digest)))) {
      fail("invalid_manifest", "备份 manifest 的旧 Canvas 槽记录无效。");
    }
    seen.add(entry.id);
    const current = await readProtectedFile(path.join(home, SETTINGS_RELATIVE, entry.id, "canvas.json"), home, runtime, { label: "旧 Canvas 设置" });
    if (current.digest !== entry.digest) fail("backup_drift", "旧 Canvas 槽的设置出现、丢失或已变化；保持写者停用。");
    if (entry.file) {
      const backup = await readProtectedFile(path.join(manifestDir, entry.file), home, runtime, { label: "旧 Canvas 设置备份" });
      if (backup.digest !== entry.digest) fail("backup_drift", "旧 Canvas 槽备份缺失或摘要不符。");
    }
  }
  for (const runtimeEntry of record.runtimes) {
    if (runtimeEntry.role !== "canvas-writer" && runtimeEntry.role !== "canvas-retirement") continue;
    if ([runtimeEntry.id, ...runtimeEntry.legacyAliases].some((id) => !seen.has(id))) {
      fail("backup_drift", "当前旧 Canvas 槽与迁移快照不匹配；保持写者停用。");
    }
  }
}

async function writeNewerCanvasCopy(manifestDir, manifest, canvas, home, runtime) {
  const copy = {
    version: 1,
    savedAt: nowIso(runtime),
    operationId: manifest.operationId,
    canvas,
  };
  const filePath = path.join(manifestDir, `newer-canvas-${crypto.randomUUID().slice(0, 8)}.json`);
  const write = await writeProtectedAtomic(filePath, `${JSON.stringify(copy)}\n`, home, runtime, {
    label: "新版四项副本",
    mustNotExist: true,
  });
  return { path: filePath, digest: write.digest };
}

/** Short trial rollback: restore exact pre-trial settings when no newer values exist, otherwise adapt only Canvas. */
export async function rollbackTrial(options) {
  const runtime = resolveRuntime(options.runtime);
  const { home } = await validateExplicitHome(options.paseoHome, runtime);
  const recordCheck = validateDeploymentRecord(options.record, {
    home,
    platform: runtime.platform,
    phase: "rollback-trial",
    confirmStopped: options.confirmStopped,
  });
  if (relativeWithin(backupRootFor(home), options.manifestPath) === null) {
    fail("invalid_manifest", "--manifest 必须位于该 Paseo home 的私有迁移备份目录内。");
  }
  const manifestRead = await readManifestFile(options.manifestPath, home, runtime);
  const { manifest, dir: manifestDir } = manifestRead;
  validateManifestHome(manifest, home, runtime.platform);
  const previousFolio = manifest.oldWriters.find((entry) => entry.role === "folio");
  const originalSlots = new Map();
  for (const previous of manifest.oldWriters) {
    if (previous.role === "other") continue;
    const target = recordCheck.rollback.get(previous.id);
    if (!target || target.source !== previous.source || target.revision !== previous.revision) {
      fail("rollback_unavailable", "试装回退必须恢复迁移前记录的原槽、源和修订。");
    }
    originalSlots.set(previous.id, target);
  }
  await verifyRollbackLocalArtifacts(originalSlots, home, runtime);
  await verifyLegacySettingsSnapshot(manifest, manifestDir, options.record, home, runtime);
  if (!previousFolio) return { ok: true, action: "keep-stopped-folio", changed: false };
  if (options.targetSchema !== "premerge-folio" && options.targetSchema !== "legacy-takeover") {
    fail("invalid_target_schema", "--target-schema 必须是 premerge-folio 或 legacy-takeover。");
  }
  if (originalSlots.get(previousFolio.id).canvasWriter !== (options.targetSchema === "legacy-takeover")) {
    fail("rollback_unavailable", "原 Folio 构件、写者与所选旧设置 schema 不匹配。");
  }
  const folioPath = path.join(home, SETTINGS_RELATIVE, "folio", "folio.json");
  const currentRead = await readProtectedFile(folioPath, home, runtime, { label: "当前 Folio 设置" });
  if (!currentRead.exists) {
    if (manifest.beforeExists) fail("rollback_blocked", "当前 Folio 设置缺失，无法核对回退目标。");
    return { ok: true, action: "already-unconfigured", changed: false, beforeDigest: null, afterDigest: null };
  }
  const currentDoc = parseEnvelope(currentRead.raw, "当前 Folio 设置");
  let backup = null;
  let originalCanvas;
  if (manifest.beforeExists) {
    const backupRead = await readBackupRaw(manifest, manifestDir, "folio", home, runtime);
    if (!backupRead.exists || backupRead.digest !== manifest.beforeDigest) {
      fail("backup_drift", "迁移前 Folio 备份缺失或摘要不匹配。");
    }
    backup = backupRead;
    const original = parseEnvelope(backup.raw, "迁移前 Folio 备份");
    const checked = options.targetSchema === "premerge-folio" ? validatePremergeFolioSettingsValues(original.values) :
      validateLegacyTakeoverFolioSettingsValues(original.values);
    if (!checked.ok) fail("rollback_blocked", "迁移前备份与目标旧 Folio 设置 schema 不匹配。");
    originalCanvas = original.values.canvas;
    if (currentRead.digest === backupRead.digest) {
      return {
        ok: true,
        action: "already-rolled-back",
        changed: false,
        beforeDigest: currentRead.digest,
        afterDigest: currentRead.digest,
      };
    }
  }
  const targetSchemaAlreadyApplied =
    options.targetSchema === "premerge-folio"
      ? !Object.hasOwn(currentDoc.values, "canvas") && validatePremergeFolioSettingsValues(currentDoc.values).ok
      : manifest.beforeExists && validateLegacyTakeoverFolioSettingsValues(currentDoc.values).ok &&
        Object.hasOwn(currentDoc.values, "canvas") === (originalCanvas !== undefined) &&
        JSON.stringify(currentDoc.values.canvas) === JSON.stringify(originalCanvas);
  if (targetSchemaAlreadyApplied) {
    return {
      ok: true,
      action: "already-rolled-back",
      changed: false,
      beforeDigest: currentRead.digest,
      afterDigest: currentRead.digest,
    };
  }
  const current = validateFolioSettingsValues(currentDoc.values);
  if (!current.ok || !Object.hasOwn(currentDoc.values, "canvas")) fail("rollback_blocked", "当前 Folio 设置不符合已迁移的四字段 schema；未写入。");
  await validateFinalStorageDir(currentDoc.values.canvas, home, runtime.platform, runtime);
  const newerCopy = await writeNewerCanvasCopy(manifestDir, manifest, currentDoc.values.canvas, home, runtime);
  const noPostMigrationSave = manifest.afterDigest === currentRead.digest;
  if (backup !== null && noPostMigrationSave) {
    await writeProtectedAtomic(folioPath, backup.raw, home, runtime, {
      label: "Folio 设置",
      compareDigest: currentRead.digest,
    });
    return {
      ok: true,
      action: "restored-backup",
      changed: true,
      beforeDigest: currentRead.digest,
      afterDigest: backup.digest,
      newerCanvasCopy: newerCopy,
    };
  }
  // Never manufacture an active old writer or change the root covered by its old proof.
  const newRaw = options.targetSchema === "legacy-takeover" && originalCanvas !== undefined
    ? replaceOrInsertFolioCanvas(currentRead.raw, originalCanvas)
    : removeFolioCanvas(currentRead.raw).raw;
  const newDoc = parseEnvelope(newRaw, "回退后的 Folio 设置");
  const target = options.targetSchema === "premerge-folio" ? validatePremergeFolioSettingsValues(newDoc.values) :
    validateLegacyTakeoverFolioSettingsValues(newDoc.values);
  if (!target.ok) fail("rollback_failed", target.message);
  const withoutCanvas = (values) => Object.fromEntries(Object.entries(values).filter(([key]) => key !== "canvas"));
  if (canonicalJson(withoutCanvas(currentDoc.values)) !== canonicalJson(withoutCanvas(newDoc.values))) {
    fail("rollback_failed", "回退改动了非 Canvas 字段。");
  }
  await writeProtectedAtomic(folioPath, newRaw, home, runtime, {
    label: "Folio 设置",
    compareDigest: currentRead.digest,
  });
  return {
    ok: true,
    action: "adapted-canvas",
    changed: true,
    targetSchema: options.targetSchema,
    beforeDigest: currentRead.digest,
    afterDigest: sha256(Buffer.from(newRaw, "utf8")),
    newerCanvasCopy: newerCopy,
  };
}

/** Restore the true writable legacy combination: pre-merge Folio + writable old Canvas. */
export async function rollbackOldWritable(options) {
  const runtime = resolveRuntime(options.runtime);
  const { home } = await validateExplicitHome(options.paseoHome, runtime);
  const recordCheck = validateDeploymentRecord(options.record, {
    home,
    platform: runtime.platform,
    phase: "rollback-old-writable",
    confirmStopped: options.confirmStopped,
  });
  await verifyRollbackLocalArtifacts(recordCheck.rollback, home, runtime);
  if (relativeWithin(backupRootFor(home), options.manifestPath) === null) {
    fail("invalid_manifest", "--manifest 必须位于该 Paseo home 的私有迁移备份目录内。");
  }
  const manifestRead = await readManifestFile(options.manifestPath, home, runtime);
  const { manifest, dir: manifestDir } = manifestRead;
  validateManifestHome(manifest, home, runtime.platform);
  const folioPath = path.join(home, SETTINGS_RELATIVE, "folio", "folio.json");
  await verifyLegacySettingsSnapshot(manifest, manifestDir, options.record, home, runtime);
  await readLegacyCanvasSettings(home, runtime, recordCheck.runtimes);
  const currentRead = await readProtectedFile(folioPath, home, runtime, { label: "当前 Folio 设置" });
  if (!currentRead.exists) {
    return {
      ok: true,
      action: "no-folio-settings",
      changed: false,
      beforeDigest: null,
      afterDigest: null,
      canvasSettingsPreserved: true,
    };
  }
  const currentDoc = parseEnvelope(currentRead.raw, "当前 Folio 设置");
  if (!Object.prototype.hasOwnProperty.call(currentDoc.values, "canvas")) {
    const checked = validatePremergeFolioSettingsValues(currentDoc.values);
    if (!checked.ok) fail("invalid_folio_settings", checked.message);
    return {
      ok: true,
      action: "already-premerge",
      changed: false,
      beforeDigest: currentRead.digest,
      afterDigest: currentRead.digest,
      canvasSettingsPreserved: true,
    };
  }
  const current = validateFolioSettingsValues(currentDoc.values);
  if (!current.ok) fail("rollback_blocked", "当前 Folio 设置不符合已迁移的四字段 schema；未写入。");
  await validateFinalStorageDir(currentDoc.values.canvas, home, runtime.platform, runtime);
  const newerCopy = await writeNewerCanvasCopy(manifestDir, manifest, currentDoc.values.canvas, home, runtime);
  const newRaw = removeFolioCanvas(currentRead.raw).raw;
  const newDoc = parseEnvelope(newRaw, "回退后的 Folio 设置");
  const checked = validatePremergeFolioSettingsValues(newDoc.values);
  if (!checked.ok) fail("rollback_failed", checked.message);
  const withoutCanvas = (values) =>
    Object.fromEntries(Object.entries(values).filter(([key]) => key !== "canvas"));
  if (canonicalJson(withoutCanvas(currentDoc.values)) !== canonicalJson(withoutCanvas(newDoc.values))) {
    fail("rollback_failed", "回退改动了非 Canvas 字段。");
  }
  await writeProtectedAtomic(folioPath, newRaw, home, runtime, {
    label: "Folio 设置",
    compareDigest: currentRead.digest,
  });
  return {
    ok: true,
    action: "restored-premerge-folio",
    changed: true,
    beforeDigest: currentRead.digest,
    afterDigest: sha256(Buffer.from(newRaw, "utf8")),
    canvasSettingsPreserved: true,
    newerCanvasCopy: newerCopy,
  };
}

function parseCliArgs(argv) {
  const args = [...argv];
  const command = args.shift();
  const flags = {};
  while (args.length > 0) {
    const token = args.shift();
    if (!token.startsWith("--")) fail("invalid_arguments", `无法识别的参数：${token}`);
    const name = token.slice(2);
    if (name === "confirm-stopped" || name === "help") {
      flags[name] = true;
      continue;
    }
    const value = args.shift();
    if (typeof value !== "string" || value.startsWith("--")) {
      fail("invalid_arguments", `参数 --${name} 缺少值。`);
    }
    flags[name] = value;
  }
  return { command, flags };
}

const USAGE =
  "Usage:\n" +
  "  node migrate-canvas-settings.mjs migrate --home <abs> --record <abs json> --confirm-stopped\n" +
  "  node migrate-canvas-settings.mjs rollback-trial --home <abs> --record <abs json> --manifest <abs json> [--target-schema premerge-folio|legacy-takeover] --confirm-stopped\n" +
  "  node migrate-canvas-settings.mjs rollback-old-writable --home <abs> --record <abs json> --manifest <abs json> --confirm-stopped";

export async function runCli(argv, io = {}) {
  const stdout = io.stdout ?? ((line) => process.stdout.write(line));
  const stderr = io.stderr ?? ((line) => process.stderr.write(line));
  try {
    const { command, flags } = parseCliArgs(argv);
    if (flags.help || !command) {
      stdout(`${USAGE}\n`);
      return flags.help ? 0 : 2;
    }
    const runtime = io.runtime ?? {};
    let recordDigest = null;
    let record = null;
    if (flags.record) {
      const resolvedRuntime = resolveRuntime(runtime);
      const { home } = await validateExplicitHome(flags.home, resolvedRuntime);
      const loaded = await readRecordFile(flags.record, home, resolvedRuntime);
      record = loaded.record;
      recordDigest = loaded.digest;
    } else {
      fail("invalid_arguments", "必须提供 --record <abs json>。");
    }
    let result;
    if (command === "migrate") {
      result = await migrateCanvasSettings({
        paseoHome: flags.home,
        record,
        recordDigest,
        confirmStopped: flags["confirm-stopped"] === true,
        runtime,
      });
    } else if (command === "rollback-trial") {
      if (!flags.manifest) fail("invalid_arguments", "必须提供 --manifest <abs json>。");
      result = await rollbackTrial({
        paseoHome: flags.home,
        record,
        confirmStopped: flags["confirm-stopped"] === true,
        manifestPath: flags.manifest,
        targetSchema: flags["target-schema"],
        runtime,
      });
    } else if (command === "rollback-old-writable") {
      if (!flags.manifest) fail("invalid_arguments", "必须提供 --manifest <abs json>。");
      result = await rollbackOldWritable({
        paseoHome: flags.home,
        record,
        confirmStopped: flags["confirm-stopped"] === true,
        manifestPath: flags.manifest,
        runtime,
      });
    } else {
      fail("invalid_arguments", `未知命令：${command}`);
    }
    stdout(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    if (error instanceof MigrationError) {
      stderr(`${JSON.stringify({ ok: false, error: { code: error.code, message: error.message } })}\n`);
      return 1;
    }
    stderr(`${JSON.stringify({ ok: false, error: { code: "internal_error", message: error instanceof Error ? error.message : "unknown error" } })}\n`);
    return 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const code = await runCli(process.argv.slice(2));
  process.exitCode = code;
}
