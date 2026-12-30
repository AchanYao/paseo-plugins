import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  folioCreateMetaRpc,
  folioCreateTaskRpc,
  type FolioCreateTaskInput,
} from "../shared/contract.js";
import { selectionDraftStore } from "../client/chat-selection.js";

const mockCreateTask = vi.fn(async (input: FolioCreateTaskInput) => ({
  site: {
    state: "online" as const,
    url: "https://folio.example",
    healthUrl: "https://folio.example",
    demo: false,
    sdk: "0.22.3",
    message: "",
    checkedAt: "2026-12-25T00:00:00.000Z",
    urlSource: "settings" as const,
  },
  result: {
    state: "created" as const,
    task: { id: "tsk_created_1", title: input.title, projectId: "prj_1", projectName: "paseo-plugin" },
    started: true,
    startError: "",
    autoStart: true,
    timelineWarning: "",
    wakeRegistered: true,
  },
}));

const mockAgentsById: Record<string, { id: string; title: string; background: boolean; labels: Record<string, string> } | null> = {
  "agt-focused": { id: "agt-focused", title: "主窗格聚焦会话", background: false, labels: {} },
  "agt-unfocused": { id: "agt-unfocused", title: "副窗格被划选会话", background: false, labels: {} },
};

let stateDirty = false;
const stateSlots: unknown[] = [];
const stateSetters: Array<(next: unknown) => void> = [];
const effectDeps: Array<readonly unknown[] | undefined> = [];
let commitEffects: Array<() => void> = [];
let hookCursor = 0;

function resetHookState() {
  stateSlots.length = 0;
  stateSetters.length = 0;
  effectDeps.length = 0;
  hookCursor = 0;
  stateDirty = false;
}

function beginRender() {
  hookCursor = 0;
  stateDirty = false;
  commitEffects = [];
}

vi.mock("react", async () => {
  const actual = await vi.importActual<typeof import("react")>("react");
  return {
    ...actual,
    useState: (init: unknown) => {
      const idx = hookCursor++;
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof init === "function" ? (init as () => unknown)() : init;
        stateSetters[idx] = (next: unknown) => {
          const resolved = typeof next === "function" ? (next as (prev: unknown) => unknown)(stateSlots[idx]) : next;
          if (!Object.is(stateSlots[idx], resolved)) {
            stateSlots[idx] = resolved;
            stateDirty = true;
          }
        };
      }
      return [stateSlots[idx], stateSetters[idx]];
    },
    useMemo: (fn: () => unknown) => fn(),
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
    useEffect: (effect: () => void, deps?: readonly unknown[]) => {
      const idx = hookCursor++;
      const previous = effectDeps[idx];
      if (!previous || !deps || deps.some((value, i) => !Object.is(value, previous[i]))) {
        commitEffects.push(() => { effectDeps[idx] = deps; effect(); });
      }
    },
    useRef: (init: unknown) => {
      const idx = hookCursor++;
      if (!(idx in stateSlots)) stateSlots[idx] = { current: init };
      return stateSlots[idx];
    },
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "web" },
  View: (props: Record<string, unknown>) => React.createElement("View", props, props.children as React.ReactNode),
  Text: (props: Record<string, unknown>) => React.createElement("Text", props, props.children as React.ReactNode),
  Pressable: (props: Record<string, unknown>) => React.createElement("Pressable", props, props.children as React.ReactNode),
  ScrollView: (props: Record<string, unknown>) => React.createElement("ScrollView", props, props.children as React.ReactNode),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useQuery: () => ({
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
    data: {
      site: { state: "online", url: "https://folio.example" },
      meta: {
        state: "ready",
        projects: [
          {
            id: "prj_1",
            name: "paseo-plugin",
            summary: "",
            isDefault: true,
            defaultTemplateId: null,
            defaultCwd: "",
          },
        ],
        templates: [],
        supportsAttachSession: false,
      },
    },
  }),
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: unknown) => {
    if (contract === folioCreateTaskRpc) return mockCreateTask;
    if (contract === folioCreateMetaRpc) return vi.fn();
    return vi.fn();
  },
  useWorkspace: () => ({
    id: "wks-pane-a",
    name: "paseo-plugins",
    title: null,
    directory: "/work/paseo-plugins",
    branch: "main",
  }),
  useWorkspaceLayout: (_workspaceId: string, selector: (state: unknown) => unknown) =>
    selector({
      tabs: [
        { id: "t1", panelId: "paseo/agent", params: { agentId: "agt-focused" } },
        { id: "t2", panelId: "paseo/agent", params: { agentId: "agt-unfocused" } },
      ],
      panes: [{ activeTabId: "t1" }],
    }),
  useAgents: () => [{ id: "agt-focused" }, { id: "agt-unfocused" }],
  useAgent: (id: string) => mockAgentsById[id] ?? null,
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  TextInput: (props: Record<string, unknown>) => React.createElement("input-mock", props),
}));

import { FolioCreatePanel } from "../client/create-panel.js";

function collectText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  const el = node as { props?: { children?: unknown } };
  return collectText(el.props?.children);
}

function findElements(node: unknown, predicate: (el: { type: unknown; props: Record<string, unknown> }) => boolean): Array<{ type: unknown; props: Record<string, unknown> }> {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap((child) => findElements(child, predicate));
  const el = node as { type?: unknown; props?: Record<string, unknown> };
  const matches = el.props && predicate({ type: el.type, props: el.props }) ? [{ type: el.type, props: el.props }] : [];
  return [...matches, ...findElements(el.props?.children, predicate)];
}

const BASE_PROPS = {
  workspaceId: "wks-pane-a",
  host: { id: "host-focused", label: "当前窗口主机" },
  layout: { compact: false, platform: "web" as const },
  theme: {
    colors: {
      surface0: "#fff",
      surface1: "#f5f5f5",
      surface2: "#eee",
      border: "#ddd",
      foreground: "#111",
      foregroundMuted: "#666",
      accent: "#06f",
      accentForeground: "#fff",
      statusDanger: "#d00",
      statusWarning: "#c60",
    },
  },
  tab: { id: "tab-create", setModified: vi.fn(), setTitle: vi.fn(), state: {}, setState: vi.fn() },
  openScreen: vi.fn(),
  revision: 1,
};

function isInputNode(el: { type: unknown; props: Record<string, unknown> }): boolean {
  return (
    el.type === "input-mock" ||
    (typeof el.type === "function" && el.type.name === "TextInput")
  );
}

function renderPanel(props: Record<string, unknown>) {
  let tree: unknown;
  for (let pass = 0; pass < 4; pass += 1) {
    beginRender();
    tree = FolioCreatePanel(props as never);
    if (!stateDirty) for (const commit of commitEffects) commit();
    if (!stateDirty) break;
  }
  return tree;
}

describe("FolioCreatePanel chat selection prefill and locked provenance", () => {
  beforeEach(() => {
    resetHookState();
    selectionDraftStore.clear();
    mockCreateTask.mockClear();
  });

  it("prefills title/description, shows locked source banner, submits exact unfocused pane provenance, and consumes draft", async () => {
    const draft = selectionDraftStore.save({
      host: { id: "host-real", label: "Mac 真实主机" },
      workspaceId: "wks-real",
      workspace: {
        id: "wks-real",
        hostId: "host-real",
        name: "paseo-plugins",
        title: null,
        directory: "/real/work",
        branch: "feat/sel",
      },
      agentId: "agt-unfocused",
      agent: { id: "agt-unfocused", title: "副窗格被划选会话", background: false, labels: {} },
      selection: {
        text: "## 修复分屏划词来源\n\n保持原话换行",
        role: "assistant",
        messageId: "msg_sel_99",
        streamMessageId: null,
        rowId: "row_99",
      },
    });

    const tree = renderPanel({ ...BASE_PROPS, params: { draftId: draft.draftId } });
    const text = collectText(tree);
    expect(text).toContain("已锁定划词来源");
    expect(text).toContain("副窗格被划选会话 · 助手消息 · paseo-plugins/feat/sel · Mac 真实主机");

    const inputs = findElements(tree, isInputNode);
    expect(inputs[0]?.props.value).toBe("修复分屏划词来源");
    expect(inputs[1]?.props.value).toBe("## 修复分屏划词来源\n\n保持原话换行");

    const submitButton = findElements(tree, (el) => el.props.accessibilityLabel === "创建任务")[0];
    expect(submitButton).toBeDefined();
    await (submitButton!.props.onPress as () => Promise<void>)();

    expect(mockCreateTask).toHaveBeenCalledTimes(1);
    expect(mockCreateTask.mock.calls[0]?.[0]).toMatchObject({
      title: "修复分屏划词来源",
      description: "## 修复分屏划词来源\n\n保持原话换行",
      agentId: "agt-unfocused",
      agentTitle: "副窗格被划选会话",
      hostId: "host-real",
      hostLabel: "Mac 真实主机",
      workspaceId: "wks-real",
      workspaceName: "paseo-plugins",
      workspaceBranch: "feat/sel",
      workspacePath: "/real/work",
      selectionRole: "assistant",
      selectionMessageId: "msg_sel_99",
    });
    expect(selectionDraftStore.get(draft.draftId)).toBeNull();

    const afterSubmit = renderPanel({ ...BASE_PROPS, params: { draftId: draft.draftId } });
    expect(collectText(afterSubmit)).not.toContain("已锁定划词来源");
  });

  it("refreshes draft on new revision, clears lock when opened without draftId, and supports manual clear", () => {
    const first = selectionDraftStore.save({
      host: { id: "host-1", label: "Mac" },
      workspaceId: "wks-1",
      workspace: { id: "wks-1", hostId: "host-1", name: "repo", title: null, directory: "/repo", branch: "main" },
      agentId: "agt-unfocused",
      agent: { id: "agt-unfocused", title: "旧会话", background: false, labels: {} },
      selection: { text: "第一条草稿", role: "user", messageId: "m1", streamMessageId: null, rowId: null },
    });
    renderPanel({ ...BASE_PROPS, revision: 1, params: { draftId: first.draftId } });

    const second = selectionDraftStore.save({
      host: { id: "host-2", label: "Windows" },
      workspaceId: "wks-2",
      workspace: { id: "wks-2", hostId: "host-2", name: "repo2", title: null, directory: "C:\\repo2", branch: "dev" },
      agentId: "agt-unfocused",
      agent: { id: "agt-unfocused", title: "新会话", background: false, labels: {} },
      selection: { text: "第二条草稿\n详情", role: "assistant", messageId: "m2", streamMessageId: null, rowId: null },
    });
    const refreshed = renderPanel({ ...BASE_PROPS, revision: 2, params: { draftId: second.draftId } });
    expect(collectText(refreshed)).toContain("新会话 · 助手消息 · repo2/dev · Windows");
    const inputs = findElements(refreshed, isInputNode);
    expect(inputs[0]?.props.value).toBe("第二条草稿");
    expect(inputs[1]?.props.value).toBe("第二条草稿\n详情");

    // Manual clear unlocks provenance without wiping edited text.
    const clearButton = findElements(refreshed, (el) => el.props.accessibilityLabel === "清除划词来源")[0];
    expect(clearButton).toBeDefined();
    (clearButton!.props.onPress as () => void)();
    const afterClear = renderPanel({ ...BASE_PROPS, revision: 2, params: { draftId: second.draftId } });
    expect(collectText(afterClear)).not.toContain("已锁定划词来源");
    expect(findElements(afterClear, isInputNode)[0]?.props.value).toBe("第二条草稿");

    // Re-open with a draft then open via /folio (no draftId): clears lock.
    const third = selectionDraftStore.save({
      host: { id: "host-1", label: "Mac" },
      workspaceId: "wks-1",
      workspace: { id: "wks-1", hostId: "host-1", name: "repo", title: null, directory: "/repo", branch: "main" },
      agentId: "agt-unfocused",
      agent: { id: "agt-unfocused", title: "第三条", background: false, labels: {} },
      selection: { text: "第三条草稿", role: "user", messageId: "m3", streamMessageId: null, rowId: null },
    });
    renderPanel({ ...BASE_PROPS, revision: 3, params: { draftId: third.draftId } });
    const resetTree = renderPanel({ ...BASE_PROPS, revision: 4, params: {} });
    expect(collectText(resetTree)).not.toContain("已锁定划词来源");
  });
});
