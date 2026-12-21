// @vitest-environment happy-dom
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Document as HappyDocument, HTMLElement as HappyHtmlElement } from "happy-dom";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contributeClient from "../index.client.js";
import {
  chatCardCopyImageRpc,
  chatCardGetMessagesRpc,
  chatCardRenderPngRpc,
  chatCardRuntimeStatusRpc,
  DEFAULT_CHAT_CARD_SETTINGS,
  type ChatCardSettingsValues,
} from "../shared/contract.js";

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = {
  agent: {
    id: "agt_1",
    title: "设计评审对话",
    model: "google/gemini-2.5-pro",
    provider: "google",
  },
  rpcHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  copyTextCalls: [] as string[],
  toastShows: [] as Array<{ message: string; options?: unknown }>,
  toastErrors: [] as string[],
  settingsState: {
    status: "ready" as "ready" | "invalid" | "loading" | "error",
    values: { ...DEFAULT_CHAT_CARD_SETTINGS } as ChatCardSettingsValues,
    revision: "rev-1",
    saving: false,
    saveError: null as string | null,
    error: "invalid settings json",
    save: vi.fn(async () => true),
    reset: vi.fn(async () => true),
    reload: vi.fn(async () => undefined),
  },
};

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  ScrollView: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  Text: ({ children }: { children?: ReactNode }) => React.createElement("span", null, children),
  Image: ({
    source,
    accessibilityLabel,
  }: {
    source?: { uri?: string };
    accessibilityLabel?: string;
  }) =>
    React.createElement("img", {
      src: source?.uri ?? "",
      alt: accessibilityLabel ?? "",
      "data-testid": "rn-image",
    }),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
    accessibilityRole,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
    accessibilityRole?: string;
  }) =>
    React.createElement(
      "button",
      {
        type: "button",
        disabled,
        "aria-label": accessibilityLabel,
        "data-role": accessibilityRole,
        onClick: disabled ? undefined : onPress,
      },
      children,
    ),
  TextInput: ({
    value,
    onChangeText,
    placeholder,
  }: {
    value?: string;
    onChangeText?: (text: string) => void;
    placeholder?: string;
  }) =>
    React.createElement("input", {
      value: value ?? "",
      placeholder,
      onChange: (ev: { target: { value: string } }) => onChangeText?.(ev.target.value),
    }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  copyText: vi.fn(async (text: string) => {
    mockState.copyTextCalls.push(text);
  }),
  useToast: () => ({
    show: (message: string, options?: unknown) => {
      mockState.toastShows.push({ message, options });
    },
    error: (message: string) => {
      mockState.toastErrors.push(message);
    },
  }),
  SettingsSection: ({ title, children }: { title?: string; children?: ReactNode }) =>
    React.createElement("section", null, React.createElement("h2", null, title), children),
  SettingsCard: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  SettingsRow: ({ label, error }: { label?: string; error?: string | null }) =>
    React.createElement("div", null, label, error ? ` ${error}` : ""),
  SettingsSelect: ({
    label,
    value,
    options,
    onValueChange,
  }: {
    label: string;
    value: string;
    options: readonly { label: string; value: string }[];
    onValueChange: (val: string) => void;
  }) =>
    React.createElement(
      "label",
      null,
      label,
      React.createElement(
        "select",
        {
          "aria-label": label,
          value,
          onChange: (ev: { target: { value: string } }) => onValueChange(ev.target.value),
        },
        options.map((opt) =>
          React.createElement("option", { key: opt.value, value: opt.value }, opt.label),
        ),
      ),
    ),
  SettingsInput: ({
    label,
    initialValue,
    error,
    onChangeText,
  }: {
    label: string;
    initialValue?: string;
    error?: string | null;
    onChangeText: (text: string) => void;
  }) =>
    React.createElement(
      "label",
      null,
      label,
      React.createElement("input", {
        "aria-label": label,
        defaultValue: initialValue ?? "",
        onChange: (ev: { target: { value: string } }) => onChangeText(ev.target.value),
      }),
      error ? React.createElement("span", { "data-testid": "field-error" }, error) : null,
    ),
  SettingsAction: ({
    label,
    actionLabel,
    onPress,
    disabled,
  }: {
    label: string;
    actionLabel: string;
    onPress: () => void;
    disabled?: boolean;
  }) =>
    React.createElement(
      "button",
      {
        type: "button",
        disabled,
        "aria-label": `${label}:${actionLabel}`,
        onClick: disabled ? undefined : onPress,
      },
      actionLabel,
    ),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useAgent: (_agentId: string, selector?: (agent: typeof mockState.agent) => unknown) =>
    selector ? selector(mockState.agent) : mockState.agent,
  useRpc: (contract: { name: string }) => async (input: unknown) => {
    const handler = mockState.rpcHandlers.get(contract.name);
    if (!handler) throw new Error(`No mock RPC for ${contract.name}`);
    return handler(input);
  },
  useSettings: () => mockState.settingsState,
}));

import { ChatCardPanel } from "../client/chat-card-panel.js";
import { ChatCardSettingsScreen } from "../client/settings.js";

const TEST_THEME: PluginTheme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f6f6f6",
    surface2: "#ededed",
    border: "#d8d8d8",
    foreground: "#111111",
    foregroundMuted: "#666666",
    accent: "#07c160",
    accentForeground: "#ffffff",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  },
  fontSize: {
    sm: 12,
    base: 14,
    lg: 16,
    xl: 18,
    "2xl": 20,
    "3xl": 24,
    "4xl": 28,
    content: 14,
    code: 13,
  },
};

async function flushTicks(count = 4) {
  for (let i = 0; i < count; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe("client registrations, ChatCardPanel, and ChatCardSettingsScreen", () => {
  let container: HappyHtmlElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    const doc = testDocument();
    container = doc.createElement("div");
    doc.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });

    mockState.copyTextCalls = [];
    mockState.toastShows = [];
    mockState.toastErrors = [];
    mockState.rpcHandlers.clear();
    mockState.settingsState = {
      status: "ready",
      values: { ...DEFAULT_CHAT_CARD_SETTINGS },
      revision: "rev-1",
      saving: false,
      saveError: null,
      error: "invalid settings json",
      save: vi.fn(async () => true),
      reset: vi.fn(async () => true),
      reload: vi.fn(async () => undefined),
    };
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("registers agent panel, command center item, slash command, and settings screen via index.client.tsx", () => {
    const addAgentPanel = vi.fn(() => vi.fn());
    const addCommandCenterItem = vi.fn(() => vi.fn());
    const addSlashCommand = vi.fn(() => vi.fn());
    const addSettingsScreen = vi.fn(() => vi.fn());

    const fakeClient = {
      addAgentPanel,
      addCommandCenterItem,
      addSlashCommand,
      addSettingsScreen,
    } as unknown as PluginClientContext;

    const cleanup = contributeClient(fakeClient);
    expect(addAgentPanel).toHaveBeenCalledWith(
      expect.objectContaining({ id: "chat-card", title: "聊天长图" }),
    );
    expect(addCommandCenterItem).toHaveBeenCalledWith(
      expect.objectContaining({ id: "chat-card-open-agent", context: "agent" }),
    );
    expect(addSlashCommand).toHaveBeenCalledWith(
      expect.objectContaining({ name: "chat-card", context: "agent" }),
    );
    expect(addSettingsScreen).toHaveBeenCalledWith(
      expect.objectContaining({ id: "chat-card", title: "聊天长图" }),
    );

    const open = vi.fn();
    const cmdConfig = (addCommandCenterItem.mock.calls[0] as unknown as [
      { onSelect: (ctx: unknown) => void },
    ])[0];
    cmdConfig.onSelect({ agent: { id: "agt_99" }, workspaceLayout: { open } });
    expect(open).toHaveBeenCalledWith(
      { panelId: "chat-card", params: { agentId: "agt_99" } },
      { placement: { type: "beside" } },
    );

    if (typeof cleanup === "function") cleanup();
  });

  it("loads conversation messages, renders multi-page PNGs, switches pages, and copies PNG + path", async () => {
    const renderCalls: unknown[] = [];
    const copyCalls: unknown[] = [];

    mockState.rpcHandlers.set(chatCardGetMessagesRpc.name, async () => ({
      agentId: "agt_1",
      contactName: "Gemini",
      model: "google/gemini-2.5-pro",
      provider: "google",
      avatarPresetId: "gemini",
      truncated: false,
      messages: [
        { id: "m1", side: "me", text: "帮我生成聊天长图", at: 1735000000000 },
        { id: "m2", side: "them", text: "没问题，已经整理好两页预览。", at: 1735000010000 },
      ],
    }));

    mockState.rpcHandlers.set(chatCardRenderPngRpc.name, async (input) => {
      renderCalls.push(input);
      return {
        engine: "playwright",
        theme: "ink",
        layout: "pc",
        scale: 3,
        contactName: "设计评审对话",
        messageCount: 2,
        pages: [
          {
            imageId: "11111111-1111-4111-8111-111111111111",
            pageIndex: 0,
            width: 1080,
            height: 1600,
            byteLength: 42_000,
            filePath: "/tmp/paseo-chat-card/page-1.png",
            dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
          },
          {
            imageId: "22222222-2222-4222-8222-222222222222",
            pageIndex: 1,
            width: 1080,
            height: 1200,
            byteLength: 31_000,
            filePath: "/tmp/paseo-chat-card/page-2.png",
            dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgBB",
          },
        ],
      };
    });

    mockState.rpcHandlers.set(chatCardCopyImageRpc.name, async (input) => {
      copyCalls.push(input);
      return {
        copied: true,
        reason: "ok",
        filePath: "/tmp/paseo-chat-card/page-2.png",
      };
    });

    const setTitle = vi.fn();
    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(ChatCardPanel, {
            workspaceId: "wks_1",
            context: "agent",
            agentId: "agt_1",
            params: { agentId: "agt_1" },
            revision: 1,
            theme: TEST_THEME,
            layout: { compact: false, width: 520, height: 800 },
            hostId: "host_1",
            navigation: {} as never,
            openScreen: vi.fn(),
            tab: {
              id: "tab_1",
              setModified: vi.fn(),
              setTitle,
              state: undefined,
              setState: vi.fn(),
            },
          } as never),
        ),
      );
    });
    await flushTicks();

    expect(container.textContent).toContain("共 2 条消息（约 1 轮）· 已选 2 条");
    expect(setTitle).toHaveBeenCalledWith("聊天长图：设计评审对话");

    // Pick Ink theme, PC layout, 3x scale
    const clickByLabel = async (ariaLabel: string) => {
      const btn = container.querySelector(`button[aria-label="${ariaLabel}"]`) as HappyHtmlElement | null;
      expect(btn).not.toBeNull();
      await act(async () => {
        btn!.click();
      });
    };

    await clickByLabel("主题风格：深墨极简");
    await clickByLabel("画幅排版：电脑宽屏");
    await clickByLabel("清晰度倍率：3× 超清");
    await clickByLabel("生成图片");
    await flushTicks();

    expect(renderCalls).toHaveLength(1);
    expect(renderCalls[0]).toMatchObject({
      theme: "ink",
      layout: "pc",
      scale: 3,
      avatarPresetId: "gemini",
    });

    // Inline RN Image preview renders page 1
    expect(container.textContent).toContain("预览 · 第 1 / 2 页");
    const img = container.querySelector('img[data-testid="rn-image"]');
    expect(img?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==");

    // Switch to page 2 and copy PNG to clipboard
    await clickByLabel("下一页");
    expect(container.textContent).toContain("预览 · 第 2 / 2 页");

    await clickByLabel("复制图片");
    await flushTicks();

    expect(copyCalls).toEqual([{ imageId: "22222222-2222-4222-8222-222222222222" }]);
    expect(container.textContent).toContain("已复制第 2 页 PNG 到系统剪贴板，可直接 ⌘V 粘贴");

    // Also test fallback path copy
    await clickByLabel("复制图片路径");
    await flushTicks();
    expect(mockState.copyTextCalls).toEqual(["/tmp/paseo-chat-card/page-2.png"]);
  });

  it("validates settings inputs and supports Reset to Defaults in ChatCardSettingsScreen", async () => {
    mockState.rpcHandlers.set(chatCardRuntimeStatusRpc.name, async () => ({
      platform: "darwin",
      clipboardSupported: true,
      cacheDir: "/tmp/paseo-chat-card",
      cachedImageCount: 2,
      playwrightAvailable: true,
      chromiumAvailable: true,
      engineHint: "Playwright Chromium 就绪",
    }));

    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(ChatCardSettingsScreen, {
            theme: TEST_THEME,
            layout: { compact: false, width: 640, height: 800 },
            hostId: "host_1",
            navigation: {} as never,
          } as never),
        ),
      );
    });
    await flushTicks();

    expect(container.textContent).toContain("Playwright Chromium 就绪");

    // Enter invalid relative path -> validation blocks save
    const pwInput = container.querySelector(
      'input[aria-label="Playwright 模块路径（可选）"]',
    ) as unknown as {
      value: string;
      dispatchEvent: (ev: Event) => void;
    };
    expect(pwInput).not.toBeNull();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      (globalThis as unknown as { HTMLInputElement: { prototype: object } }).HTMLInputElement
        .prototype,
      "value",
    )?.set;
    await act(async () => {
      if (nativeSetter) {
        nativeSetter.call(pwInput, "relative/bad/path");
      } else {
        pwInput.value = "relative/bad/path";
      }
      pwInput.dispatchEvent(new Event("input", { bubbles: true }));
    });

    const saveBtn = container.querySelector('button[aria-label="保存设置:保存"]') as HappyHtmlElement;
    await act(async () => {
      saveBtn.click();
    });
    await flushTicks();

    expect(mockState.settingsState.save).not.toHaveBeenCalled();
    expect(container.textContent).toContain("必须是绝对路径");

    // Reset to Defaults saves DEFAULT_CHAT_CARD_SETTINGS cleanly
    const resetBtn = container.querySelector(
      'button[aria-label="恢复默认设置:恢复默认"]',
    ) as HappyHtmlElement;
    await act(async () => {
      resetBtn.click();
    });
    await flushTicks();

    expect(mockState.settingsState.save).toHaveBeenCalledWith(DEFAULT_CHAT_CARD_SETTINGS, "rev-1");
    expect(container.textContent).toContain("已恢复默认设置");
  });

  it("supports range quick-select, individual checkbox toggle, and non-macOS clipboard fallback notice", async () => {
    const renderCalls: Array<{ messages: Array<{ id: string }> }> = [];
    mockState.rpcHandlers.set(chatCardGetMessagesRpc.name, async () => ({
      agentId: "agt_1",
      contactName: "Claude",
      model: "anthropic/claude-sonnet-4",
      provider: "anthropic",
      avatarPresetId: "claude",
      truncated: false,
      messages: [
        { id: "m1", side: "me", text: "第一问", at: null },
        { id: "m2", side: "them", text: "第一答", at: null },
        { id: "m3", side: "me", text: "第二问", at: null },
        { id: "m4", side: "them", text: "第二答", at: null },
      ],
    }));
    mockState.rpcHandlers.set(chatCardRenderPngRpc.name, async (input) => {
      renderCalls.push(input as { messages: Array<{ id: string }> });
      return {
        engine: "cdp",
        theme: "wechat",
        layout: "phone",
        scale: 2,
        contactName: "Claude",
        messageCount: 3,
        pages: [
          {
            imageId: "33333333-3333-4333-8333-333333333333",
            pageIndex: 0,
            width: 840,
            height: 1100,
            byteLength: 24_000,
            filePath: "/tmp/paseo-chat-card/page-linux.png",
            dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgCC",
          },
        ],
      };
    });
    mockState.rpcHandlers.set(chatCardCopyImageRpc.name, async () => ({
      copied: false,
      reason: "unsupported_platform",
      filePath: "/tmp/paseo-chat-card/page-linux.png",
    }));

    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(ChatCardPanel, {
            workspaceId: "wks_1",
            context: "agent",
            agentId: "agt_1",
            params: { agentId: "agt_1" },
            revision: 1,
            theme: TEST_THEME,
            layout: { compact: true, width: 375, height: 700 },
            hostId: "host_1",
            navigation: {} as never,
            openScreen: vi.fn(),
            tab: {
              id: "tab_2",
              setModified: vi.fn(),
              setTitle: vi.fn(),
              state: undefined,
              setState: vi.fn(),
            },
          } as never),
        ),
      );
    });
    await flushTicks();

    // Uncheck first message
    const firstCheckbox = container.querySelector('button[data-role="checkbox"]') as HappyHtmlElement;
    expect(firstCheckbox).not.toBeNull();
    await act(async () => {
      firstCheckbox.click();
    });
    expect(container.textContent).toContain("已选 3 条");

    // Generate -> Copy on non-macOS -> warning notice shown
    const genBtn = container.querySelector('button[aria-label="生成图片"]') as HappyHtmlElement;
    await act(async () => {
      genBtn.click();
    });
    await flushTicks();

    expect(renderCalls[0]?.messages.map((m) => m.id)).toEqual(["m2", "m3", "m4"]);

    const copyBtn = container.querySelector('button[aria-label="复制图片"]') as HappyHtmlElement;
    await act(async () => {
      copyBtn.click();
    });
    await flushTicks();

    expect(container.textContent).toContain("当前宿主机非 macOS");
  });
});
