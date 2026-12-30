// @vitest-environment happy-dom
import type { Document as HappyDocument, HTMLElement as HappyHtmlElement } from "happy-dom";
import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CanvasState } from "../shared/canvas-settings.js";
import {
  folioCreateMetaRpc,
  folioCreateTaskRpc,
  type FolioCreateTaskInput,
} from "../shared/contract.js";
import {
  canvasHandoffAbandonRpc,
  canvasHandoffCandidatesRpc,
  canvasHandoffGetRpc,
  canvasHandoffPreflightRpc,
  canvasHandoffReconcileRpc,
  canvasHandoffRetryUploadsRpc,
  canvasHandoffStartRpc,
  canvasHandoffSubmitRpc,
  type CanvasHandoffOperation,
} from "../shared/handoff.js";

const rpc = vi.hoisted(() => ({
  meta: vi.fn(),
  createTask: vi.fn(),
  candidates: vi.fn(),
  preflight: vi.fn(),
  submit: vi.fn(),
  get: vi.fn(),
  reconcile: vi.fn(),
  retryUploads: vi.fn(),
  start: vi.fn(),
  abandon: vi.fn(),
}));
const queryData = vi.hoisted(() => new Map<string, unknown>());
const queryCalls = vi.hoisted(() => [] as Array<{ queryKey: unknown; enabled?: boolean }>);

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useQuery: (options: { queryKey: unknown; enabled?: boolean }) => {
    queryCalls.push({ queryKey: options.queryKey, enabled: options.enabled });
    const data = queryData.get(JSON.stringify(options.queryKey));
    return {
      isLoading: data === undefined,
      isError: false,
      error: null,
      data,
      refetch: vi.fn(),
    };
  },
}));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: unknown) => {
    if (contract === folioCreateMetaRpc) return rpc.meta;
    if (contract === folioCreateTaskRpc) return rpc.createTask;
    if (contract === canvasHandoffCandidatesRpc) return rpc.candidates;
    if (contract === canvasHandoffPreflightRpc) return rpc.preflight;
    if (contract === canvasHandoffSubmitRpc) return rpc.submit;
    if (contract === canvasHandoffGetRpc) return rpc.get;
    if (contract === canvasHandoffReconcileRpc) return rpc.reconcile;
    if (contract === canvasHandoffRetryUploadsRpc) return rpc.retryUploads;
    if (contract === canvasHandoffStartRpc) return rpc.start;
    if (contract === canvasHandoffAbandonRpc) return rpc.abandon;
    return vi.fn();
  },
  useSettings: () => ({
    status: "ready",
    values: {},
    revision: "rev_1",
    saving: false,
    saveError: null,
    save: vi.fn(),
    reset: vi.fn(),
    reload: vi.fn(),
  }),
  useWorkspace: () => ({
    id: "wks-pane",
    hostId: "host-1",
    name: "paseo-plugins",
    title: null,
    directory: "/repo",
    branch: "main",
  }),
  useWorkspaceLayout: (_workspaceId: string, selector: (state: unknown) => unknown) =>
    selector({ tabs: [{ id: "t1", panelId: "paseo/agent", params: { agentId: "agt-a" } }], panes: [{ activeTabId: "t1" }] }),
  useAgents: () => [{ id: "agt-a" }],
  useAgent: (id: string) =>
    id === "agt-a"
      ? {
          id: "agt-a",
          workspaceId: "wks-pane",
          hostId: "host-1",
          title: "海岛专题",
          background: false,
          labels: {},
        }
      : null,
  openExternalUrl: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  TextInput: ({
    value,
    onChangeText,
    placeholder,
  }: {
    value?: string;
    onChangeText?: (value: string) => void;
    placeholder?: string;
  }) =>
    React.createElement("input", {
      value: value ?? "",
      placeholder,
      onChange: (event: { target: { value: string } }) => onChangeText?.(event.target.value),
    }),
}));
vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
  Text: ({ children }: { children?: ReactNode }) => React.createElement("span", null, children),
  ScrollView: ({ children }: { children?: ReactNode }) => React.createElement("div", null, children),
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
        "aria-label": accessibilityLabel,
        disabled: Boolean(disabled),
        onClick: onPress,
      },
      children,
    ),
}));

import { FolioCreatePanel } from "../client/create-panel.js";
import { handoffLaunchStore } from "../client/handoff-draft.js";
import {
  handoffCreateMetaQueryKey,
  mergePersistedHandoffSubmission,
} from "../client/handoff-logic.js";
import { setCanvasState } from "../client/canvas/storage-generation.js";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function testDocument(): HappyDocument {
  return (globalThis as unknown as { document: HappyDocument }).document;
}

function inputValue(container: HappyHtmlElement): string {
  const input = container.querySelector("input") as unknown as { value?: unknown } | null;
  if (!input || typeof input.value !== "string") throw new Error("missing title input");
  return input.value;
}

const theme = {
  colors: {
    surface0: "#fff",
    surface1: "#f5f5f5",
    surface2: "#eee",
    border: "#ddd",
    foreground: "#111",
    foregroundMuted: "#666",
    accent: "#06f",
    accentForeground: "#fff",
    statusSuccess: "#080",
    statusWarning: "#c60",
    statusDanger: "#d00",
  },
};
const layout = { compact: false, platform: "web" as const };
const LAUNCH_SOURCE = {
  hostId: "host-1",
  hostLabel: "Mac",
  workspaceId: "wks-pane",
  workspaceName: "paseo-plugins",
  workspaceBranch: "main",
  workspaceDirectory: "/repo",
  agentId: "agt-a",
  agentTitle: "海岛专题",
};

function readyCanvas(generation: string): CanvasState {
  return {
    state: "ready",
    enabled: true,
    enableAgentTools: true,
    allowFolioStageAgents: true,
    storageDir: "",
    storageRoot: "/private/canvas-data",
    defaultBaseDir: "/private/canvas-data",
    isCustom: false,
    storageError: null,
    hostPlatform: "posix",
    storageGeneration: generation,
  };
}

function metaData() {
  return {
    site: {
      state: "online",
      url: "https://folio.example",
      healthUrl: "https://folio.example",
      demo: false,
      sdk: "0.22.3",
      message: "",
      checkedAt: "2026-12-28T00:00:00.000Z",
      urlSource: "settings",
    },
    meta: {
      state: "ready",
      projects: [
        {
          id: "prj_1",
          name: "海岸编辑部",
          summary: "",
          isDefault: true,
          defaultTemplateId: "tpl_1",
          defaultCwd: "",
        },
      ],
      templates: [{ id: "tpl_1", name: "页面改版", stages: [] }],
      supportsAttachSession: true,
    },
  };
}

const META_KEY = JSON.stringify(
  handoffCreateMetaQueryKey({ hostId: "host-1", workspaceId: "wks-pane", configRevision: "rev_1" }),
);

function cardEvaluation() {
  return {
    cardId: "crd_A17",
    title: "岛屿行记 · 专题首页",
    version: 2,
    state: "ready",
    htmlByteLength: 1_500_000,
    imageCount: 2,
    openNoteCount: 2,
    originalImages: [],
  };
}

function htmlFile() {
  return {
    kind: "html" as const,
    cardId: "crd_A17",
    version: 2,
    filename: "crd_A17-v2.html",
    mimeType: "text/html",
    byteLength: 1_500_000,
  };
}

function latestPreflightCall() {
  const calls = queryCalls.filter(
    (call) =>
      Array.isArray(call.queryKey) &&
      call.queryKey[1] === "canvas-handoff-preflight" &&
      call.queryKey[2] === "panel" &&
      call.enabled !== false,
  );
  const last = calls.at(-1);
  if (!last) throw new Error("missing active preflight query");
  return last.queryKey as unknown[];
}

function seedPreflight(generation: string) {
  const key = latestPreflightCall();
  queryData.set(JSON.stringify(key), {
    state: "ready",
    preflightGeneration: key[7] as number,
    source: { workspaceId: "wks-pane", agentId: "agt-a" },
    cards: [cardEvaluation()],
    files: [htmlFile()],
    snapshotDigest: `dig_${key[7]}`,
    confirmationId: "a5522ebd-b576-4d2d-8f87-adfed029f1db",
    clientStorageGeneration: generation,
  });
  return key;
}

function operation(overrides: Partial<CanvasHandoffOperation> = {}): CanvasHandoffOperation {
  return {
    handoffId: "hnd_1",
    clientSubmissionId: "sub_1",
    source: {
      workspaceId: "wks-pane",
      agentId: "agt-a",
      workspaceName: "paseo-plugins",
      agentTitle: "海岛专题",
    },
    site: { displayUrl: "https://folio.example", projectName: "海岸编辑部" },
    title: "岛屿行记 · 专题首页",
    taskId: "tsk_Q7M2",
    taskUrl: "https://folio.example/tasks/tsk_Q7M2",
    createState: "created",
    files: [
      { ...htmlFile(), status: "uploaded", attachmentId: "att_1" },
      {
        kind: "notes" as const,
        cardId: "crd_A17",
        version: 2,
        filename: "crd_A17-v2.txt",
        mimeType: "text/plain",
        byteLength: 120,
        status: "failed",
      },
    ],
    willStart: true,
    wakeRequested: true,
    startState: "waiting",
    wakeState: "registered",
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:00.000Z",
    ...overrides,
  };
}

describe("create panel canvas storage gate", () => {
  let container: HappyHtmlElement;
  let root: Root;
  let tabState: unknown;
  let revision: number;

  beforeEach(() => {
    const doc = testDocument();
    container = doc.createElement("div") as unknown as HappyHtmlElement;
    doc.body.appendChild(container as never);
    root = createRoot(container);
    tabState = {};
    revision = 1;
    queryData.clear();
    queryCalls.length = 0;
    handoffLaunchStore.clear();
    setCanvasState(readyCanvas("gen_A"));
    queryData.set(META_KEY, metaData());
    for (const fn of Object.values(rpc)) fn.mockReset();
    rpc.meta.mockResolvedValue(metaData());
    rpc.candidates.mockResolvedValue({ state: "ready", source: { workspaceId: "wks-pane", agentId: "agt-a" }, cards: [] });
    rpc.createTask.mockImplementation(async (input: FolioCreateTaskInput) => ({
      site: metaData().site,
      result: {
        state: "created",
        task: { id: "tsk_ordinary", title: input.title, projectId: "prj_1", projectName: "海岸编辑部" },
        started: true,
        startError: "",
        autoStart: true,
        timelineWarning: "",
        wakeRegistered: true,
      },
    }));
    rpc.submit.mockImplementation(async (input: { clientSubmissionId: string; createInput: { title: string } }) => ({
      state: "ready",
      operation: operation({
        clientSubmissionId: input.clientSubmissionId,
        title: input.createInput.title,
      }),
    }));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    setCanvasState(null);
  });

  const element = (params: Record<string, unknown>) => {
    const currentRevision = revision;
    return (
      <FolioCreatePanel
        workspaceId="wks-pane"
        context="workspace"
        host={{ id: "host-1", label: "Mac" }}
        layout={layout as never}
        theme={theme as never}
        openScreen={vi.fn()}
        revision={currentRevision}
        params={params}
        tab={{
          id: "tab-create",
          setModified: vi.fn(),
          setTitle: vi.fn(),
          get state() {
            return tabState;
          },
          setState: (next: unknown) => {
            tabState = next;
          },
        } as never}
      />
    );
  };

  const renderWith = async (params: Record<string, unknown> = {}) => {
    await act(async () => {
      root.render(element(params));
    });
    await act(async () => {
      await Promise.resolve();
    });
  };

  const rerender = async (params: Record<string, unknown> = {}) => {
    revision += 1;
    await renderWith(params);
  };

  const button = (label: string): HappyHtmlElement => {
    const found = container.querySelector(`button[aria-label="${label}"]`) as unknown as HappyHtmlElement | null;
    if (!found) throw new Error(`未找到控件：${label}`);
    return found;
  };

  it("clears stale picks/notes and pending launch confirmations when the storage generation changes", async () => {
    const draft = handoffLaunchStore.save({
      storageGeneration: "gen_A",
      source: LAUNCH_SOURCE,
      card: { cardId: "crd_A17", title: "岛屿行记 · 专题首页", version: 2 },
    });
    await renderWith({ canvasDraftId: draft.draftId });
    seedPreflight("gen_A");
    await rerender({ canvasDraftId: draft.draftId });
    expect(container.textContent).toContain("HTML · 1.43 MiB");
    expect(container.textContent).toContain("v2 · 1 件附件");
    expect(button("创建任务并上传").getAttribute("disabled")).toBeNull();

    await act(async () => {
      setCanvasState(readyCanvas("gen_B"));
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("HTML · 1.43 MiB");
    expect(container.textContent).toContain("不带画布");
    expect(container.querySelector('button[aria-label="创建任务并上传"]')).toBeNull();
  });

  it("clears a stale pending replacement confirmation without discarding the form", async () => {
    const first = handoffLaunchStore.save({
      storageGeneration: "gen_A",
      source: LAUNCH_SOURCE,
      card: { cardId: "crd_A17", title: "岛屿行记 · 专题首页", version: 2 },
    });
    await renderWith({ canvasDraftId: first.draftId });
    expect(inputValue(container)).toBe("岛屿行记 · 专题首页");

    const draft = handoffLaunchStore.save({
      storageGeneration: "gen_A",
      source: LAUNCH_SOURCE,
      card: { cardId: "crd_A17", title: "第二稿", version: 1 },
    });
    revision += 1;
    await renderWith({ canvasDraftId: draft.draftId });
    expect(container.textContent).toContain("面板已有草稿。换为");

    await act(async () => {
      setCanvasState(readyCanvas("gen_B"));
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("面板已有草稿。换为");
    expect(inputValue(container)).toBe("岛屿行记 · 专题首页");
    expect(container.textContent).toContain("不带画布");
  });

  it("drops a launch selection when Canvas is already disabled at panel mount", async () => {
    setCanvasState({
      ...readyCanvas("gen_disabled"),
      state: "disabled",
      enabled: false,
    });
    const draft = handoffLaunchStore.save({
      storageGeneration: "gen_A",
      source: LAUNCH_SOURCE,
      card: { cardId: "crd_A17", title: "岛屿行记 · 专题首页", version: 2 },
    });
    await renderWith({ canvasDraftId: draft.draftId });
    expect(container.textContent).not.toContain("v2 · 1 件附件");
    expect(container.textContent).toContain("不带画布");
    expect(inputValue(container)).toBe("岛屿行记 · 专题首页");
  });

  it.each(["gen_B", "gen_A_again"])("does not rebind a delayed Canvas launch to %s", async (generation) => {
    const draft = handoffLaunchStore.save({
      source: LAUNCH_SOURCE,
      card: { cardId: "crd_A17", title: "原版标题", version: 2 },
      storageGeneration: "gen_A",
    });
    setCanvasState(readyCanvas("gen_B"));
    setCanvasState(readyCanvas(generation));
    await renderWith({ canvasDraftId: draft.draftId });
    expect(queryCalls.filter((call) => call.enabled && (call.queryKey as unknown[]).includes("canvas-handoff-preflight"))).toHaveLength(0);
    expect(inputValue(container)).toBe("原版标题");
    expect(container.textContent).toContain("不带画布");
    expect(container.querySelector('button[aria-label="创建任务并上传"]')).toBeNull();
    expect(handoffLaunchStore.get(draft.draftId)).toBeNull();
    expect(rpc.submit).not.toHaveBeenCalled();
  });

  it("retains the known original operation when canvas turns off and blocks retry uploads without a ready generation", async () => {
    tabState = mergePersistedHandoffSubmission({}, { clientSubmissionId: "sub_1", handoffId: "hnd_1" });
    rpc.get.mockResolvedValue({ state: "ready", operation: operation() });
    await renderWith({});
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Folio 任务已创建");
    expect(container.textContent).toContain("仅补传 1 件失败项至原任务");

    await act(async () => {
      setCanvasState({
        ...readyCanvas("gen_disabled"),
        state: "disabled",
        enabled: false,
      });
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Folio 任务已创建");
    expect(container.textContent).toContain("tsk_Q7M2");

    await act(async () => {
      button("仅补传失败项").click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(rpc.retryUploads).not.toHaveBeenCalled();
    expect(container.textContent).toContain("本地画布已停用或不可用，未发送补传请求");

    rpc.retryUploads.mockResolvedValueOnce({
      state: "ready",
      operation: operation({ files: [{ ...htmlFile(), status: "uploaded", attachmentId: "att_1" }] }),
    });
    await act(async () => {
      setCanvasState(readyCanvas("gen_B"));
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      button("仅补传失败项").click();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(rpc.retryUploads).toHaveBeenCalledWith({
      handoffId: "hnd_1",
      storageGeneration: "gen_B",
    });
  });
});
