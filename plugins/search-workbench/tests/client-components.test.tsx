// @vitest-environment happy-dom
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext, PluginScreenProps } from "@getpaseo/plugin/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Document as HappyDocument, HTMLElement as HappyHtmlElement } from "happy-dom";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contributeClient from "../index.client.js";
import { clearWorkbenchSessionCache } from "../client/session-cache.js";
import { SearchWorkbenchScreen } from "../client/workbench-screen.js";
import {
  ACTION_OPEN_WORKBENCH_ID,
  DEFAULT_KEYBINDING_COMBO,
  WORKBENCH_SCREEN_ID,
  searchQueryRpc,
  searchRefreshRpc,
  searchViewsDeleteRpc,
  searchViewsListRpc,
  searchViewsSaveRpc,
  type SavedView,
  type SearchResultItem,
} from "../shared/contract.js";
import { executeSearchQuery } from "../shared/filter.js";

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const mockState = {
  rpcHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  toastShow: vi.fn(),
  toastError: vi.fn(),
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
    children?: ReactNode | ((state: { pressed: boolean }) => ReactNode);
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
      typeof children === "function" ? children({ pressed: false }) : children,
    ),
}));

vi.mock("@getpaseo/plugin/client/ui", () => {
  const ModalComp = Object.assign(
    ({
      title,
      open,
      onOpenChange,
      children,
    }: {
      title: string;
      open: boolean;
      onOpenChange: (open: boolean) => void;
      children: ReactNode;
    }) =>
      open
        ? React.createElement(
            "div",
            { role: "dialog", "aria-label": title },
            React.createElement("h2", null, title),
            React.createElement(
              "button",
              { type: "button", "aria-label": `关闭 ${title}`, onClick: () => onOpenChange(false) },
              "✕",
            ),
            children,
          )
        : null,
    {
      Content: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
    },
  );

  return {
    ScrollView: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
    TextInput: ({
      value,
      onChangeText,
      placeholder,
      accessibilityLabel,
      maxLength,
    }: {
      value?: string;
      onChangeText?: (text: string) => void;
      placeholder?: string;
      accessibilityLabel?: string;
      maxLength?: number;
    }) =>
      React.createElement("input", {
        value: value ?? "",
        placeholder,
        maxLength,
        "aria-label": accessibilityLabel,
        onChange: (ev: { target: { value: string } }) => onChangeText?.(ev.target.value),
      }),
    Modal: ModalComp,
    Icon: ({ name }: { name: string }) => React.createElement("span", { "data-icon": name }),
    SidebarRow: ({ label, onPress }: { label?: string; onPress?: () => void }) =>
      React.createElement("button", { type: "button", onClick: onPress }, label ?? "row"),
    Shortcut: ({ action }: { action: string }) =>
      React.createElement("span", { "data-shortcut": action }, `key:${action}`),
    useToast: () => ({
      show: mockState.toastShow,
      error: mockState.toastError,
    }),
  };
});

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: { name: string }) => {
    return async (input: unknown) => {
      const handler = mockState.rpcHandlers.get(contract.name);
      if (!handler) throw new Error(`Unhandled mock RPC: ${contract.name}`);
      return handler(input);
    };
  },
}));

const DARK_THEME: PluginTheme = {
  colors: {
    surface0: "#111315",
    surface1: "#181b1e",
    surface2: "#22262a",
    border: "#2e343a",
    foreground: "#f4f6f8",
    foregroundMuted: "#98a2ad",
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
    xl: 18,
    "2xl": 20,
    "3xl": 24,
    "4xl": 28,
    content: 14,
    code: 13,
  },
};

const FIXTURE_DOCS: SearchResultItem[] = [
  {
    id: "ag-active-1",
    entityType: "agent",
    lifecycle: "active",
    title: "新增 Paseo 多条件搜索插件",
    projectKey: "prj_folio",
    projectName: "folio",
    workspaceId: "ws-active-1",
    workspaceName: "folio-main",
    branch: "feat/search-workbench",
    provider: "antigravity",
    model: "gemini-4-neon",
    rawStatus: "running",
    statusBuckets: ["running"],
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-12-22T08:00:00.000Z",
    updatedAt: "2026-12-22T11:50:00.000Z",
    archivedAt: null,
    latestAgentId: null,
    latestAgentTitle: null,
    agentCount: 0,
    archiveSource: "live",
  },
  {
    id: "ag-archived-2",
    entityType: "agent",
    lifecycle: "archived",
    title: "评估 Paseo 归档搜索策略",
    projectKey: "prj_paseo",
    projectName: "paseo",
    workspaceId: "ws-archived-1",
    workspaceName: "paseo-old",
    branch: "spike/search",
    provider: "codex",
    model: "gpt-5",
    rawStatus: "idle",
    statusBuckets: ["idle"],
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-12-19T08:00:00.000Z",
    updatedAt: "2026-12-20T10:00:00.000Z",
    archivedAt: "2026-12-20T10:05:00.000Z",
    latestAgentId: null,
    latestAgentTitle: null,
    agentCount: 0,
    archiveSource: "live",
  },
  {
    id: "ws-archived-1",
    entityType: "workspace",
    lifecycle: "archived",
    title: "paseo-old",
    projectKey: "prj_paseo",
    projectName: "paseo",
    workspaceId: "ws-archived-1",
    workspaceName: "paseo-old",
    branch: "spike/search",
    provider: null,
    model: null,
    rawStatus: "done",
    statusBuckets: ["idle"],
    requiresAttention: false,
    attentionReason: null,
    createdAt: "2026-12-19T08:00:00.000Z",
    updatedAt: "2026-12-20T10:05:00.000Z",
    archivedAt: "2026-12-20T10:05:00.000Z",
    latestAgentId: "ag-archived-2",
    latestAgentTitle: "评估 Paseo 归档搜索策略",
    agentCount: 2,
    archiveSource: "agent_derived",
  },
];

async function waitFor(assertion: () => void, timeoutMs: number = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 8));
    });
    try {
      assertion();
      return;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error("waitFor timed out");
}

function setInputValue(input: HappyHtmlElement, value: string): void {
  const proto = Object.getPrototypeOf(input);
  const desc = Object.getOwnPropertyDescriptor(proto, "value");
  if (desc?.set) desc.set.call(input, value);
  else (input as unknown as { value: string }).value = value;
  const HappyEvent = testDocument().defaultView!.Event;
  input.dispatchEvent(new HappyEvent("input", { bubbles: true }));
}

describe("SearchWorkbench client registration & UI", () => {
  let container: HappyHtmlElement;
  let root: Root;
  let viewsData: SavedView[];

  beforeEach(() => {
    clearWorkbenchSessionCache();
    mockState.rpcHandlers.clear();
    mockState.toastShow.mockReset();
    mockState.toastError.mockReset();
    viewsData = [
      {
        id: "view_1",
        name: "Folio 近期任务",
        query: "project:folio",
        sort: "updated_desc",
        builtin: false,
        createdAt: "2026-12-22T09:00:00.000Z",
        updatedAt: "2026-12-22T09:00:00.000Z",
      },
    ];

    mockState.rpcHandlers.set(searchQueryRpc.name, async (rawInput) => {
      const input = rawInput as {
        query: string;
        sort: "updated_desc" | "created_desc" | "title_asc";
        offset: number;
        limit: number;
      };
      const res = executeSearchQuery(FIXTURE_DOCS, {
        ...input,
        nowMs: Date.parse("2026-12-22T12:00:00.000Z"),
      });
      return {
        ...res,
        indexStats: {
          totalCount: FIXTURE_DOCS.length,
          agentCount: 2,
          workspaceCount: 1,
          archivedWorkspaceCount: 1,
          indexedAt: "2026-12-22T11:59:50.000Z",
        },
      };
    });

    mockState.rpcHandlers.set(searchRefreshRpc.name, async () => ({
      indexStats: {
        totalCount: FIXTURE_DOCS.length,
        agentCount: 2,
        workspaceCount: 1,
        archivedWorkspaceCount: 1,
        indexedAt: "2026-12-22T12:00:00.000Z",
      },
    }));

    mockState.rpcHandlers.set(searchViewsListRpc.name, async () => ({ views: viewsData }));
    mockState.rpcHandlers.set(searchViewsSaveRpc.name, async (rawInput) => {
      const input = rawInput as { id?: string; name: string; query: string; sort: "updated_desc" };
      const view: SavedView = {
        id: input.id ?? `view_${viewsData.length + 1}`,
        name: input.name,
        query: input.query,
        sort: input.sort,
        builtin: false,
        createdAt: "2026-12-22T12:00:00.000Z",
        updatedAt: "2026-12-22T12:00:00.000Z",
      };
      if (input.id) {
        viewsData = viewsData.map((v) => (v.id === input.id ? view : v));
      } else {
        viewsData = [...viewsData, view];
      }
      return { view, views: viewsData };
    });
    mockState.rpcHandlers.set(searchViewsDeleteRpc.name, async (rawInput) => {
      const input = rawInput as { id: string };
      viewsData = viewsData.filter((v) => v.id !== input.id);
      return { deletedId: input.id, views: viewsData };
    });

    container = testDocument().createElement("div");
    testDocument().body.appendChild(container);
    root = createRoot(container as unknown as Element);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("registers screen, sidebar item, global action, Mod+Alt+F keybinding, and command center entry", () => {
    const addScreen = vi.fn(() => vi.fn());
    const addSidebarHeaderItem = vi.fn(() => vi.fn());
    const addAction = vi.fn(() => vi.fn());
    const addKeybinding = vi.fn(() => vi.fn());
    const addCommandCenterItem = vi.fn(() => vi.fn());

    const mockClient = {
      addScreen,
      addSidebarHeaderItem,
      addAction,
      addKeybinding,
      addCommandCenterItem,
    } as unknown as PluginClientContext;

    const cleanup = contributeClient(mockClient);

    expect(addScreen).toHaveBeenCalledWith(expect.objectContaining({ id: WORKBENCH_SCREEN_ID }));
    expect(addSidebarHeaderItem).toHaveBeenCalledWith(expect.objectContaining({ id: WORKBENCH_SCREEN_ID }));
    expect(addAction).toHaveBeenCalledWith(expect.objectContaining({ id: ACTION_OPEN_WORKBENCH_ID, context: "global" }));
    expect(addKeybinding).toHaveBeenCalledWith(
      expect.objectContaining({ action: ACTION_OPEN_WORKBENCH_ID, combo: DEFAULT_KEYBINDING_COMBO }),
    );
    expect(addCommandCenterItem).toHaveBeenCalledWith(
      expect.objectContaining({ action: ACTION_OPEN_WORKBENCH_ID }),
    );

    cleanup();
  });

  it("syncs facet clicks, query input, active pills, boundary banner, and direct navigation on desktop", async () => {
    const openAgent = vi.fn();
    const openWorkspace = vi.fn();
    const queryClient = new QueryClient();

    const props: PluginScreenProps = {
      theme: DARK_THEME,
      host: { id: "srv-1", label: "Mac 本机" },
      layout: { compact: false, platform: "web" },
      params: {},
      openScreen: vi.fn(),
      navigation: { openAgent, openWorkspace, supportsFocusHost: true },
    };

    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(SearchWorkbenchScreen, props),
        ),
      );
    });
    await waitFor(() => {
      expect(container.textContent).toContain("共命中 3 条结果");
      expect(container.textContent).toContain("Folio 近期任务");
    });

    expect(container.textContent).toContain("已归档 Workspace 覆盖边界");

    // Click archived workspace -> jumps directly to its latestAgentId with serverId
    const archivedWsBtn = container.querySelector('button[aria-label*="paseo-old"]') as HappyHtmlElement;
    expect(archivedWsBtn).toBeTruthy();
    await act(async () => {
      archivedWsBtn.click();
    });
    expect(openAgent).toHaveBeenCalledWith({
      agentId: "ag-archived-2",
      serverId: "srv-1",
      focusHost: true,
    });

    // Click "活跃 Active" facet -> query input updates to "state:active", boundary banner hides
    const activeFacet = container.querySelector('button[aria-label^="活跃 Active"]') as HappyHtmlElement;
    await act(async () => {
      activeFacet.click();
    });
    await waitFor(() => {
      expect(container.textContent).toContain("共命中 1 条结果");
    });

    const queryInput = container.querySelector('input[aria-label="结构化搜索查询框"]') as unknown as {
      value: string;
    };
    expect(queryInput.value).toBe("state:active");
    expect(container.textContent).not.toContain("已归档 Workspace 覆盖边界");

    // Click "一键重置" -> clears filters back to all 3 results
    const resetBtn = container.querySelector('button[aria-label="一键重置所有筛选条件"]') as HappyHtmlElement;
    await act(async () => {
      resetBtn.click();
    });
    await waitFor(() => {
      expect(container.textContent).toContain("共命中 3 条结果");
    });
    expect(queryInput.value).toBe("");
  });

  it("isolates host switch: does not leak queries, session cache, or in-flight save/delete/refresh mutations across hosts [B1]", async () => {
    const queryClient = new QueryClient();
    let currentHost = "host-A";
    const queriesByHost: Record<string, string[]> = { "host-A": [], "host-B": [] };

    const viewsByHost: Record<string, SavedView[]> = {
      "host-A": [
        {
          id: "view-a1",
          name: "Host A 视图",
          query: "state:archived",
          sort: "updated_desc",
          builtin: false,
          createdAt: "2026-12-22T09:00:00.000Z",
          updatedAt: "2026-12-22T09:00:00.000Z",
        },
      ],
      "host-B": [
        {
          id: "view-b1",
          name: "Host B 专属视图",
          query: "state:active",
          sort: "updated_desc",
          builtin: false,
          createdAt: "2026-12-22T09:00:00.000Z",
          updatedAt: "2026-12-22T09:00:00.000Z",
        },
      ],
    };

    let resolveHostASave!: (val: unknown) => void;
    let rejectHostARefresh!: (err: Error) => void;

    mockState.rpcHandlers.set(searchQueryRpc.name, async (rawInput) => {
      const input = rawInput as { query: string; sort: "updated_desc"; offset: number; limit: number };
      queriesByHost[currentHost]?.push(input.query);
      const res = executeSearchQuery(FIXTURE_DOCS, {
        ...input,
        nowMs: Date.parse("2026-12-22T12:00:00.000Z"),
      });
      return {
        ...res,
        indexStats: {
          totalCount: FIXTURE_DOCS.length,
          agentCount: 2,
          workspaceCount: 1,
          archivedWorkspaceCount: 1,
          indexedAt: `2026-12-22T11:59:50.000Z`,
        },
      };
    });

    mockState.rpcHandlers.set(searchViewsListRpc.name, async () => ({
      views: viewsByHost[currentHost] ?? [],
    }));

    mockState.rpcHandlers.set(searchViewsSaveRpc.name, async () => {
      return new Promise((resolve) => {
        resolveHostASave = resolve;
      });
    });

    mockState.rpcHandlers.set(searchRefreshRpc.name, async () => {
      return new Promise((_resolve, reject) => {
        rejectHostARefresh = reject;
      });
    });

    const renderHost = async (hostId: string, label: string) => {
      currentHost = hostId;
      const props: PluginScreenProps = {
        theme: DARK_THEME,
        host: { id: hostId, label },
        layout: { compact: false, platform: "web" },
        params: {},
        openScreen: vi.fn(),
        navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
      };
      await act(async () => {
        root.render(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(SearchWorkbenchScreen, props),
          ),
        );
      });
    };

    // 1. Mount Host A, filter to state:archived, start in-flight refresh & saveView
    await renderHost("host-A", "Mac 主机");
    await waitFor(() => {
      expect(container.textContent).toContain("Host A 视图");
    });

    const archivedFacet = container.querySelector('button[aria-label^="已归档 Archived"]') as HappyHtmlElement;
    await act(async () => {
      archivedFacet.click();
    });
    await waitFor(() => {
      expect(queriesByHost["host-A"]).toContain("state:archived");
    });

    // Trigger in-flight refresh on Host A
    const refreshBtn = container.querySelector('button[aria-label="刷新索引"]') as HappyHtmlElement;
    await act(async () => {
      refreshBtn.click();
    });

    // Open Save View modal on Host A and trigger in-flight saveView
    const saveOpenBtn = container.querySelector('button[aria-label="保存当前视图"]') as HappyHtmlElement;
    await act(async () => {
      saveOpenBtn.click();
    });
    const nameInput = container.querySelector('input[aria-label="视图名称"]') as HappyHtmlElement;
    await act(async () => {
      setInputValue(nameInput, "Host A 待落盘视图");
    });
    const submitBtn = Array.from(container.querySelectorAll("button")).find(
      (b) => b.textContent === "保存视图",
    ) as HappyHtmlElement;
    await act(async () => {
      submitBtn.click();
    });

    // 2. Switch to Host B while Host A's refresh & saveView are still pending!
    await renderHost("host-B", "Windows 主机");
    await waitFor(() => {
      expect(container.textContent).toContain("Host B 专属视图");
      expect(container.textContent).toContain("共命中 3 条结果");
    });

    // Host B must NEVER have received Host A's "state:archived" query!
    expect(queriesByHost["host-B"]).not.toContain("state:archived");
    // Host A's open Save View modal must NOT stay open on Host B!
    expect(container.querySelector('[role="dialog"]')).toBeNull();

    // 3. Now settle Host A's in-flight saveView (resolve) and refresh (reject) while Host B is active
    await act(async () => {
      resolveHostASave({
        view: {
          id: "view-a-new",
          name: "Host A 待落盘视图",
          query: "state:archived",
          sort: "updated_desc",
          builtin: false,
          createdAt: "2026-12-22T12:00:00.000Z",
          updatedAt: "2026-12-22T12:00:00.000Z",
        },
        views: [
          ...viewsByHost["host-A"]!,
          {
            id: "view-a-new",
            name: "Host A 待落盘视图",
            query: "state:archived",
            sort: "updated_desc",
            builtin: false,
            createdAt: "2026-12-22T12:00:00.000Z",
            updatedAt: "2026-12-22T12:00:00.000Z",
          },
        ],
      });
      rejectHostARefresh(new Error("Host A disconnected"));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    // Host B's views cache & valid results must stay completely intact (no Host A views, no Host A error!)
    expect(container.textContent).toContain("Host B 专属视图");
    expect(container.textContent).not.toContain("Host A 待落盘视图");
    expect(container.textContent).toContain("共命中 3 条结果");
    expect(container.textContent).not.toContain("Host A disconnected");

    // Host A's own QueryClient cache WAS cleanly updated under host-A's key
    const hostACache = queryClient.getQueryData(["search-workbench", "host-A", "views"]) as {
      views: SavedView[];
    };
    expect(hostACache.views.some((v) => v.id === "view-a-new")).toBe(true);

    // 4. Switch back to Host A -> restores Host A's own saved query "state:archived" cleanly
    await renderHost("host-A", "Mac 主机");
    await waitFor(() => {
      const input = container.querySelector('input[aria-label="结构化搜索查询框"]') as unknown as {
        value: string;
      };
      expect(input.value).toBe("state:archived");
    });
  });

  it("opens full-height facet overlay in compact 375px layout and supports 2-step view deletion", async () => {
    const queryClient = new QueryClient();
    const props: PluginScreenProps = {
      theme: DARK_THEME,
      host: { id: "srv-2", label: "Mac 本机" },
      layout: { compact: true, platform: "ios" },
      params: {},
      openScreen: vi.fn(),
      navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
    };

    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(SearchWorkbenchScreen, props),
        ),
      );
    });
    await waitFor(() => {
      expect(container.textContent).toContain("共命中 3 条结果");
    });

    const openFacetsBtn = container.querySelector('button[aria-label^="打开筛选分面"]') as HappyHtmlElement;
    await act(async () => {
      openFacetsBtn.click();
    });
    await waitFor(() => {
      expect(container.textContent).toContain("查看 3 条匹配结果");
    });

    const viewResultsBtn = container.querySelector('button[aria-label="查看 3 条匹配结果"]') as HappyHtmlElement;
    await act(async () => {
      viewResultsBtn.click();
    });

    const manageBtn = container.querySelector('button[aria-label="管理常用筛选视图"]') as HappyHtmlElement;
    await act(async () => {
      manageBtn.click();
    });
    await waitFor(() => {
      expect(container.querySelector('button[aria-label="删除 Folio 近期任务"]')).toBeTruthy();
    });

    const firstDelete = container.querySelector('button[aria-label="删除 Folio 近期任务"]') as HappyHtmlElement;
    await act(async () => {
      firstDelete.click();
    });
    const confirmDelete = container.querySelector('button[aria-label="确认删除视图 Folio 近期任务"]') as HappyHtmlElement;
    expect(confirmDelete).toBeTruthy();
    await act(async () => {
      confirmDelete.click();
    });
    await waitFor(() => {
      expect(viewsData).toHaveLength(0);
    });
  });

  it("displays explicit error card with retry button and hides stale results on RPC failure", async () => {
    mockState.rpcHandlers.set(searchQueryRpc.name, async () => {
      throw new Error("daemon connection lost");
    });

    const queryClient = new QueryClient();
    const props: PluginScreenProps = {
      theme: DARK_THEME,
      host: { id: "srv-err", label: "Mac 本机" },
      layout: { compact: false, platform: "web" },
      params: {},
      openScreen: vi.fn(),
      navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
    };

    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(SearchWorkbenchScreen, props),
        ),
      );
    });
    await waitFor(() => {
      expect(container.textContent).toContain("RPC 读取失败 / 宿主机异常");
    });
    expect(container.textContent).toContain("daemon connection lost");
    expect(container.textContent).toContain("分面不可用");
    expect(container.querySelector('button[aria-label="重新拉取索引"]')).toBeTruthy();
  });

  it("hides stale facets/stats when refresh fails, clears refreshError on edit, and retries via search.refresh", async () => {
    let refreshCalls = 0;
    mockState.rpcHandlers.set(searchRefreshRpc.name, async () => {
      refreshCalls += 1;
      if (refreshCalls === 1) {
        throw new Error("refresh failed");
      }
      return {
        indexStats: {
          totalCount: FIXTURE_DOCS.length,
          agentCount: 2,
          workspaceCount: 1,
          archivedWorkspaceCount: 1,
          indexedAt: "2026-12-22T12:00:00.000Z",
        },
      };
    });

    const queryClient = new QueryClient();
    const props: PluginScreenProps = {
      theme: DARK_THEME,
      host: { id: "srv-refresh-err", label: "Mac 本机" },
      layout: { compact: false, platform: "web" },
      params: {},
      openScreen: vi.fn(),
      navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
    };

    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(SearchWorkbenchScreen, props),
        ),
      );
    });
    await waitFor(() => {
      expect(container.textContent).toContain("单机索引 3 条");
    });

    const refreshBtn = container.querySelector('button[aria-label="刷新索引"]') as HappyHtmlElement;
    await act(async () => {
      refreshBtn.click();
    });
    await waitFor(() => {
      expect(container.textContent).toContain("refresh failed");
    });

    expect(container.textContent).toContain("分面不可用");
    expect(container.textContent).not.toContain("单机索引 3 条");

    // Clicking Retry invokes search.refresh again and recovers
    const retryBtn = container.querySelector('button[aria-label="重新拉取索引"]') as HappyHtmlElement;
    await act(async () => {
      retryBtn.click();
    });
    await waitFor(() => {
      expect(refreshCalls).toBe(2);
      expect(container.textContent).toContain("共命中 3 条结果");
    });
  });

  it("cancels in-flight load-more results when query changes and surfaces viewsQuery errors", async () => {
    mockState.rpcHandlers.set(searchViewsListRpc.name, async () => {
      throw new Error("views.json 已损坏");
    });

    let releasePage2!: (value: unknown) => void;
    mockState.rpcHandlers.set(searchQueryRpc.name, async (rawInput) => {
      const input = rawInput as { query: string; sort: "updated_desc"; offset: number; limit: number };
      if (input.offset > 0) {
        return new Promise((resolve) => {
          releasePage2 = resolve;
        });
      }
      const res = executeSearchQuery(FIXTURE_DOCS, {
        ...input,
        nowMs: Date.parse("2026-12-22T12:00:00.000Z"),
      });
      return {
        ...res,
        hasMore: input.query === "",
        totalMatches: input.query === "" ? 4 : res.totalMatches,
        indexStats: {
          totalCount: 4,
          agentCount: 3,
          workspaceCount: 1,
          archivedWorkspaceCount: 1,
          indexedAt: "2026-12-22T11:59:50.000Z",
        },
      };
    });

    const queryClient = new QueryClient();
    const props: PluginScreenProps = {
      theme: DARK_THEME,
      host: { id: "srv-loadmore", label: "Mac 本机" },
      layout: { compact: false, platform: "web" },
      params: {},
      openScreen: vi.fn(),
      navigation: { openAgent: vi.fn(), openWorkspace: vi.fn() },
    };

    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(SearchWorkbenchScreen, props),
        ),
      );
    });
    await waitFor(() => {
      expect(container.textContent).toContain("views.json 已损坏");
      expect(container.querySelector('button[aria-label="加载更多结果"]')).toBeTruthy();
    });

    const loadMoreBtn = container.querySelector('button[aria-label="加载更多结果"]') as HappyHtmlElement;
    await act(async () => {
      loadMoreBtn.click();
    });

    const activeFacet = container.querySelector('button[aria-label^="活跃 Active"]') as HappyHtmlElement;
    await act(async () => {
      activeFacet.click();
    });
    await waitFor(() => {
      expect(container.textContent).toContain("共命中 1 条结果");
    });

    await act(async () => {
      releasePage2({
        items: [
          {
            ...FIXTURE_DOCS[1]!,
            id: "stale-page2-item",
            title: "STALE_PAGE2_LEAK",
          },
        ],
        hasMore: false,
      });
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(container.textContent).not.toContain("STALE_PAGE2_LEAK");
  });

  it("handles params.view, empty archived workspace fallback, and missing navigation gracefully", async () => {
    const emptyWsDoc: SearchResultItem = {
      ...FIXTURE_DOCS[2]!,
      id: "ws-empty-arch",
      title: "empty-archived-ws",
      latestAgentId: null,
      latestAgentTitle: null,
      agentCount: 0,
      archiveSource: "hook_recorded",
    };
    mockState.rpcHandlers.set(searchQueryRpc.name, async (rawInput) => {
      const input = rawInput as { query: string; sort: "updated_desc"; offset: number; limit: number };
      const res = executeSearchQuery([emptyWsDoc], {
        ...input,
        nowMs: Date.parse("2026-12-22T12:00:00.000Z"),
      });
      return {
        ...res,
        indexStats: {
          totalCount: 1,
          agentCount: 0,
          workspaceCount: 1,
          archivedWorkspaceCount: 1,
          indexedAt: "2026-12-22T11:59:50.000Z",
        },
      };
    });

    const queryClient = new QueryClient();
    const openWorkspace = vi.fn();

    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(SearchWorkbenchScreen, {
            theme: DARK_THEME,
            host: { id: "srv-nav", label: "Mac 本机" },
            layout: { compact: false, platform: "web" },
            params: { view: "view_1" },
            openScreen: vi.fn(),
            navigation: { openAgent: vi.fn(), openWorkspace, supportsFocusHost: false },
          }),
        ),
      );
    });

    // params.view="view_1" applies custom view's query "project:folio"
    await waitFor(() => {
      const input = container.querySelector('input[aria-label="结构化搜索查询框"]') as unknown as {
        value: string;
      };
      expect(input.value).toBe("project:folio");
    });

    // Clear query so emptyWsDoc renders, click it -> calls openWorkspace without focusHost since supportsFocusHost=false
    const clearBtn = container.querySelector('button[aria-label="清除查询框"]') as HappyHtmlElement;
    await act(async () => {
      clearBtn.click();
    });
    await waitFor(() => {
      expect(container.querySelector('button[aria-label*="empty-archived-ws"]')).toBeTruthy();
    });
    const wsBtn = container.querySelector('button[aria-label*="empty-archived-ws"]') as HappyHtmlElement;
    await act(async () => {
      wsBtn.click();
    });
    expect(openWorkspace).toHaveBeenCalledWith({
      workspaceId: "ws-empty-arch",
      serverId: "srv-nav",
    });

    // Rerender without navigation -> clicking shows toast.error instead of throwing
    await act(async () => {
      root.render(
        React.createElement(
          QueryClientProvider,
          { client: queryClient },
          React.createElement(SearchWorkbenchScreen, {
            theme: DARK_THEME,
            host: { id: "srv-nav-none", label: "Old Host" },
            layout: { compact: false, platform: "web" },
            params: {},
            openScreen: vi.fn(),
          }),
        ),
      );
    });
    await waitFor(() => {
      expect(container.querySelector('button[aria-label*="empty-archived-ws"]')).toBeTruthy();
    });
    const wsBtnNoNav = container.querySelector('button[aria-label*="empty-archived-ws"]') as HappyHtmlElement;
    await act(async () => {
      wsBtnNoNav.click();
    });
    expect(mockState.toastError).toHaveBeenCalled();
  });
});
