// @vitest-environment happy-dom
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Document as HappyDocument, HTMLElement as HappyHtmlElement } from "happy-dom";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  barkNotifySettings,
  type BarkNotifySettingsValues,
  type BarkNotifyStatusOutput,
  type BarkNotifyTestPushOutput,
} from "../shared/contract.js";

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function makeSettingsValues(
  overrides: Partial<BarkNotifySettingsValues> = {},
): BarkNotifySettingsValues {
  return {
    ...barkNotifySettings.schema.parse({}),
    ...overrides,
  };
}

const mockState = {
  rpcHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  subStatus: {
    status: "live" as "connecting" | "live" | "closed" | "error",
    error: new Error("disconnected"),
  },
  lastSubOnEvent: null as ((event: unknown) => void) | null,
  settingsState: {
    status: "ready" as "ready" | "invalid" | "loading" | "error",
    values: makeSettingsValues(),
    revision: "rev-1",
    saving: false,
    saveError: null as string | null,
    error: "corrupt settings json",
    save: vi.fn(async (_values: BarkNotifySettingsValues, _rev: string) => true),
    reset: vi.fn(async () => true),
    reload: vi.fn(async () => undefined),
  },
};

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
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
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  SettingsSection: ({
    title,
    info,
    children,
  }: {
    title?: string;
    info?: ReactNode;
    children?: ReactNode;
  }) =>
    React.createElement(
      "section",
      null,
      React.createElement("h2", null, title),
      info ? React.createElement("p", null, info) : null,
      children,
    ),
  SettingsCard: ({ children }: { children?: ReactNode }) =>
    React.createElement("div", null, children),
  SettingsRow: ({
    label,
    hint,
    error,
  }: {
    label?: string;
    hint?: string;
    error?: string | null;
  }) => React.createElement("div", null, label, hint ? ` ${hint}` : "", error ? ` ${error}` : ""),
  SettingsSwitch: ({
    label,
    hint,
    value,
    disabled,
    onValueChange,
  }: {
    label?: string;
    hint?: string;
    value?: boolean;
    disabled?: boolean;
    onValueChange?: (v: boolean) => void;
  }) =>
    React.createElement(
      "div",
      null,
      React.createElement(
        "button",
        {
          type: "button",
          disabled,
          "aria-label": label,
          onClick: disabled ? undefined : () => onValueChange?.(!value),
        },
        `${label}:${String(value)}`,
      ),
      hint ? React.createElement("span", null, hint) : null,
    ),
  SettingsInput: ({
    label,
    hint,
    error,
    initialValue,
    placeholder,
    secureTextEntry,
    disabled,
    onChangeText,
  }: {
    label?: string;
    hint?: string;
    error?: string | null;
    initialValue?: string;
    placeholder?: string;
    secureTextEntry?: boolean;
    disabled?: boolean;
    onChangeText?: (v: string) => void;
  }) =>
    React.createElement(
      "div",
      null,
      React.createElement("input", {
        "aria-label": label,
        type: secureTextEntry ? "password" : "text",
        defaultValue: initialValue ?? "",
        placeholder,
        disabled,
        onChange: (ev: { target: { value: string } }) => onChangeText?.(ev.target.value),
      }),
      hint ? React.createElement("span", null, hint) : null,
      error ? React.createElement("span", { "data-testid": "field-error" }, error) : null,
    ),
  SettingsAction: ({
    label,
    actionLabel,
    disabled,
    onPress,
  }: {
    label?: string;
    actionLabel?: string;
    disabled?: boolean;
    onPress?: () => void;
  }) =>
    React.createElement(
      "button",
      {
        type: "button",
        disabled,
        "aria-label": label,
        onClick: disabled ? undefined : onPress,
      },
      actionLabel ?? label,
    ),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: { name: string }) => async (input: unknown) => {
    const fn = mockState.rpcHandlers.get(contract.name);
    if (!fn) throw new Error(`Missing mock RPC handler for ${contract.name}`);
    return fn(input);
  },
  useSubscription: (
    _contract: unknown,
    _input: unknown,
    onEvent?: (ev: unknown) => void,
  ) => {
    mockState.lastSubOnEvent = onEvent ?? null;
    return mockState.subStatus.status === "error"
      ? { status: "error", error: mockState.subStatus.error }
      : { status: mockState.subStatus.status };
  },
  useSettings: () => mockState.settingsState,
}));

import contributeClient from "../index.client.js";
import {
  sanitizeDisplayedBarkServerUrl,
  validateAndNormalizeSettingsDraft,
  createInitialDraft,
} from "../client/logic.js";
import { BarkNotifySettingsScreen } from "../client/settings.js";

const THEME: PluginTheme = {
  colors: {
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
  },
};

async function flushUi() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe("Client logic & cross-platform React Native Settings UI", () => {
  let container: HappyHtmlElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    const doc = testDocument();
    container = doc.createElement("div") as unknown as HappyHtmlElement;
    doc.body.appendChild(container as never);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockState.rpcHandlers.clear();
    mockState.lastSubOnEvent = null;
    mockState.subStatus = { status: "live", error: new Error("disconnected") };
    mockState.settingsState = {
      status: "ready",
      values: makeSettingsValues({
        barkServerUrl: "https://api.day.app",
        barkKey: "StoredBarkSecretDoNotEcho999",
        enableWebhook: true,
        webhookUrl: "https://hooks.slack.com/services/T1/B2/StoredWebhookSecret888",
      }),
      revision: "rev-1",
      saving: false,
      saveError: null,
      error: "corrupt settings json",
      save: vi.fn(async () => true),
      reset: vi.fn(async () => true),
      reload: vi.fn(async () => undefined),
    };

    const defaultStatus: BarkNotifyStatusOutput = {
      platform: "darwin",
      barkConfigured: true,
      barkRedactedEndpoint: "https://api.day.app/***",
      webhookConfigured: true,
      webhookRedactedEndpoint: "https://hooks.slack.com/***",
      quietHoursActiveNow: false,
      logs: [
        {
          id: "dlv_1",
          timestamp: "2026-12-22T01:30:00.000Z",
          eventType: "permission_requested",
          priority: "high",
          channel: "bark",
          target: "https://api.day.app/***",
          agentId: "agt_1",
          agentTitle: "生产发布检查",
          title: "⚠️ Paseo 需确认权限 · 生产发布检查",
          status: "sent",
          latencyMs: 84,
        },
        {
          id: "dlv_2",
          timestamp: "2026-12-22T01:29:00.000Z",
          eventType: "agent_error",
          priority: "high",
          channel: "webhook",
          target: "https://hooks.slack.com/***",
          title: "❌ Paseo 运行出错",
          status: "failed",
          latencyMs: 120,
          errorReason: "Webhook 远端返回 HTTP 502",
        },
      ],
      suppressedCounts: {
        quietHours: 2,
        cooldown: 5,
        minDuration: 9,
        background: 14,
        disabledEvent: 0,
      },
    };
    mockState.rpcHandlers.set("bark-notify.status.get", async () => defaultStatus);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("registers settings screen and global Command Center shortcut in index.client.tsx and cleans up both", () => {
    const removed: string[] = [];
    let commandSelect: ((ctx: { openSettings: (id: string) => void }) => void) | null = null;

    const fakeClient = {
      addSettingsScreen: (cfg: { id: string }) => {
        expect(cfg.id).toBe("bark-notify");
        return () => removed.push("settings");
      },
      addCommandCenterItem: (cfg: {
        id: string;
        context: string;
        onSelect: (ctx: { openSettings: (id: string) => void }) => void;
      }) => {
        expect(cfg.context).toBe("global");
        commandSelect = cfg.onSelect;
        return () => removed.push("command");
      },
    } as unknown as PluginClientContext;

    const cleanup = contributeClient(fakeClient);
    const openSettings = vi.fn();
    commandSelect!({ openSettings });
    expect(openSettings).toHaveBeenCalledWith("bark-notify");

    cleanup();
    expect(removed).toEqual(["command", "settings"]);
  });

  it("masks stored Bark key and Webhook URL in UI inputs and renders live redacted delivery logs", async () => {
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <BarkNotifySettingsScreen
            theme={THEME}
            host={{ id: "h1", label: "Local Mac" }}
            layout={{ compact: false, platform: "web" }}
          />
        </QueryClientProvider>,
      );
    });
    await flushUi();

    const html = container.innerHTML;
    expect(html).not.toContain("StoredBarkSecretDoNotEcho999");
    expect(html).not.toContain("StoredWebhookSecret888");

    const barkKeyInput = container.querySelector(
      'input[aria-label="Bark Key（掩码保护）"]',
    ) as unknown as HappyHtmlElement & { type: string; value: string };
    expect(barkKeyInput.type).toBe("password");
    expect(barkKeyInput.value).toBe("");

    const webhookInput = container.querySelector(
      'input[aria-label="自定义 Webhook 地址（掩码保护）"]',
    ) as unknown as HappyHtmlElement & { type: string; value: string };
    expect(webhookInput.type).toBe("password");
    expect(webhookInput.value).toBe("");

    // Delivery log entries and guardrail stats are rendered
    expect(container.textContent).toContain("生产发布检查");
    expect(container.textContent).toContain("84 ms");
    expect(container.textContent).toContain("Webhook 远端返回 HTTP 502");
    expect(container.textContent).toContain("https://api.day.app/***");
    expect(container.textContent).toContain("冷却去重 5");
  });

  it("clears and undoes stored Bark key and Webhook URL cleanly when clear/undo actions are pressed", async () => {
    const savedCalls: BarkNotifySettingsValues[] = [];
    mockState.settingsState.save = vi.fn(async (nextValues: BarkNotifySettingsValues) => {
      savedCalls.push(nextValues);
      return true;
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <BarkNotifySettingsScreen
            theme={THEME}
            host={{ id: "h1", label: "Local Mac" }}
            layout={{ compact: false, platform: "web" }}
          />
        </QueryClientProvider>,
      );
    });
    await flushUi();

    // Save button is disabled when clean
    const saveBtnInitial = container.querySelector(
      'button[aria-label="保存设置"]',
    ) as unknown as HappyHtmlElement & { disabled: boolean };
    expect(saveBtnInitial.disabled).toBe(true);

    const clearBarkBtn = container.querySelector(
      'button[aria-label="清空 Bark Key"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      clearBarkBtn.click();
    });

    // Undo clear Bark key restores clean state, then re-clear both and save
    const undoBarkBtn = container.querySelector(
      'button[aria-label="已标记清空 Bark Key"]',
    ) as unknown as HappyHtmlElement;
    expect(undoBarkBtn.textContent).toBe("撤销清空");
    await act(async () => {
      undoBarkBtn.click();
    });

    const clearBarkAgain = container.querySelector(
      'button[aria-label="清空 Bark Key"]',
    ) as unknown as HappyHtmlElement;
    const clearWebhookBtn = container.querySelector(
      'button[aria-label="清空 Webhook 地址"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      clearBarkAgain.click();
      clearWebhookBtn.click();
    });

    const saveBtn = container.querySelector(
      'button[aria-label="保存设置"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      saveBtn.click();
    });
    await flushUi();

    expect(savedCalls).toHaveLength(1);
    expect(savedCalls[0]?.barkKey).toBe("");
    expect(savedCalls[0]?.enableBark).toBe(false);
    expect(savedCalls[0]?.webhookUrl).toBe("");
    expect(savedCalls[0]?.enableWebhook).toBe(false);
  });

  it("validates settings draft (HH:MM quiet hours, equal start/end, numeric ranges, webhook required, and blocks keyless self-hosted path paste)", () => {
    const prev = makeSettingsValues();
    const baseDraft = createInitialDraft(prev);

    // Rejects pasting a self-hosted path into Bark Server URL with empty Bark Key so key is never stored plaintext
    const keylessSelfHostedPath = validateAndNormalizeSettingsDraft({
      draft: { ...baseDraft, barkServerUrl: "https://bark.selfhost.example/PlaintextKeyInServerUrl" },
      previousValues: prev,
      typedBarkKey: null,
      typedWebhookUrl: null,
    });
    expect(keylessSelfHostedPath.ok).toBe(false);
    if (!keylessSelfHostedPath.ok) {
      expect(keylessSelfHostedPath.field).toBe("barkServerUrl");
    }

    // Allows self-hosted subpath when a separate Bark Key is actually provided
    const keyedSelfHostedSubpath = validateAndNormalizeSettingsDraft({
      draft: { ...baseDraft, barkServerUrl: "https://bark.selfhost.example/bark-subpath" },
      previousValues: prev,
      typedBarkKey: "RealDeviceKey999",
      typedWebhookUrl: null,
    });
    expect(keyedSelfHostedSubpath.ok).toBe(true);

    expect(
      validateAndNormalizeSettingsDraft({
        draft: { ...baseDraft, quietHoursStart: "25:99" },
        previousValues: prev,
        typedBarkKey: null,
        typedWebhookUrl: null,
      }).ok,
    ).toBe(false);

    expect(
      validateAndNormalizeSettingsDraft({
        draft: {
          ...baseDraft,
          quietHoursEnabled: true,
          quietHoursStart: "22:00",
          quietHoursEnd: "22:00",
        },
        previousValues: prev,
        typedBarkKey: null,
        typedWebhookUrl: null,
      }).ok,
    ).toBe(false);

    expect(
      validateAndNormalizeSettingsDraft({
        draft: { ...baseDraft, cooldownText: "99999" },
        previousValues: prev,
        typedBarkKey: null,
        typedWebhookUrl: null,
      }).ok,
    ).toBe(false);

    expect(
      validateAndNormalizeSettingsDraft({
        draft: { ...baseDraft, enableWebhook: true },
        previousValues: prev,
        typedBarkKey: null,
        typedWebhookUrl: "",
      }).ok,
    ).toBe(false);

    // Strips accidental key from legacy api.day.app/<key> and api.day.app./<key> server URL
    expect(sanitizeDisplayedBarkServerUrl("https://api.day.app/LegacyKeyShouldNotShow")).toBe(
      "https://api.day.app",
    );
    expect(sanitizeDisplayedBarkServerUrl("https://api.day.app./LegacyKeyShouldNotShow")).toBe(
      "https://api.day.app",
    );
  });

  it("splits pasted full Bark URL on save and auto-saves dirty edits before 「发送测试推送」", async () => {
    const savedCalls: BarkNotifySettingsValues[] = [];
    mockState.settingsState.values = makeSettingsValues({
      barkKey: "",
      enableWebhook: false,
      webhookUrl: "",
    });
    mockState.settingsState.save = vi.fn(async (nextValues: BarkNotifySettingsValues) => {
      savedCalls.push(nextValues);
      mockState.settingsState = {
        ...mockState.settingsState,
        values: nextValues,
        revision: "rev-2",
      };
      return true;
    });

    let testRpcCount = 0;
    mockState.rpcHandlers.set(
      "bark-notify.test.send",
      async (): Promise<BarkNotifyTestPushOutput> => {
        testRpcCount += 1;
        return {
          ok: true,
          summary: "测试推送已成功送达 2 个通道。",
          entries: [],
        };
      },
    );

    const renderScreen = () => (
      <QueryClientProvider client={queryClient}>
        <BarkNotifySettingsScreen
          theme={THEME}
          host={{ id: "h1", label: "Local Mac" }}
          layout={{ compact: true, platform: "ios" }}
        />
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderScreen());
    });
    await flushUi();

    // Paste full Bark URL into masked Bark Key input
    const barkInput = container.querySelector(
      'input[aria-label="Bark Key（掩码保护）"]',
    ) as unknown as HappyHtmlElement & { value: string };
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(barkInput),
        "value",
      )?.set;
      valueSetter?.call(barkInput, "https://bark.selfhost.example:8443/NewPastedKey555");
      barkInput.dispatchEvent(new Event("input", { bubbles: true }) as never);
    });

    // Click 「发送测试推送」 directly while form is dirty -> must auto-save first, then trigger test push!
    const testBtn = container.querySelector(
      'button[aria-label="发送测试推送"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      testBtn.click();
    });
    await flushUi();

    expect(savedCalls).toHaveLength(1);
    expect(savedCalls[0]?.barkServerUrl).toBe("https://bark.selfhost.example:8443");
    expect(savedCalls[0]?.barkKey).toBe("NewPastedKey555");
    expect(testRpcCount).toBe(1);
    expect(container.textContent).toContain("测试推送已成功送达 2 个通道。");
  });

  it("supports clearing delivery logs, live subscription invalidation, and invalid-settings reset state", async () => {
    let clearCalls = 0;
    mockState.rpcHandlers.set("bark-notify.logs.clear", async () => {
      clearCalls += 1;
      return { cleared: 2 };
    });

    let statusFetches = 0;
    const baseHandler = mockState.rpcHandlers.get("bark-notify.status.get")!;
    mockState.rpcHandlers.set("bark-notify.status.get", async (input) => {
      statusFetches += 1;
      return baseHandler(input);
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <BarkNotifySettingsScreen
            theme={THEME}
            host={{ id: "h1", label: "Local Mac" }}
            layout={{ compact: false, platform: "web" }}
          />
        </QueryClientProvider>,
      );
    });
    await flushUi();

    const clearBtn = container.querySelector(
      'button[aria-label="清空投递记录"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      clearBtn.click();
    });
    await flushUi();
    expect(clearCalls).toBe(1);
    expect(container.textContent).toContain("已清空 2 条投递记录");

    // Live subscription event triggers status refetch
    const beforeSubEvent = statusFetches;
    await act(async () => {
      mockState.lastSubOnEvent?.({
        type: "log-appended",
        latestId: "dlv_99",
        updatedAt: "2026-12-22T02:00:00.000Z",
      });
    });
    await flushUi();
    expect(statusFetches).toBeGreaterThan(beforeSubEvent);

    // Invalid settings state shows error + reset button
    mockState.settingsState = {
      ...mockState.settingsState,
      status: "invalid",
      error: "quietHoursStart failed regex",
    };
    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <BarkNotifySettingsScreen
            theme={THEME}
            host={{ id: "h1", label: "Local Mac" }}
            layout={{ compact: false, platform: "web" }}
          />
        </QueryClientProvider>,
      );
    });
    expect(container.textContent).toContain("通知设置格式异常");
    const resetBtn = container.querySelector(
      'button[aria-label="恢复默认设置"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      resetBtn.click();
    });
    expect(mockState.settingsState.reset).toHaveBeenCalledTimes(1);
  });
});
