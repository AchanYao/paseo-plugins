import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import type { AgentToolContext, PluginServerContext } from "@getpaseo/plugin/server";
import { Window, type HTMLImageElement } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { buildCanvasTools } from "../server/agent-tools.js";
import {
  decodeDataImageToBytes,
  detectImageMimeType,
  resolveAndReadWorkspaceImage,
  validateWorkspaceImagePath,
} from "../server/assets.js";
import { CanvasEventBus } from "../server/events.js";
import { CanvasStore } from "../server/storage.js";
import { buildSandboxDocument } from "../shared/sandbox-document.js";
import {
  ASSET_CHUNK_MAX_BASE64_CHARS,
  MAX_ASSET_BYTES,
  canvasGetAssetRpc,
  canvasGetCardRpc,
} from "../shared/contract.js";
import { bytesToBase64Chunks, extractReferencedAssetIds } from "../client/logic.js";
import { transformCanvasToolCall, type ToolCallTimelineItem } from "../client/tool-call-transform.js";

const DARK_THEME = {
  surface0: "#181B1A",
  surface1: "#202422",
  surface2: "#282D2B",
  border: "#343B38",
  foreground: "#F3F5F4",
  foregroundMuted: "#9BA6A0",
  accent: "#20744A",
  accentForeground: "#FFFFFF",
  statusSuccess: "#2DA468",
  statusWarning: "#D9922B",
  statusDanger: "#DC4C46",
};

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let j = 0; j < 8; j += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Creates a valid high-resolution PNG exceeding 512 KiB using incompressible pseudo-random pixel rows. */
function makeLargeValidPng(width: number, height: number, targetMinBytes: number): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc(height * (1 + width * 3));
  let seed = 0x12345678 ^ width ^ (height << 10);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 3);
    raw[rowStart] = 0;
    for (let i = 1; i < 1 + width * 3; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      raw[rowStart + i] = seed >>> 24;
    }
  }
  const idat = zlib.deflateSync(raw, { level: 0 });
  const chunks = [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat)];
  const currentLen = chunks.reduce((sum, c) => sum + c.length, 0);
  if (currentLen + 12 < targetMinBytes) {
    const padLen = targetMinBytes - currentLen - 12;
    const padData = Buffer.concat([Buffer.from("Comment\0"), Buffer.alloc(padLen, 0x41)]);
    chunks.push(pngChunk("tEXt", padData));
  }
  chunks.push(pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

describe("Image path confinement and magic-byte sniffing", () => {
  it("validates POSIX and Windows paths strictly", () => {
    // Valid POSIX
    expect(validateWorkspaceImagePath("screenshots/desktop.png", "/repo", "posix").ok).toBe(true);
    expect(validateWorkspaceImagePath("/repo/out/mobile.webp", "/repo", "posix").ok).toBe(true);

    // Rejected POSIX
    for (const bad of [
      "",
      "   ",
      "../secret.png",
      "a/../b.png",
      ".git/config",
      "sub/.git/index",
      "/etc/passwd",
      "https://evil.com/a.png",
      "http://127.0.0.1/a.png",
      "file:///tmp/a.png",
      "data:image/png;base64,AAAA",
      "//server/share/a.png",
      "\\\\server\\share\\a.png",
      "C:\\Windows\\a.png",
      "a\0b.png",
      "a\nb.png",
      ".",
    ]) {
      expect(validateWorkspaceImagePath(bad, "/repo", "posix").ok, `posix:${JSON.stringify(bad)}`).toBe(false);
    }

    // Valid Windows
    expect(validateWorkspaceImagePath("shots\\desktop.png", "C:\\Users\\me\\repo", "win32").ok).toBe(true);
    expect(validateWorkspaceImagePath("c:\\users\\me\\repo\\shots\\m.png", "C:\\Users\\me\\repo", "win32").ok).toBe(true);

    // Rejected Windows (cross-drive, UNC, extended path, drive-relative, traversal, .git)
    for (const bad of [
      "D:\\other\\a.png",
      "\\\\server\\share\\a.png",
      "\\\\?\\C:\\Users\\me\\repo\\a.png",
      "//server/share/a.png",
      "C:relative.png",
      "..\\outside.png",
      "shots\\..\\a.png",
      ".GIT\\objects\\aa",
      "file:///C:/repo/a.png",
    ]) {
      expect(validateWorkspaceImagePath(bad, "C:\\Users\\me\\repo", "win32").ok, `win32:${bad}`).toBe(false);
    }

    // Empty cwd fails closed
    expect(validateWorkspaceImagePath("a.png", "", "posix").ok).toBe(false);
    expect(validateWorkspaceImagePath("a.png", "   ", "win32").ok).toBe(false);
  });

  it("identifies real raster magic bytes and rejects disguised SVG, HTML, text, and executables", () => {
    const png = makeLargeValidPng(4, 4, 0);
    expect(detectImageMimeType(png)).toBe("image/png");

    expect(detectImageMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))).toBe("image/jpeg");
    expect(detectImageMimeType(Buffer.from("GIF89a\x01\x00\x01\x00"))).toBe("image/gif");
    expect(detectImageMimeType(Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 "))).toBe("image/webp");
    const avif = Buffer.from([
      0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
      0x00, 0x00, 0x00, 0x00, 0x61, 0x76, 0x69, 0x66,
    ]);
    expect(detectImageMimeType(avif)).toBe("image/avif");

    // Reject disguised payloads
    expect(detectImageMimeType(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>"))).toBeNull();
    expect(detectImageMimeType(Buffer.from("<?xml version='1.0'?><svg/>"))).toBeNull();
    expect(detectImageMimeType(Buffer.from("<!doctype html><html></html>"))).toBeNull();
    expect(detectImageMimeType(Buffer.from("MZ\x90\x00\x03\x00"))).toBeNull();
    expect(detectImageMimeType(Buffer.from("\x7fELF\x02\x01"))).toBeNull();
    expect(detectImageMimeType(Buffer.alloc(0))).toBeNull();

    // data:image/png containing SVG payload must be rejected
    const fakePngDataUrl = `data:image/png;base64,${Buffer.from("<svg onload=alert(1)></svg>").toString("base64")}`;
    expect(() => decodeDataImageToBytes(fakePngDataUrl, MAX_ASSET_BYTES)).toThrow(/魔数|图片格式/);

    // Truncated / signature-only payloads must be rejected on both decodeDataImageToBytes and filePath
    const pngSigOnly = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const pngSigDataUrl = `data:image/png;base64,${pngSigOnly.toString("base64")}`;
    expect(() => decodeDataImageToBytes(pngSigDataUrl, MAX_ASSET_BYTES)).toThrow(/结构|截断|损坏|完整/);

    const jpegSigOnly = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    expect(() =>
      decodeDataImageToBytes(`data:image/jpeg;base64,${jpegSigOnly.toString("base64")}`, MAX_ASSET_BYTES),
    ).toThrow(/结构|截断|损坏|完整/);

    const gifSigOnly = Buffer.from("GIF89a\x01\x00\x01\x00");
    expect(() =>
      decodeDataImageToBytes(`data:image/gif;base64,${gifSigOnly.toString("base64")}`, MAX_ASSET_BYTES),
    ).toThrow(/结构|截断|损坏|完整/);

    const webpSigOnly = Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 ");
    expect(() =>
      decodeDataImageToBytes(`data:image/webp;base64,${webpSigOnly.toString("base64")}`, MAX_ASSET_BYTES),
    ).toThrow(/结构|截断|损坏|完整/);

    const avifSigOnly = Buffer.from([
      0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
      0x00, 0x00, 0x00, 0x00, 0x61, 0x76, 0x69, 0x66,
    ]);
    expect(() =>
      decodeDataImageToBytes(`data:image/avif;base64,${avifSigOnly.toString("base64")}`, MAX_ASSET_BYTES),
    ).toThrow(/结构|截断|损坏|完整/);

    // Undecodable header-only / truncated container fixtures must be rejected
    const fakeGif = Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
      0x02, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00, // LSD 2x3, no GCT
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x03, 0x00, 0x00, 0x02, 0x02, 0x4c, 0x01, 0x00, // truncated LZW, no LCT
      0x3b,
    ]);
    expect(() =>
      decodeDataImageToBytes(`data:image/gif;base64,${fakeGif.toString("base64")}`, MAX_ASSET_BYTES),
    ).toThrow(/结构|调色板|截断|损坏|完整/);

    const fakeWebp = Buffer.alloc(25);
    fakeWebp.write("RIFF", 0);
    fakeWebp.writeUInt32LE(17, 4);
    fakeWebp.write("WEBP", 8);
    fakeWebp.write("VP8L", 12);
    fakeWebp.writeUInt32LE(5, 16);
    fakeWebp[20] = 0x2f;
    fakeWebp.writeUInt32LE(0, 21);
    expect(() =>
      decodeDataImageToBytes(`data:image/webp;base64,${fakeWebp.toString("base64")}`, MAX_ASSET_BYTES),
    ).toThrow(/结构|载荷|图像数据|截断|损坏|完整/);

    const fakeAvif = Buffer.concat([
      Buffer.from([
        0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
        0x00, 0x00, 0x00, 0x00, 0x61, 0x76, 0x69, 0x66, 0x6d, 0x69, 0x66, 0x31,
      ]),
      Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x6d, 0x64, 0x61, 0x74, 0x01, 0x02, 0x03, 0x04]),
    ]);
    expect(() =>
      decodeDataImageToBytes(`data:image/avif;base64,${fakeAvif.toString("base64")}`, MAX_ASSET_BYTES),
    ).toThrow(/结构|图像描述|截断|损坏|完整/);

    // Real Pillow-generated 1x1 decodable fixtures must be accepted
    const realJpeg = Buffer.from(
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDlaKKKxPnD/9k=",
      "base64",
    );
    const jpegRes = decodeDataImageToBytes(`data:image/jpeg;base64,${realJpeg.toString("base64")}`, MAX_ASSET_BYTES);
    expect(jpegRes.width).toBe(1);
    expect(jpegRes.height).toBe(1);

    const realGif = Buffer.from("R0lGODdhAQABAIEAACB0SgAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw==", "base64");
    const gifRes = decodeDataImageToBytes(`data:image/gif;base64,${realGif.toString("base64")}`, MAX_ASSET_BYTES);
    expect(gifRes.width).toBe(1);
    expect(gifRes.height).toBe(1);

    const realWebpLossless = Buffer.from("UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAdQuoJUqf+BiOh/AAA=", "base64");
    const webpLRes = decodeDataImageToBytes(
      `data:image/webp;base64,${realWebpLossless.toString("base64")}`,
      MAX_ASSET_BYTES,
    );
    expect(webpLRes.width).toBe(1);
    expect(webpLRes.height).toBe(1);

    const realWebpLossy = Buffer.from(
      "UklGRjQAAABXRUJQVlA4ICgAAABwAQCdASoBAAEAAUAmJaACdAF1AAD+8MQEjDRr/8pX/xu/3ZbwAAAA",
      "base64",
    );
    const webpRes = decodeDataImageToBytes(
      `data:image/webp;base64,${realWebpLossy.toString("base64")}`,
      MAX_ASSET_BYTES,
    );
    expect(webpRes.width).toBe(1);
    expect(webpRes.height).toBe(1);

    const realAvif = Buffer.from(
      "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAAGwAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAAAQAAAAEAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAAwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAAI21kYXQSAAoFGAAGBCAyEBQAAwwwxAAAeUzhBX8y48g=",
      "base64",
    );
    const avifRes = decodeDataImageToBytes(`data:image/avif;base64,${realAvif.toString("base64")}`, MAX_ASSET_BYTES);
    expect(avifRes.mimeType).toBe("image/avif");
    expect(avifRes.width).toBe(1);
    expect(avifRes.height).toBe(1);
  });
});

describe("High-res private card assets end-to-end", () => {
  let storeDir = "";
  let cwdDir = "";
  let outsideDir = "";

  beforeEach(async () => {
    storeDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-canvas-asset-store-"));
    cwdDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-canvas-asset-cwd-"));
    outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-canvas-asset-out-"));
  });

  afterEach(async () => {
    await fs.rm(storeDir, { recursive: true, force: true });
    await fs.rm(cwdDir, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  it("ingests multiple >512 KiB PNGs via filePath and data URL, survives source deletion, serves binary RPC, and keeps HTML tiny", async () => {
    const desktopPng = makeLargeValidPng(640, 360, 720 * 1024);
    const mobilePng = makeLargeValidPng(390, 560, 680 * 1024);
    expect(desktopPng.length).toBeGreaterThan(512 * 1024);
    expect(mobilePng.length).toBeGreaterThan(512 * 1024);

    const desktopPath = path.join(cwdDir, "shots", "desktop-1440.png");
    await fs.mkdir(path.dirname(desktopPath), { recursive: true });
    await fs.writeFile(desktopPath, desktopPng);

    // Also test a valid >512 KiB PNG passed as data URL
    const mobileDataUrl = `data:image/png;base64,${mobilePng.toString("base64")}`;

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    let openHook: ((input: { request: Record<string, unknown> }) => Promise<Record<string, unknown> | undefined>) | null = null;
    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({
          status: "ready",
          values: { enableAgentTools: true, allowFolioStageAgents: true, storageDir: storeDir },
          revision: "1",
        }),
      }),
      handle: (contract: { name: string }, handler: (...args: unknown[]) => unknown) => {
        handlers.set(contract.name, handler);
        return () => handlers.delete(contract.name);
      },
      addHook: (name: string, handler: (...args: unknown[]) => unknown) => {
        if (name === "agent.open.before") openHook = handler as typeof openHook;
        return () => {
          openHook = null;
        };
      },
    } as unknown as PluginServerContext;

    const cleanup = contribute(fakeServer);
    try {
      const folioOpened = await openHook!({
        request: {
          purpose: "interactive",
          background: false,
          labels: { "folio.task_id": "tsk_hd_review" },
          tools: [],
          appendSystemPrompt: [],
        },
      });
      const folioTools = folioOpened!.tools as Array<{ name: string }>;
      expect(folioTools.map((t) => t.name)).not.toContain("canvas_create_review");
      expect(folioTools.map((t) => t.name)).toContain("canvas_export_folio_attachment");

      const opened = await openHook!({
        request: {
          purpose: "interactive",
          background: false,
          labels: {},
          tools: [],
          appendSystemPrompt: [],
        },
      });
      const tools = opened!.tools as Array<{ name: string; execute: (i: unknown, c: unknown) => Promise<Record<string, unknown>> }>;
      const createReview = tools.find((t) => t.name === "canvas_create_review")!;
      const patchTool = tools.find((t) => t.name === "canvas_patch")!;

      const ctx: AgentToolContext = {
        agent: {
          id: "agent_folio",
          workspaceId: "wks_hd",
          parentAgentId: null,
          provider: "codex",
          cwd: cwdDir,
          title: "高清截图审阅",
          background: false,
          metadata: {},
        },
        paseo: {
          agents: { ref: () => ({ timeline: { append: vi.fn(async () => undefined) } }) },
        } as never,
        notifications: { notify: vi.fn() } as never,
        signal: new AbortController().signal,
      };

      const created = await createReview.execute(
        {
          title: "桌面与移动端高清对比",
          media: [
            { id: "desk", label: "桌面端 1440px", kind: "image", filePath: "shots/desktop-1440.png" },
            { id: "mob", label: "移动端 390px", kind: "image", url: mobileDataUrl },
          ],
        },
        ctx,
      );
      expect(created.isError).toBeFalsy();
      const sc = created.structuredContent as {
        cardId: string;
        byteLength: number;
        assetCount: number;
        totalAssetBytes: number;
      };
      expect(sc.assetCount).toBe(2);
      expect(sc.totalAssetBytes).toBe(desktopPng.length + mobilePng.length);
      expect(sc.byteLength).toBeLessThan(64 * 1024); // HTML stays lightweight!

      // Delete original temp screenshot from workspace
      await fs.rm(desktopPath, { force: true });

      // Card detail still has lightweight HTML + asset metadata + no 360px cap on .rv-img
      const getCardRes = (await handlers.get(canvasGetCardRpc.name)!({
        workspaceId: "wks_hd",
        cardId: sc.cardId,
      })) as {
        found: boolean;
        card: { html: string; assets?: Array<{ assetId: string; mimeType: string; byteLength: number; width?: number; height?: number }> };
      };
      expect(getCardRes.found).toBe(true);
      expect(getCardRes.card.assets).toHaveLength(2);
      expect(getCardRes.card.assets![0]!.width).toBe(640);
      expect(getCardRes.card.assets![0]!.height).toBe(360);
      expect(getCardRes.card.html).not.toContain("data:image/png;base64,");
      expect(getCardRes.card.html).toContain(`data-canvas-asset="${getCardRes.card.assets![0]!.assetId}"`);
      expect(getCardRes.card.html).toMatch(/\.rv-img\s*\{[^}]*height:\s*auto/);
      expect(getCardRes.card.html).not.toMatch(/\.rv-img,\s*\.rv-video\s*\{[^}]*max-height:\s*360px/);
      expect(getCardRes.card.html).toMatch(/\.rv-video\s*\{[^}]*max-height:\s*360px/);

      // Binary RPC returns exact original PNG bytes even after source deletion
      const getAsset = handlers.get(canvasGetAssetRpc.name)!;
      const deskBytes = (await getAsset({
        workspaceId: "wks_hd",
        cardId: sc.cardId,
        assetId: getCardRes.card.assets![0]!.assetId,
      })) as Uint8Array;
      const mobBytes = (await getAsset({
        workspaceId: "wks_hd",
        cardId: sc.cardId,
        assetId: getCardRes.card.assets![1]!.assetId,
      })) as Uint8Array;
      expect(deskBytes).toBeInstanceOf(Uint8Array);
      expect(Buffer.from(deskBytes).equals(desktopPng)).toBe(true);
      expect(Buffer.from(mobBytes).equals(mobilePng)).toBe(true);

      // Patch to v2 preserves shared card assets
      const patched = await patchTool.execute(
        {
          cardId: sc.cardId,
          edits: [{ search: "桌面与移动端高清对比", replace: "桌面与移动端高清对比 v2" }],
        },
        ctx,
      );
      expect(patched.isError).toBeFalsy();
      const v2Card = (await handlers.get(canvasGetCardRpc.name)!({
        workspaceId: "wks_hd",
        cardId: sc.cardId,
      })) as { card: { assets?: Array<{ assetId: string }> } };
      expect(v2Card.card.assets).toHaveLength(2);

      // Cross-workspace or unregistered assetId rejected
      await expect(
        getAsset({
          workspaceId: "wks_other",
          cardId: sc.cardId,
          assetId: getCardRes.card.assets![0]!.assetId,
        }),
      ).rejects.toThrow();
      await expect(
        getAsset({
          workspaceId: "wks_hd",
          cardId: sc.cardId,
          assetId: "ast_000000000000",
        }),
      ).rejects.toThrow();
    } finally {
      cleanup();
    }
  });

  it("rejects symlinks, disguised SVG files, and invalid filePath/url combinations", async () => {
    const outsidePng = path.join(outsideDir, "secret.png");
    await fs.writeFile(outsidePng, makeLargeValidPng(4, 4, 0));
    await fs.symlink(outsidePng, path.join(cwdDir, "link-out.png"));
    await fs.mkdir(path.join(cwdDir, "real-sub"), { recursive: true });
    await fs.writeFile(path.join(cwdDir, "real-sub", "ok.png"), makeLargeValidPng(4, 4, 0));
    await fs.symlink(path.join(cwdDir, "real-sub"), path.join(cwdDir, "link-dir"));
    await fs.writeFile(path.join(cwdDir, "fake.png"), "<svg xmlns='http://www.w3.org/2000/svg'></svg>");

    await expect(resolveAndReadWorkspaceImage({ cwd: cwdDir, filePath: "link-out.png", maxBytes: MAX_ASSET_BYTES })).rejects.toThrow(/符号链接/);
    await expect(resolveAndReadWorkspaceImage({ cwd: cwdDir, filePath: "link-dir/ok.png", maxBytes: MAX_ASSET_BYTES })).rejects.toThrow(/符号链接/);
    await expect(resolveAndReadWorkspaceImage({ cwd: cwdDir, filePath: "fake.png", maxBytes: MAX_ASSET_BYTES })).rejects.toThrow(/魔数|图片格式/);
    await expect(resolveAndReadWorkspaceImage({ cwd: cwdDir, filePath: outsidePng, maxBytes: MAX_ASSET_BYTES })).rejects.toThrow(/超出|工作区/);

    const store = new CanvasStore(() => ({ baseDir: storeDir, isCustom: true }));
    const tools = buildCanvasTools({ store, events: new CanvasEventBus() });
    const createReview = tools.find((t) => t.name === "canvas_create_review")!;
    const ctx: AgentToolContext = {
      agent: {
        id: "agent_sec",
        workspaceId: "wks_sec",
        parentAgentId: null,
        provider: "codex",
        cwd: cwdDir,
        title: "安全测试",
        background: false,
        metadata: {},
      },
      paseo: { agents: { ref: () => ({ timeline: { append: vi.fn(async () => undefined) } }) } } as never,
      notifications: { notify: vi.fn() } as never,
      signal: new AbortController().signal,
    };

    // Mutually exclusive / image-only schema rules
    expect(createReview.input.safeParse({ title: "x", media: [{ label: "a", kind: "image" }] }).success).toBe(false);
    expect(
      createReview.input.safeParse({
        title: "x",
        media: [{ label: "a", kind: "image", url: "https://e.com/a.png", filePath: "real-sub/ok.png" }],
      }).success,
    ).toBe(false);
    expect(
      createReview.input.safeParse({
        title: "x",
        media: [{ label: "v", kind: "video", filePath: "real-sub/ok.png" }],
      }).success,
    ).toBe(false);

    // Symlink rejected at tool execution
    const symRes = await createReview.execute(
      { title: "sym", media: [{ label: "s", kind: "image", filePath: "link-out.png" }] },
      ctx,
    );
    expect(symRes.isError).toBe(true);

    // Truncated 8-byte PNG signature must be rejected via both filePath and data URL
    const pngSigOnly = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await fs.writeFile(path.join(cwdDir, "sig-only.png"), pngSigOnly);
    const sigFileRes = await createReview.execute(
      { title: "sig-file", media: [{ label: "s", kind: "image", filePath: "sig-only.png" }] },
      ctx,
    );
    expect(sigFileRes.isError).toBe(true);
    const sigDataRes = await createReview.execute(
      {
        title: "sig-data",
        media: [{ label: "s", kind: "image", url: `data:image/png;base64,${pngSigOnly.toString("base64")}` }],
      },
      ctx,
    );
    expect(sigDataRes.isError).toBe(true);

    // Undecodable fake WebP (25B), AVIF (36B), GIF (29B) must be rejected via BOTH filePath & data URL after input.parse
    const fakeWebp = Buffer.alloc(25);
    fakeWebp.write("RIFF", 0);
    fakeWebp.writeUInt32LE(17, 4);
    fakeWebp.write("WEBP", 8);
    fakeWebp.write("VP8L", 12);
    fakeWebp.writeUInt32LE(5, 16);
    fakeWebp[20] = 0x2f;
    fakeWebp.writeUInt32LE(0, 21);

    const fakeAvif = Buffer.concat([
      Buffer.from([
        0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
        0x00, 0x00, 0x00, 0x00, 0x61, 0x76, 0x69, 0x66, 0x6d, 0x69, 0x66, 0x31,
      ]),
      Buffer.from([0x00, 0x00, 0x00, 0x0c, 0x6d, 0x64, 0x61, 0x74, 0x01, 0x02, 0x03, 0x04]),
    ]);

    const fakeGif = Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
      0x02, 0x00, 0x03, 0x00, 0x00, 0x00, 0x00,
      0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x03, 0x00, 0x00, 0x02, 0x02, 0x4c, 0x01, 0x00,
      0x3b,
    ]);

    for (const [name, buf, mime] of [
      ["fake.webp", fakeWebp, "image/webp"],
      ["fake.avif", fakeAvif, "image/avif"],
      ["fake.gif", fakeGif, "image/gif"],
    ] as const) {
      await fs.writeFile(path.join(cwdDir, name), buf);
      const parsedFile = createReview.input.parse({
        title: `bad-file-${name}`,
        media: [{ label: name, kind: "image", filePath: name }],
      });
      const fileRes = await createReview.execute(parsedFile, ctx);
      expect(fileRes.isError, `filePath:${name}`).toBe(true);

      const parsedData = createReview.input.parse({
        title: `bad-data-${name}`,
        media: [{ label: name, kind: "image", url: `data:${mime};base64,${buf.toString("base64")}` }],
      });
      const dataRes = await createReview.execute(parsedData, ctx);
      expect(dataRes.isError, `dataUrl:${name}`).toBe(true);
    }
    expect(await store.listCards("wks_sec")).toHaveLength(0);
  });

  it("preserves trailing space in filePath through createReview.input.parse without reading sibling shot.png", async () => {
    const store = new CanvasStore(() => ({ baseDir: storeDir, isCustom: true }));
    const tools = buildCanvasTools({ store, events: new CanvasEventBus() });
    const createReview = tools.find((t) => t.name === "canvas_create_review")!;
    const ctx: AgentToolContext = {
      agent: {
        id: "agent_space_file",
        workspaceId: "wks_space_file",
        parentAgentId: null,
        provider: "codex",
        cwd: cwdDir,
        title: "文件名空格测试",
        background: false,
        metadata: {},
      },
      paseo: { agents: { ref: () => ({ timeline: { append: vi.fn(async () => undefined) } }) } } as never,
      notifications: { notify: vi.fn() } as never,
      signal: new AbortController().signal,
    };

    const spacedPng = makeLargeValidPng(12, 10, 0);
    const plainPng = makeLargeValidPng(7, 7, 0);
    await fs.writeFile(path.join(cwdDir, "shot.png "), spacedPng);
    await fs.writeFile(path.join(cwdDir, "shot.png"), plainPng);

    const parsed = createReview.input.parse({
      title: "Trailing space filename",
      media: [{ label: "spaced", kind: "image", filePath: "shot.png " }],
    });
    const res = await createReview.execute(parsed, ctx);
    expect(res.isError).toBeFalsy();
    const cardId = (res.structuredContent as { cardId: string }).cardId;
    const card = await store.getCard("wks_space_file", cardId);
    expect(card?.assets?.[0]?.width).toBe(12);
    expect(card?.assets?.[0]?.height).toBe(10);
  });

  it("preserves exact cwd with trailing space instead of trimming to a sibling directory", async () => {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-canvas-space-"));
    try {
      const siblingDir = path.join(parent, "project");
      const realCwd = path.join(parent, "project ");
      await fs.mkdir(siblingDir, { recursive: true });
      await fs.mkdir(realCwd, { recursive: true });

      const siblingPng = makeLargeValidPng(4, 4, 0);
      await fs.writeFile(path.join(siblingDir, "shot.png"), siblingPng);

      // Must NOT read sibling "project/shot.png" when cwd is "project "
      await expect(
        resolveAndReadWorkspaceImage({ cwd: realCwd, filePath: "shot.png", maxBytes: MAX_ASSET_BYTES }),
      ).rejects.toThrow(/未找到/);

      // Putting a different image in the real cwd reads ONLY the real cwd image
      const ownPng = makeLargeValidPng(8, 6, 0);
      await fs.writeFile(path.join(realCwd, "shot.png"), ownPng);
      const read = await resolveAndReadWorkspaceImage({
        cwd: realCwd,
        filePath: "shot.png",
        maxBytes: MAX_ASSET_BYTES,
      });
      expect(Buffer.from(read.bytes).equals(ownPng)).toBe(true);
      expect(read.width).toBe(8);
      expect(read.height).toBe(6);
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
  });
});

describe("Chunked sandbox hydration & tool-call transform", () => {
  it("chunks bytes under 1 MiB base64, extracts referenced asset IDs, and hydrates images in sandbox while blocking forged/SVG chunks", () => {
    const assetId = "ast_aabbccddeeff";
    const bigPng = makeLargeValidPng(160, 120, 900 * 1024);
    const chunks = bytesToBase64Chunks(new Uint8Array(bigPng), ASSET_CHUNK_MAX_BASE64_CHARS);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(ASSET_CHUNK_MAX_BASE64_CHARS);
    }

    const html = `<div class="rv-media-frame"><img id="shot" class="rv-img" data-canvas-asset="${assetId}" data-canvas-mime="image/png" alt="Desktop" /></div>`;
    expect(extractReferencedAssetIds(html)).toEqual([assetId]);

    const doc = buildSandboxDocument({
      html,
      mode: "interact",
      theme: DARK_THEME,
      annotations: [],
    });

    const win = new Window({
      url: "https://sandbox.local/",
      settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
    });
    const fakeParent = { postMessage: () => undefined };
    Object.defineProperty(win, "parent", { configurable: true, value: fakeParent });
    win.document.write(doc);
    win.document.close();

    try {
      const sr = win.document.getElementById("paseo-canvas-shadow-host")!.shadowRoot!;
      const img = sr.getElementById("shot") as unknown as HTMLImageElement;
      expect(img.getAttribute("src")).toBeNull();

      // Forged chunk (wrong source) ignored
      win.dispatchEvent(
        new win.MessageEvent("message", {
          data: {
            type: "canvas:asset-chunk",
            assetId,
            mimeType: "image/png",
            chunkIndex: 0,
            totalChunks: 1,
            dataBase64: Buffer.from("AAAA").toString("base64"),
          },
          source: null,
        }),
      );
      expect(img.getAttribute("src")).toBeNull();

      // Disallowed SVG MIME ignored
      win.dispatchEvent(
        new win.MessageEvent("message", {
          data: {
            type: "canvas:asset-chunk",
            assetId,
            mimeType: "image/svg+xml",
            chunkIndex: 0,
            totalChunks: 1,
            dataBase64: Buffer.from("<svg/>").toString("base64"),
          },
          source: fakeParent as never,
        }),
      );
      expect(img.getAttribute("src")).toBeNull();

      // Valid chunked delivery
      chunks.forEach((dataBase64, chunkIndex) => {
        win.dispatchEvent(
          new win.MessageEvent("message", {
            data: {
              type: "canvas:asset-chunk",
              assetId,
              mimeType: "image/png",
              chunkIndex,
              totalChunks: chunks.length,
              dataBase64,
            },
            source: fakeParent as never,
          }),
        );
      });

      const hydratedSrc = img.getAttribute("src") ?? "";
      expect(hydratedSrc.startsWith("blob:") || hydratedSrc.startsWith("data:image/png;base64,")).toBe(true);
      // Verify assembled bytes round-trip identically when falling back to data URL
      if (hydratedSrc.startsWith("data:image/png;base64,")) {
        const decoded = Buffer.from(hydratedSrc.slice("data:image/png;base64,".length), "base64");
        expect(decoded.equals(bigPng)).toBe(true);
      }
    } finally {
      win.close();
    }
  });

  it("keeps Blob URLs alive across bfcache pagehide(persisted:true) and recovers unviewed assets on pageshow after revoke", () => {
    const assetA = "ast_aaaaaaaaaaaa";
    const assetB = "ast_bbbbbbbbbbbb";
    const pngA = makeLargeValidPng(8, 8, 0);
    const pngB = makeLargeValidPng(10, 6, 0);
    const html = `
      <div>
        <img id="imgA" class="rv-img" data-canvas-asset="${assetA}" data-canvas-mime="image/png" alt="A" />
        <img id="imgB" class="rv-img" data-canvas-asset="${assetB}" data-canvas-mime="image/png" alt="B" />
      </div>`;
    const doc = buildSandboxDocument({
      html,
      mode: "interact",
      theme: DARK_THEME,
      annotations: [],
    });

    const win = new Window({
      url: "https://sandbox.local/",
      settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
    });
    const posted: unknown[] = [];
    const fakeParent = {
      postMessage(msg: unknown) {
        posted.push(msg);
      },
    };
    const revoked: string[] = [];
    let urlCounter = 0;
    const origUrl = win.URL;
    Object.defineProperty(origUrl, "createObjectURL", {
      configurable: true,
      value: () => `blob:https://sandbox.local/${++urlCounter}`,
    });
    Object.defineProperty(origUrl, "revokeObjectURL", {
      configurable: true,
      value: (u: string) => {
        revoked.push(u);
      },
    });
    Object.defineProperty(win, "parent", { configurable: true, value: fakeParent });
    win.document.write(doc);
    win.document.close();

    try {
      const sr = win.document.getElementById("paseo-canvas-shadow-host")!.shadowRoot!;
      const imgA = sr.getElementById("imgA") as unknown as HTMLImageElement;
      const imgB = sr.getElementById("imgB") as unknown as HTMLImageElement;

      // Hydrate A only before entering bfcache
      win.dispatchEvent(
        new win.MessageEvent("message", {
          data: {
            type: "canvas:asset-chunk",
            assetId: assetA,
            mimeType: "image/png",
            chunkIndex: 0,
            totalChunks: 1,
            dataBase64: pngA.toString("base64"),
          },
          source: fakeParent as never,
        }),
      );
      expect(imgA.getAttribute("src")).toBe("blob:https://sandbox.local/1");

      // pagehide with persisted: true (bfcache) must NOT revoke Blob URLs
      const bfcacheHide = new win.Event("pagehide");
      Object.defineProperty(bfcacheHide, "persisted", { value: true });
      win.dispatchEvent(bfcacheHide);
      expect(revoked).toEqual([]);

      // Returning from bfcache still hydrates unviewed B cleanly
      win.dispatchEvent(
        new win.MessageEvent("message", {
          data: {
            type: "canvas:asset-chunk",
            assetId: assetB,
            mimeType: "image/png",
            chunkIndex: 0,
            totalChunks: 1,
            dataBase64: pngB.toString("base64"),
          },
          source: fakeParent as never,
        }),
      );
      expect(imgB.getAttribute("src")).toBe("blob:https://sandbox.local/2");

      // Non-persisted pagehide revokes URLs; subsequent pageshow requests re-hydration
      const beforeReady = posted.filter((m) => (m as { type?: string }).type === "canvas:ready").length;
      const permanentHide = new win.Event("pagehide");
      Object.defineProperty(permanentHide, "persisted", { value: false });
      win.dispatchEvent(permanentHide);
      expect(revoked).toEqual([
        "blob:https://sandbox.local/1",
        "blob:https://sandbox.local/2",
      ]);

      const pageShow = new win.Event("pageshow");
      win.dispatchEvent(pageShow);
      const afterReady = posted.filter((m) => (m as { type?: string }).type === "canvas:ready").length;
      expect(afterReady).toBe(beforeReady + 1);
      // After reset, sending A again produces a fresh blob URL
      win.dispatchEvent(
        new win.MessageEvent("message", {
          data: {
            type: "canvas:asset-chunk",
            assetId: assetA,
            mimeType: "image/png",
            chunkIndex: 0,
            totalChunks: 1,
            dataBase64: pngA.toString("base64"),
          },
          source: fakeParent as never,
        }),
      );
      expect(imgA.getAttribute("src")).toBe("blob:https://sandbox.local/3");
    } finally {
      win.close();
    }
  });

  it("renders visible error fallback with retry button and notifies host when sandbox img fails to decode", () => {
    const assetId = "ast_deadbeef0001";
    const validPng = makeLargeValidPng(4, 4, 0);
    const html = `<div class="rv-media-frame"><img id="bad-decode" class="rv-img" data-canvas-asset="${assetId}" data-canvas-mime="image/png" alt="Broken" /></div>`;
    const doc = buildSandboxDocument({
      html,
      mode: "interact",
      theme: DARK_THEME,
      annotations: [],
    });

    const win = new Window({
      url: "https://sandbox.local/",
      settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
    });
    const posted: unknown[] = [];
    const fakeParent = {
      postMessage(msg: unknown) {
        posted.push(msg);
      },
    };
    Object.defineProperty(win, "parent", { configurable: true, value: fakeParent });
    win.document.write(doc);
    win.document.close();

    try {
      const sr = win.document.getElementById("paseo-canvas-shadow-host")!.shadowRoot!;
      const img = sr.getElementById("bad-decode") as unknown as HTMLImageElement;

      win.dispatchEvent(
        new win.MessageEvent("message", {
          data: {
            type: "canvas:asset-chunk",
            assetId,
            mimeType: "image/png",
            chunkIndex: 0,
            totalChunks: 1,
            dataBase64: validPng.toString("base64"),
          },
          source: fakeParent as never,
        }),
      );

      // Simulate browser decode error on the img element
      img.dispatchEvent(new win.Event("error"));

      expect(img.getAttribute("data-asset-error")).toBe("true");
      const errBox = sr.querySelector(`[data-asset-error-for="${assetId}"]`);
      expect(errBox).not.toBeNull();
      expect(errBox?.textContent).toContain("图片解码失败");
      const retryBtn = errBox?.querySelector("button");
      expect(retryBtn).not.toBeNull();
      expect(posted.some((m) => (m as { type?: string; assetId?: string }).type === "canvas:asset-error" && (m as { assetId?: string }).assetId === assetId)).toBe(true);

      // Clicking retry removes the error banner and asks host to re-send chunks via canvas:ready
      const readyBefore = posted.filter((m) => (m as { type?: string }).type === "canvas:ready").length;
      (retryBtn as unknown as { click: () => void }).click();
      expect(sr.querySelector(`[data-asset-error-for="${assetId}"]`)).toBeNull();
      const readyAfter = posted.filter((m) => (m as { type?: string }).type === "canvas:ready").length;
      expect(readyAfter).toBe(readyBefore + 1);
    } finally {
      win.close();
    }
  });

  it("summarizes large data:image URLs and asset counts in tool-call-transform without dumping base64", () => {
    const bigDataUrl = `data:image/png;base64,${"A".repeat(800_000)}`;
    const item = {
      type: "tool_call",
      callId: "call_rv_1",
      name: "canvas_create_review",
      status: "completed",
      detail: {
        type: "unknown",
        input: {
          title: "高清截图对比",
          media: [
            { label: "A", kind: "image", url: bigDataUrl },
            { label: "B", kind: "image", filePath: "shots/b.png" },
          ],
        },
        output: {
          structuredContent: {
            cardId: "crd_abcd1234",
            version: 1,
            mediaCount: 2,
            decisionCount: 0,
            assetCount: 2,
            totalAssetBytes: 1_500_000,
            byteLength: 4200,
          },
        },
      },
      error: null,
    } as unknown as ToolCallTimelineItem;

    const transformed = transformCanvasToolCall({ item, phase: "complete" });
    expect(transformed).toBeDefined();
    const data = transformed!.items[0]!.data as {
      inputPreview?: string;
      detailFields?: Array<{ label: string; value: string }>;
    };
    expect(data.inputPreview).toContain("[Image image/png");
    expect(data.inputPreview).not.toContain("AAAAAAAAAAAA");
    expect(data.detailFields?.some((f) => f.label === "托管图片" && f.value.includes("2"))).toBe(true);
    expect(data.detailFields?.some((f) => f.label === "图片体积" && f.value.includes("MB"))).toBe(true);
  });
});
