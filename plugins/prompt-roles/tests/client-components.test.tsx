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
  PROMPT_ROLES_METADATA_KEY,
  promptRolesGetStateRpc,
  promptRolesResetDefaultsRpc,
  promptRolesSetSessionRoleRpc,
  promptRolesStorageInfoRpc,
  promptRolesTogglePinPromptRpc,
  promptRolesUpsertPromptRpc,
  promptRolesUpsertRoleRpc,
  type PromptRolesState,
} from "../shared/contract.js";
import { BUILTIN_PROMPTS, BUILTIN_ROLES } from "../shared/defaults.js";

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockComposer = {
  context: "agent" as const,
  prompt: "",
  attachments: [] as Array<{ sourceId: string; item: { id: string; text: string } }>,
  agent: {
    provider: "codex",
    model: null,
    mode: null,
    thinking: null,
    options: {},
    metadata: {} as Record<string, unknown>,
  },
  setPrompt: vi.fn(),
  insertText: vi.fn(),
  focus: vi.fn(async () => undefined),
  addAttachment: vi.fn(),
  removeAttachment: vi.fn(),
  setProvider: vi.fn(async () => undefined),
  setModel: vi.fn(async () => undefined),
  setMode: vi.fn(async () => undefined),
  setThinking: vi.fn(async () => undefined),
  setOptions: vi.fn(async () => undefined),
  setMetadata: vi.fn(async () => undefined),
};

const mockState = {
  rpcHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  agentMetadata: {} as Record<string, unknown>,
  copyText: vi.fn(async (_text: string) => undefined),
  toastShow: vi.fn(),
  toastError: vi.fn(),
  settingsState: {
    status: "ready" as "ready" | "invalid" | "loading" | "error",
    values: { enableSystemPromptInjection: true, storageDir: "" },
    revision: "rev-1",
    saving: false,
    saveError: null as string | null,
    error: "invalid config",
    save: vi.fn(async () => true),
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
  TextInput: ({
    value,
    onChangeText,
    placeholder,
    accessibilityLabel,
  }: {
    value?: string;
    onChangeText?: (text: string) => void;
    placeholder?: string;
    accessibilityLabel?: string;
  }) =>
    React.createElement("input", {
      value: value ?? "",
      placeholder,
      "aria-label": accessibilityLabel,
      onChange: (ev: { target: { value: string } }) => onChangeText?.(ev.target.value),
    }),
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ScrollView: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  SidebarRow: ({ label, onPress }: { label?: string; onPress?: () => void }) =>
    React.createElement("button", { type: "button", onClick: onPress }, label),
  ComposerPill: ({
    label,
    onPress,
  }: {
    label: string;
    onPress: () => void;
  }) => React.createElement("button", { type: "button", "aria-label": label, onClick: onPress }, label),
  Shortcut: ({ action }: { action: string }) =>
    React.createElement("span", { "data-shortcut": action }, `key:${action}`),
  Combobox: ({ title }: { title: string }) => React.createElement("div", null, title),
  Select: ({ title, value }: { title: string; value: string }) =>
    React.createElement("div", null, `${title}:${value}`),
  copyText: (text: string) => mockState.copyText(text),
  useToast: () => ({
    show: mockState.toastShow,
    error: mockState.toastError,
  }),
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
    error,
    onChangeText,
  }: {
    label?: string;
    initialValue?: string;
    error?: string | null;
    onChangeText?: (v: string) => void;
  }) =>
    React.createElement(
      "div",
      null,
      React.createElement("input", {
        "aria-label": label,
        defaultValue: initialValue ?? "",
        onChange: (ev: { target: { value: string } }) => onChangeText?.(ev.target.value),
      }),
      error ? React.createElement("span", { "data-testid": "input-error" }, error) : null,
    ),
  SettingsAction: ({
    label,
    actionLabel,
    onPress,
  }: {
    label?: string;
    actionLabel?: string;
    onPress?: () => void;
  }) =>
    React.createElement(
      "button",
      { type: "button", "aria-label": label, onClick: onPress },
      actionLabel ?? label,
    ),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: { name: string }) => {
    return async (input: unknown) => {
      const handler = mockState.rpcHandlers.get(contract.name);
      if (!handler) throw new Error(`Missing mock RPC handler for ${contract.name}`);
      return handler(input);
    };
  },
  useSubscription: () => ({ status: "live" }),
  useAgent: (agentId: string, selector?: (agent: { metadata: Record<string, unknown> }) => unknown) => {
    if (!agentId) return null;
    const snap = { metadata: mockState.agentMetadata };
    return selector ? selector(snap) : snap;
  },
  useComposers: () => [mockComposer],
  useComposer: () => mockComposer,
  useSettings: () => mockState.settingsState,
}));

import { PromptRolesComposerPill } from "../client/composer-widgets.js";
import { PromptRolesSettingsScreen } from "../client/settings.js";
import { PromptRolesAgentPanel } from "../client/workspace-panel.js";

const mockTheme: PluginTheme = {
  colors: {
    surface0: "#111111",
    surface1: "#1a1a1a",
    surface2: "#242424",
    border: "#333333",
    foreground: "#f4f4f4",
    foregroundMuted: "#999999",
    accent: "#3b82f6",
    accentForeground: "#ffffff",
    statusSuccess: "#22c55e",
    statusWarning: "#eab308",
    statusDanger: "#ef4444",
  },
};

function makeState(activeRoleId: string | null = "strict-architect"): PromptRolesState {
  return {
    prompts: [...BUILTIN_PROMPTS],
    roles: [...BUILTIN_ROLES],
    activeRoleId,
    sessionRoleCount: activeRoleId ? 1 : 0,
    storage: {
      baseDir: "/tmp/paseo-test-data",
      storeFile: "/tmp/paseo-test-data/store.json",
      isCustom: false,
    },
  };
}

describe("client React Native components and index.client.tsx contributions", () => {
  let container: HappyHtmlElement;
  let root: Root;
  let queryClient: QueryClient;

  beforeEach(() => {
    vi.clearAllMocks();
    mockState.agentMetadata = {};
    mockState.rpcHandlers.clear();
    mockState.rpcHandlers.set(promptRolesGetStateRpc.name, async () => makeState("strict-architect"));
    mockState.rpcHandlers.set(promptRolesTogglePinPromptRpc.name, async (input) => ({
      id: (input as { id: string }).id,
      pinned: true,
    }));
    mockState.rpcHandlers.set(promptRolesSetSessionRoleRpc.name, async (input) => {
      const req = input as { agentId: string; roleId: string | null };
      const role = BUILTIN_ROLES.find((r) => r.id === req.roleId) ?? null;
      return { agentId: req.agentId, activeRoleId: req.roleId, role };
    });
    mockState.rpcHandlers.set(promptRolesUpsertPromptRpc.name, async () => ({
      prompt: BUILTIN_PROMPTS[0]!,
    }));
    mockState.rpcHandlers.set(promptRolesUpsertRoleRpc.name, async () => ({
      role: BUILTIN_ROLES[0]!,
    }));
    mockState.rpcHandlers.set(promptRolesStorageInfoRpc.name, async () => ({
      baseDir: "/tmp/paseo-test-data",
      storeFile: "/tmp/paseo-test-data/store.json",
      isCustom: false,
    }));
    mockState.rpcHandlers.set(promptRolesResetDefaultsRpc.name, async (input) => ({
      resetScope: (input as { scope: "builtins" | "all" }).scope,
      promptCount: BUILTIN_PROMPTS.length,
      roleCount: BUILTIN_ROLES.length,
    }));

    container = testDocument().createElement("div");
    testDocument().body.appendChild(container);
    root = createRoot(container);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  async function renderInQuery(node: ReactNode) {
    await act(async () => {
      root.render(React.createElement(QueryClientProvider, { client: queryClient }, node));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }

  it("renders PromptsTab, fills prompt into composer in 1 click, and attaches card", async () => {
    await renderInQuery(
      React.createElement(PromptRolesAgentPanel, {
        theme: mockTheme,
        host: { id: "local", label: "Local" },
        layout: { compact: false, platform: "web" },
        workspaceId: "wks_1",
        params: { agentId: "agent_1", tab: "prompts" },
        revision: 1,
        context: "agent",
        agentId: "agent_1",
        tab: {
          id: "tab_1",
          setModified: vi.fn(),
          setTitle: vi.fn(),
          state: undefined,
          setState: vi.fn(),
        },
        openScreen: vi.fn(),
      }),
    );

    expect(container.textContent).toContain("深度代码审查与风险清单");

    const fillBtn = container.querySelector(
      'button[aria-label="一键填入 深度代码审查与风险清单"]',
    ) as HappyHtmlElement | null;
    expect(fillBtn).not.toBeNull();

    await act(async () => {
      fillBtn!.click();
    });
    expect(mockComposer.insertText).toHaveBeenCalledTimes(1);
    expect(mockComposer.insertText.mock.calls[0]?.[0]).toContain("当前改动文件");
    expect(mockComposer.focus).toHaveBeenCalledTimes(1);

    const attachBtn = container.querySelector(
      'button[aria-label="附加到输入框 深度代码审查与风险清单"]',
    ) as HappyHtmlElement | null;
    await act(async () => {
      attachBtn!.click();
    });
    expect(mockComposer.addAttachment).toHaveBeenCalledTimes(1);
  });

  it("switches to RolesTab and binds a session role + syncs composer metadata", async () => {
    await renderInQuery(
      React.createElement(PromptRolesAgentPanel, {
        theme: mockTheme,
        host: { id: "local", label: "Local" },
        layout: { compact: true, platform: "ios" },
        workspaceId: "wks_1",
        params: { agentId: "agent_1", tab: "roles" },
        revision: 1,
        context: "agent",
        agentId: "agent_1",
        tab: {
          id: "tab_2",
          setModified: vi.fn(),
          setTitle: vi.fn(),
          state: undefined,
          setState: vi.fn(),
        },
        openScreen: vi.fn(),
      }),
    );

    expect(container.textContent).toContain("当前会话角色：严格架构评审");

    const activatePmBtn = container.querySelector(
      'button[aria-label="启用角色 毒舌产品经理"]',
    ) as HappyHtmlElement | null;
    expect(activatePmBtn).not.toBeNull();

    await act(async () => {
      activatePmBtn!.click();
    });

    expect(mockComposer.setMetadata).toHaveBeenCalledWith({
      [PROMPT_ROLES_METADATA_KEY]: "sharp-pm",
    });
  });

  it("renders interactive CheatSheetTab showing active role, slash commands, shortcuts, and pinned prompts", async () => {
    await renderInQuery(
      React.createElement(PromptRolesAgentPanel, {
        theme: mockTheme,
        host: { id: "local", label: "Local" },
        layout: { compact: false, platform: "web" },
        workspaceId: "wks_1",
        params: { agentId: "agent_1", tab: "cheatsheet" },
        revision: 1,
        context: "agent",
        agentId: "agent_1",
        tab: {
          id: "tab_3",
          setModified: vi.fn(),
          setTitle: vi.fn(),
          state: undefined,
          setState: vi.fn(),
        },
        openScreen: vi.fn(),
      }),
    );

    expect(container.textContent).toContain("严格架构评审");
    expect(container.textContent).toContain("/prompt");
    expect(container.textContent).toContain("/role");
    expect(container.textContent).toContain("/cheatsheet");
    // Plugin action renders <Shortcut> without duplicating fallback text; core Paseo tip renders fallback
    expect(container.textContent).toContain("key:open-panel");
    expect(container.textContent).not.toContain("Mod+Alt+P");
    expect(container.textContent).toContain("Cmd/Ctrl+K");
    expect(container.textContent).toContain("深度代码审查与风险清单");
  });

  it("preserves existing defaultValues when editing a prompt in PromptsTab", async () => {
    const upsertSpy = vi.fn(async (input: unknown) => ({
      prompt: { ...BUILTIN_PROMPTS[0]!, ...(input as Record<string, unknown>) },
    }));
    mockState.rpcHandlers.set(promptRolesUpsertPromptRpc.name, upsertSpy);

    await renderInQuery(
      React.createElement(PromptRolesAgentPanel, {
        theme: mockTheme,
        host: { id: "local", label: "Local" },
        layout: { compact: false, platform: "web" },
        workspaceId: "wks_1",
        params: { agentId: "agent_1", tab: "prompts" },
        revision: 1,
        context: "agent",
        agentId: "agent_1",
        tab: {
          id: "tab_edit",
          setModified: vi.fn(),
          setTitle: vi.fn(),
          state: undefined,
          setState: vi.fn(),
        },
        openScreen: vi.fn(),
      }),
    );

    const editBtn = container.querySelector(
      'button[aria-label="编辑 深度代码审查与风险清单"]',
    ) as HappyHtmlElement | null;
    expect(editBtn).not.toBeNull();
    await act(async () => {
      editBtn!.click();
    });

    const saveBtn = container.querySelector(
      'button[aria-label="保存提示词模板"]',
    ) as HappyHtmlElement | null;
    expect(saveBtn).not.toBeNull();
    await act(async () => {
      saveBtn!.click();
    });

    expect(upsertSpy).toHaveBeenCalledTimes(1);
    const payload = upsertSpy.mock.calls[0]?.[0] as { defaultValues: Record<string, string> };
    expect(payload.defaultValues).toEqual(BUILTIN_PROMPTS[0]!.defaultValues);
  });

  it("reflects RoleQuickSelect metadata changes and explicit clear immediately in ComposerPill", async () => {
    mockState.agentMetadata = { [PROMPT_ROLES_METADATA_KEY]: "sharp-pm" };
    await renderInQuery(
      React.createElement(PromptRolesComposerPill, {
        theme: mockTheme,
        host: { id: "local", label: "Local" },
        layout: { compact: false, platform: "web" },
        workspaceId: "wks_1",
        agentId: "agent_1",
        openScreen: vi.fn(),
        openPopover: vi.fn(),
      }),
    );
    expect(container.textContent).toContain("角色：毒舌产品经理");

    mockState.agentMetadata = { [PROMPT_ROLES_METADATA_KEY]: "" };
    await renderInQuery(
      React.createElement(PromptRolesComposerPill, {
        theme: mockTheme,
        host: { id: "local", label: "Local" },
        layout: { compact: false, platform: "web" },
        workspaceId: "wks_1",
        agentId: "agent_1",
        openScreen: vi.fn(),
        openPopover: vi.fn(),
      }),
    );
    expect(container.textContent).toContain("提示词 / 角色");
  });

  it("renders ComposerPill with active role label and opens popover", async () => {
    const openPopover = vi.fn();
    await renderInQuery(
      React.createElement(PromptRolesComposerPill, {
        theme: mockTheme,
        host: { id: "local", label: "Local" },
        layout: { compact: false, platform: "web" },
        workspaceId: "wks_1",
        agentId: "agent_1",
        openScreen: vi.fn(),
        openPopover,
      }),
    );

    expect(container.textContent).toContain("角色：严格架构评审");
    const pillBtn = container.querySelector("button") as HappyHtmlElement | null;
    await act(async () => {
      pillBtn!.click();
    });
    expect(openPopover).toHaveBeenCalledTimes(1);
  });

  it("renders SettingsScreen and triggers built-in reset RPC", async () => {
    await renderInQuery(
      React.createElement(PromptRolesSettingsScreen, {
        theme: mockTheme,
        host: { id: "local", label: "Local" },
        layout: { compact: false, platform: "web" },
      }),
    );

    expect(container.textContent).toContain("提示词与协作角色");
    const resetBuiltinsBtn = container.querySelector(
      'button[aria-label="恢复内置模板与角色默认内容"]',
    ) as HappyHtmlElement | null;
    expect(resetBuiltinsBtn).not.toBeNull();
    await act(async () => {
      resetBuiltinsBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(container.textContent).toContain("已恢复内置模板与角色默认内容");
  });

  it("registers all Paseo client contributions and executes /prompt and /role slash commands", async () => {
    const slashCommands = new Map<string, (ctx: Record<string, unknown>) => Promise<void> | void>();
    const registered = {
      screens: 0,
      sidebarItems: 0,
      agentPanels: 0,
      workspacePanels: 0,
      composerPills: 0,
      composerItems: 0,
      attachmentSources: 0,
      settingsScreens: 0,
      actions: 0,
      keybindings: 0,
      commandCenterItems: 0,
    };

    const fakeClient = {
      addScreen: () => {
        registered.screens += 1;
        return vi.fn();
      },
      addSidebarHeaderItem: () => {
        registered.sidebarItems += 1;
        return vi.fn();
      },
      addAgentPanel: () => {
        registered.agentPanels += 1;
        return vi.fn();
      },
      addWorkspacePanel: () => {
        registered.workspacePanels += 1;
        return vi.fn();
      },
      addComposerPillItem: () => {
        registered.composerPills += 1;
        return vi.fn();
      },
      addComposerItem: () => {
        registered.composerItems += 1;
        return vi.fn();
      },
      addAttachmentSource: () => {
        registered.attachmentSources += 1;
        return vi.fn();
      },
      addSettingsScreen: () => {
        registered.settingsScreens += 1;
        return vi.fn();
      },
      addAction: () => {
        registered.actions += 1;
        return vi.fn();
      },
      addKeybinding: () => {
        registered.keybindings += 1;
        return vi.fn();
      },
      addCommandCenterItem: () => {
        registered.commandCenterItems += 1;
        return vi.fn();
      },
      addSlashCommand: (c: { name: string; onSubmit: (ctx: Record<string, unknown>) => void }) => {
        slashCommands.set(c.name, c.onSubmit);
        return vi.fn();
      },
    } as unknown as PluginClientContext;

    const cleanup = contributeClient(fakeClient);
    expect(registered).toEqual({
      screens: 1,
      sidebarItems: 1,
      agentPanels: 1,
      workspacePanels: 1,
      composerPills: 1,
      composerItems: 2,
      attachmentSources: 1,
      settingsScreens: 1,
      actions: 3,
      keybindings: 3,
      commandCenterItems: 5,
    });
    expect(Array.from(slashCommands.keys()).sort()).toEqual(["cheatsheet", "prompt", "role"]);

    // Execute /prompt review file=app.ts
    const openLayout = vi.fn();
    await slashCommands.get("prompt")!({
      args: "review file=app.ts goal=检查空指针",
      agent: { id: "agent_1" },
      workspaceLayout: { open: openLayout },
      rpc: async (contract: { name: string }, input: unknown) =>
        mockState.rpcHandlers.get(contract.name)!(input),
      composers: () => [mockComposer],
    });
    expect(mockComposer.insertText).toHaveBeenCalledTimes(1);
    expect(mockComposer.insertText.mock.calls[0]?.[0]).toContain("app.ts");
    expect(mockComposer.insertText.mock.calls[0]?.[0]).toContain("检查空指针");

    // Execute /role off
    const rpcSpy = vi.fn(async (contract: { name: string }, input: unknown) =>
      mockState.rpcHandlers.get(contract.name)!(input),
    );
    await slashCommands.get("role")!({
      args: "off",
      agent: { id: "agent_1" },
      workspaceLayout: { open: openLayout },
      rpc: rpcSpy,
      composers: () => [mockComposer],
    });
    expect(rpcSpy).toHaveBeenCalledWith(promptRolesSetSessionRoleRpc, {
      agentId: "agent_1",
      roleId: null,
    });

    // Execute /cheatsheet 审查
    await slashCommands.get("cheatsheet")!({
      args: "审查",
      agent: { id: "agent_1" },
      workspaceLayout: { open: openLayout },
    });
    expect(openLayout).toHaveBeenCalledWith(
      {
        panelId: "prompt-roles-agent",
        params: { agentId: "agent_1", tab: "cheatsheet", query: "审查" },
      },
      { placement: { type: "beside" } },
    );

    cleanup();
  });
});
