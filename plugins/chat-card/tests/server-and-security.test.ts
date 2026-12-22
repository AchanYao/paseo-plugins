import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import { ChatCardImageCache } from "../server/cache.js";
import {
  discoverChromiumExecutable,
  discoverPlaywright,
  renderChatCardPages,
  type PlaywrightModuleLike,
} from "../server/renderer.js";
import {
  chatCardGetMessagesRpc,
  chatCardRenderPngRpc,
  chatCardRuntimeStatusRpc,
  DEFAULT_CHAT_CARD_SETTINGS,
} from "../shared/contract.js";

function makeMinimalValidPng(width = 420, height = 800): Buffer {
  const buf = Buffer.alloc(36);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

describe("cache confinement, pruning, and renderer runtime", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "paseo-chat-card-test-"));
  });

  afterEach(async () => {
    if (tmpDir) {
      await fsp.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("saves valid PNGs strictly confined inside cacheDir with UUID filenames", async () => {
    const cacheDir = path.join(tmpDir, "cache");
    const cache = new ChatCardImageCache({ cacheDir, maxImages: 5 });
    const entry = await cache.savePng(makeMinimalValidPng(840, 1200), { width: 840, height: 1200 });

    const realCacheDir = fs.realpathSync(cacheDir);
    expect(path.dirname(entry.filePath)).toBe(realCacheDir);
    expect(path.basename(entry.filePath)).toBe(`${entry.imageId}.png`);
    expect(fs.existsSync(entry.filePath)).toBe(true);
    expect(entry.width).toBe(840);
    expect(entry.height).toBe(1200);
    expect(entry.byteLength).toBe(36);
  });

  it("rejects non-PNG payloads when saving", async () => {
    const cache = new ChatCardImageCache({ cacheDir: path.join(tmpDir, "cache") });
    await expect(
      cache.savePng(Buffer.from("plain text not png"), { width: 100, height: 100 }),
    ).rejects.toThrow(/PNG/);
  });

  it("auto-prunes old cached images beyond maxImages limit even when saved within the same millisecond", async () => {
    const cacheDir = path.join(tmpDir, "prune-cache");
    const cache = new ChatCardImageCache({ cacheDir, maxImages: 3 });

    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_735_000_000_000);
    const savedPaths: string[] = [];
    try {
      for (let i = 0; i < 6; i++) {
        const saved = await cache.savePng(makeMinimalValidPng(400, 400), {
          width: 400,
          height: 400,
        });
        savedPaths.push(saved.filePath);
      }
    } finally {
      nowSpy.mockRestore();
    }

    expect(cache.getStats().cachedImageCount).toBe(3);
    expect(fs.existsSync(savedPaths[0]!)).toBe(false);
    expect(fs.existsSync(savedPaths[1]!)).toBe(false);
    expect(fs.existsSync(savedPaths[2]!)).toBe(false);
    expect(fs.existsSync(savedPaths[3]!)).toBe(true);
    expect(fs.existsSync(savedPaths[4]!)).toBe(true);
    expect(fs.existsSync(savedPaths[5]!)).toBe(true);

    const filesOnDisk = (await fsp.readdir(cacheDir)).filter((f) => f.endsWith(".png"));
    expect(filesOnDisk).toHaveLength(3);
  });

  it("ignores directory paths and dangling symlinks safely during browser/Playwright discovery", async () => {
    const dangling = path.join(tmpDir, "dangling-link");
    await fsp.symlink(path.join(tmpDir, "does-not-exist"), dangling);

    expect(() => discoverPlaywright({ playwrightNodePath: dangling })).not.toThrow();
    expect(() => discoverPlaywright({ playwrightNodePath: "../traversal" })).not.toThrow();

    // Passing a directory as chromiumExecutablePath must NOT return the directory itself
    const discovered = discoverChromiumExecutable({ chromiumExecutablePath: tmpDir });
    expect(discovered).not.toBe(tmpDir);
  });

  it("renders pages with mocked Playwright and guarantees browser.close() in finally", async () => {
    const cache = new ChatCardImageCache({ cacheDir: path.join(tmpDir, "pw-cache") });
    const closeBrowser = vi.fn(async () => undefined);
    const fakePng = makeMinimalValidPng(840, 1240);

    const fakePlaywright: PlaywrightModuleLike = {
      chromium: {
        launch: vi.fn(async () => ({
          newContext: vi.fn(async () => ({
            newPage: vi.fn(async () => ({
              setContent: vi.fn(async () => undefined),
              evaluate: vi.fn(async <T,>() => undefined as T),
              locator: vi.fn(() => ({
                count: vi.fn(async () => 2),
                nth: vi.fn(() => ({
                  screenshot: vi.fn(async () => fakePng),
                })),
              })),
            })),
            close: vi.fn(async () => undefined),
          })),
          close: closeBrowser,
        })),
      },
    };

    const result = await renderChatCardPages(
      {
        messages: [
          { id: "1", side: "me", text: "你好", at: 1735000000000 },
          { id: "2", side: "them", text: "你好呀！", at: 1735000010000 },
        ],
        theme: "wechat",
        layout: "phone",
        scale: 2,
        contactName: "Claude",
        avatarPresetId: "claude",
        footer: "",
      },
      cache,
      {},
      {
        discoverPlaywrightFn: () => fakePlaywright,
        discoverChromiumFn: () => undefined,
      },
    );

    expect(result.engine).toBe("playwright");
    expect(result.pages).toHaveLength(2);
    expect(result.pages[0]?.width).toBe(840);
    expect(result.pages[0]?.height).toBe(1240);
    expect(result.pages[0]?.dataUrl).toMatch(/^data:image\/png;base64,/);
    expect(closeBrowser).toHaveBeenCalledTimes(1);
  });

  it("falls back to CDP engine when Playwright is unavailable and surfaces clear error when neither exists", async () => {
    const cache = new ChatCardImageCache({ cacheDir: path.join(tmpDir, "cdp-cache") });
    const fakePng = makeMinimalValidPng(1080, 900);

    const cdpResult = await renderChatCardPages(
      {
        messages: [{ id: "1", side: "me", text: "测试 CDP 引擎", at: null }],
        theme: "ink",
        layout: "pc",
        scale: 3,
        contactName: "Grok",
        avatarPresetId: "grok",
        footer: "CDP",
      },
      cache,
      {},
      {
        discoverPlaywrightFn: () => null,
        discoverChromiumFn: () => "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        renderCdpFn: vi.fn(async () => [fakePng]),
      },
    );
    expect(cdpResult.engine).toBe("cdp");
    expect(cdpResult.pages).toHaveLength(1);

    await expect(
      renderChatCardPages(
        {
          messages: [{ id: "1", side: "me", text: "无引擎测试", at: null }],
          theme: "wechat",
          layout: "phone",
          scale: 2,
          contactName: "助手",
          avatarPresetId: "claude",
          footer: "",
        },
        cache,
        {},
        {
          discoverPlaywrightFn: () => null,
          discoverChromiumFn: () => undefined,
        },
      ),
    ).rejects.toThrow(/Playwright/);
  });

  it("registers all server RPC handlers via index.server.ts contribute()", async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({
          status: "ready" as const,
          revision: "1",
          values: DEFAULT_CHAT_CARD_SETTINGS,
        }),
      }),
      handle: (contract: { name: string }, handler: (...args: unknown[]) => unknown) => {
        handlers.set(contract.name, handler);
      },
    } as unknown as PluginServerContext;

    const cleanup = contribute(fakeServer);
    expect(handlers.has(chatCardGetMessagesRpc.name)).toBe(true);
    expect(handlers.has(chatCardRenderPngRpc.name)).toBe(true);
    expect(handlers.has("chat-card.copy-image")).toBe(false);
    expect(handlers.has(chatCardRuntimeStatusRpc.name)).toBe(true);

    const status = (await handlers.get(chatCardRuntimeStatusRpc.name)!({})) as Record<
      string,
      unknown
    >;
    expect(status.platform).toBe(process.platform);
    expect(status.cacheDir).toContain("paseo-chat-card");
    expect("clipboardSupported" in status).toBe(false);

    if (typeof cleanup === "function") cleanup();
  });
});
