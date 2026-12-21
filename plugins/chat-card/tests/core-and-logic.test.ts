import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PRESET_AVATAR_DATA_URLS } from "../shared/chat-card/avatars-data.js";
import { PRESETS, renderMessages, resolvePresetAvatar, THEMES } from "../shared/chat-card/core.js";
import {
  countConversationTurns,
  displayNameForModel,
  formatBytes,
  previewMessageText,
  resolveAvatarPresetId,
  selectRecentTurnIds,
  validateChatCardSettings,
  validateOptionalHostPath,
} from "../shared/logic.js";
import { buildChatCardHtml, readPngDimensions } from "../server/renderer.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AVATARS_DIR = path.resolve(HERE, "../shared/chat-card/avatars");

describe("vendored chat-card integration and shared logic", () => {
  it("bundles all 6 preset avatars matching the vendored JPG files byte-for-byte", () => {
    expect(PRESETS.map((p) => p.id)).toEqual(["claude", "gpt", "grok", "gemini", "qwen", "kimi"]);
    for (const preset of PRESETS) {
      const jpgPath = path.join(AVATARS_DIR, `${preset.id}.jpg`);
      const expected = `data:image/jpeg;base64,${fs.readFileSync(jpgPath).toString("base64")}`;
      expect(PRESET_AVATAR_DATA_URLS[preset.id]).toBe(expected);
    }
  });

  it("exposes all 3 polished themes (wechat, editorial, ink)", () => {
    expect(THEMES.map((t) => t.id)).toEqual(["wechat", "editorial", "ink"]);
  });

  it("matches model names to preset avatar IDs via vendored resolvePresetAvatar", () => {
    expect(resolvePresetAvatar("anthropic/claude-sonnet-4")).toBe("./avatars/claude.jpg");
    expect(resolveAvatarPresetId("anthropic/claude-sonnet-4")).toBe("claude");
    expect(resolveAvatarPresetId("google/gemini-2.5-pro")).toBe("gemini");
    expect(resolveAvatarPresetId("openai/gpt-5-codex")).toBe("gpt");
    expect(resolveAvatarPresetId("xai/grok-3")).toBe("grok");
    expect(resolveAvatarPresetId("alibaba/qwen-max")).toBe("qwen");
    expect(resolveAvatarPresetId("moonshot/kimi-k2")).toBe("kimi");
    expect(resolveAvatarPresetId("unknown-model", "gpt")).toBe("gpt");
  });

  it("renders self-contained HTML with inline base64 avatars and theme attribute", () => {
    const built = buildChatCardHtml({
      messages: [
        { id: "m1", side: "me", text: "你好，帮我解释 TypeScript 泛型", at: 1735000000000 },
        { id: "m2", side: "them", text: "好的！泛型可以让你编写可复用的类型安全组件。", at: 1735000010000 },
      ],
      theme: "editorial",
      layout: "phone",
      scale: 2,
      contactName: "Gemini",
      avatarPresetId: "gemini",
      footer: "Paseo Chat Card",
    });

    expect(built.pageCount).toBe(1);
    expect(built.messageCount).toBe(2);
    expect(built.contactName).toBe("Gemini");
    expect(built.html).toContain('data-theme="editorial"');
    expect(built.html).toContain("data:image/jpeg;base64,");
    expect(built.html).toContain("Paseo Chat Card");
    expect(built.html).not.toContain("./avatars/gemini.jpg");
  });

  it("paginates long conversations across multiple .screen pages", () => {
    const longMessages = Array.from({ length: 18 }, (_, i) => ({
      id: `m-${i}`,
      side: (i % 2 === 0 ? "me" : "them") as "me" | "them",
      text: `第 ${i + 1} 段消息：` + "这是一段较长的中文对话内容，用于测试分页逻辑是否稳定拆分。".repeat(12),
      at: 1735000000000 + i * 60_000,
    }));
    const res = renderMessages(longMessages, {
      layout: "phone",
      theme: "ink",
      contactName: "Claude",
    });
    expect(res.pages.length).toBeGreaterThan(1);
    expect(res.html.match(/class="screen"/g)?.length).toBe(res.pages.length);
  });

  it("selects recent user-initiated turns accurately and counts turns", () => {
    const msgs = [
      { id: "1", side: "me" as const, text: "Q1", at: null },
      { id: "2", side: "them" as const, text: "A1a", at: null },
      { id: "3", side: "them" as const, text: "A1b", at: null },
      { id: "4", side: "me" as const, text: "Q2", at: null },
      { id: "5", side: "them" as const, text: "A2", at: null },
      { id: "6", side: "me" as const, text: "Q3", at: null },
      { id: "7", side: "them" as const, text: "A3", at: null },
    ];
    expect(countConversationTurns(msgs)).toBe(3);
    expect(selectRecentTurnIds(msgs, 2)).toEqual(["4", "5", "6", "7"]);
    expect(selectRecentTurnIds(msgs, 6)).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
    expect(selectRecentTurnIds(msgs, 0)).toEqual([]);
  });

  it("formats display names, previews, and byte sizes cleanly", () => {
    expect(displayNameForModel("openai/o3-mini", null)).toBe("GPT");
    expect(displayNameForModel(null, "anthropic")).toBe("Claude");
    expect(displayNameForModel("", "", "助手")).toBe("助手");
    expect(previewMessageText("  第一行\n\n第二行  ", 6)).toBe("第一行 第…");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2.00 MB");
  });

  it("validates settings paths and footer constraints", () => {
    expect(validateOptionalHostPath("", "路径")).toEqual({ ok: true, normalized: "" });
    expect(validateOptionalHostPath("/opt/playwright", "路径")).toEqual({
      ok: true,
      normalized: "/opt/playwright",
    });
    expect(validateOptionalHostPath("~/tools/playwright", "路径")).toEqual({
      ok: true,
      normalized: "~/tools/playwright",
    });
    expect(validateOptionalHostPath("relative/path", "路径").ok).toBe(false);
    expect(validateOptionalHostPath("/opt/../etc/passwd", "路径").ok).toBe(false);
    expect(validateOptionalHostPath("/opt/bad\npath", "路径").ok).toBe(false);

    const badFooter = validateChatCardSettings({
      defaultTheme: "wechat",
      defaultLayout: "phone",
      defaultScale: 2,
      defaultFooter: "line1\nline2",
      playwrightNodePath: "",
      chromiumExecutablePath: "",
    });
    expect(badFooter.ok).toBe(false);

    const good = validateChatCardSettings({
      defaultTheme: "ink",
      defaultLayout: "pc",
      defaultScale: 3,
      defaultFooter: "  Share from Paseo  ",
      playwrightNodePath: "  /opt/pw  ",
      chromiumExecutablePath: "",
    });
    expect(good).toEqual({
      ok: true,
      values: {
        defaultTheme: "ink",
        defaultLayout: "pc",
        defaultScale: 3,
        defaultFooter: "Share from Paseo",
        playwrightNodePath: "/opt/pw",
        chromiumExecutablePath: "",
      },
    });
  });

  it("reads PNG IHDR dimensions accurately and rejects invalid headers", () => {
    const fakePng = Buffer.alloc(32);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(fakePng, 0);
    fakePng.writeUInt32BE(13, 8);
    fakePng.write("IHDR", 12, "ascii");
    fakePng.writeUInt32BE(840, 16);
    fakePng.writeUInt32BE(1680, 20);
    expect(readPngDimensions(fakePng)).toEqual({ width: 840, height: 1680 });
    expect(() => readPngDimensions(Buffer.from("not a png"))).toThrow();
  });
});
