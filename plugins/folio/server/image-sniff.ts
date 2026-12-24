import type { FolioRasterMimeType } from "../shared/timeline-cards.js";

const MAX_IMAGE_DIM = 32_768;
const MAX_CONTAINER_CHUNKS = 65_536;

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

/**
 * Detects real raster image MIME types strictly from binary magic bytes.
 * Explicitly rejects SVG, XML, HTML, plain text, executables, and empty buffers.
 */
export function detectRasterMimeType(bytes: Uint8Array): FolioRasterMimeType | null {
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

export type RasterValidationResult =
  | { valid: true; mimeType: FolioRasterMimeType; width?: number; height?: number }
  | { valid: false; reason: string };

/**
 * Validates both binary magic bytes and container structure so disguised SVG/HTML,
 * truncated payloads, and signature-only fakes are rejected before reaching <Image>.
 */
export function validateRasterImageBytes(bytes: Uint8Array): RasterValidationResult {
  const mimeType = detectRasterMimeType(bytes);
  if (!mimeType) {
    return { valid: false, reason: "非位图格式，不支持原地渲染" };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii4 = (offset: number) =>
    String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);

  if (mimeType === "image/png") {
    if (bytes.byteLength < 33) {
      return { valid: false, reason: "PNG 图片结构不完整" };
    }
    const ihdrLen = view.getUint32(8, false);
    if (ihdrLen !== 13 || ascii4(12) !== "IHDR") {
      return { valid: false, reason: "PNG 图片头损坏" };
    }
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    const bitDepth = bytes[24]!;
    const colorType = bytes[25]!;
    if (!validDims(width, height) || !validPngBitDepth(colorType, bitDepth)) {
      return { valid: false, reason: "PNG 图片尺寸或格式无效" };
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
        return { valid: false, reason: "PNG 数据块被截断" };
      }
      if (chunkType === "IDAT" && chunkLen > 0) hasIdat = true;
      if (chunkType === "IEND") {
        if (chunkLen !== 0) return { valid: false, reason: "PNG 结束块无效" };
        hasIend = true;
        break;
      }
      offset = nextOffset;
      chunks += 1;
    }
    if (!hasIdat || !hasIend) {
      return { valid: false, reason: "PNG 图片缺少有效图像数据" };
    }
    return { valid: true, mimeType, width, height };
  }

  if (mimeType === "image/jpeg") {
    if (bytes.byteLength < 12) {
      return { valid: false, reason: "JPEG 图片结构不完整" };
    }
    let offset = 2;
    let width: number | undefined;
    let height: number | undefined;
    let hasSos = false;
    let segments = 0;
    while (offset + 2 <= bytes.byteLength && segments < MAX_CONTAINER_CHUNKS) {
      if (bytes[offset] !== 0xff) {
        return { valid: false, reason: "JPEG 段结构无效" };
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
      if (offset + 2 > bytes.byteLength) return { valid: false, reason: "JPEG 段长度被截断" };
      const segLen = view.getUint16(offset, false);
      if (segLen < 2 || offset + segLen > bytes.byteLength) {
        return { valid: false, reason: "JPEG 段数据被截断" };
      }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        if (segLen < 8) return { valid: false, reason: "JPEG 帧头无效" };
        const h = view.getUint16(offset + 3, false);
        const w = view.getUint16(offset + 5, false);
        if (!validDims(w, h)) return { valid: false, reason: "JPEG 图片尺寸无效" };
        width = w;
        height = h;
      }
      if (marker === 0xda) {
        hasSos = true;
        if (offset + segLen >= bytes.byteLength) return { valid: false, reason: "JPEG 扫描数据缺失" };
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
      return { valid: false, reason: "JPEG 图片缺少完整帧或结束标记" };
    }
    return { valid: true, mimeType, width, height };
  }

  if (mimeType === "image/gif") {
    if (bytes.byteLength < 24) return { valid: false, reason: "GIF 图片结构不完整" };
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    if (!validDims(width, height)) return { valid: false, reason: "GIF 图片尺寸无效" };
    const packed = bytes[10]!;
    const hasGct = (packed & 0x80) !== 0;
    let offset = 13 + (hasGct ? 3 * (1 << ((packed & 0x07) + 1)) : 0);
    if (offset >= bytes.byteLength) return { valid: false, reason: "GIF 数据被截断" };
    let hasFrame = false;
    let hasTrailer = false;
    let blocks = 0;
    while (offset < bytes.byteLength && blocks < MAX_CONTAINER_CHUNKS) {
      const introducer = bytes[offset]!;
      if (introducer === 0x3b) {
        hasTrailer = true;
        break;
      }
      if (introducer === 0x2c) {
        if (offset + 10 > bytes.byteLength) return { valid: false, reason: "GIF 图像帧头被截断" };
        const imgPacked = bytes[offset + 9]!;
        const hasLct = (imgPacked & 0x80) !== 0;
        if (!hasGct && !hasLct) return { valid: false, reason: "GIF 缺少调色板" };
        offset += 10 + (hasLct ? 3 * (1 << ((imgPacked & 0x07) + 1)) : 0);
        if (offset + 2 > bytes.byteLength) return { valid: false, reason: "GIF 像素数据被截断" };
        const lzw = bytes[offset]!;
        if (lzw < 2 || lzw > 8) return { valid: false, reason: "GIF 编码无效" };
        offset += 1;
        let dataBytes = 0;
        let terminated = false;
        while (offset < bytes.byteLength) {
          const subLen = bytes[offset]!;
          offset += 1;
          if (subLen === 0) {
            terminated = true;
            break;
          }
          dataBytes += subLen;
          offset += subLen;
          if (offset > bytes.byteLength) return { valid: false, reason: "GIF 数据子块被截断" };
        }
        if (!terminated || dataBytes < 1) return { valid: false, reason: "GIF 缺少像素载荷" };
        hasFrame = true;
      } else if (introducer === 0x21) {
        if (offset + 2 > bytes.byteLength) return { valid: false, reason: "GIF 扩展块被截断" };
        offset += 2;
        while (offset < bytes.byteLength) {
          const subLen = bytes[offset]!;
          offset += 1;
          if (subLen === 0) break;
          offset += subLen;
          if (offset > bytes.byteLength) return { valid: false, reason: "GIF 扩展子块被截断" };
        }
      } else {
        return { valid: false, reason: "GIF 块结构损坏" };
      }
      blocks += 1;
    }
    if (!hasFrame || !hasTrailer) return { valid: false, reason: "GIF 图片不完整" };
    return { valid: true, mimeType, width, height };
  }

  if (mimeType === "image/webp") {
    if (bytes.byteLength < 26) return { valid: false, reason: "WebP 图片结构不完整" };
    const riffSize = view.getUint32(4, true);
    const riffEnd = 8 + riffSize;
    if (riffSize < 12 || riffEnd > bytes.byteLength) {
      return { valid: false, reason: "WebP 容器长度无效" };
    }
    let offset = 12;
    let hasFrameChunk = false;
    let chunks = 0;
    while (offset + 8 <= riffEnd && chunks < MAX_CONTAINER_CHUNKS) {
      const chunkType = ascii4(offset);
      const chunkSize = view.getUint32(offset + 4, true);
      const payload = offset + 8;
      if (payload + chunkSize > riffEnd) return { valid: false, reason: "WebP 数据块被截断" };
      if ((chunkType === "VP8 " || chunkType === "VP8L" || chunkType === "ANMF") && chunkSize >= 10) {
        hasFrameChunk = true;
      }
      offset = payload + chunkSize + (chunkSize & 1);
      chunks += 1;
    }
    if (!hasFrameChunk) return { valid: false, reason: "WebP 缺少有效图像帧" };
    return { valid: true, mimeType };
  }

  // AVIF container minimum check: valid ftyp box followed by at least one additional box (e.g. meta/mdat)
  if (bytes.byteLength < 24) return { valid: false, reason: "AVIF 图片结构不完整" };
  const ftypSize = view.getUint32(0, false);
  if (ftypSize < 16 || ftypSize >= bytes.byteLength) {
    return { valid: false, reason: "AVIF ftyp 容器无效" };
  }
  if (ftypSize + 8 > bytes.byteLength) return { valid: false, reason: "AVIF 缺少图像数据盒" };
  return { valid: true, mimeType };
}
