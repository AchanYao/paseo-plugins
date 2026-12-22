import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PRESET_AVATAR_DATA_URLS } from "../shared/chat-card/avatars-data.js";
import { DEFAULT_ME, renderMessages } from "../shared/chat-card/core.js";
import type {
  ChatCardAvatarPresetId,
  ChatCardLayout,
  ChatCardMessage,
  ChatCardRenderedPage,
  ChatCardScale,
  ChatCardTheme,
} from "../shared/contract.js";
import { validateOptionalHostPath } from "../shared/logic.js";
import type { ChatCardImageCache } from "./cache.js";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const DEFAULT_RENDER_TIMEOUT_MS = 30_000;

export interface RendererConfig {
  playwrightNodePath?: string;
  chromiumExecutablePath?: string;
  timeoutMs?: number;
}

export interface RenderChatCardInput {
  messages: readonly ChatCardMessage[];
  theme: ChatCardTheme;
  layout: ChatCardLayout;
  scale: ChatCardScale;
  contactName: string;
  avatarPresetId: ChatCardAvatarPresetId;
  footer: string;
}

export interface RenderChatCardOutput {
  pages: ChatCardRenderedPage[];
  engine: "playwright" | "cdp";
  theme: ChatCardTheme;
  layout: ChatCardLayout;
  scale: ChatCardScale;
  contactName: string;
  messageCount: number;
}

interface PlaywrightLocatorLike {
  count(): Promise<number>;
  nth(index: number): {
    screenshot(options: {
      type: "png";
      animations?: "disabled" | "allow";
      timeout?: number;
    }): Promise<Buffer>;
  };
}

interface PlaywrightPageLike {
  setContent(html: string, options?: { waitUntil?: string; timeout?: number }): Promise<void>;
  evaluate(fn: () => unknown): Promise<unknown>;
  locator(selector: string): PlaywrightLocatorLike;
}

interface PlaywrightContextLike {
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

interface PlaywrightBrowserLike {
  newContext(options: {
    viewport: { width: number; height: number };
    deviceScaleFactor: number;
    offline?: boolean;
  }): Promise<PlaywrightContextLike>;
  close(): Promise<void>;
}

export interface PlaywrightModuleLike {
  chromium: {
    launch(options: {
      headless: boolean;
      executablePath?: string;
      timeout?: number;
    }): Promise<PlaywrightBrowserLike>;
  };
}

export function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

export function readPngDimensions(buffer: Buffer): { width: number; height: number } {
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error("无效的 PNG 数据（缺少 PNG 文件头）");
  }
  const chunkType = buffer.subarray(12, 16).toString("ascii");
  if (chunkType !== "IHDR") {
    throw new Error("无效的 PNG 数据（缺少 IHDR 块）");
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  if (width <= 0 || height <= 0) {
    throw new Error("无效的 PNG 尺寸");
  }
  return { width, height };
}

export function buildChatCardHtml(input: RenderChatCardInput): {
  html: string;
  pageCount: number;
  contactName: string;
  messageCount: number;
} {
  const avatarDataUrl =
    PRESET_AVATAR_DATA_URLS[input.avatarPresetId] ?? PRESET_AVATAR_DATA_URLS.claude;
  const rendered = renderMessages(input.messages, {
    layout: input.layout,
    theme: input.theme,
    contactName: input.contactName || "助手",
    footer: input.footer,
    avatars: {
      me: DEFAULT_ME,
      them: avatarDataUrl,
    },
  });
  return {
    html: rendered.html,
    pageCount: rendered.pages.length,
    contactName: rendered.contactName,
    messageCount: rendered.messages.length,
  };
}

function isPlaywrightModule(mod: unknown): mod is PlaywrightModuleLike {
  return (
    Boolean(mod) &&
    typeof mod === "object" &&
    "chromium" in (mod as Record<string, unknown>) &&
    typeof (mod as PlaywrightModuleLike).chromium?.launch === "function"
  );
}

function tryRequireModule(req: NodeRequire, specifier: string): PlaywrightModuleLike | null {
  try {
    const loaded = req(specifier);
    return isPlaywrightModule(loaded) ? loaded : null;
  } catch {
    return null;
  }
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function tryLoadFromPath(basePath: string): PlaywrightModuleLike | null {
  try {
    const resolved = path.resolve(expandHomePath(basePath));
    if (!fs.existsSync(resolved)) return null;

    const stat = fs.statSync(resolved);
    const anchor = stat.isDirectory() ? path.join(resolved, "package.json") : resolved;
    const req = createRequire(anchor);

    const candidates = [
      resolved,
      path.join(resolved, "playwright"),
      path.join(resolved, "playwright-core"),
      path.join(resolved, "node_modules", "playwright"),
      path.join(resolved, "node_modules", "playwright-core"),
    ];
    for (const candidate of candidates) {
      if (!fs.existsSync(candidate)) continue;
      const mod = tryRequireModule(req, candidate);
      if (mod) return mod;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Dynamically locate an installed Playwright or Playwright-Core module without hardcoding
 * user-specific paths or statically bundling Playwright into the plugin.
 */
export function discoverPlaywright(config: RendererConfig = {}): PlaywrightModuleLike | null {
  // 1. Explicit setting override (validated)
  if (config.playwrightNodePath?.trim()) {
    const check = validateOptionalHostPath(config.playwrightNodePath, "Playwright 路径");
    if (check.ok && check.normalized) {
      const mod = tryLoadFromPath(check.normalized);
      if (mod) return mod;
    }
  }

  // 2. Environment overrides
  for (const envVar of [process.env.PLAYWRIGHT_NODE_PATH, process.env.PLAYWRIGHT_MODULE]) {
    if (envVar?.trim()) {
      const mod = tryLoadFromPath(envVar);
      if (mod) return mod;
    }
  }

  // 3. NODE_PATH directories
  if (process.env.NODE_PATH) {
    for (const entry of process.env.NODE_PATH.split(path.delimiter)) {
      if (!entry.trim()) continue;
      const mod = tryLoadFromPath(entry);
      if (mod) return mod;
    }
  }

  // 4. Standard resolution from cwd and current host entrypoint (e.g., Paseo daemon tree)
  const anchors: string[] = [path.join(process.cwd(), "package.json")];
  if (process.argv[1] && fs.existsSync(process.argv[1])) {
    try {
      anchors.push(fs.realpathSync(process.argv[1]));
    } catch {
      anchors.push(process.argv[1]);
    }
  }

  const pkgNames = ["playwright", "playwright-core"];
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor);
      for (const pkg of pkgNames) {
        const mod = tryRequireModule(req, pkg);
        if (mod) return mod;
      }
    } catch {
      // continue
    }
  }

  // 5. Common global node_modules locations
  const globalDirs = [
    "/opt/homebrew/lib/node_modules",
    "/usr/local/lib/node_modules",
    path.join(os.homedir(), ".npm-global", "lib", "node_modules"),
    path.join(os.homedir(), ".local", "lib", "node_modules"),
  ];
  for (const dir of globalDirs) {
    const mod = tryLoadFromPath(dir);
    if (mod) return mod;
  }

  return null;
}

function findPlaywrightCachedChromium(): string | undefined {
  const cacheRoots = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(os.homedir(), "Library", "Caches", "ms-playwright"),
    path.join(os.homedir(), ".cache", "ms-playwright"),
  ].filter((p): p is string => Boolean(p && p.trim()));

  for (const root of cacheRoots) {
    if (!fs.existsSync(root)) continue;
    let entries: string[];
    try {
      const revisionOf = (name: string): number => {
        const match = /-(\d+)$/.exec(name);
        return match ? Number(match[1]) : 0;
      };
      const isFullChromium = (name: string): number => (name.startsWith("chromium-") ? 1 : 0);
      entries = fs
        .readdirSync(root)
        .sort((a, b) => revisionOf(b) - revisionOf(a) || isFullChromium(b) - isFullChromium(a));
    } catch {
      continue;
    }
    for (const dir of entries) {
      if (!dir.startsWith("chromium-") && !dir.startsWith("chromium_headless_shell-")) {
        continue;
      }
      const base = path.join(root, dir);
      const candidates = [
        path.join(
          base,
          "chrome-mac-arm64",
          "Google Chrome for Testing.app",
          "Contents",
          "MacOS",
          "Google Chrome for Testing",
        ),
        path.join(
          base,
          "chrome-mac-x64",
          "Google Chrome for Testing.app",
          "Contents",
          "MacOS",
          "Google Chrome for Testing",
        ),
        path.join(base, "chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"),
        path.join(base, "chrome-headless-shell-mac-arm64", "chrome-headless-shell"),
        path.join(base, "chrome-headless-shell-mac-x64", "chrome-headless-shell"),
        path.join(base, "chrome-linux", "chrome"),
        path.join(base, "chrome-headless-shell-linux64", "chrome-headless-shell"),
      ];
      for (const candidate of candidates) {
        if (isRegularFile(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

/**
 * Discover a usable local Chromium/Chrome binary for Playwright or zero-Playwright CDP fallback.
 */
export function discoverChromiumExecutable(config: RendererConfig = {}): string | undefined {
  if (config.chromiumExecutablePath?.trim()) {
    const check = validateOptionalHostPath(
      config.chromiumExecutablePath,
      "Chromium 可执行文件路径",
    );
    if (check.ok && check.normalized) {
      const resolved = path.resolve(expandHomePath(check.normalized));
      if (isRegularFile(resolved)) return resolved;
    }
  }

  for (const envPath of [
    process.env.CHROMIUM_EXECUTABLE_PATH,
    process.env.WEB_BROWSE_CHROME,
    process.env.CHROME_PATH,
  ]) {
    if (envPath?.trim()) {
      const resolved = path.resolve(expandHomePath(envPath));
      if (isRegularFile(resolved)) return resolved;
    }
  }

  const cached = findPlaywrightCachedChromium();
  if (cached) return cached;

  const systemCandidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ];
  for (const candidate of systemCandidates) {
    if (isRegularFile(candidate)) return candidate;
  }

  return undefined;
}

export async function renderHtmlScreensWithPlaywright(
  html: string,
  layout: ChatCardLayout,
  scale: ChatCardScale,
  playwright: PlaywrightModuleLike,
  options: { executablePath?: string; timeoutMs?: number } = {},
): Promise<Buffer[]> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
  let browser: PlaywrightBrowserLike | null = null;

  try {
    try {
      browser = await playwright.chromium.launch({
        headless: true,
        timeout: timeoutMs,
        ...(options.executablePath ? { executablePath: options.executablePath } : {}),
      });
    } catch (err) {
      if (options.executablePath) throw err;
      const fallbackBin = discoverChromiumExecutable();
      if (!fallbackBin) throw err;
      browser = await playwright.chromium.launch({
        headless: true,
        timeout: timeoutMs,
        executablePath: fallbackBin,
      });
    }

    const context = await browser.newContext({
      viewport: { width: layout === "pc" ? 1160 : 460, height: 900 },
      deviceScaleFactor: scale,
      offline: true,
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "load", timeout: timeoutMs });
    await page.evaluate(async () => {
      const fonts = (globalThis as { document?: { fonts?: { ready?: Promise<unknown> } } })
        .document?.fonts;
      if (fonts?.ready) {
        await fonts.ready;
      }
    });

    const screens = page.locator(".screen");
    const count = await screens.count();
    if (count === 0) {
      throw new Error("渲染失败：未找到任何对话卡片页面（.screen）");
    }

    const buffers: Buffer[] = [];
    for (let i = 0; i < count; i++) {
      const png = await screens.nth(i).screenshot({
        type: "png",
        animations: "disabled",
        timeout: timeoutMs,
      });
      buffers.push(Buffer.from(png));
    }
    return buffers;
  } finally {
    if (browser) {
      await browser.close().catch(() => undefined);
    }
  }
}

function httpJsonLocal(
  port: number,
  urlPath: string,
  timeoutMs: number,
  method: "GET" | "PUT" = "GET",
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("本地 Chromium DevTools 响应超时"));
    });
    req.end();
  });
}

class SimpleCdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly eventListeners = new Map<string, Set<(params: unknown) => void>>();
  private readonly eventRejecters = new Set<(err: Error) => void>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    const failAll = (reason: string) => {
      if (this.closed) return;
      this.closed = true;
      const err = new Error(reason);
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
      for (const rejectEvent of this.eventRejecters) {
        rejectEvent(err);
      }
      this.eventRejecters.clear();
      this.eventListeners.clear();
    };
    ws.addEventListener("close", () => failAll("Chromium DevTools 连接已意外断开"));
    ws.addEventListener("error", () => failAll("Chromium DevTools 通信出错"));
    ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error && typeof msg.error === "object") {
          const errMsg = String((msg.error as { message?: unknown }).message ?? "CDP error");
          entry.reject(new Error(errMsg));
        } else {
          entry.resolve(msg.result);
        }
      } else if (typeof msg.method === "string") {
        const listeners = this.eventListeners.get(msg.method);
        if (listeners) {
          for (const fn of listeners) fn(msg.params);
        }
      }
    });
  }

  static connect(wsUrl: string, timeoutMs: number): Promise<SimpleCdpClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("连接 Chromium DevTools WebSocket 超时"));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new SimpleCdpClient(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("连接 Chromium DevTools WebSocket 失败"));
      });
    });
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 指令超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitForEvent(method: string, timeoutMs = 15_000): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error("CDP 连接已关闭"));
    }
    return new Promise((resolve, reject) => {
      const set = this.eventListeners.get(method) ?? new Set();
      this.eventListeners.set(method, set);
      const cleanup = () => {
        clearTimeout(timer);
        set.delete(handler);
        this.eventRejecters.delete(onAbort);
      };
      const onAbort = (err: Error) => {
        cleanup();
        reject(err);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`等待页面事件超时：${method}`));
      }, timeoutMs);
      const handler = (params: unknown) => {
        cleanup();
        resolve(params);
      };
      this.eventRejecters.add(onAbort);
      set.add(handler);
    });
  }

  close(): void {
    this.closed = true;
    const err = new Error("CDP 连接已关闭");
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
    for (const rejectEvent of this.eventRejecters) {
      rejectEvent(err);
    }
    this.eventRejecters.clear();
    this.eventListeners.clear();
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

/**
 * Zero-Playwright fallback using local Chromium/Chrome headless + native Node WebSocket CDP.
 * Never uses shell: true; enforces strict timeouts and tears down child process + temp dir in finally.
 */
export async function renderHtmlScreensWithCdp(
  html: string,
  layout: ChatCardLayout,
  scale: ChatCardScale,
  executablePath: string,
  timeoutMs = DEFAULT_RENDER_TIMEOUT_MS,
): Promise<Buffer[]> {
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "paseo-chat-card-cdp-"));
  const profileDir = path.join(workDir, "profile");
  const htmlPath = path.join(workDir, "card.html");
  await fsp.mkdir(profileDir, { recursive: true, mode: 0o700 });
  await fsp.writeFile(htmlPath, html, { encoding: "utf8", mode: 0o600 });

  const viewportWidth = layout === "pc" ? 1160 : 460;
  const child = spawn(
    executablePath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--metrics-recording-only",
      "--hide-scrollbars",
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      `--user-data-dir=${profileDir}`,
      "about:blank",
    ],
    {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    },
  );

  let cdp: SimpleCdpClient | null = null;
  try {
    const port = await new Promise<number>((resolve, reject) => {
      let stderrBuf = "";
      const timer = setTimeout(() => {
        reject(new Error("启动无头 Chromium 超时"));
      }, Math.min(timeoutMs, 15_000));

      const onData = (chunk: Buffer) => {
        stderrBuf += chunk.toString("utf8");
        const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderrBuf);
        if (match) {
          clearTimeout(timer);
          child.stderr?.off("data", onData);
          child.stderr?.resume();
          resolve(Number(match[1]));
        }
      };

      child.stderr?.on("data", onData);
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`无头 Chromium 意外退出（exit=${code ?? "null"}）`));
      });
    });

    const targets = (await httpJsonLocal(port, "/json/list", 5_000, "GET")) as Array<{
      type?: string;
      webSocketDebuggerUrl?: string;
    }>;
    let pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
    if (!pageTarget) {
      const created = (await httpJsonLocal(port, "/json/new?about:blank", 5_000, "PUT").catch(
        () => null,
      )) as { webSocketDebuggerUrl?: string } | null;
      if (created?.webSocketDebuggerUrl) {
        pageTarget = created;
      }
    }
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error("未找到 Chromium 页面调试目标");
    }

    cdp = await SimpleCdpClient.connect(pageTarget.webSocketDebuggerUrl, 10_000);
    await cdp.send("Page.enable", {}, timeoutMs);
    await cdp.send("Network.enable", {}, timeoutMs);
    await cdp.send(
      "Network.emulateNetworkConditions",
      {
        offline: true,
        latency: 0,
        downloadThroughput: 0,
        uploadThroughput: 0,
      },
      timeoutMs,
    );
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: viewportWidth,
        height: 1200,
        deviceScaleFactor: scale,
        mobile: false,
      },
      timeoutMs,
    );

    const loadDone = cdp.waitForEvent("Page.loadEventFired", timeoutMs);
    await cdp.send("Page.navigate", { url: pathToFileURL(htmlPath).href }, timeoutMs);
    await loadDone;

    const measured = await cdp.send<{ result?: { value?: string } }>(
      "Runtime.evaluate",
      {
        expression: `(async () => {
          if (document.fonts && document.fonts.ready) await document.fonts.ready;
          const nodes = Array.from(document.querySelectorAll('.screen'));
          return JSON.stringify(nodes.map((el) => {
            const r = el.getBoundingClientRect();
            return {
              x: r.left + window.scrollX,
              y: r.top + window.scrollY,
              width: Math.ceil(r.width),
              height: Math.ceil(r.height),
            };
          }));
        })()`,
        awaitPromise: true,
        returnByValue: true,
      },
      timeoutMs,
    );

    const rects = JSON.parse(measured.result?.value ?? "[]") as Array<{
      x: number;
      y: number;
      width: number;
      height: number;
    }>;
    if (!rects.length) {
      throw new Error("渲染失败：未找到任何对话卡片页面（.screen）");
    }

    const buffers: Buffer[] = [];
    for (const rect of rects) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      // deviceScaleFactor is already applied via Emulation.setDeviceMetricsOverride, so clip.scale=1
      // outputs exact width*scale x height*scale crisp retina pixels.
      const shot = await cdp.send<{ data?: string }>(
        "Page.captureScreenshot",
        {
          format: "png",
          fromSurface: true,
          captureBeyondViewport: true,
          clip: {
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            scale: 1,
          },
        },
        timeoutMs,
      );
      if (!shot.data) {
        throw new Error("Chromium 截图返回空数据");
      }
      buffers.push(Buffer.from(shot.data, "base64"));
    }

    if (!buffers.length) {
      throw new Error("未能截取有效的对话卡片页面");
    }
    return buffers;
  } finally {
    if (cdp) {
      cdp.close();
    }
    if (child.exitCode === null && !child.killed) {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (child.exitCode === null) {
            child.kill("SIGKILL");
          }
          resolve();
        }, 1_500);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface RenderDeps {
  discoverPlaywrightFn?: (config: RendererConfig) => PlaywrightModuleLike | null;
  discoverChromiumFn?: (config: RendererConfig) => string | undefined;
  renderPlaywrightFn?: typeof renderHtmlScreensWithPlaywright;
  renderCdpFn?: typeof renderHtmlScreensWithCdp;
}

/**
 * Render selected chat messages into paginated crisp PNG images and persist them into cache.
 */
export async function renderChatCardPages(
  input: RenderChatCardInput,
  cache: ChatCardImageCache,
  config: RendererConfig = {},
  deps: RenderDeps = {},
): Promise<RenderChatCardOutput> {
  const built = buildChatCardHtml(input);
  if (built.messageCount === 0 || built.pageCount === 0) {
    throw new Error("没有可渲染的有效对话消息");
  }

  const findPw = deps.discoverPlaywrightFn ?? discoverPlaywright;
  const findChrome = deps.discoverChromiumFn ?? discoverChromiumExecutable;
  const runPw = deps.renderPlaywrightFn ?? renderHtmlScreensWithPlaywright;
  const runCdp = deps.renderCdpFn ?? renderHtmlScreensWithCdp;

  const timeoutMs = config.timeoutMs ?? DEFAULT_RENDER_TIMEOUT_MS;
  const executablePath = findChrome(config);
  const playwright = findPw(config);

  let rawBuffers: Buffer[];
  let engine: "playwright" | "cdp";

  if (playwright) {
    let explicitChrome: string | undefined;
    if (config.chromiumExecutablePath?.trim()) {
      const check = validateOptionalHostPath(
        config.chromiumExecutablePath,
        "Chromium 可执行文件路径",
      );
      if (check.ok && check.normalized) {
        const candidate = path.resolve(expandHomePath(check.normalized));
        if (isRegularFile(candidate)) {
          explicitChrome = candidate;
        }
      }
    }
    rawBuffers = await runPw(built.html, input.layout, input.scale, playwright, {
      executablePath: explicitChrome,
      timeoutMs,
    });
    engine = "playwright";
  } else if (executablePath) {
    rawBuffers = await runCdp(built.html, input.layout, input.scale, executablePath, timeoutMs);
    engine = "cdp";
  } else {
    throw new Error(
      "未找到本地 Playwright 或 Chromium/Chrome。请在插件设置中配置 Playwright 模块路径或 Chromium 可执行文件路径。",
    );
  }

  const pages: ChatCardRenderedPage[] = [];
  for (let i = 0; i < rawBuffers.length; i++) {
    const buffer = rawBuffers[i]!;
    const dims = readPngDimensions(buffer);
    const saved = await cache.savePng(buffer, dims);
    pages.push({
      imageId: saved.imageId,
      pageIndex: i,
      width: saved.width,
      height: saved.height,
      byteLength: saved.byteLength,
      filePath: saved.filePath,
      dataUrl: `data:image/png;base64,${buffer.toString("base64")}`,
    });
  }

  return {
    pages,
    engine,
    theme: input.theme,
    layout: input.layout,
    scale: input.scale,
    contactName: built.contactName,
    messageCount: built.messageCount,
  };
}

export function probeRendererRuntime(config: RendererConfig = {}): {
  playwrightAvailable: boolean;
  chromiumAvailable: boolean;
  engineHint: string;
} {
  const pw = discoverPlaywright(config);
  const chrome = discoverChromiumExecutable(config);
  const playwrightAvailable = pw !== null;
  const chromiumAvailable = Boolean(chrome);
  const engineHint = playwrightAvailable
    ? "Playwright Chromium 就绪"
    : chromiumAvailable
      ? "本地 Chromium / Chrome（CDP 无头引擎）就绪"
      : "未检测到 Playwright 或本地 Chrome/Chromium，请在下方配置路径";
  return { playwrightAvailable, chromiumAvailable, engineHint };
}
