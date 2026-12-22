// @vitest-environment happy-dom
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Document as HappyDocument, HTMLElement as HappyHtmlElement } from "happy-dom";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecutiveBriefResult, FleetSnapshot, PeekAgentResult } from "../shared/contract.js";
import { triageFleet } from "../shared/triage.js";

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = {
  rpcHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  copyCalls: [] as string[],
  focusedComposers: [] as Array<{
    addAttachment: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
  }>,
  workspaceLayoutOpen: vi.fn(),
  settingsState: {
    status: "ready" as "ready" | "loading" | "error" | "invalid",
    values: { enableAgentTools: true, stalledThresholdMinutes: 15, includeBackground: false },
    revision: "rev-1",
    saving: false,
    saveError: null as string | null,
    error: "bad settings",
    save: vi.fn(async () => true),
    reset: vi.fn(async () => true),
    reload: vi.fn(async () => undefined),
  },
};

vi.mock("react-native", () => ({
  StyleSheet: { create: <T,>(styles: T): T => styles },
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
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  ScrollView: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  copyText: async (text: string) => {
    mockState.copyCalls.push(text);
  },
  SidebarRow: ({
    label,
    onPress,
    trailing,
  }: {
    label?: string;
    onPress?: () => void;
    trailing?: ReactNode;
  }) =>
    React.createElement(
      "div",
      { "data-testid": "sidebar-row" },
      React.createElement("button", { type: "button", onClick: onPress }, label),
      trailing,
    ),
  ComposerPill: ({
    label,
    title,
    onPress,
  }: {
    label: string;
    title?: string;
    onPress: () => void;
  }) =>
    React.createElement(
      "button",
      { type: "button", "data-testid": "composer-pill", "aria-label": title ?? label, onClick: onPress },
      label,
    ),
  SettingsSection: ({ title, children }: { title?: string; children?: ReactNode }) =>
    React.createElement("section", null, React.createElement("h2", null, title), children),
  SettingsCard: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  SettingsRow: ({ label, hint }: { label?: string; hint?: string }) =>
    React.createElement("div", null, label, " ", hint),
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
  SettingsSwitch: ({
    label,
    value,
    onValueChange,
  }: {
    label?: string;
    value?: boolean;
    onValueChange?: (next: boolean) => void;
  }) =>
    React.createElement(
      "button",
      { type: "button", "aria-label": label, onClick: () => onValueChange?.(!value) },
      `${label}:${String(value)}`,
    ),
  SettingsSelect: ({
    label,
    value,
    options,
    onValueChange,
  }: {
    label?: string;
    value?: string;
    options?: ReadonlyArray<{ label: string; value: string }>;
    onValueChange?: (next: string) => void;
  }) =>
    React.createElement(
      "select",
      {
        "aria-label": label,
        value,
        onChange: (ev: { target: { value: string } }) => onValueChange?.(ev.target.value),
      },
      options?.map((o) => React.createElement("option", { key: o.value, value: o.value }, o.label)),
    ),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: { name: string }) => async (input: unknown) => {
    const fn = mockState.rpcHandlers.get(contract.name);
    if (!fn) throw new Error(`Missing mock RPC ${contract.name}`);
    return fn(input);
  },
  useComposers: () => mockState.focusedComposers,
  useWorkspaceLayout: () => ({ open: mockState.workspaceLayoutOpen }),
  useSettings: () => mockState.settingsState,
}));

import contributeClient from "../index.client.js";
import { SubagentPeekPanel, SubagentPeekPill, SubagentPeekPopover } from "../client/peek-dock.js";
import { ChiefOfStaffScreen, ChiefOfStaffSidebarItem } from "../client/screen.js";
import { ChiefOfStaffSettingsScreen } from "../client/settings.js";

const THEME: PluginTheme = {
  colors: {
    surface0: "#16181A",
    surface1: "#1E2124",
    surface2: "#262A2E",
    border: "#343A40",
    foreground: "#F3F5F6",
    foregroundMuted: "#9BA3AA",
    accent: "#2A7AE2",
    accentForeground: "#FFFFFF",
    statusSuccess: "#2DA468",
    statusWarning: "#D9922B",
    statusDanger: "#DC4C46",
  },
};

const NOW = Date.parse("2026-12-22T02:00:00.000Z");

const SAMPLE_SNAPSHOT: FleetSnapshot = triageFleet(
  [
    {
      id: "coord_1",
      title: "Coordinator Main",
      provider: "codex",
      model: "gpt-5",
      status: "running",
      workspaceId: "ws_1",
      updatedAt: new Date(NOW - 60_000).toISOString(),
    },
    {
      id: "child_perm",
      title: "Deploy Subagent",
      provider: "claude",
      model: "claude-sonnet-4",
      status: "running",
      workspaceId: "ws_1",
      labels: { "paseo.parent-agent-id": "coord_1" },
      pendingPermissions: [{ id: "p1", title: "Run deploy" }],
      updatedAt: new Date(NOW - 30_000).toISOString(),
    },
    {
      id: "grandchild_done",
      title: "QA Grandchild",
      provider: "claude",
      model: "claude-haiku-4",
      status: "idle",
      requiresAttention: true,
      attentionReason: "finished",
      workspaceId: "ws_1",
      labels: { "paseo.parent-agent-id": "child_perm" },
      updatedAt: new Date(NOW - 20_000).toISOString(),
    },
    {
      id: "idle_1",
      title: "Dormant Notes",
      provider: "codex",
      model: "gpt-5",
      status: "idle",
      workspaceId: "ws_1",
      updatedAt: new Date(NOW - 3_600_000).toISOString(),
    },
  ],
  [{ id: "ws_1", name: "paseo-plugins", branch: "feat/cos" }],
  { nowMs: NOW },
);

const SAMPLE_PEEK: PeekAgentResult = {
  found: true,
  agentId: "child_perm",
  title: "Deploy Subagent",
  provider: "claude",
  model: "claude-sonnet-4",
  status: "running",
  bucket: "needs_permission",
  bucketReason: "待批权限 (1)：Run deploy",
  elapsedMs: 30_000,
  latestTurnSummary: "等待审批执行生产构建检查脚本",
  latestActivityKind: "assistant_message",
  latestToolName: "bash",
  latestTimestamp: "2026-12-22T01:59:30.000Z",
  tokenUsage: {
    inputTokens: 8000,
    cachedInputTokens: 2000,
    outputTokens: 1500,
    totalTokens: 9500,
    totalCostUsd: null,
    contextWindowUsedTokens: 40_000,
    contextWindowMaxTokens: 200_000,
    contextUsagePercent: 20,
  },
  pendingPermissions: [{ id: "p1", title: "Run deploy", toolName: "bash", description: "npm run build" }],
  lastError: null,
  peekedAt: "2026-12-22T02:00:00.000Z",
  warning: null,
};

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

describe("Client Cross-Platform UI Components", () => {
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
    mockState.copyCalls = [];
    mockState.focusedComposers = [];
    mockState.workspaceLayoutOpen.mockReset();
    mockState.settingsState.save.mockClear();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    queryClient.clear();
  });

  it("registers all client contributions in index.client.tsx and removes them on cleanup", () => {
    const cleanups: ReturnType<typeof vi.fn>[] = [];
    const makeReg = () => {
      const fn = vi.fn();
      cleanups.push(fn);
      return fn;
    };

    const fakeClient = {
      openSettings: vi.fn(),
      addScreen: vi.fn(() => makeReg()),
      addSidebarHeaderItem: vi.fn(() => makeReg()),
      addAgentPanel: vi.fn(() => makeReg()),
      addComposerPillItem: vi.fn(() => makeReg()),
      addAttachmentSource: vi.fn(() => makeReg()),
      addSettingsScreen: vi.fn(() => makeReg()),
      addCommandCenterItem: vi.fn(() => makeReg()),
      addSlashCommand: vi.fn(() => makeReg()),
    } as unknown as PluginClientContext;

    const dispose = contributeClient(fakeClient);
    expect(fakeClient.addScreen).toHaveBeenCalledTimes(1);
    expect(fakeClient.addSidebarHeaderItem).toHaveBeenCalledTimes(1);
    expect(fakeClient.addAgentPanel).toHaveBeenCalledTimes(1);
    expect(fakeClient.addComposerPillItem).toHaveBeenCalledTimes(1);
    expect(fakeClient.addAttachmentSource).toHaveBeenCalledTimes(1);
    expect(fakeClient.addSettingsScreen).toHaveBeenCalledTimes(1);
    expect(fakeClient.addCommandCenterItem).toHaveBeenCalledTimes(2);
    expect(fakeClient.addSlashCommand).toHaveBeenCalledTimes(1);

    dispose();
    for (const c of cleanups) {
      expect(c).toHaveBeenCalledTimes(1);
    }
  });

  it("ChiefOfStaffSidebarItem shows live attention badge and navigates on press", async () => {
    mockState.rpcHandlers.set("cos.fleet.snapshot", async () => SAMPLE_SNAPSHOT);
    const openScreen = vi.fn();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ChiefOfStaffSidebarItem
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
            currentScreen={null}
            openScreen={openScreen}
            openPopover={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(container.textContent).toContain("幕僚长 Chief of Staff");
    expect(container.textContent).toContain("2"); // 1 needs_permission + 1 needs_review

    const btn = container.querySelector("button") as unknown as HappyHtmlElement;
    await act(async () => {
      btn.click();
    });
    expect(openScreen).toHaveBeenCalledWith({ screenId: "briefing" });
  });

  it("ChiefOfStaffScreen collapses idle by default, expands inline Peek, generates brief, copies and attaches", async () => {
    const briefRes: ExecutiveBriefResult = {
      title: "幕僚长全局简报 (3 活跃 / 2 需关注)",
      markdown: "# 幕僚长全局简报\n\n- Deploy Subagent",
      generatedAt: "2026-12-22T02:00:00.000Z",
      counts: SAMPLE_SNAPSHOT.counts,
      attentionTotal: SAMPLE_SNAPSHOT.attentionTotal,
      totalAgents: SAMPLE_SNAPSHOT.totalAgents,
    };

    mockState.rpcHandlers.set("cos.fleet.snapshot", async () => SAMPLE_SNAPSHOT);
    mockState.rpcHandlers.set("cos.agent.peek", async () => SAMPLE_PEEK);
    mockState.rpcHandlers.set("cos.brief.generate", async () => briefRes);

    const addAttachment = vi.fn();
    const focus = vi.fn(async () => undefined);
    mockState.focusedComposers = [{ addAttachment, focus }];

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ChiefOfStaffScreen
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
            params={{}}
            openScreen={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flush();

    // Idle agent is collapsed by default
    expect(container.textContent).toContain("Coordinator Main");
    expect(container.textContent).toContain("Deploy Subagent");
    expect(container.textContent).not.toContain("Dormant Notes");

    // Expand idle section
    const expandIdleBtn = container.querySelector(
      'button[aria-label^="展开空闲归档会话"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      expandIdleBtn.click();
    });
    expect(container.textContent).toContain("Dormant Notes");

    // Inline Peek for Deploy Subagent
    const peekBtn = container.querySelector(
      'button[aria-label="窥视最新进展 Deploy Subagent"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      peekBtn.click();
    });
    await flush();
    expect(container.textContent).toContain("等待审批执行生产构建检查脚本");
    expect(container.textContent).toContain("20%");

    // Generate War-Room Brief -> Copy -> Attach to composer
    const genBtn = container.querySelector(
      'button[aria-label="生成此刻全局简报"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      genBtn.click();
    });
    await flush();
    expect(container.textContent).toContain("# 幕僚长全局简报");

    const copyBtn = container.querySelector(
      'button[aria-label="复制简报 Markdown"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      copyBtn.click();
    });
    await flush();
    expect(mockState.copyCalls).toEqual([briefRes.markdown]);

    const attachBtn = container.querySelector(
      'button[aria-label="附加简报到当前对话"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      attachBtn.click();
    });
    await flush();
    expect(addAttachment).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("SubagentPeekPill hides when an agent has no descendants and shows pill + inline peek popover for coordinators", async () => {
    // 1. Leaf agent -> returns null
    mockState.rpcHandlers.set("cos.fleet.snapshot", async () =>
      triageFleet([{ id: "leaf_1", title: "Leaf", status: "running" }], [], { nowMs: NOW }),
    );
    const openPopover = vi.fn();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SubagentPeekPill
            workspaceId="ws_1"
            agentId="leaf_1"
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
            openScreen={vi.fn()}
            openPopover={openPopover}
          />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(container.querySelector('[data-testid="composer-pill"]')).toBeNull();

    // 2. Coordinator with child + grandchild -> renders pill and opens popover
    mockState.rpcHandlers.set("cos.fleet.snapshot", async () => SAMPLE_SNAPSHOT);
    mockState.rpcHandlers.set("cos.agent.peek", async () => SAMPLE_PEEK);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SubagentPeekPill
            workspaceId="ws_1"
            agentId="coord_1"
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
            openScreen={vi.fn()}
            openPopover={openPopover}
          />
        </QueryClientProvider>,
      );
    });
    await flush();

    const pill = container.querySelector('[data-testid="composer-pill"]') as unknown as HappyHtmlElement;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toContain("子代理 2");
    expect(pill.textContent).toContain("1 待批");
    expect(pill.textContent).toContain("1 待审");

    await act(async () => {
      pill.click();
    });
    expect(openPopover).toHaveBeenCalledTimes(1);
    expect(openPopover.mock.calls[0]![0]).toBe(SubagentPeekPopover);

    // Mount the hoisted popover component and verify inline Peek + dock fallback when workspaceLayout.open throws
    const closePopover = vi.fn();
    const openScreenFromPopover = vi.fn();
    mockState.workspaceLayoutOpen.mockImplementationOnce(() => {
      throw new Error("workspace unavailable");
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SubagentPeekPopover
            workspaceId="ws_1"
            agentId="coord_1"
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
            close={closePopover}
            openScreen={openScreenFromPopover}
          />
        </QueryClientProvider>,
      );
    });
    await flush();
    expect(container.textContent).toContain("Deploy Subagent");
    expect(container.textContent).toContain("QA Grandchild");

    const dockBtn = container.querySelector(
      'button[aria-label="停靠到侧栏面板"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      dockBtn.click();
    });
    expect(closePopover).toHaveBeenCalledTimes(1);
    expect(openScreenFromPopover).toHaveBeenCalledWith({ screenId: "briefing" });
  });

  it("SubagentPeekPanel sets tab title with descendant count and supports jumping to a child agent", async () => {
    mockState.rpcHandlers.set("cos.fleet.snapshot", async () => SAMPLE_SNAPSHOT);
    const setTitle = vi.fn();
    const openAgent = vi.fn();

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <SubagentPeekPanel
            context="agent"
            agentId="coord_1"
            workspaceId="ws_1"
            params={{ agentId: "coord_1" }}
            revision={1}
            tab={{ id: "t1", state: undefined, setState: vi.fn(), setModified: vi.fn(), setTitle }}
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
            navigation={{ openAgent, openWorkspace: vi.fn() }}
            openScreen={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flush();

    expect(setTitle).toHaveBeenCalledWith("子代理窥视 (2)");
    const jumpBtn = container.querySelector(
      'button[aria-label="跳转到 Deploy Subagent"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      jumpBtn.click();
    });
    expect(openAgent).toHaveBeenCalledWith({ agentId: "child_perm" });
  });

  it("ChiefOfStaffSettingsScreen toggles agent tool setting and saves", async () => {
    await act(async () => {
      root.render(
        <ChiefOfStaffSettingsScreen
          theme={THEME}
          host={{ id: "h1", label: "Local" }}
          layout={{ compact: false, platform: "web" }}
        />,
      );
    });

    const toggle = container.querySelector(
      'button[aria-label="启用 cos_fleet_brief 只读工具"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      toggle.click();
    });
    await flush();

    expect(mockState.settingsState.save).toHaveBeenCalledWith(
      { enableAgentTools: false, stalledThresholdMinutes: 15, includeBackground: false },
      "rev-1",
    );
    expect(container.textContent).toContain("设置已保存");

    // Invalid settings render a recovery reset button
    mockState.settingsState.status = "invalid";
    await act(async () => {
      root.render(
        <ChiefOfStaffSettingsScreen
          theme={THEME}
          host={{ id: "h1", label: "Local" }}
          layout={{ compact: false, platform: "web" }}
        />,
      );
    });
    const resetBtn = container.querySelector(
      'button[aria-label="配置文件格式无效"]',
    ) as unknown as HappyHtmlElement;
    expect(resetBtn).not.toBeNull();
    await act(async () => {
      resetBtn.click();
    });
    expect(mockState.settingsState.reset).toHaveBeenCalledTimes(1);
    mockState.settingsState.status = "ready";
  });

  it("ChiefOfStaffScreen switches to priority bucket view and reports clearly when no composer is focused on attach", async () => {
    const briefRes: ExecutiveBriefResult = {
      title: "幕僚长全局简报",
      markdown: "# 简报正文",
      generatedAt: "2026-12-22T02:00:00.000Z",
      counts: SAMPLE_SNAPSHOT.counts,
      attentionTotal: SAMPLE_SNAPSHOT.attentionTotal,
      totalAgents: SAMPLE_SNAPSHOT.totalAgents,
    };
    mockState.rpcHandlers.set("cos.fleet.snapshot", async () => SAMPLE_SNAPSHOT);
    mockState.rpcHandlers.set("cos.brief.generate", async () => briefRes);
    mockState.focusedComposers = [];

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ChiefOfStaffScreen
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: true, platform: "ios" }}
            params={{}}
            openScreen={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flush();

    const bucketsBtn = container.querySelector(
      'button[aria-label="切换到优先级分桶视图"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      bucketsBtn.click();
    });
    expect(container.textContent).toContain("待批权限 (1)");
    expect(container.textContent).toContain("刚完工待审 (1)");

    const genBtn = container.querySelector(
      'button[aria-label="生成此刻全局简报"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      genBtn.click();
    });
    await flush();

    const attachBtn = container.querySelector(
      'button[aria-label="附加简报到当前对话"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      attachBtn.click();
    });
    await flush();
    expect(container.textContent).toContain("当前没有聚焦的对话输入框");
  });

  it("ChiefOfStaffScreen respects triage bucket filter chips", async () => {
    mockState.rpcHandlers.set("cos.fleet.snapshot", async () => SAMPLE_SNAPSHOT);

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <ChiefOfStaffScreen
            theme={THEME}
            host={{ id: "h1", label: "Local" }}
            layout={{ compact: false, platform: "web" }}
            params={{}}
            openScreen={vi.fn()}
          />
        </QueryClientProvider>,
      );
    });
    await flush();

    const permChip = container.querySelector(
      'button[aria-label="待批权限 1"]',
    ) as unknown as HappyHtmlElement;
    await act(async () => {
      permChip.click();
    });
    expect(container.textContent).toContain("Deploy Subagent");
    expect(container.textContent).not.toContain("Coordinator Main");
  });
});
