// @vitest-environment happy-dom
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Document as HappyDocument, HTMLElement as HappyHtmlElement } from "happy-dom";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  SideChatQuote,
  SideChatSessionBundle,
  SideChatSettingsValues,
} from "../shared/contract.js";

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = {
  agentStatus: "idle" as string,
  agentTitle: "修复鉴权会话" as string | null,
  workspaceName: "feat-side-chat" as string,
  tabStateStore: undefined as unknown,
  byAgentComposers: [] as Array<{
    attachments: Array<{ sourceId: string; item: { id: string; text: string } }>;
    addAttachment: ReturnType<typeof vi.fn>;
    removeAttachment: ReturnType<typeof vi.fn>;
    insertText: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
  }>,
  sendCalls: [] as Array<{ agentId: string; text: string; options: unknown }>,
  rpcHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  subStatus: { status: "live" as "connecting" | "live" | "closed" | "error" },
  inputHandlers: new Map<string, (text: string) => void>(),
  settingsState: {
    status: "ready" as "ready" | "invalid" | "loading" | "error",
    values: {
      sideAskMode: "scratchpad",
      endpointUrl: "",
      endpointModel: "gpt-4o-mini",
      endpointApiKey: "",
      localCommand: "",
      fallbackToScratchpad: true,
      sideAskTimeoutMs: 20000,
      storageDir: "",
    } as SideChatSettingsValues,
    revision: "rev-1",
    saving: false,
    saveError: null as string | null,
    error: "corrupt",
    save: vi.fn(async () => true),
    reset: vi.fn(async () => true),
  },
};

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  ScrollView: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  Text: ({ children }: { children?: ReactNode }) => React.createElement("span", null, children),
  Pressable: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) =>
    React.createElement(
      "button",
      {
        type: "button",
        disabled,
        "aria-label": accessibilityLabel,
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
  }) => {
    if (placeholder && onChangeText) {
      mockState.inputHandlers.set(placeholder, onChangeText);
    }
    return React.createElement("input", {
      value: value ?? "",
      placeholder,
      onChange: (ev: { target: { value: string } }) => onChangeText?.(ev.target.value),
    });
  },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  SettingsSection: ({ title, children }: { title?: string; children?: ReactNode }) =>
    React.createElement("section", null, React.createElement("h2", null, title), children),
  SettingsCard: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  SettingsRow: ({ label, error }: { label?: string; error?: string }) =>
    React.createElement("div", null, label, error ? ` ${error}` : ""),
  SettingsSwitch: ({
    label,
    value,
    onValueChange,
  }: {
    label?: string;
    value?: boolean;
    onValueChange?: (v: boolean) => void;
  }) =>
    React.createElement(
      "button",
      { type: "button", "aria-label": label, onClick: () => onValueChange?.(!value) },
      `${label}:${String(value)}`,
    ),
  SettingsInput: ({
    label,
    initialValue,
    placeholder,
    secureTextEntry,
    error,
    onChangeText,
  }: {
    label?: string;
    initialValue?: string;
    placeholder?: string;
    secureTextEntry?: boolean;
    error?: string | null;
    onChangeText?: (v: string) => void;
  }) => {
    if (label && onChangeText) {
      mockState.inputHandlers.set(label, onChangeText);
    }
    return React.createElement(
      "div",
      null,
      React.createElement("input", {
        "aria-label": label,
        type: secureTextEntry ? "password" : "text",
        placeholder: placeholder ?? "",
        defaultValue: initialValue ?? "",
        onChange: (ev: { target: { value: string } }) => onChangeText?.(ev.target.value),
      }),
      error ? React.createElement("span", { "data-testid": "input-error" }, error) : null,
    );
  },
  SettingsAction: ({
    label,
    actionLabel,
    onPress,
  }: {
    label?: string;
    actionLabel?: string;
    onPress?: () => void;
  }) =>
    React.createElement("button", { type: "button", "aria-label": label, onClick: onPress }, actionLabel ?? label),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useWorkspace: (_id: string, selector: (ws: { name: string }) => unknown) =>
    selector({ name: mockState.workspaceName }),
  useAgent: (_id: string, selector: (ag: { status: string; title: string | null }) => unknown) =>
    selector({ status: mockState.agentStatus, title: mockState.agentTitle }),
  useComposers: (sel: { agentId?: string; focused?: boolean }) =>
    sel.agentId ? mockState.byAgentComposers : [],
  usePaseo: () => ({
    agents: {
      ref: (agentId: string) => ({
        send: async (text: string, options: unknown) => {
          mockState.sendCalls.push({ agentId, text, options });
        },
      }),
    },
  }),
  useRpc: (contract: { name: string }) => async (input: unknown) => {
    const fn = mockState.rpcHandlers.get(contract.name);
    if (!fn) throw new Error(`Missing mock RPC handler for ${contract.name}`);
    return fn(input);
  },
  useSubscription: () => mockState.subStatus,
  useTabState: (_tab: unknown, schema: { parse: (v: unknown) => unknown }, fallback: unknown) => {
    const [val, setVal] = React.useState(() => {
      try {
        return mockState.tabStateStore !== undefined ? schema.parse(mockState.tabStateStore) : fallback;
      } catch {
        return fallback;
      }
    });
    return [
      val,
      (next: unknown) => {
        mockState.tabStateStore = next;
        setVal(next);
      },
    ];
  },
  useSettings: () => mockState.settingsState,
}));

import { SideChatAgentPanel } from "../client/panel.js";
import { SideChatSettingsScreen } from "../client/settings.js";
import contributeClient from "../index.client.js";

const testTheme: PluginTheme = {
  mode: "dark",
  colors: {
    surface0: "#101216",
    surface1: "#181b21",
    surface2: "#222630",
    border: "#323846",
    foreground: "#f1f5f9",
    foregroundMuted: "#94a3b8",
    accent: "#3b82f6",
    accentForeground: "#ffffff",
    statusSuccess: "#22c55e",
    statusWarning: "#f59e0b",
    statusDanger: "#ef4444",
  },
  fontSize: {
    sm: 12,
    base: 14,
    lg: 16,
    xl: 20,
    "2xl": 24,
    "3xl": 28,
    "4xl": 32,
    content: 14,
    code: 13,
  },
} as unknown as PluginTheme;

async function flushPromises() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

describe("Side-chat React Native client UI components and contributions", () => {
  let container: HappyHtmlElement;
  let root: Root;
  let queryClient: QueryClient;
  let liveSession: SideChatSessionBundle;

  beforeEach(() => {
    const doc = testDocument();
    container = doc.createElement("div");
    doc.body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    mockState.tabStateStore = undefined;
    mockState.agentStatus = "idle";
    mockState.sendCalls = [];
    mockState.rpcHandlers.clear();
    mockState.inputHandlers.clear();
    mockState.settingsState.values = {
      sideAskMode: "scratchpad",
      endpointUrl: "",
      endpointModel: "gpt-4o-mini",
      endpointApiKey: "",
      localCommand: "",
      fallbackToScratchpad: true,
      sideAskTimeoutMs: 20000,
      storageDir: "",
    };
    mockState.settingsState.save = vi.fn(async () => true);

    const attachments: Array<{ sourceId: string; item: { id: string; text: string } }> = [];
    mockState.byAgentComposers = [
      {
        attachments,
        addAttachment: vi.fn(({ sourceId, item }: { sourceId: string; item: { id: string; text: string } }) => {
          attachments.push({ sourceId, item });
        }),
        removeAttachment: vi.fn(({ itemId }: { itemId: string }) => {
          const idx = attachments.findIndex((a) => a.item.id === itemId);
          if (idx >= 0) attachments.splice(idx, 1);
        }),
        insertText: vi.fn(),
        focus: vi.fn(async () => undefined),
      },
    ];

    liveSession = {
      workspaceId: "ws-ui",
      agentId: "ag-ui",
      updatedAt: "2026-12-22T01:00:00.000Z",
      threads: [
        {
          id: "sct_ui01",
          workspaceId: "ws-ui",
          agentId: "ag-ui",
          title: "副聊",
          archived: false,
          createdAt: "2026-12-22T01:00:00.000Z",
          updatedAt: "2026-12-22T01:00:00.000Z",
          messages: [
            {
              id: "scm_ui01",
              role: "note",
              text: "确认 token_version 无需建新表",
              annotation: "",
              isConclusion: false,
              createdAt: "2026-12-22T01:00:00.000Z",
              updatedAt: "2026-12-22T01:00:00.000Z",
            },
          ],
        },
      ],
      quotes: [],
    };

    mockState.rpcHandlers.set("side-chat.session.get", async () => ({ session: liveSession }));
    mockState.rpcHandlers.set("side-chat.message.update", async (raw) => {
      const input = raw as { messageId: string; isConclusion?: boolean; annotation?: string };
      const thread = liveSession.threads[0]!;
      thread.messages = thread.messages.map((m) =>
        m.id === input.messageId
          ? {
              ...m,
              isConclusion: input.isConclusion ?? m.isConclusion,
              annotation: input.annotation ?? m.annotation,
            }
          : m,
      );
      liveSession = { ...liveSession, threads: [{ ...thread }] };
      return { session: liveSession, thread, message: thread.messages[0] };
    });
    mockState.rpcHandlers.set("side-chat.timeline.recent-replies", async () => ({
      candidates: [
        {
          key: "assistant:item-9",
          turnId: "turn-9",
          itemId: "item-9",
          role: "assistant",
          speakerLabel: "Agent 回复",
          excerpt: "主会话建议使用双 Token 轮换机制。",
        },
      ],
    }));
    mockState.rpcHandlers.set("side-chat.quote.add", async (raw) => {
      const input = raw as { excerpt: string; turnId?: string };
      const quote: SideChatQuote = {
        id: "scq_ui99",
        workspaceId: "ws-ui",
        agentId: "ag-ui",
        turnId: input.turnId,
        role: "assistant",
        speakerLabel: "Agent 回复",
        excerpt: input.excerpt,
        annotation: "保留旧 refresh 宽限期 10s",
        isConclusion: true,
        createdAt: "2026-12-22T01:02:00.000Z",
        updatedAt: "2026-12-22T01:02:00.000Z",
      };
      liveSession = { ...liveSession, quotes: [quote] };
      return { session: liveSession, quote };
    });
    mockState.rpcHandlers.set("side-chat.storage.info", async () => ({
      baseDir: "/tmp/paseo-side-chat-ui",
      resolvedWorkspaceDir: "/tmp/paseo-side-chat-ui/ws-ui",
      isCustom: false,
      sideAskSummary: "草稿笔记模式（零网络请求）",
      hasEnvApiKey: true,
    }));
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  function renderPanel() {
    const setTitle = vi.fn();
    act(() => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(SideChatAgentPanel, {
            theme: testTheme,
            host: { id: "local", name: "Local" },
            layout: { compact: false },
            navigation: { openAgent: vi.fn() },
            openScreen: vi.fn(),
            workspaceId: "ws-ui",
            params: { agentId: "ag-ui" },
            revision: 1,
            tab: {
              id: "tab-1",
              state: undefined,
              setState: vi.fn(),
              setModified: vi.fn(),
              setTitle,
            },
          } as unknown as Parameters<typeof SideChatAgentPanel>[0]),
        ),
      );
    });
    return { setTitle };
  }

  it("toggles「标为结论」and injects <side-chat-context> into the bound main composer + supports queued package send", async () => {
    const { setTitle } = renderPanel();
    await flushPromises();

    expect(setTitle).toHaveBeenCalledWith("副聊 · 修复鉴权会话");
    expect(container.textContent).toContain("将 0 条结论注入主输入框");
    expect(container.textContent).toContain("确认 token_version 无需建新表");

    const toggleBtn = container.querySelector('button[aria-label="标为结论"]') as HappyHtmlElement;
    expect(toggleBtn).toBeTruthy();
    await act(async () => {
      toggleBtn.click();
    });
    await flushPromises();

    expect(container.textContent).toContain("✓ 已标为结论");
    expect(container.textContent).toContain("将 1 条结论注入主输入框");

    const injectBtn = container.querySelector(
      'button[aria-label="将 1 条结论注入主输入框"]',
    ) as HappyHtmlElement;
    await act(async () => {
      injectBtn.click();
    });
    await flushPromises();

    const composer = mockState.byAgentComposers[0]!;
    expect(composer.addAttachment).toHaveBeenCalledTimes(1);
    expect(composer.attachments[0]?.item.text).toContain("<side-chat-context");
    expect(composer.attachments[0]?.item.text).toContain("确认 token_version 无需建新表");
    expect(composer.focus).toHaveBeenCalledTimes(1);

    // Verify queued package send while main agent is running
    mockState.agentStatus = "running";
    renderPanel();
    await flushPromises();

    const sendBtn = container.querySelector(
      'button[aria-label="排队打包发送 (1)"]',
    ) as HappyHtmlElement;
    expect(sendBtn).toBeTruthy();
    await act(async () => {
      sendBtn.click();
    });
    await flushPromises();

    expect(mockState.sendCalls).toHaveLength(1);
    expect(mockState.sendCalls[0]).toMatchObject({
      agentId: "ag-ui",
      options: { activeTurnBehavior: "queue" },
    });
    expect(mockState.sendCalls[0]?.text).toContain("<side-chat-context");
  });

  it("fetches recent replies in Quote Jump tab, bookmarks a quote, and jumps quote back to main composer", async () => {
    renderPanel();
    await flushPromises();

    const quotesTabBtn = container.querySelector(
      'button[aria-label="引用书签 Quote Jump"]',
    ) as HappyHtmlElement;
    await act(async () => {
      quotesTabBtn.click();
    });
    await flushPromises();

    const fetchBtn = container.querySelector(
      'button[aria-label="抓取当前会话最近回复"]',
    ) as HappyHtmlElement;
    await act(async () => {
      fetchBtn.click();
    });
    await flushPromises();

    expect(container.textContent).toContain("主会话建议使用双 Token 轮换机制。");

    const pinBtn = container.querySelector(
      'button[aria-label="收藏回复 assistant:item-9"]',
    ) as HappyHtmlElement;
    await act(async () => {
      pinBtn.click();
    });
    await flushPromises();

    expect(container.textContent).toContain("保留旧 refresh 宽限期 10s");
    expect(container.textContent).toContain("将 1 条结论注入主输入框");

    const jumpBtn = container.querySelector(
      'button[aria-label="引用跳回主输入框"]',
    ) as HappyHtmlElement;
    await act(async () => {
      jumpBtn.click();
    });
    await flushPromises();

    const composer = mockState.byAgentComposers[0]!;
    expect(composer.insertText).toHaveBeenCalledTimes(1);
    const inserted = String(composer.insertText.mock.calls[0]?.[0] ?? "");
    expect(inserted).toContain("> 主会话建议使用双 Token 轮换机制。");
    expect(inserted).toContain("保留旧 refresh 宽限期 10s");
  });

  it("validates settings inputs in SideChatSettingsScreen before persisting", async () => {
    act(() => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(SideChatSettingsScreen, {
            theme: testTheme,
            host: { id: "local", name: "Local" },
            layout: { compact: false },
          } as unknown as Parameters<typeof SideChatSettingsScreen>[0]),
        ),
      );
    });
    await flushPromises();

    expect(container.textContent).toContain("草稿笔记模式（零网络请求）");

    // Reject relative storageDir before calling save()
    await act(async () => {
      mockState.inputHandlers.get("副聊数据存储目录")?.("relative/not-allowed");
    });
    const saveBtn = container.querySelector('button[aria-label="保存设置"]') as HappyHtmlElement;
    await act(async () => {
      saveBtn.click();
    });
    await flushPromises();
    expect(mockState.settingsState.save).not.toHaveBeenCalled();
    expect(container.textContent).toContain("绝对路径");

    // Valid absolute storageDir persists cleanly
    await act(async () => {
      mockState.inputHandlers.get("副聊数据存储目录")?.("/var/lib/paseo/side-chat-custom");
    });
    await act(async () => {
      saveBtn.click();
    });
    await flushPromises();
    expect(mockState.settingsState.save).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("设置已保存");
  });

  it("masks saved API keys with secureTextEntry, clears keys on origin change, and never blocks scratchpad save on discarded URL draft", async () => {
    mockState.settingsState.values = {
      ...mockState.settingsState.values,
      sideAskMode: "endpoint",
      endpointUrl: "http://127.0.0.1:11434/v1/chat/completions",
      endpointApiKey: "super-secret-stored-key",
    };

    act(() => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(SideChatSettingsScreen, {
            theme: testTheme,
            host: { id: "local", name: "Local" },
            layout: { compact: false },
          } as unknown as Parameters<typeof SideChatSettingsScreen>[0]),
        ),
      );
    });
    await flushPromises();

    const keyInput = container.querySelector('input[aria-label="可选 API Key"]') as HappyHtmlElement;
    expect(keyInput).toBeTruthy();
    expect(keyInput.getAttribute("type")).toBe("password");
    expect((keyInput as unknown as { value: string }).value).toBe("");
    expect(container.innerHTML).not.toContain("super-secret-stored-key");

    // Changing endpoint origin without typing a new key clears old saved key
    await act(async () => {
      mockState.inputHandlers
        .get("轻量 HTTP 接口地址（OpenAI Chat Completions 兼容）")
        ?.("https://new-gateway.example/v1/chat/completions");
    });
    const saveBtn = container.querySelector('button[aria-label="保存设置"]') as HappyHtmlElement;
    await act(async () => {
      saveBtn.click();
    });
    await flushPromises();
    expect(mockState.settingsState.save).toHaveBeenLastCalledWith(
      expect.objectContaining({
        endpointUrl: "https://new-gateway.example/v1/chat/completions",
        endpointApiKey: "",
      }),
      "rev-1",
    );

    // Typing a broken URL then switching back to scratchpad mode still saves cleanly
    await act(async () => {
      mockState.inputHandlers
        .get("轻量 HTTP 接口地址（OpenAI Chat Completions 兼容）")
        ?.("broken://not-valid");
    });
    const scratchpadModeBtn = container.querySelector(
      'button[aria-label="草稿笔记模式（零网络请求）"]',
    ) as HappyHtmlElement;
    await act(async () => {
      scratchpadModeBtn.click();
    });
    await act(async () => {
      saveBtn.click();
    });
    await flushPromises();
    expect(mockState.settingsState.save).toHaveBeenCalledTimes(2);
  });

  it("retargets an unmounted panel when remounted with bumped revision and requires 2-step confirmation before deleting a thread", async () => {
    // Simulate previously persisted tab state from revision 1 on threads tab
    mockState.tabStateStore = {
      activeTab: "threads",
      selectedThreadId: "sct_ui01",
      highlightedQuoteId: null,
      appliedRevision: 1,
    };

    let deletedThreadId = "";
    mockState.rpcHandlers.set("side-chat.thread.delete", async (raw) => {
      deletedThreadId = (raw as { threadId: string }).threadId;
      liveSession = { ...liveSession, threads: [] };
      return { session: liveSession };
    });

    // Remount directly at revision 2 requesting quotes tab
    act(() => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(SideChatAgentPanel, {
            theme: testTheme,
            host: { id: "local", name: "Local" },
            layout: { compact: false },
            navigation: { openAgent: vi.fn() },
            openScreen: vi.fn(),
            workspaceId: "ws-ui",
            params: { agentId: "ag-ui", tab: "quotes" },
            revision: 2,
            tab: {
              id: "tab-1",
              state: mockState.tabStateStore,
              setState: vi.fn(),
              setModified: vi.fn(),
              setTitle: vi.fn(),
            },
          } as unknown as Parameters<typeof SideChatAgentPanel>[0]),
        ),
      );
    });
    await flushPromises();

    // Panel retargeted to Quote Jump tab even though it was unmounted when revision bumped 1 -> 2
    expect(container.textContent).toContain("抓取当前会话最近回复");

    // Switch back to threads tab and test 2-step thread deletion confirmation
    const threadsTabBtn = container.querySelector('button[aria-label="副聊笔记"]') as HappyHtmlElement;
    await act(async () => {
      threadsTabBtn.click();
    });
    await flushPromises();

    const firstDeleteBtn = container.querySelector(
      'button[aria-label="删除当前副聊"]',
    ) as HappyHtmlElement;
    await act(async () => {
      firstDeleteBtn.click();
    });
    expect(deletedThreadId).toBe("");
    expect(container.textContent).toContain("确认删除？");

    const confirmBtn = container.querySelector(
      'button[aria-label="确认删除当前副聊"]',
    ) as HappyHtmlElement;
    await act(async () => {
      confirmBtn.click();
    });
    await flushPromises();
    expect(deletedThreadId).toBe("sct_ui01");
  });

  it("supports adding a quick note and running a Side-Ask directly from ThreadsTab", async () => {
    let askCalledWith = "";
    mockState.rpcHandlers.set("side-chat.message.add-note", async (raw) => {
      const input = raw as { text: string; isConclusion?: boolean };
      const thread = liveSession.threads[0]!;
      const msg = {
        id: "scm_note2",
        role: "note" as const,
        text: input.text,
        annotation: "",
        isConclusion: Boolean(input.isConclusion),
        createdAt: "2026-12-22T01:05:00.000Z",
        updatedAt: "2026-12-22T01:05:00.000Z",
      };
      thread.messages = [...thread.messages, msg];
      liveSession = { ...liveSession, threads: [{ ...thread }] };
      return { session: liveSession, thread, message: msg };
    });
    mockState.rpcHandlers.set("side-chat.message.ask", async (raw) => {
      const input = raw as { question: string };
      askCalledWith = input.question;
      const thread = liveSession.threads[0]!;
      const qMsg = {
        id: "scm_q1",
        role: "question" as const,
        text: input.question,
        annotation: "",
        isConclusion: false,
        createdAt: "2026-12-22T01:06:00.000Z",
        updatedAt: "2026-12-22T01:06:00.000Z",
      };
      const rMsg = {
        id: "scm_r1",
        role: "draft" as const,
        text: "【草稿推演】建议保留 10s 宽限窗口。",
        annotation: "",
        isConclusion: false,
        createdAt: "2026-12-22T01:06:01.000Z",
        updatedAt: "2026-12-22T01:06:01.000Z",
      };
      thread.messages = [...thread.messages, qMsg, rMsg];
      liveSession = { ...liveSession, threads: [{ ...thread }] };
      return { session: liveSession, thread, questionMessage: qMsg, replyMessage: rMsg };
    });

    renderPanel();
    await flushPromises();

    await act(async () => {
      mockState.inputHandlers.get("输入副聊问题或随手笔记（不污染主会话）…")?.("直接保存为结论的要点");
    });
    const saveAsConclusionBtn = container.querySelector(
      'button[aria-label="直接存为结论"]',
    ) as HappyHtmlElement;
    await act(async () => {
      saveAsConclusionBtn.click();
    });
    await flushPromises();

    expect(container.textContent).toContain("直接保存为结论的要点");
    expect(container.textContent).toContain("将 1 条结论注入主输入框");

    await act(async () => {
      mockState.inputHandlers.get("输入副聊问题或随手笔记（不污染主会话）…")?.("并发刷新如何防重入？");
    });
    const sideAskBtn = container.querySelector('button[aria-label="副聊快问"]') as HappyHtmlElement;
    await act(async () => {
      sideAskBtn.click();
    });
    await flushPromises();

    expect(askCalledWith).toBe("并发刷新如何防重入？");
    expect(container.textContent).toContain("【草稿推演】建议保留 10s 宽限窗口。");
  });

  it("registers agent panel, Command Center items, /side slash command, attachment source, and cleanup in index.client.tsx", async () => {
    const removals: string[] = [];
    let slashOnSubmit: ((ctx: unknown) => Promise<void>) | null = null;

    const fakeClient = {
      openSettings: vi.fn(),
      addAgentPanel: vi.fn(() => () => removals.push("panel")),
      addCommandCenterItem: vi.fn(({ id }: { id: string }) => () => removals.push(id)),
      addSlashCommand: vi.fn((cfg: { onSubmit: (ctx: unknown) => Promise<void> }) => {
        slashOnSubmit = cfg.onSubmit;
        return () => removals.push("slash");
      }),
      addAttachmentSource: vi.fn(() => () => removals.push("attachment")),
      addSettingsScreen: vi.fn(() => () => removals.push("settings")),
    } as unknown as PluginClientContext;

    const cleanup = contributeClient(fakeClient);
    expect(fakeClient.addAgentPanel).toHaveBeenCalledTimes(1);
    expect(fakeClient.addCommandCenterItem).toHaveBeenCalledTimes(2);
    expect(fakeClient.addSlashCommand).toHaveBeenCalledTimes(1);
    expect(fakeClient.addAttachmentSource).toHaveBeenCalledTimes(1);
    expect(fakeClient.addSettingsScreen).toHaveBeenCalledTimes(1);

    const openedLayouts: unknown[] = [];
    const rpcCalls: Array<{ name: string; input: unknown }> = [];
    await slashOnSubmit!({
      args: "?如何设计无感刷新",
      agent: { id: "ag-slash" },
      workspace: { id: "ws-slash" },
      rpc: async (contract: { name: string }, input: unknown) => {
        rpcCalls.push({ name: contract.name, input });
        return { thread: { id: "sct_slash1" } };
      },
      workspaceLayout: {
        open: (target: unknown) => openedLayouts.push(target),
      },
    });

    expect(rpcCalls).toEqual([
      {
        name: "side-chat.message.ask",
        input: {
          workspaceId: "ws-slash",
          agentId: "ag-slash",
          question: "如何设计无感刷新",
        },
      },
    ]);
    expect(openedLayouts[0]).toEqual({
      panelId: "side-chat",
      params: { agentId: "ag-slash", tab: "threads", threadId: "sct_slash1" },
    });

    cleanup();
    expect(removals).toHaveLength(6);
  });
});
