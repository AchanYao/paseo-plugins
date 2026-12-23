import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { CanvasAssetMimeType } from "../shared/contract.js";
import type { StoragePlatform } from "../shared/format.js";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_ABS_RE = /^[a-zA-Z]:[\\/]/;
const WINDOWS_DRIVE_REL_RE = /^[a-zA-Z]:(?![\\/])/;
const PROTOCOL_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const UNC_OR_PROTOCOL_REL_RE = /^(?:\\\\|\/\/)/;
const DATA_IMAGE_BASE64_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,([A-Za-z0-9+/=]+)$/i;

export const MIME_TO_EXTENSION: Readonly<Record<CanvasAssetMimeType, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
};

export function assetExtensionForMime(mimeType: CanvasAssetMimeType): string {
  return MIME_TO_EXTENSION[mimeType];
}

export function hostAssetPlatform(nodePlatform: NodeJS.Platform = process.platform): StoragePlatform {
  return nodePlatform === "win32" ? "win32" : "posix";
}

function isInsideRoot(
  rootResolved: string,
  candidateResolved: string,
  platform: StoragePlatform,
): boolean {
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const lhs = platform === "win32" ? rootResolved.toLowerCase() : rootResolved;
  const rhs = platform === "win32" ? candidateResolved.toLowerCase() : candidateResolved;
  const rel = pathImpl.relative(lhs, rhs);
  if (rel === "") return false;
  return !rel.startsWith("..") && rel !== ".." && !pathImpl.isAbsolute(rel);
}

export type PathValidationResult =
  | { ok: true; resolvedPath: string; relativePath: string }
  | { ok: false; message: string };

/**
 * Pure, cross-platform validation for workspace-confined image file paths.
 * Rejects empty cwd, control chars/NUL, URL protocols, UNC/extended paths,
 * drive-relative Windows paths, cross-drive Windows paths, `..` traversal,
 * `.git` segments, and anything escaping `cwd`.
 */
export function validateWorkspaceImagePath(
  filePath: string,
  cwd: string,
  platform: StoragePlatform = hostAssetPlatform(),
): PathValidationResult {
  if (typeof cwd !== "string" || cwd.trim().length === 0 || CONTROL_CHAR_RE.test(cwd)) {
    return { ok: false, message: "当前会话缺少有效的工作区目录（cwd），拒绝读取本地图片。" };
  }

  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    return { ok: false, message: "图片文件路径不能为空。" };
  }
  if (CONTROL_CHAR_RE.test(filePath)) {
    return { ok: false, message: "图片文件路径不能包含控制字符或空字节。" };
  }
  if (UNC_OR_PROTOCOL_REL_RE.test(filePath)) {
    return { ok: false, message: "拒绝 UNC 网络路径或扩展路径（\\\\ 或 //）。" };
  }
  if (WINDOWS_DRIVE_REL_RE.test(filePath)) {
    return { ok: false, message: "拒绝盘符相对路径，请使用工作区相对路径或工作区内绝对路径。" };
  }
  if (WINDOWS_DRIVE_ABS_RE.test(filePath)) {
    if (platform !== "win32") {
      return { ok: false, message: "当前宿主机不支持 Windows 盘符路径。" };
    }
  } else if (PROTOCOL_PREFIX_RE.test(filePath)) {
    return { ok: false, message: "filePath 不允许协议前缀（如 http://、file://、data:）。" };
  }

  const segments = filePath.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) {
    return { ok: false, message: "无效的图片文件路径。" };
  }
  for (const seg of segments) {
    if (seg === "..") {
      return { ok: false, message: "安全拦截：图片路径禁止包含 .. 目录穿越段。" };
    }
    if (seg.toLowerCase() === ".git") {
      return { ok: false, message: "安全拦截：禁止读取 .git 目录内的文件。" };
    }
  }

  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  // Preserve exact cwd and filePath (no trim) so a directory like "project " never redirects to "project".
  const resolvedCwd = pathImpl.resolve(cwd);
  const candidate = pathImpl.resolve(resolvedCwd, filePath);

  if (platform === "win32") {
    const cwdDrive = resolvedCwd.slice(0, 2).toLowerCase();
    const candDrive = candidate.slice(0, 2).toLowerCase();
    if (WINDOWS_DRIVE_ABS_RE.test(resolvedCwd) && cwdDrive !== candDrive) {
      return { ok: false, message: "安全拦截：拒绝跨盘符读取工作区外的图片文件。" };
    }
  }

  if (!isInsideRoot(resolvedCwd, candidate, platform)) {
    return { ok: false, message: "安全拦截：图片路径超出当前工作区目录范围。" };
  }

  const relativePath = pathImpl.relative(resolvedCwd, candidate);
  if (!relativePath || relativePath === ".") {
    return { ok: false, message: "图片路径必须指向普通文件，不能指向工作区根目录。" };
  }

  return { ok: true, resolvedPath: candidate, relativePath };
}

/**
 * Detects real raster image MIME types strictly from binary magic bytes.
 * Explicitly rejects SVG, XML, HTML, plain text, executables, and empty buffers.
 */
export function detectImageMimeType(bytes: Uint8Array): CanvasAssetMimeType | null {
  if (bytes.byteLength < 6) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF: GIF87a or GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }

  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }

  // AVIF: ISO BMFF ftyp box with avif/avis major or compatible brand
  if (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ascii4 = (offset: number) =>
      String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
    const major = ascii4(8);
    if (major === "avif" || major === "avis") {
      return "image/avif";
    }
    if (major === "mif1" || major === "miaf") {
      const boxSize = Math.min(bytes.byteLength, view.getUint32(0, false), 64);
      for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
        const compat = ascii4(offset);
        if (compat === "avif" || compat === "avis") {
          return "image/avif";
        }
      }
    }
  }

  return null;
}

const MAX_IMAGE_DIM = 32_768;
const MAX_CONTAINER_CHUNKS = 4096;

function validDims(width: number, height: number): boolean {
  return width > 0 && height > 0 && width <= MAX_IMAGE_DIM && height <= MAX_IMAGE_DIM;
}

function validPngBitDepth(colorType: number, bitDepth: number): boolean {
  switch (colorType) {
    case 0:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8 || bitDepth === 16;
    case 2:
    case 4:
    case 6:
      return bitDepth === 8 || bitDepth === 16;
    case 3:
      return bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8;
    default:
      return false;
  }
}

export type ImageStructureResult =
  | { valid: true; width?: number; height?: number }
  | { valid: false; reason: string };

/**
 * Performs bounded, zero-dependency structural validation of raster image bytes
 * to reject signature-only, truncated, zero-dimension, or payload-less fakes.
 */
export function validateImageStructure(
  bytes: Uint8Array,
  mimeType: CanvasAssetMimeType,
): ImageStructureResult {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii4 = (offset: number) =>
    String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);

  if (mimeType === "image/png") {
    if (bytes.byteLength < 33) {
      return { valid: false, reason: "PNG 图片结构不完整（缺少 IHDR 或图像数据块）。" };
    }
    const ihdrLen = view.getUint32(8, false);
    if (ihdrLen !== 13 || ascii4(12) !== "IHDR") {
      return { valid: false, reason: "PNG 图片结构损坏（首块必须是 13 字节的 IHDR）。" };
    }
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    const bitDepth = bytes[24]!;
    const colorType = bytes[25]!;
    if (!validDims(width, height) || !validPngBitDepth(colorType, bitDepth)) {
      return { valid: false, reason: "PNG 图片尺寸或像素格式无效。" };
    }
    let offset = 8;
    let hasIdat = false;
    let hasIend = false;
    let chunks = 0;
    while (offset + 12 <= bytes.byteLength && chunks < MAX_CONTAINER_CHUNKS) {
      const chunkLen = view.getUint32(offset, false);
      const chunkType = ascii4(offset + 4);
      const nextOffset = offset + 12 + chunkLen;
      if (nextOffset > bytes.byteLength) {
        return { valid: false, reason: "PNG 图片数据块被截断。" };
      }
      if (chunkType === "IDAT" && chunkLen > 0) hasIdat = true;
      if (chunkType === "IEND") {
        if (chunkLen !== 0) {
          return { valid: false, reason: "PNG IEND 结束块长度无效。" };
        }
        hasIend = true;
        break;
      }
      offset = nextOffset;
      chunks += 1;
    }
    if (!hasIdat || !hasIend) {
      return { valid: false, reason: "PNG 图片结构不完整（缺少有效 IDAT 或 IEND 块）。" };
    }
    return { valid: true, width, height };
  }

  if (mimeType === "image/jpeg") {
    if (bytes.byteLength < 12) {
      return { valid: false, reason: "JPEG 图片结构不完整。" };
    }
    let offset = 2;
    let width: number | undefined;
    let height: number | undefined;
    let hasSos = false;
    let segments = 0;
    while (offset + 2 <= bytes.byteLength && segments < MAX_CONTAINER_CHUNKS) {
      if (bytes[offset] !== 0xff) {
        return { valid: false, reason: "JPEG 段标记结构无效。" };
      }
      while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.byteLength) break;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        segments += 1;
        continue;
      }
      if (marker === 0xd9) break;
      if (offset + 2 > bytes.byteLength) {
        return { valid: false, reason: "JPEG 段长度被截断。" };
      }
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > bytes.byteLength) {
        return { valid: false, reason: "JPEG 段数据被截断。" };
      }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (segLen < 8) {
          return { valid: false, reason: "JPEG 帧头（SOF）结构不完整。" };
        }
        const h = view.getUint16(offset + 3, false);
        const w = view.getUint16(offset + 5, false);
        if (!validDims(w, h)) {
          return { valid: false, reason: "JPEG 图片尺寸无效。" };
        }
        width = w;
        height = h;
      }
      if (marker === 0xda) {
        hasSos = true;
        const scanStart = offset + segLen;
        if (scanStart >= bytes.byteLength) {
          return { valid: false, reason: "JPEG 扫描数据被截断。" };
        }
        break;
      }
      offset += segLen;
      segments += 1;
    }
    const hasEoi =
      bytes.byteLength >= 2 &&
      bytes[bytes.byteLength - 2] === 0xff &&
      bytes[bytes.byteLength - 1] === 0xd9;
    if (!hasSos || width === undefined || height === undefined || !hasEoi) {
      return { valid: false, reason: "JPEG 图片结构不完整（缺少 SOF、SOS 或 EOI 结束标记）。" };
    }
    return { valid: true, width, height };
  }

  if (mimeType === "image/gif") {
    if (bytes.byteLength < 24) {
      return { valid: false, reason: "GIF 图片结构不完整。" };
    }
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    if (!validDims(width, height)) {
      return { valid: false, reason: "GIF 图片尺寸无效。" };
    }
    const packed = bytes[10]!;
    const hasGct = (packed & 0x80) !== 0;
    let offset = 13;
    if (hasGct) {
      const gctSize = 3 * (1 << ((packed & 0x07) + 1));
      offset += gctSize;
    }
    if (offset >= bytes.byteLength) {
      return { valid: false, reason: "GIF 图片调色板或数据被截断。" };
    }
    let hasValidImageFrame = false;
    let hasTrailer = false;
    let blocks = 0;
    while (offset < bytes.byteLength && blocks < MAX_CONTAINER_CHUNKS) {
      const introducer = bytes[offset]!;
      if (introducer === 0x3b) {
        hasTrailer = true;
        break;
      }
      if (introducer === 0x2c) {
        if (offset + 10 > bytes.byteLength) {
          return { valid: false, reason: "GIF 图像描述符被截断。" };
        }
        const imgLeft = view.getUint16(offset + 1, true);
        const imgTop = view.getUint16(offset + 3, true);
        const imgWidth = view.getUint16(offset + 5, true);
        const imgHeight = view.getUint16(offset + 7, true);
        const imgPacked = bytes[offset + 9]!;
        const hasLct = (imgPacked & 0x80) !== 0;
        if (!hasGct && !hasLct) {
          return { valid: false, reason: "GIF 图像帧缺少调色板（GCT/LCT）。" };
        }
        if (!validDims(imgWidth, imgHeight) || imgLeft + imgWidth > width || imgTop + imgHeight > height) {
          return { valid: false, reason: "GIF 图像帧尺寸或偏移超出画布范围。" };
        }
        offset += 10;
        if (hasLct) {
          offset += 3 * (1 << ((imgPacked & 0x07) + 1));
        }
        if (offset + 2 > bytes.byteLength) {
          return { valid: false, reason: "GIF 像素数据被截断。" };
        }
        const lzwMinCodeSize = bytes[offset]!;
        if (lzwMinCodeSize < 2 || lzwMinCodeSize > 8) {
          return { valid: false, reason: "GIF LZW 最小码长无效。" };
        }
        offset += 1;
        let dataBytes = 0;
        let sawTerminator = false;
        while (offset < bytes.byteLength) {
          const subLen = bytes[offset]!;
          offset += 1;
          if (subLen === 0) {
            sawTerminator = true;
            break;
          }
          dataBytes += subLen;
          offset += subLen;
          if (offset > bytes.byteLength) {
            return { valid: false, reason: "GIF 数据子块被截断。" };
          }
        }
        if (!sawTerminator || dataBytes < 1) {
          return { valid: false, reason: "GIF 图像帧缺少有效像素载荷或结束符。" };
        }
        hasValidImageFrame = true;
      } else if (introducer === 0x21) {
        if (offset + 2 > bytes.byteLength) {
          return { valid: false, reason: "GIF 扩展块被截断。" };
        }
        offset += 2;
        while (offset < bytes.byteLength) {
          const subLen = bytes[offset]!;
          offset += 1;
          if (subLen === 0) break;
          offset += subLen;
          if (offset > bytes.byteLength) {
            return { valid: false, reason: "GIF 扩展子块被截断。" };
          }
        }
      } else {
        return { valid: false, reason: "GIF 图片块结构损坏。" };
      }
      blocks += 1;
    }
    if (!hasValidImageFrame || !hasTrailer) {
      return { valid: false, reason: "GIF 图片结构不完整（缺少有效图像帧或结束符）。" };
    }
    return { valid: true, width, height };
  }

  if (mimeType === "image/webp") {
    if (bytes.byteLength < 26) {
      return { valid: false, reason: "WebP 图片结构不完整。" };
    }
    const riffSize = view.getUint32(4, true);
    const riffEnd = 8 + riffSize;
    if (riffSize < 12 || riffEnd > bytes.byteLength) {
      return { valid: false, reason: "WebP RIFF 容器长度无效或被截断。" };
    }
    let offset = 12;
    let canvasWidth: number | undefined;
    let canvasHeight: number | undefined;
    let hasFrameChunk = false;
    let chunks = 0;
    while (offset + 8 <= riffEnd && chunks < MAX_CONTAINER_CHUNKS) {
      const chunkType = ascii4(offset);
      const chunkSize = view.getUint32(offset + 4, true);
      const payload = offset + 8;
      if (payload + chunkSize > riffEnd) {
        return { valid: false, reason: "WebP 图像数据块被截断。" };
      }
      if (chunkType === "VP8X") {
        if (chunkSize !== 10) {
          return { valid: false, reason: "WebP VP8X 头长度无效。" };
        }
        const w = 1 + (bytes[payload + 4]! | (bytes[payload + 5]! << 8) | (bytes[payload + 6]! << 16));
        const h = 1 + (bytes[payload + 7]! | (bytes[payload + 8]! << 8) | (bytes[payload + 9]! << 16));
        if (!validDims(w, h)) {
          return { valid: false, reason: "WebP 画布尺寸无效。" };
        }
        canvasWidth = w;
        canvasHeight = h;
      } else if (chunkType === "VP8L") {
        // 5-byte VP8L header + actual lossless entropy payload
        if (chunkSize < 10 || bytes[payload] !== 0x2f) {
          return { valid: false, reason: "WebP VP8L 图像载荷缺失或头损坏。" };
        }
        const bits = view.getUint32(payload + 1, true);
        if ((bits >>> 29) !== 0) {
          return { valid: false, reason: "WebP VP8L 版本字段无效。" };
        }
        const w = (bits & 0x3fff) + 1;
        const h = ((bits >>> 14) & 0x3fff) + 1;
        if (!validDims(w, h)) {
          return { valid: false, reason: "WebP VP8L 图片尺寸无效。" };
        }
        if (canvasWidth === undefined) {
          canvasWidth = w;
          canvasHeight = h;
        }
        hasFrameChunk = true;
      } else if (chunkType === "VP8 ") {
        // 3-byte frame tag + 3-byte sync (9d 01 2a) + 4-byte dims + lossy bitstream payload
        if (
          chunkSize <= 10 ||
          (bytes[payload]! & 0x01) !== 0 ||
          bytes[payload + 3] !== 0x9d ||
          bytes[payload + 4] !== 0x01 ||
          bytes[payload + 5] !== 0x2a
        ) {
          return { valid: false, reason: "WebP VP8 帧头无效或图像载荷缺失。" };
        }
        const w = view.getUint16(payload + 6, true) & 0x3fff;
        const h = view.getUint16(payload + 8, true) & 0x3fff;
        if (!validDims(w, h)) {
          return { valid: false, reason: "WebP VP8 图片尺寸无效。" };
        }
        if (canvasWidth === undefined) {
          canvasWidth = w;
          canvasHeight = h;
        }
        hasFrameChunk = true;
      }
      offset = payload + chunkSize + (chunkSize & 1);
      chunks += 1;
    }
    if (!hasFrameChunk || canvasWidth === undefined || canvasHeight === undefined) {
      return { valid: false, reason: "WebP 图片结构不完整（缺少有效 VP8/VP8L 图像帧）。" };
    }
    return { valid: true, width: canvasWidth, height: canvasHeight };
  }

  // AVIF (ISO BMFF): require ftyp, meta with hdlr("pict") + pitm/iloc/iinf + iprp/ipco/ispe(valid dims), and non-trivial mdat.
  if (bytes.byteLength < 64) {
    return { valid: false, reason: "AVIF 图片结构不完整（缺少图像描述或有效载荷）。" };
  }
  const inspectAvifMeta = (metaStart: number, metaEnd: number): {
    hasPictHandler: boolean;
    hasItemRefs: boolean;
    width?: number;
    height?: number;
  } => {
    let hasPictHandler = false;
    let hasItemRefs = false;
    let width: number | undefined;
    let height: number | undefined;
    // meta is a FullBox: 4-byte version/flags before child boxes.
    let pos = metaStart + 4;
    let childCount = 0;
    while (pos + 8 <= metaEnd && childCount < MAX_CONTAINER_CHUNKS) {
      const rawLen = view.getUint32(pos, false);
      const bType = ascii4(pos + 4);
      const bLen = rawLen === 0 ? metaEnd - pos : rawLen;
      if (bLen < 8 || pos + bLen > metaEnd) break;
      if (bType === "hdlr" && bLen >= 20 && ascii4(pos + 16) === "pict") {
        hasPictHandler = true;
      } else if (bType === "pitm" || bType === "iloc" || bType === "iinf") {
        hasItemRefs = true;
      } else if (bType === "iprp") {
        let pPos = pos + 8;
        const pEnd = pos + bLen;
        while (pPos + 8 <= pEnd) {
          const pRaw = view.getUint32(pPos, false);
          const pType = ascii4(pPos + 4);
          const pLen = pRaw === 0 ? pEnd - pPos : pRaw;
          if (pLen < 8 || pPos + pLen > pEnd) break;
          if (pType === "ipco") {
            let cPos = pPos + 8;
            const cEnd = pPos + pLen;
            while (cPos + 8 <= cEnd) {
              const cRaw = view.getUint32(cPos, false);
              const cType = ascii4(cPos + 4);
              const cLen = cRaw === 0 ? cEnd - cPos : cRaw;
              if (cLen < 8 || cPos + cLen > cEnd) break;
              if (cType === "ispe" && cLen >= 20) {
                const w = view.getUint32(cPos + 12, false);
                const h = view.getUint32(cPos + 16, false);
                if (validDims(w, h)) {
                  width = w;
                  height = h;
                }
              }
              cPos += cLen;
            }
          }
          pPos += pLen;
        }
      }
      pos += bLen;
      childCount += 1;
    }
    return { hasPictHandler, hasItemRefs, width, height };
  };

  let offset = 0;
  let hasFtyp = false;
  let hasValidMeta = false;
  let mdatPayloadBytes = 0;
  let avifWidth: number | undefined;
  let avifHeight: number | undefined;
  let boxes = 0;
  while (offset + 8 <= bytes.byteLength && boxes < MAX_CONTAINER_CHUNKS) {
    const rawSize = view.getUint32(offset, false);
    const boxType = ascii4(offset + 4);
    const boxSize = rawSize === 0 ? bytes.byteLength - offset : rawSize;
    if (boxSize < 8 || offset + boxSize > bytes.byteLength) {
      return { valid: false, reason: "AVIF 容器 box 结构损坏或被截断。" };
    }
    if (boxType === "ftyp" && boxSize >= 16) {
      hasFtyp = true;
    } else if (boxType === "meta" && boxSize >= 16) {
      const meta = inspectAvifMeta(offset + 8, offset + boxSize);
      if (meta.hasPictHandler && meta.hasItemRefs && meta.width && meta.height) {
        hasValidMeta = true;
        avifWidth = meta.width;
        avifHeight = meta.height;
      }
    } else if (boxType === "mdat") {
      mdatPayloadBytes += boxSize - 8;
    }
    offset += boxSize;
    boxes += 1;
  }
  if (!hasFtyp || !hasValidMeta || mdatPayloadBytes < 16) {
    return { valid: false, reason: "AVIF 图片结构不完整（缺少图像描述 ispe/pict 或有效 mdat 载荷）。" };
  }
  return { valid: true, width: avifWidth, height: avifHeight };
}

/** Parses intrinsic width/height for PNG, GIF, and JPEG headers without external dependencies. */
export function parseImageDimensions(
  bytes: Uint8Array,
  mimeType: CanvasAssetMimeType,
): { width: number; height: number } | undefined {
  const checked = validateImageStructure(bytes, mimeType);
  if (!checked.valid || checked.width === undefined || checked.height === undefined) {
    return undefined;
  }
  return { width: checked.width, height: checked.height };
}

/** Reads a regular file handle with a hard byte upper bound to prevent unbounded memory growth. */
export async function readFileHandleBounded(
  handle: fs.FileHandle,
  maxBytes: number,
  tooLargeMessage: string,
): Promise<Uint8Array> {
  const stat = await handle.stat();
  if (!stat.isFile()) {
    throw new Error("安全拦截：目标不是普通文件，拒绝读取。");
  }
  if (stat.size <= 0) {
    throw new Error("图片文件为空，无法导入。");
  }
  if (stat.size > maxBytes) {
    throw new Error(tooLargeMessage);
  }

  const chunks: Buffer[] = [];
  let totalRead = 0;
  const chunkSize = Math.min(64 * 1024, maxBytes + 1);
  const scratch = Buffer.allocUnsafe(chunkSize);
  while (true) {
    const remaining = maxBytes + 1 - totalRead;
    const toRead = Math.min(scratch.byteLength, remaining);
    const { bytesRead } = await handle.read(scratch, 0, toRead, totalRead);
    if (bytesRead === 0) break;
    totalRead += bytesRead;
    if (totalRead > maxBytes) {
      throw new Error(tooLargeMessage);
    }
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  const merged = Buffer.concat(chunks, totalRead);
  return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
}

export interface ReadImageAssetResult {
  bytes: Uint8Array;
  mimeType: CanvasAssetMimeType;
  byteLength: number;
  width?: number;
  height?: number;
}

async function walkAndVerifyNoSymlink(
  rootReal: string,
  relativePath: string,
  platform: StoragePlatform,
  missingMessage: string,
): Promise<{ finalPath: string; dev: bigint; ino: bigint }> {
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const relSegments = relativePath.split(/[\\/]+/).filter(Boolean);
  if (relSegments.length === 0) {
    throw new Error("安全拦截：目标路径必须指向普通文件。");
  }
  let cursor = rootReal;
  let lastStat: { dev: bigint; ino: bigint } | null = null;
  for (let i = 0; i < relSegments.length; i += 1) {
    cursor = pathImpl.join(cursor, relSegments[i]!);
    let stat;
    try {
      stat = await fs.lstat(cursor, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        throw new Error(missingMessage);
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new Error("安全拦截：检测到符号链接，拒绝读取文件。");
    }
    const isLast = i === relSegments.length - 1;
    if (isLast ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(
        isLast ? "安全拦截：目标路径必须指向普通文件。" : "安全拦截：目标路径的父级不是目录。",
      );
    }
    const realCursor = await fs.realpath(cursor);
    if (!isInsideRoot(rootReal, realCursor, platform)) {
      throw new Error("安全拦截：目标真实路径逃逸出允许的根目录。");
    }
    cursor = realCursor;
    lastStat = { dev: stat.dev, ino: stat.ino };
  }
  return { finalPath: cursor, dev: lastStat!.dev, ino: lastStat!.ino };
}

/**
 * Opens a regular file inside `rootReal` rejecting symlinks along EVERY segment,
 * using `O_NOFOLLOW`, and re-verifying `(dev, ino)` plus the full segment walk
 * AFTER `open()` to detect parent-directory swaps (TOCTOU).
 */
export async function openVerifiedRegularFileInsideRoot(input: {
  rootReal: string;
  relativePath: string;
  platform?: StoragePlatform;
  maxBytes: number;
  missingMessage: string;
  tooLargeMessage: string;
}): Promise<Uint8Array> {
  const platform = input.platform ?? hostAssetPlatform();
  const initial = await walkAndVerifyNoSymlink(
    input.rootReal,
    input.relativePath,
    platform,
    input.missingMessage,
  );

  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(initial.finalPath, flags);
    const openedStat = await handle.stat({ bigint: true });
    if (!openedStat.isFile()) {
      throw new Error("安全拦截：打开的句柄不是普通文件，拒绝读取。");
    }
    if (openedStat.dev !== initial.dev || openedStat.ino !== initial.ino) {
      throw new Error("安全拦截：文件在打开前后发生变化，拒绝读取。");
    }
    // Re-walk every segment from rootReal after open to guard against parent-directory swaps.
    const confirmed = await walkAndVerifyNoSymlink(
      input.rootReal,
      input.relativePath,
      platform,
      input.missingMessage,
    );
    if (confirmed.dev !== openedStat.dev || confirmed.ino !== openedStat.ino) {
      throw new Error("安全拦截：父目录或目标文件在校验期间发生变化，拒绝读取。");
    }
    return await readFileHandleBounded(handle, input.maxBytes, input.tooLargeMessage);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ELOOP") {
      throw new Error("安全拦截：检测到符号链接，拒绝打开文件。");
    }
    throw err;
  } finally {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
  }
}

/**
 * Safely resolves and reads an image file confined inside `cwd`, preserving exact `cwd`
 * (without trimming), rejecting every symlink segment (while supporting macOS `/var -> /private/var`
 * by starting from `realpath(cwd)`), opening with `O_NOFOLLOW` + post-open `(dev, ino)` re-check,
 * enforcing `maxBytes`, and verifying both magic bytes and container structure.
 */
export async function resolveAndReadWorkspaceImage(input: {
  cwd: string;
  filePath: string;
  maxBytes: number;
}): Promise<ReadImageAssetResult> {
  const platform = hostAssetPlatform();
  const checked = validateWorkspaceImagePath(input.filePath, input.cwd, platform);
  if (!checked.ok) {
    throw new Error(checked.message);
  }

  let cwdReal: string;
  try {
    cwdReal = await fs.realpath(input.cwd);
  } catch {
    throw new Error("无法解析当前工作区目录（cwd），拒绝读取本地图片。");
  }

  const bytes = await openVerifiedRegularFileInsideRoot({
    rootReal: cwdReal,
    relativePath: checked.relativePath,
    platform,
    maxBytes: input.maxBytes,
    missingMessage: `未找到图片文件：${input.filePath}`,
    tooLargeMessage: `图片体积超出单图上限（最多 ${Math.round(input.maxBytes / (1024 * 1024))} MiB）。`,
  });

  const mimeType = detectImageMimeType(bytes);
  if (!mimeType) {
    throw new Error("安全拦截：文件内容魔数不是受支持的图片格式（仅允许 PNG/JPEG/WebP/GIF/AVIF，禁止 SVG/HTML/可执行文件）。");
  }
  const structure = validateImageStructure(bytes, mimeType);
  if (!structure.valid) {
    throw new Error(`安全拦截：${structure.reason}`);
  }
  return {
    bytes,
    mimeType,
    byteLength: bytes.byteLength,
    ...(structure.width !== undefined && structure.height !== undefined
      ? { width: structure.width, height: structure.height }
      : {}),
  };
}

/**
 * Decodes a base64 `data:image/*` URL with pre-allocation size checks and verifies
 * both raster magic bytes and container structure so truncated/disguised payloads are rejected.
 */
export function decodeDataImageToBytes(dataUrl: string, maxBytes: number): ReadImageAssetResult {
  const trimmed = dataUrl.trim();
  const match = DATA_IMAGE_BASE64_RE.exec(trimmed);
  if (!match || !match[1]) {
    throw new Error("不安全的 data: 图片 URL（仅允许标准 base64 image/png|jpeg|webp|gif|avif，禁止 SVG/HTML）。");
  }
  const base64 = match[1];
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const estimatedBytes = Math.floor((base64.length * 3) / 4) - padding;
  if (estimatedBytes <= 0) {
    throw new Error("内嵌 base64 图片数据为空。");
  }
  if (estimatedBytes > maxBytes) {
    throw new Error(`内嵌图片体积超出单图上限（最多 ${Math.round(maxBytes / (1024 * 1024))} MiB）。`);
  }

  const buf = Buffer.from(base64, "base64");
  if (buf.byteLength === 0) {
    throw new Error("内嵌 base64 图片数据无效。");
  }
  if (buf.byteLength > maxBytes) {
    throw new Error(`内嵌图片体积超出单图上限（最多 ${Math.round(maxBytes / (1024 * 1024))} MiB）。`);
  }
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  const mimeType = detectImageMimeType(bytes);
  if (!mimeType) {
    throw new Error("安全拦截：内嵌 data: 图片魔数校验失败（禁止伪装的 SVG/HTML/非图片数据）。");
  }
  const structure = validateImageStructure(bytes, mimeType);
  if (!structure.valid) {
    throw new Error(`安全拦截：${structure.reason}`);
  }
  return {
    bytes,
    mimeType,
    byteLength: bytes.byteLength,
    ...(structure.width !== undefined && structure.height !== undefined
      ? { width: structure.width, height: structure.height }
      : {}),
  };
}
