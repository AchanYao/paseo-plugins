import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
import { handoffLaunchStore } from "../client/handoff-draft.js";
import { selectionDraftStore } from "../client/chat-selection.js";
import {
  handoffCandidatesQueryKey,
  handoffCreateMetaQueryKey,
  handoffSelectionSignature,
  mergePersistedHandoffSubmission,
  selectionFromLaunch,
} from "../client/handoff-logic.js";
import { setCanvasState } from "../client/canvas/storage-generation.js";

// --- Hook harness ---------------------------------------------------------

let stateSlots: unknown[] = [];
let stateSetters: Array<(next: unknown) => void> = [];
let refSlots: Array<{ current: unknown }> = [];
let effectSlots: Array<{ deps?: unknown[]; cleanup?: () => void }> = [];
let pendingEffects: Array<{ index: number; fn: () => void | (() => void); deps?: unknown[] }> = [];
let hookCursor = 0;
let refCursor = 0;
let effectCursor = 0;
let stateDirty = false;

function resetHooks() {
  stateSlots = [];
  stateSetters = [];
  refSlots = [];
  effectSlots = [];
  pendingEffects = [];
  hookCursor = 0;
  refCursor = 0;
  effectCursor = 0;
  stateDirty = false;
}

function beginRender() {
  hookCursor = 0;
  refCursor = 0;
  effectCursor = 0;
  stateDirty = false;
  pendingEffects = [];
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
          const prev = stateSlots[idx];
          const resolved =
            typeof next === "function" ? (next as (value: unknown) => unknown)(prev) : next;
          if (!Object.is(prev, resolved)) {
            stateSlots[idx] = resolved;
            stateDirty = true;
          }
        };
      }
      return [stateSlots[idx], stateSetters[idx]];
    },
    useMemo: (fn: () => unknown) => fn(),
    useRef: (init: unknown) => {
      const idx = refCursor++;
      if (!(idx in refSlots)) refSlots[idx] = { current: init };
      return refSlots[idx];
    },
    useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
      pendingEffects.push({ index: effectCursor++, fn, deps });
    },
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  };
});

vi.mock("react-native", () => ({
  Platform: { OS: "web" },
  View: (props: Record<string, unknown>) =>
    React.createElement("View", props, props.children as React.ReactNode),
  Text: (props: Record<string, unknown>) =>
    React.createElement("Text", props, props.children as React.ReactNode),
  Pressable: (props: Record<string, unknown>) =>
    React.createElement("Pressable", props, props.children as React.ReactNode),
  ScrollView: (props: Record<string, unknown>) =>
    React.createElement("ScrollView", props, props.children as React.ReactNode),
}));

const workspaceState = {
  id: "wks-pane",
  hostId: "host-1",
  name: "paseo-plugins",
  title: null as string | null,
  directory: "/repo",
  branch: "main" as string | null,
};
let layoutState: {
  tabs: Array<{ id: string; panelId: string; params: Record<string, string> }>;
  panes: Array<{ activeTabId: string | null }>;
} = { tabs: [], panes: [] };
const agentA = {
  id: "agt-a",
  workspaceId: "wks-pane",
  hostId: "host-1",
  title: "海岛专题",
  background: false,
  labels: {} as Record<string, string>,
};
const agentB = {
  id: "agt-b",
  workspaceId: "wks-pane",
  hostId: "host-1",
  title: "街区漫游",
  background: false,
  labels: {} as Record<string, string>,
};
let agentsById: Record<string, typeof agentA | null> = {};
let agentsList: Array<{ id: string }> = [];
const openedUrls: string[] = [];

const queryData = new Map<string, unknown>();
const queryErrors = new Set<string>();
const queryCalls: Array<{ options: { queryKey: unknown; enabled?: boolean; queryFn?: () => unknown } }> = [];

const rpc = {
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
};

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useQuery: (options: { queryKey: unknown; enabled?: boolean; queryFn?: () => unknown }) => {
    queryCalls.push({ options });
    const key = JSON.stringify(options.queryKey);
    if (queryErrors.has(key)) {
      return { isLoading: false, isError: true, error: new Error("query error"), data: undefined, refetch: vi.fn() };
    }
    const data = queryData.get(key);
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
  useWorkspace: () => workspaceState,
  useWorkspaceLayout: (_workspaceId: string, selector: (state: unknown) => unknown) =>
    selector(layoutState),
  useAgents: () => agentsList,
  useAgent: (id: string) => agentsById[id] ?? null,
  openExternalUrl: (url: string) => {
    openedUrls.push(url);
    return Promise.resolve();
  },
}));

vi.mock("@getpaseo/plugin/client/ui", () => ({
  TextInput: (props: Record<string, unknown>) =>
    React.createElement("input-mock", props, props.children as React.ReactNode),
}));

import { FolioCreatePanel } from "../client/create-panel.js";

// --- Rendering / DOM helpers ---------------------------------------------

const SKIP_EXPAND = new Set(["FolioTaskCardView", "AttachCandidateChip"]);

function expand(node: unknown): unknown {
  if (node === null || node === undefined || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expand);
  const el = node as { type?: unknown; props?: Record<string, unknown> };
  if (typeof el.type === "function") {
    const fn = el.type as (props: unknown) => unknown;
    if (SKIP_EXPAND.has(fn.name)) return node;
    return expand(fn(el.props));
  }
  if (el.props && "children" in el.props) {
    return { ...el, props: { ...el.props, children: expand(el.props.children) } };
  }
  return el;
}

type FoundElement = { type: unknown; props: Record<string, unknown> };

function findElements(node: unknown, predicate: (el: FoundElement) => boolean): FoundElement[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap((child) => findElements(child, predicate));
  const el = node as { type?: unknown; props?: Record<string, unknown> };
  const matches =
    el.props && predicate({ type: el.type, props: el.props }) ? [{ type: el.type, props: el.props }] : [];
  return [...matches, ...findElements(el.props?.children, predicate)];
}

function collectText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (!node || typeof node !== "object") return "";
  if (Array.isArray(node)) return node.map(collectText).join("");
  const el = node as { props?: { children?: unknown } };
  return collectText(el.props?.children);
}

const BASE_PROPS = {
  workspaceId: "wks-pane",
  host: { id: "host-1", label: "Mac" },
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
      statusSuccess: "#080",
      statusWarning: "#c60",
      statusDanger: "#d00",
    },
  },
  openScreen: vi.fn(),
  revision: 1,
  params: {},
};

let tabState: unknown = {};
let setStateSpy = vi.fn();

function makeTab() {
  return {
    id: "tab-create",
    setModified: vi.fn(),
    setTitle: vi.fn(),
    get state() {
      return tabState;
    },
    setState: (next: unknown) => {
      setStateSpy(next);
      tabState = next;
    },
  };
}

type Rendered = {
  tree: unknown;
  text: string;
  find: (predicate: (el: FoundElement) => boolean) => FoundElement[];
  byLabel: (label: string) => FoundElement;
  inputs: () => FoundElement[];
};

function commitPendingEffects() {
  const effects = pendingEffects;
  pendingEffects = [];
  for (const effect of effects) {
    const prev = effectSlots[effect.index];
    const changed =
      !prev ||
      !effect.deps ||
      !prev.deps ||
      effect.deps.length !== prev.deps.length ||
      effect.deps.some((dep, index) => !Object.is(dep, prev.deps![index]));
    if (!changed) continue;
    if (prev?.cleanup) prev.cleanup();
    const cleanup = effect.fn();
    effectSlots[effect.index] = {
      deps: effect.deps,
      cleanup: typeof cleanup === "function" ? cleanup : undefined,
    };
  }
}

function renderPanel(overrides: Record<string, unknown> = {}): Rendered {
  const props = { ...BASE_PROPS, tab: makeTab(), ...overrides };
  let tree: unknown = null;
  for (let pass = 0; pass < 30; pass += 1) {
    beginRender();
    const raw = FolioCreatePanel(props as never);
    tree = expand(raw);
    if (stateDirty) continue;
    commitPendingEffects();
    if (!stateDirty) break;
  }
  const find = (predicate: (el: FoundElement) => boolean) => findElements(tree, predicate);
  return {
    tree,
    text: collectText(tree),
    find,
    byLabel: (label: string) => {
      const match = find((el) => el.props.accessibilityLabel === label)[0];
      if (!match) throw new Error(`未找到控件：${label}`);
      return match;
    },
    inputs: () =>
      find((el) => el.type === "input-mock" || (typeof el.type === "string" && el.type === "input-mock")),
  };
}

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function press(rendered: Rendered, label: string) {
  const el = rendered.byLabel(label);
  const result = (el.props.onPress as (() => unknown) | undefined)?.();
  if (result && typeof (result as Promise<unknown>).then === "function") await result;
  await flush();
}

function setInput(rendered: Rendered, index: number, value: string) {
  const input = rendered.inputs()[index];
  if (!input) throw new Error(`未找到第 ${index} 个输入框`);
  (input.props.onChangeText as (text: string) => void)(value);
}

// --- Fixture helpers ------------------------------------------------------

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

function saveLaunch(card = { cardId: "crd_A17", title: "岛屿行记 · 专题首页", version: 2 }) {
  return handoffLaunchStore.save({ source: LAUNCH_SOURCE, card, storageGeneration: "gen_test_1" });
}

function htmlFile(cardId = "crd_A17", version = 2) {
  return {
    kind: "html" as const,
    cardId,
    version,
    filename: `${cardId}-v${version}.html`,
    mimeType: "text/html",
    byteLength: 1_500_000,
  };
}

function notesFile(cardId = "crd_A17", version = 2) {
  return {
    kind: "notes" as const,
    cardId,
    version,
    filename: `${cardId}-v${version}.txt`,
    mimeType: "text/plain",
    byteLength: 120,
  };
}

function cardEval(overrides: Record<string, unknown> = {}) {
  return {
    cardId: "crd_A17",
    title: "岛屿行记 · 专题首页",
    version: 2,
    state: "ready",
    htmlByteLength: 1_500_000,
    imageCount: 2,
    openNoteCount: 2,
    originalImages: [],
    ...overrides,
  };
}

const META_KEY = JSON.stringify(
  handoffCreateMetaQueryKey({ hostId: "host-1", workspaceId: "wks-pane", configRevision: "rev_1" }),
);

function seededMeta() {
  queryData.set(META_KEY, metaData());
}

function activePreflightKey(scope: "panel" | "picker"): unknown[] {
  const calls = queryCalls.filter((call) => {
    const key = call.options.queryKey;
    return (
      Array.isArray(key) &&
      key[0] === "folio" &&
      key[1] === "canvas-handoff-preflight" &&
      key[2] === scope &&
      call.options.enabled !== false
    );
  });
  const last = calls[calls.length - 1];
  if (!last) throw new Error(`没有启用的 ${scope} preflight 查询`);
  return last.options.queryKey as unknown[];
}

function seedPreflightForActive(
  scope: "panel" | "picker",
  body: {
    cards?: unknown[];
    files?: unknown[];
    digest?: string;
    state?: string;
    message?: string;
  },
) {
  const key = activePreflightKey(scope);
  const generation = key[7] as number;
  const workspaceId = key[5] as string;
  const agentId = key[6] as string;
  const data =
    body.state && body.state !== "ready"
      ? { state: body.state, message: body.message ?? "", clientStorageGeneration: key[12] as string }
      : {
          state: "ready",
          preflightGeneration: generation,
          source: { workspaceId, agentId },
          cards: body.cards ?? [],
          files: body.files ?? [],
          snapshotDigest: body.digest ?? `dig_${generation}`,
          confirmationId: "a5522ebd-b576-4d2d-8f87-adfed029f1db",
          clientStorageGeneration: key[12] as string,
        };
  queryData.set(JSON.stringify(key), data);
  return { key, generation };
}

type PanelOperation = Omit<CanvasHandoffOperation, "startState"> & {
  startState: CanvasHandoffOperation["startState"] | "observed" | "forbidden";
  closed?: boolean;
};

function operation(overrides: Partial<PanelOperation> = {}): PanelOperation {
  return {
    handoffId: "hnd_res_1",
    clientSubmissionId: "sub_res_1",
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
    files: [{ ...htmlFile(), status: "uploaded", attachmentId: "att_1" }],
    willStart: true,
    wakeRequested: true,
    startState: "started",
    wakeState: "registered",
    createdAt: "2026-12-28T00:00:00.000Z",
    updatedAt: "2026-12-28T00:00:00.000Z",
    ...overrides,
  };
}

function submitOperationFromInput(input: { clientSubmissionId: string; createInput: { title: string } }) {
  return operation({
    clientSubmissionId: input.clientSubmissionId,
    title: input.createInput.title,
  });
}

beforeEach(() => {
  resetHooks();
  setCanvasState({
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
    storageGeneration: "gen_test_1",
  });
  queryData.clear();
  queryErrors.clear();
  queryCalls.length = 0;
  openedUrls.length = 0;
  tabState = {};
  setStateSpy = vi.fn();
  handoffLaunchStore.clear();
  selectionDraftStore.clear();
  for (const fn of Object.values(rpc)) fn.mockReset();
  seededMeta();
  layoutState = {
    tabs: [{ id: "t1", panelId: "paseo/agent", params: { agentId: "agt-a" } }],
    panes: [{ activeTabId: "t1" }],
  };
  agentsById = { "agt-a": agentA, "agt-b": agentB };
  agentsList = [{ id: "agt-a" }, { id: "agt-b" }];
  rpc.meta.mockResolvedValue(metaData());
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
  rpc.candidates.mockResolvedValue({ state: "ready", source: { workspaceId: "wks-pane", agentId: "agt-a" }, cards: [] });
});

describe("create panel handoff defaults and source lock", () => {
  it("opens directly with no handoff selection and submits an ordinary task without handoff RPCs", async () => {
    const view = renderPanel();
    expect(view.text).toContain("随任务附上画布");
    expect(view.text).toContain("来源 · 海岛专题 · paseo-plugins");
    expect(view.text).toContain("尚未选择，不上传任何画布或意见。");
    expect(view.text).toContain("不带画布");
    expect(view.text).toContain("目标 · folio.example / 海岸编辑部");
    expect(view.inputs()[0]?.props.value).toBe("");
    expect(view.find((el) => el.props.accessibilityLabel === "创建任务并上传")).toHaveLength(0);

    const enabledPreflight = queryCalls.filter(
      (call) =>
        Array.isArray(call.options.queryKey) &&
        call.options.queryKey[1] === "canvas-handoff-preflight" &&
        call.options.enabled !== false,
    );
    expect(enabledPreflight).toHaveLength(0);

    setInput(view, 0, "普通建单");
    const filled = renderPanel();
    await press(filled, "创建任务");
    const after = renderPanel();
    expect(rpc.createTask).toHaveBeenCalledTimes(1);
    expect(rpc.submit).not.toHaveBeenCalled();
    expect(rpc.createTask.mock.calls[0]?.[0]).toMatchObject({
      title: "普通建单",
      agentId: "agt-a",
      workspaceId: "wks-pane",
    });
    expect(after.inputs()[0]?.props.value).toBe("");
    expect(tabState).toEqual({});
  });

  it("does not fall back to agentRefs[0] when no layout conversation is focused", async () => {
    layoutState = { tabs: [], panes: [] };
    const view = renderPanel();
    expect(view.text).toContain("未找到明确的当前对话。");
    expect(view.text).toContain("仍可建单；要带稿，请从原对话打开。");
    expect(view.find((el) => el.props.accessibilityLabel === "选择画布")).toHaveLength(0);
    setInput(view, 0, "无来源建单");
    const filled = renderPanel();
    await press(filled, "创建任务");
    expect(rpc.createTask).toHaveBeenCalledTimes(1);
    expect(rpc.submit).not.toHaveBeenCalled();
  });

  it("keeps the locked source when layout focus switches and only clears selections on explicit switch", async () => {
    const draft = saveLaunch();
    const baseSelection = selectionFromLaunch(draft);
    renderPanel({ params: { canvasDraftId: draft.draftId } });
    const withPreflight = renderPanel({ params: { canvasDraftId: draft.draftId } });
    seedPreflightForActive("panel", {
      cards: [cardEval()],
      files: [htmlFile()],
      digest: "dig_a",
    });
    const ready = renderPanel({ params: { canvasDraftId: draft.draftId } });
    expect(withPreflight.text).toContain("正在核对所选版本…");
    expect(ready.text).toContain("来源 · 海岛专题 · paseo-plugins");
    expect(ready.text).toContain("v2");
    expect(ready.text).toContain("HTML · 1.43 MiB · 内含 2 张图");

    // Same-workspace focus switch does not replace the source or selection.
    layoutState = {
      tabs: [{ id: "t2", panelId: "paseo/agent", params: { agentId: "agt-b" } }],
      panes: [{ activeTabId: "t2" }],
    };
    const switched = renderPanel({ params: { canvasDraftId: draft.draftId } });
    expect(switched.text).toContain("已切换对话，仍保留原来源。");
    expect(switched.text).toContain("来源 · 海岛专题 · paseo-plugins");
    expect(switched.text).toContain("HTML · 1.43 MiB · 内含 2 张图");
    expect(switched.text).toContain("岛屿行记 · 专题首页");

    await press(switched, "解除选择并换来源");
    const confirming = renderPanel({ params: { canvasDraftId: draft.draftId } });
    expect(confirming.text).toContain("切换选稿来源？将解除当前画布及批注选择，改从「街区漫游」选稿。任务表单保留。");
    queryCalls.length = 0;
    await press(confirming, "解除并切换来源");
    const afterSwitch = renderPanel({ params: { canvasDraftId: draft.draftId } });
    expect(afterSwitch.text).toContain("来源 · 街区漫游 · paseo-plugins");
    expect(afterSwitch.text).not.toContain("HTML · 1.43 MiB · 内含 2 张图");
    expect(afterSwitch.text).toContain("不带画布");
    // Form title is preserved across source switch.
    expect(afterSwitch.inputs()[0]?.props.value).toBe("岛屿行记 · 专题首页");
    // Old preflight selection signature is no longer queried for the new source.
    const enabledPanelKeys = queryCalls
      .filter(
        (call) =>
          Array.isArray(call.options.queryKey) &&
          call.options.queryKey[1] === "canvas-handoff-preflight" &&
          call.options.queryKey[2] === "panel" &&
          call.options.enabled !== false,
      )
      .map((call) => call.options.queryKey as unknown[]);
    expect(enabledPanelKeys.every((key) => key[6] !== "agt-a" || key[8] !== handoffSelectionSignature([baseSelection]))).toBe(true);
  });

  it("asks before replacing an existing draft when a new one-shot launch arrives via revision", async () => {
    renderPanel();
    const typeView = renderPanel();
    setInput(typeView, 0, "已有草稿");
    const filled = renderPanel();
    expect(filled.inputs()[0]?.props.value).toBe("已有草稿");

    const draft = saveLaunch({ cardId: "crd_A17", title: "岛屿行记 · 专题首页", version: 2 });
    // A render attempt can be discarded. It must not take ownership before commit.
    beginRender();
    FolioCreatePanel({ ...BASE_PROPS, tab: makeTab(), revision: 2, params: { canvasDraftId: draft.draftId } } as never);
    expect(handoffLaunchStore.get(draft.draftId)).toEqual(draft);
    const pending = renderPanel({
      revision: 2,
      params: { canvasDraftId: draft.draftId },
    });
    expect(pending.text).toContain("面板已有草稿。换为「岛屿行记 · 专题首页」v2？保留表单，清除原选稿及批注勾选。");
    expect(pending.inputs()[0]?.props.value).toBe("已有草稿");

    await press(pending, "保留原稿");
    const kept = renderPanel({ revision: 2, params: { canvasDraftId: draft.draftId } });
    expect(kept.text).not.toContain("面板已有草稿。换为");
    expect(kept.text).toContain("不带画布");
    expect(kept.inputs()[0]?.props.value).toBe("已有草稿");

    // Consumed one-shot cannot be re-applied by a later revision without a fresh draft.
    const later = renderPanel({ revision: 3, params: { canvasDraftId: draft.draftId } });
    expect(later.text).not.toContain("面板已有草稿。换为");
    expect(later.text).toContain("不带画布");

    // A fresh launch replaces the selection only after explicit confirmation and keeps form text.
    const secondDraft = saveLaunch({ cardId: "crd_A17", title: "岛屿行记 · 专题首页", version: 2 });
    const secondPending = renderPanel({
      revision: 4,
      params: { canvasDraftId: secondDraft.draftId },
    });
    expect(secondPending.text).toContain("面板已有草稿。换为");
    await press(secondPending, "换成此稿");
    const replaced = renderPanel({ revision: 4, params: { canvasDraftId: secondDraft.draftId } });
    expect(replaced.text).not.toContain("面板已有草稿。换为");
    expect(replaced.text).toContain("来源 · 海岛专题 · paseo-plugins");
    expect(replaced.inputs()[0]?.props.value).toBe("已有草稿");
    expect(replaced.text).toContain("v2");
  });

  it("sends the pinned site/api urls and blocks submit until preflight is ready for the current site config", async () => {
    const draft = saveLaunch();
    const params = { canvasDraftId: draft.draftId };
    renderPanel({ params });
    renderPanel({ params });
    seedPreflightForActive("panel", { cards: [cardEval()], files: [htmlFile()], digest: "dig_site" });
    const ready = renderPanel({ params });
    // Site pin and config revision are part of the preflight key.
    const oldKey = queryCalls
      .map((call) => call.options.queryKey)
      .find(
        (key) =>
          Array.isArray(key) &&
          key[1] === "canvas-handoff-preflight" &&
          key[2] === "panel" &&
          key[9] === "rev_1",
      ) as unknown[] | undefined;
    expect(oldKey).toBeDefined();
    expect(oldKey?.[10]).toBe("https://folio.example");
    expect(oldKey?.[11]).toBe("https://folio.example");

    // Stale meta (config revision changed / loading) drops the old preflight and blocks submit.
    queryData.delete(META_KEY);
    const loading = renderPanel({ params });
    expect(loading.text).toContain("正在读取 Folio 项目与模板…");
    expect(loading.find((el) => el.props.accessibilityLabel === "创建任务并上传")).toHaveLength(0);

    seededMeta();
    renderPanel({ params });
    seedPreflightForActive("panel", { cards: [cardEval()], files: [htmlFile()], digest: "dig_site_2" });
    const fresh = renderPanel({ params });
    rpc.submit.mockResolvedValueOnce({
      state: "ready",
      operation: operation(),
    });
    await press(fresh, "创建任务并上传");
    expect(rpc.submit.mock.calls[0]?.[0]).toMatchObject({
      expectedSiteUrl: "https://folio.example",
      expectedApiUrl: "https://folio.example",
    });
    expect(ready.byLabel("创建任务并上传").props.disabled).toBe(false);
  });
});

describe("one-shot launch entry and submit", () => {
  it("prefills title, locks source, preselects viewed version, shows preflight summary, guards double submit, and renders result", async () => {
    const draft = saveLaunch();
    const params = { canvasDraftId: draft.draftId };
    renderPanel({ params });
    const loading = renderPanel({ params });
    expect(loading.text).toContain("来源 · 海岛专题 · paseo-plugins");
    expect(loading.inputs()[0]?.props.value).toBe("岛屿行记 · 专题首页");
    expect(loading.text).toContain("正在核对所选版本…");
    seedPreflightForActive("panel", {
      cards: [cardEval()],
      files: [htmlFile()],
      digest: "dig_launch",
    });
    const ready = renderPanel({ params });
    expect(handoffLaunchStore.get(draft.draftId)).toBeNull();
    expect(ready.text).toContain("v2");
    expect(ready.text).toContain("HTML · 1.43 MiB · 内含 2 张图");
    expect(ready.text).toContain("附上 v2 未解决批注（2）");
    expect(ready.text).toContain("v2 · 1 件附件");
    expect(ready.text).toContain("入库后启动");
    expect(ready.byLabel("附上 v2 未解决批注").props.accessibilityState).toMatchObject({ checked: false });
    const submitButton = ready.byLabel("创建任务并上传");
    expect(submitButton.props.disabled).toBe(false);

    // Preflight RPC input captured from the recorded query function.
    const preflightCall = queryCalls
      .filter(
        (call) =>
          Array.isArray(call.options.queryKey) &&
          call.options.queryKey[1] === "canvas-handoff-preflight" &&
          call.options.queryKey[2] === "panel" &&
          call.options.enabled !== false,
      )
      .at(-1);
    expect(preflightCall).toBeDefined();
    void preflightCall!.options.queryFn?.();
    expect(rpc.preflight).toHaveBeenCalledWith({
      workspaceId: "wks-pane",
      agentId: "agt-a",
      preflightGeneration: 1,
      selections: [{ cardId: "crd_A17", version: 2, includeNotes: false, originalAssetIds: [] }],
      storageGeneration: "gen_test_1",
    });
    const activeKey = activePreflightKey("panel");
    expect(activeKey).toContain("host-1");
    expect(activeKey).toContain("wks-pane");
    expect(activeKey).toContain("agt-a");

    let resolveSubmit: (value: unknown) => void = () => {};
    rpc.submit.mockImplementation(
      (input: { clientSubmissionId: string; createInput: { title: string } }) =>
        new Promise((resolve) => {
          resolveSubmit = () => resolve({ state: "ready", operation: submitOperationFromInput(input) });
        }),
    );

    // Double-click guard: two synchronous presses before any async boundary produce one submit.
    (submitButton.props.onPress as () => void)();
    (submitButton.props.onPress as () => void)();
    expect(rpc.submit).toHaveBeenCalledTimes(1);
    const busy = renderPanel({ params });
    expect(busy.text).toContain("正在创建任务…");
    expect(busy.text).toContain("正在处理，勿重复提交。");
    expect(tabState).toMatchObject({
      folioHandoff: { clientSubmissionId: expect.stringMatching(/^hand_sub_/) },
    });

    resolveSubmit(undefined);
    await flush();
    const result = renderPanel({ params });
    expect(result.text).toContain("Folio 任务已创建");
    expect(result.text).toContain("tsk_Q7M2");
    expect(result.text).toContain("crd_A17-v2.html");
    expect(result.text).toContain("已入库");
    expect(result.text).toContain("1 / 1 已入库");
    expect(result.text).toContain("已启动");
    expect(result.text).toContain("已登记");
    expect(tabState).toMatchObject({
      folioHandoff: {
        clientSubmissionId: expect.stringMatching(/^hand_sub_/),
        handoffId: "hnd_res_1",
      },
    });

    const submitInput = rpc.submit.mock.calls[0]?.[0];
    expect(submitInput).toEqual({
      clientSubmissionId: expect.stringMatching(/^hand_sub_/),
      confirmationId: "a5522ebd-b576-4d2d-8f87-adfed029f1db",
      source: { workspaceId: "wks-pane", agentId: "agt-a" },
      preflightGeneration: 1,
      storageGeneration: "gen_test_1",
      expectedSiteUrl: "https://folio.example",
      expectedApiUrl: "https://folio.example",
      createInput: {
        title: "岛屿行记 · 专题首页",
        projectId: "prj_1",
        autoStart: true,
        wakeOnComplete: true,
      },
      selections: [{ cardId: "crd_A17", version: 2, includeNotes: false, originalAssetIds: [] }],
      expectedSnapshotDigest: "dig_launch",
    });

    // Fresh mount without params starts with no preselection (one-shot launch).
    resetHooks();
    tabState = {};
    const fresh = renderPanel();
    expect(fresh.inputs()[0]?.props.value).toBe("");
    expect(fresh.text).toContain("不带画布");
  });

  it("blocks submit after snapshot_changed until the user explicitly rechecks and uses the fresh generation", async () => {
    const draft = saveLaunch();
    const params = { canvasDraftId: draft.draftId };
    renderPanel({ params });
    renderPanel({ params });
    seedPreflightForActive("panel", { cards: [cardEval()], files: [htmlFile()], digest: "dig_old" });
    const ready = renderPanel({ params });
    rpc.submit.mockResolvedValueOnce({
      state: "snapshot_changed",
      message: "所选版本或未解决意见已变更，请重新核对后再提交。",
    });
    await press(ready, "创建任务并上传");
    const stale = renderPanel({ params });
    expect(stale.text).toContain("所选版本或未解决意见已变更，请重新核对后再提交。");
    expect(stale.byLabel("创建任务并上传").props.disabled).toBe(true);
    expect(tabState).toEqual({});
    expect(rpc.submit).toHaveBeenCalledTimes(1);

    // Fresh preflight data for the bumped generation arrives, but stale notice still blocks until recheck.
    seedPreflightForActive("panel", { cards: [cardEval()], files: [htmlFile()], digest: "dig_new" });
    const stillStale = renderPanel({ params });
    expect(stillStale.byLabel("创建任务并上传").props.disabled).toBe(true);

    await press(stillStale, "重新核对");
    const rechecking = renderPanel({ params });
    expect(rechecking.text).not.toContain("所选版本或未解决意见已变更");
    seedPreflightForActive("panel", { cards: [cardEval()], files: [htmlFile()], digest: "dig_new" });
    const fresh = renderPanel({ params });
    expect(fresh.byLabel("创建任务并上传").props.disabled).toBe(false);
    rpc.submit.mockImplementationOnce(async (input: Record<string, unknown>) => ({
      state: "ready",
      operation: operation({ clientSubmissionId: input.clientSubmissionId as string }),
    }));
    await press(fresh, "创建任务并上传");
    const secondCall = rpc.submit.mock.calls[1]?.[0] as { preflightGeneration: number; expectedSnapshotDigest: string };
    expect(secondCall.preflightGeneration).toBeGreaterThan(1);
    expect(secondCall.expectedSnapshotDigest).toBe("dig_new");
    const done = renderPanel({ params });
    expect(done.text).toContain("Folio 任务已创建");
  });
});

describe("picker: multi-card explicit versions, notes opt-in, and original-image fallback", () => {
  it("selects versions explicitly, opts notes per version, requires compliant originals over 2 MiB, and submits exact selections", async () => {
    renderPanel();
    let view = renderPanel();
    setInput(view, 0, "多卡任务");
    view = renderPanel();
    await press(view, "选择画布");
    const pickerView = renderPanel();
    expect(pickerView.text).toContain("选择画布");
    expect(pickerView.text).toContain("来源 · 海岛专题 · paseo-plugins");
    expect(pickerView.text).toContain("正在读取来源对话的画布…");

    const candidatesKey = JSON.stringify(
      handoffCandidatesQueryKey({
        hostId: "host-1",
        sourceHostId: "host-1",
        workspaceId: "wks-pane",
        agentId: "agt-a",
        storageGeneration: "gen_test_1",
      }),
    );
    queryData.set(candidatesKey, {
      state: "ready",
      source: { workspaceId: "wks-pane", agentId: "agt-a" },
      cards: [
        {
          cardId: "crd_A17",
          title: "岛屿行记 · 专题首页",
          latestVersion: 2,
          openAnnotationCount: 2,
          versions: [
            { version: 1, summary: "", imageCount: 1, openAnnotationCount: 0, byteLength: 900_000 },
            { version: 2, summary: "", imageCount: 2, openAnnotationCount: 2, byteLength: 1_500_000 },
          ],
        },
        {
          cardId: "crd_B22",
          title: "渡轮时刻表",
          latestVersion: 1,
          openAnnotationCount: 0,
          versions: [
            { version: 1, summary: "", imageCount: 1, openAnnotationCount: 0, byteLength: 800_000 },
          ],
        },
      ],
    });
    const listed = renderPanel();
    expect(listed.text).toContain("岛屿行记 · 专题首页");
    expect(listed.text).toContain("渡轮时刻表");
    expect(listed.text).toContain("最新 v2");
    expect(listed.text).toContain("不附带画布");

    // Select card A (defaults to explicit latest version shown as a selected chip).
    await press(listed, "选择画布 岛屿行记 · 专题首页");
    let picker = renderPanel();
    expect(picker.text).toContain("确认选取 1 张画布");
    seedPreflightForActive("picker", {
      cards: [cardEval()],
      files: [htmlFile()],
      digest: "dig_pick_v2",
    });
    picker = renderPanel();
    expect(picker.text).toContain("HTML");
    expect(picker.text).toContain("2 条未解决意见");
    expect(picker.byLabel("版本 v2").props.accessibilityState).toMatchObject({ selected: true });

    // Version 1 has zero notes; switching resets opt-in and notes are disabled.
    await press(picker, "版本 v1");
    renderPanel();
    seedPreflightForActive("picker", {
      cards: [cardEval({ version: 1, openNoteCount: 0, htmlByteLength: 900_000, imageCount: 1 })],
      files: [htmlFile("crd_A17", 1)],
      digest: "dig_pick_v1",
    });
    picker = renderPanel();
    expect(picker.text).toContain("附上 v1 未解决批注（0）");
    expect(picker.byLabel("附上 v1 未解决批注").props.disabled).toBe(true);

    // Back to v2 and opt into notes for this version only.
    await press(picker, "版本 v2");
    renderPanel();
    seedPreflightForActive("picker", { cards: [cardEval()], files: [htmlFile()], digest: "dig_pick_v2b" });
    picker = renderPanel();
    await press(picker, "附上 v2 未解决批注");
    renderPanel();
    seedPreflightForActive("picker", {
      cards: [cardEval()],
      files: [htmlFile(), notesFile()],
      digest: "dig_pick_v2notes",
    });
    picker = renderPanel();
    expect(picker.byLabel("附上 v2 未解决批注").props.accessibilityState).toMatchObject({ checked: true });
    expect(picker.text).toContain("crd_A17-v2.txt · 仅作参考，不是审批");

    // Add card B, which is over the 2 MiB limit and lists compliant/ineligible originals.
    await press(picker, "选择画布 渡轮时刻表");
    renderPanel();
    seedPreflightForActive("picker", {
      cards: [
        cardEval(),
        cardEval({
          cardId: "crd_B22",
          title: "渡轮时刻表",
          version: 1,
          state: "over_limit",
          htmlByteLength: 24_000_000,
          imageCount: 2,
          openNoteCount: 0,
          originalImages: [
            { assetId: "ast_B1", filename: "时刻表.png", eligible: true, byteLength: 1_000_000 },
            { assetId: "ast_B2", filename: "大图.png", eligible: false, reason: "超过 8 MiB" },
          ],
        }),
      ],
      files: [htmlFile(), notesFile()],
      digest: "",
    });
    picker = renderPanel();
    expect(picker.text).toContain("原稿超过 2 MiB");
    expect(picker.byLabel("选择原图 时刻表.png")).toBeDefined();
    expect(picker.text).toContain("超过 8 MiB");
    expect(picker.byLabel("选择原图 大图.png").props.disabled).toBe(true);
    expect(picker.byLabel("确认选取画布").props.disabled).toBe(true);

    await press(picker, "选择原图 时刻表.png");
    renderPanel();
    seedPreflightForActive("picker", {
      cards: [
        cardEval(),
        cardEval({
          cardId: "crd_B22",
          title: "渡轮时刻表",
          version: 1,
          state: "ready",
          htmlByteLength: undefined,
          imageCount: 1,
          openNoteCount: 0,
          originalImages: [
            { assetId: "ast_B1", filename: "时刻表.png", eligible: true, byteLength: 1_000_000 },
            { assetId: "ast_B2", filename: "大图.png", eligible: false, reason: "超过 8 MiB" },
          ],
        }),
      ],
      files: [
        htmlFile(),
        notesFile(),
        {
          kind: "original_image",
          cardId: "crd_B22",
          version: 1,
          filename: "crd_B22-v1-时刻表.png",
          mimeType: "image/png",
          byteLength: 1_000_000,
        },
      ],
      digest: "dig_pick_ready",
    });
    picker = renderPanel();
    expect(picker.byLabel("确认选取画布").props.disabled).toBe(false);
    expect(picker.text).toContain("确认选取 2 张画布");
    // The ready response keeps the original-image chooser available for adjustment.
    expect(picker.text).toContain("仅交原图，不含交互稿");
    expect(picker.byLabel("选择原图 时刻表.png").props.accessibilityState).toMatchObject({
      checked: true,
    });

    await press(picker, "确认选取画布");
    const afterApply = renderPanel();
    seedPreflightForActive("panel", {
      cards: [
        cardEval(),
        cardEval({
          cardId: "crd_B22",
          title: "渡轮时刻表",
          version: 1,
          state: "ready",
          htmlByteLength: undefined,
          imageCount: 1,
          openNoteCount: 0,
          originalImages: [
            { assetId: "ast_B1", filename: "时刻表.png", eligible: true, byteLength: 1_000_000 },
            { assetId: "ast_B2", filename: "大图.png", eligible: false, reason: "超过 8 MiB" },
          ],
        }),
      ],
      files: [
        htmlFile(),
        notesFile(),
        {
          kind: "original_image",
          cardId: "crd_B22",
          version: 1,
          filename: "crd_B22-v1-时刻表.png",
          mimeType: "image/png",
          byteLength: 1_000_000,
        },
      ],
      digest: "dig_panel_ready",
    });
    const form = renderPanel();
    expect(form.text).toContain("岛屿行记 · 专题首页　v2");
    expect(form.text).toContain("渡轮时刻表　v1");
    expect(form.text).toContain("仅交原图，不含交互稿");
    expect(form.text).toContain("附上 v2 未解决批注（2）");
    expect(form.text).toContain("仅交这次选定的版本，后续修改不会同步。");
    expect(form.text).toContain("v2、v1 · 3 件附件");
    expect(form.text).toContain("入库后启动");
    expect(form.inputs()[0]?.props.value).toBe("多卡任务");
    // Attach session is mutually exclusive with a handoff selection.
    expect(form.byLabel("关联已有会话到指定阶段").props.disabled).toBe(true);
    expect(form.text).toContain("已选画布。关联会立即启动，移除画布后才能关联。");

    rpc.submit.mockImplementationOnce(async (input: Record<string, unknown>) => ({
      state: "ready",
      operation: operation({ clientSubmissionId: input.clientSubmissionId as string }),
    }));
    await press(form, "创建任务并上传");
    const call = rpc.submit.mock.calls[0]?.[0];
    expect(call.selections).toEqual([
      { cardId: "crd_A17", version: 2, includeNotes: true, originalAssetIds: [] },
      { cardId: "crd_B22", version: 1, includeNotes: false, originalAssetIds: ["ast_B1"] },
    ]);
    expect(call.expectedSnapshotDigest).toBe("dig_panel_ready");
    expect(call.preflightGeneration).toBe(2);
    expect(call.createInput.attachSession).toBeUndefined();
    void afterApply;
  });
});

describe("failure recovery, mount loss, and same-operation retries", () => {
  it("shows unknown-receipt recovery after a transport failure, never auto-resends, and reconciles through get on explicit check", async () => {
    const draft = saveLaunch();
    const params = { canvasDraftId: draft.draftId };
    renderPanel({ params });
    renderPanel({ params });
    seedPreflightForActive("panel", { cards: [cardEval()], files: [htmlFile()], digest: "dig_x" });
    const ready = renderPanel({ params });
    rpc.submit.mockRejectedValueOnce(new Error("timeout"));
    await press(ready, "创建任务并上传");
    const recovery = renderPanel({ params });
    expect(recovery.text).toContain("建单待核对");
    expect(recovery.text).toContain("不会自动重发");
    expect(recovery.byLabel("核对提交记录")).toBeDefined();
    expect(rpc.submit).toHaveBeenCalledTimes(1);
    expect(rpc.get).not.toHaveBeenCalled();
    expect(tabState).toMatchObject({ folioHandoff: { clientSubmissionId: expect.any(String) } });

    rpc.get.mockResolvedValueOnce({ state: "ready", operation: operation() });
    await press(recovery, "核对提交记录");
    const result = renderPanel({ params });
    expect(rpc.get).toHaveBeenCalledTimes(1);
    expect(rpc.get.mock.calls[0]?.[0]).toMatchObject({ clientSubmissionId: expect.any(String) });
    expect(result.text).toContain("Folio 任务已创建");
    expect(rpc.submit).toHaveBeenCalledTimes(1);

    // Simulated mount loss: a new mount only reads the journal, never submits.
    resetHooks();
    tabState = mergePersistedHandoffSubmission({}, { clientSubmissionId: "sub_mount", handoffId: "hnd_mount" });
    rpc.submit.mockClear();
    rpc.get.mockReset();
    rpc.get.mockResolvedValueOnce({
      state: "ready",
      operation: operation({ handoffId: "hnd_mount", clientSubmissionId: "sub_mount" }),
    });
    renderPanel();
    await flush();
    const recovered = renderPanel();
    expect(rpc.submit).not.toHaveBeenCalled();
    expect(rpc.get).toHaveBeenCalledWith({ handoffId: "hnd_mount", clientSubmissionId: "sub_mount" });
    expect(recovered.text).toContain("Folio 任务已创建");
    expect(recovered.text).toContain("tsk_Q7M2");
  });

  it.each(["creating", "starting"] as const)("refreshes a remounted %s receipt without sending", async (state) => {
    resetHooks();
    tabState = mergePersistedHandoffSubmission({}, { clientSubmissionId: "sub_inflight", handoffId: "hnd_inflight" });
    const ids = { clientSubmissionId: "sub_inflight", handoffId: "hnd_inflight" };
    rpc.get.mockResolvedValueOnce({ state: "ready", operation: operation({ ...ids,
      ...(state === "creating" ? { createState: "creating", taskId: undefined, taskUrl: undefined } : { startState: "starting" }),
    }) });
    renderPanel();
    await flush();
    const inflight = renderPanel();
    expect(inflight.byLabel("核对提交记录")).toBeDefined();
    rpc.get.mockResolvedValueOnce({ state: "ready", operation: operation({ ...ids, createState: "created", startState: "started" }) });
    await press(inflight, "核对提交记录");
    expect(renderPanel().text).toContain("已启动");
    expect(rpc.get).toHaveBeenLastCalledWith(ids);
    expect(rpc.submit).not.toHaveBeenCalled();
    expect(rpc.start).not.toHaveBeenCalled();
    expect(rpc.reconcile).not.toHaveBeenCalled();
  });

  it("offers explicit return to form only when the journal reports not_found, without resending", async () => {
    resetHooks();
    tabState = mergePersistedHandoffSubmission({}, { clientSubmissionId: "sub_missing" });
    rpc.get.mockResolvedValueOnce({ state: "not_found", message: "未找到" });
    renderPanel();
    await flush();
    const recovery = renderPanel();
    expect(recovery.text).toContain("建单待核对");
    expect(recovery.text).toContain("未找到已提交的交接记录");
    expect(rpc.submit).not.toHaveBeenCalled();
    await press(recovery, "返回新建任务");
    const form = renderPanel();
    expect(form.text).toContain("新建 Folio 任务");
    expect(tabState).toEqual({});
    expect(rpc.submit).not.toHaveBeenCalled();
  });

  it("retries only failed attachments, then retries only start on the original task", async () => {
    const failedOperation = operation({
      files: [
        { ...htmlFile(), status: "uploaded", attachmentId: "att_1" },
        { ...notesFile(), status: "failed" },
      ],
      startState: "waiting",
    });
    const draft = saveLaunch();
    const params = { canvasDraftId: draft.draftId };
    renderPanel({ params });
    renderPanel({ params });
    seedPreflightForActive("panel", { cards: [cardEval()], files: [htmlFile()], digest: "dig_r" });
    const ready = renderPanel({ params });
    rpc.submit.mockResolvedValueOnce({ state: "ready", operation: failedOperation });
    await press(ready, "创建任务并上传");
    const result = renderPanel({ params });
    expect(result.text).toContain("有 1 件上传失败");
    expect(result.text).toContain("1 / 2 已入库");
    expect(result.byLabel("仅补传失败项")).toBeDefined();
    expect(result.find((el) => el.props.accessibilityLabel === "仅重试启动")).toHaveLength(0);
    expect(result.find((el) => el.props.accessibilityLabel === "核对原任务附件")).toHaveLength(0);

    const afterRetry = operation({
      files: [
        { ...htmlFile(), status: "uploaded", attachmentId: "att_1" },
        { ...notesFile(), status: "uploaded", attachmentId: "att_2" },
      ],
      startState: "failed",
      startMessage: "启动接口 500",
    });
    rpc.retryUploads.mockResolvedValueOnce({ state: "ready", operation: afterRetry });
    await press(result, "仅补传失败项");
    expect(rpc.retryUploads).toHaveBeenCalledWith({
      handoffId: "hnd_res_1",
      storageGeneration: "gen_test_1",
    });
    expect(rpc.submit).toHaveBeenCalledTimes(1);
    const afterRetryView = renderPanel({ params });
    expect(afterRetryView.text).toContain("启动失败");
    expect(afterRetryView.text).toContain("附件已齐。只重试启动，不再上传。");
    expect(afterRetryView.find((el) => el.props.accessibilityLabel === "仅补传失败项")).toHaveLength(0);

    rpc.start.mockResolvedValueOnce({ state: "ready", operation: operation({ startState: "started" }) });
    await press(afterRetryView, "仅重试启动");
    expect(rpc.start).toHaveBeenCalledWith({ handoffId: "hnd_res_1" });
    const finalView = renderPanel({ params });
    expect(finalView.text).toContain("已启动");
    expect(rpc.retryUploads).toHaveBeenCalledTimes(1);
  });

  it("does not offer upload retry for unknown uploads; reconcile uses the same operation and create_unknown can be explicitly abandoned", async () => {
    const unknownOperation = operation({
      files: [
        { ...htmlFile(), status: "uploaded", attachmentId: "att_1" },
        { ...notesFile(), status: "unknown" },
      ],
      startState: "waiting",
    });
    rpc.get.mockResolvedValueOnce({ state: "ready", operation: unknownOperation });
    resetHooks();
    tabState = mergePersistedHandoffSubmission({}, { clientSubmissionId: "sub_unknown", handoffId: "hnd_res_1" });
    renderPanel();
    await flush();
    const result = renderPanel();
    expect(result.text).toContain("待核对");
    expect(result.text).toContain("不会自动重发");
    expect(result.find((el) => el.props.accessibilityLabel === "仅补传失败项")).toHaveLength(0);
    expect(result.byLabel("核对原任务附件")).toBeDefined();
    expect(result.text).toContain("打开原任务核对附件");

    rpc.reconcile.mockResolvedValueOnce({
      state: "ready",
      operation: operation({ files: [{ ...htmlFile(), status: "uploaded", attachmentId: "att_1" }], startState: "started" }),
    });
    await press(result, "核对原任务附件");
    expect(rpc.reconcile).toHaveBeenCalledWith({ handoffId: "hnd_res_1" });
    expect(rpc.retryUploads).not.toHaveBeenCalled();
    const reconciled = renderPanel();
    expect(reconciled.text).toContain("已启动");

    // create_unknown: no upload-retry, open board, explicit abandon requires confirmation.
    resetHooks();
    tabState = mergePersistedHandoffSubmission({}, { clientSubmissionId: "sub_lost", handoffId: "hnd_lost" });
    rpc.get.mockReset();
    rpc.get.mockResolvedValueOnce({
      state: "ready",
      operation: operation({
        handoffId: "hnd_lost",
        clientSubmissionId: "sub_lost",
        taskId: undefined,
        taskUrl: undefined,
        createState: "create_unknown",
        startState: "unknown",
        wakeState: "unknown",
        files: [{ ...htmlFile(), status: "pending" }],
      }),
    });
    renderPanel();
    await flush();
    const lost = renderPanel();
    expect(lost.text).toContain("建单待核对");
    expect(lost.text).toContain("勿重复建单");
    expect(lost.find((el) => el.props.accessibilityLabel === "仅补传失败项")).toHaveLength(0);
    expect(lost.byLabel("到原站看板核对")).toBeDefined();
    await press(lost, "到原站看板核对");
    expect(openedUrls).toEqual(["https://folio.example"]);

    await press(lost, "放弃交接记录");
    const confirming = renderPanel();
    expect(confirming.text).toContain("放弃后不会删除原站任务");
    rpc.abandon.mockResolvedValueOnce({ state: "ready", operation: operation({ createState: "created" }) });
    await press(confirming, "确认放弃交接记录");
    expect(rpc.abandon).toHaveBeenCalledWith({ handoffId: "hnd_lost" });
    const backToForm = renderPanel();
    expect(backToForm.text).toContain("新建 Folio 任务");
    expect(tabState).toEqual({});
    expect(rpc.submit).not.toHaveBeenCalled();
  });
});

function selectionDraft(text: string, agentId = "agt-b") {
  return selectionDraftStore.save({
    host: { id: "host-1", label: "Mac" },
    workspaceId: "wks-pane",
    workspace: {
      id: "wks-pane",
      hostId: "host-1",
      name: "paseo-plugins",
      title: null,
      directory: "/repo",
      branch: "main",
    },
    agentId,
    agent: { id: agentId, title: "街区漫游", background: false, labels: {} },
    selection: {
      text,
      role: "assistant",
      messageId: "msg_b",
      streamMessageId: null,
      rowId: null,
    },
  });
}

describe("ready original images stay adjustable and can be cancelled", () => {
  it("accepts multiple eligible originals under ready, then cancels all originals back to an HTML upload", async () => {
    renderPanel();
    const view = renderPanel();
    setInput(view, 0, "多卡任务");
    await press(renderPanel(), "选择画布");
    renderPanel();
    const candidatesKey = JSON.stringify(
      handoffCandidatesQueryKey({
        hostId: "host-1",
        sourceHostId: "host-1",
        workspaceId: "wks-pane",
        agentId: "agt-a",
        storageGeneration: "gen_test_1",
      }),
    );
    queryData.set(candidatesKey, {
      state: "ready",
      source: { workspaceId: "wks-pane", agentId: "agt-a" },
      cards: [
        {
          cardId: "crd_A17",
          title: "岛屿行记 · 专题首页",
          latestVersion: 2,
          openAnnotationCount: 0,
          versions: [
            { version: 2, summary: "", imageCount: 2, openAnnotationCount: 0, byteLength: 1_500_000 },
          ],
        },
      ],
    });
    let picker = renderPanel();
    await press(picker, "选择画布 岛屿行记 · 专题首页");
    renderPanel();
    const originals = [
      { assetId: "ast_1", filename: "海岬.png", eligible: true, byteLength: 1_000_000 },
      { assetId: "ast_2", filename: "灯塔.webp", eligible: true, byteLength: 2_000_000 },
    ];
    seedPreflightForActive("picker", {
      cards: [
        cardEval({
          state: "over_limit",
          htmlByteLength: 24_000_000,
          openNoteCount: 0,
          originalImages: originals,
        }),
      ],
      files: [],
      digest: "",
    });
    picker = renderPanel();
    expect(picker.text).toContain("原稿超过 2 MiB");
    await press(picker, "选择原图 海岬.png");
    renderPanel();
    seedPreflightForActive("picker", {
      cards: [
        cardEval({
          state: "ready",
          htmlByteLength: undefined,
          imageCount: 1,
          openNoteCount: 0,
          originalImages: originals,
        }),
      ],
      files: [
        {
          kind: "original_image",
          cardId: "crd_A17",
          version: 2,
          filename: "crd_A17-v2-海岬.png",
          mimeType: "image/png",
          byteLength: 1_000_000,
        },
      ],
      digest: "dig_one_original",
    });
    picker = renderPanel();
    expect(picker.byLabel("选择原图 海岬.png").props.accessibilityState).toMatchObject({ checked: true });
    await press(picker, "选择原图 灯塔.webp");
    renderPanel();
    seedPreflightForActive("picker", {
      cards: [
        cardEval({
          state: "ready",
          htmlByteLength: undefined,
          imageCount: 2,
          openNoteCount: 0,
          originalImages: originals,
        }),
      ],
      files: [
        {
          kind: "original_image",
          cardId: "crd_A17",
          version: 2,
          filename: "crd_A17-v2-海岬.png",
          mimeType: "image/png",
          byteLength: 1_000_000,
        },
        {
          kind: "original_image",
          cardId: "crd_A17",
          version: 2,
          filename: "crd_A17-v2-灯塔.webp",
          mimeType: "image/webp",
          byteLength: 2_000_000,
        },
      ],
      digest: "dig_two_originals",
    });
    picker = renderPanel();
    expect(picker.byLabel("确认选取画布").props.disabled).toBe(false);
    expect(picker.byLabel("选择原图 海岬.png").props.accessibilityState).toMatchObject({ checked: true });
    expect(picker.byLabel("选择原图 灯塔.webp").props.accessibilityState).toMatchObject({ checked: true });
    await press(picker, "确认选取画布");
    renderPanel();
    seedPreflightForActive("panel", {
      cards: [
        cardEval({
          state: "ready",
          htmlByteLength: undefined,
          imageCount: 2,
          openNoteCount: 0,
          originalImages: originals,
        }),
      ],
      files: [
        {
          kind: "original_image",
          cardId: "crd_A17",
          version: 2,
          filename: "crd_A17-v2-海岬.png",
          mimeType: "image/png",
          byteLength: 1_000_000,
        },
        {
          kind: "original_image",
          cardId: "crd_A17",
          version: 2,
          filename: "crd_A17-v2-灯塔.webp",
          mimeType: "image/webp",
          byteLength: 2_000_000,
        },
      ],
      digest: "dig_panel_two",
    });
    let form = renderPanel();
    expect(form.text).toContain("2 张原图（不含交互稿）");
    expect(form.text).toContain("仅交原图，不含交互稿");
    expect(form.text).toContain("v2 · 2 件附件");
    expect(form.byLabel("选择原图 海岬.png").props.accessibilityState).toMatchObject({ checked: true });

    // Cancel reselect by unchecking both originals; the next real preflight returns HTML.
    await press(form, "选择原图 海岬.png");
    renderPanel();
    seedPreflightForActive("panel", {
      cards: [
        cardEval({
          state: "ready",
          htmlByteLength: undefined,
          imageCount: 1,
          openNoteCount: 0,
          originalImages: originals,
        }),
      ],
      files: [
        {
          kind: "original_image",
          cardId: "crd_A17",
          version: 2,
          filename: "crd_A17-v2-灯塔.webp",
          mimeType: "image/webp",
          byteLength: 2_000_000,
        },
      ],
      digest: "dig_panel_one",
    });
    form = renderPanel();
    expect(form.byLabel("选择原图 灯塔.webp").props.accessibilityState).toMatchObject({ checked: true });
    await press(form, "选择原图 灯塔.webp");
    renderPanel();
    seedPreflightForActive("panel", {
      cards: [cardEval({ openNoteCount: 0 })],
      files: [htmlFile()],
      digest: "dig_html_cancel",
    });
    form = renderPanel();
    expect(form.text).toContain("HTML · 1.43 MiB · 内含 2 张图");
    expect(form.text).not.toContain("仅交原图，不含交互稿");
    expect(form.text).toContain("v2 · 1 件附件");
    rpc.submit.mockImplementationOnce(async (input: Record<string, unknown>) => ({
      state: "ready",
      operation: operation({ clientSubmissionId: input.clientSubmissionId as string }),
    }));
    await press(form, "创建任务并上传");
    expect(rpc.submit.mock.calls[0]?.[0]).toMatchObject({
      selections: [{ cardId: "crd_A17", version: 2, includeNotes: false, originalAssetIds: [] }],
    });
  });
});

describe("single panel input replacement for selection drafts and canvas launches", () => {
  it("keeps the selection's source when cancelling an attached draft after focus differs", async () => {
    const draft = selectionDraft("## 来自原会话");
    const params = { draftId: draft.draftId };
    const original = renderPanel({ params });
    await press(original, "选择画布");
    const key = JSON.stringify(handoffCandidatesQueryKey({
      hostId: "host-1", sourceHostId: "host-1", workspaceId: "wks-pane", agentId: "agt-b",
      storageGeneration: "gen_test_1",
    }));
    queryData.set(key, { state: "ready", source: { workspaceId: "wks-pane", agentId: "agt-b" }, cards: [{
      cardId: "crd_selection", title: "原会话画稿", latestVersion: 1, openAnnotationCount: 0,
      versions: [{ version: 1, summary: "", imageCount: 0, openAnnotationCount: 0, byteLength: 160 }],
    }] });
    await press(renderPanel({ params }), "选择画布 原会话画稿");
    await press(renderPanel({ params }), "确认选取画布");
    const selected = renderPanel({ params });
    expect(selected.text).toContain("已锁定划词来源");
    await press(selected, "取消建单");
    const cleared = renderPanel({ params });
    expect(cleared.text).toContain("街区漫游 · 助手消息");
    await press(cleared, "选择画布");
    expect(renderPanel({ params }).text).toContain("原会话画稿");
    expect(rpc.submit).not.toHaveBeenCalled();
  });

  it("asks before replacing a canvas handoff with a chat selection draft and submits the old source when rejected", async () => {
    const draft = saveLaunch();
    const params = { canvasDraftId: draft.draftId };
    renderPanel({ params });
    renderPanel({ params });
    seedPreflightForActive("panel", { cards: [cardEval()], files: [htmlFile()], digest: "dig_a" });
    renderPanel({ params });
    const draftB = selectionDraft("## 街区方案\n\nB 会话内容");
    const pending = renderPanel({ revision: 2, params: { draftId: draftB.draftId } });
    expect(pending.text).toContain("换为划词草稿「街区方案」");
    expect(pending.text).not.toContain("已锁定划词来源");
    expect(pending.text).toContain("v2");
    expect(pending.inputs()[0]?.props.value).toBe("岛屿行记 · 专题首页");
    expect(pending.inputs()[1]?.props.value).toBe("");
    expect(pending.byLabel("创建任务并上传").props.disabled).toBe(true);

    await press(pending, "保留当前表单");
    const kept = renderPanel({ revision: 2, params: { draftId: draftB.draftId } });
    expect(kept.text).not.toContain("换为划词草稿");
    expect(kept.text).not.toContain("已锁定划词来源");
    expect(kept.text).toContain("v2");
    expect(kept.inputs()[0]?.props.value).toBe("岛屿行记 · 专题首页");
    expect(kept.byLabel("创建任务并上传").props.disabled).toBe(false);
    rpc.submit.mockImplementationOnce(async (input: Record<string, unknown>) => ({
      state: "ready",
      operation: operation({ clientSubmissionId: input.clientSubmissionId as string }),
    }));
    await press(kept, "创建任务并上传");
    const submitInput = rpc.submit.mock.calls[0]?.[0] as {
      source: unknown;
      createInput: Record<string, unknown>;
      selections: unknown[];
    };
    expect(submitInput.source).toEqual({ workspaceId: "wks-pane", agentId: "agt-a" });
    expect(submitInput.createInput.title).toBe("岛屿行记 · 专题首页");
    expect(submitInput.selections).toEqual([
      { cardId: "crd_A17", version: 2, includeNotes: false, originalAssetIds: [] },
    ]);
    expect(JSON.stringify(submitInput)).not.toContain("街区方案");
    expect(JSON.stringify(submitInput)).not.toContain("B 会话内容");
  });

  it("replaces a canvas handoff with an accepted selection draft without merging old attachments or text", async () => {
    const draft = saveLaunch();
    const params = { canvasDraftId: draft.draftId };
    renderPanel({ params });
    renderPanel({ params });
    seedPreflightForActive("panel", { cards: [cardEval()], files: [htmlFile()], digest: "dig_a" });
    renderPanel({ params });
    const draftB = selectionDraft("## 街区方案\n\nB 会话内容");
    const pending = renderPanel({ revision: 2, params: { draftId: draftB.draftId } });
    await press(pending, "换成此划词草稿");
    const replaced = renderPanel({ revision: 2, params: { draftId: draftB.draftId } });
    expect(replaced.text).toContain("已锁定划词来源");
    expect(replaced.text).toContain("街区漫游 · 助手消息 · paseo-plugins/main · Mac");
    expect(replaced.text).toContain("不带画布");
    expect(replaced.text).not.toContain("crd_A17");
    expect(replaced.inputs()[0]?.props.value).toBe("街区方案");
    expect(replaced.inputs()[1]?.props.value).toBe("## 街区方案\n\nB 会话内容");
    await press(replaced, "创建任务");
    expect(rpc.submit).not.toHaveBeenCalled();
    expect(rpc.createTask).toHaveBeenCalledTimes(1);
    expect(rpc.createTask.mock.calls[0]?.[0]).toMatchObject({
      title: "街区方案",
      description: "## 街区方案\n\nB 会话内容",
      agentId: "agt-b",
    });
    expect(JSON.stringify(rpc.createTask.mock.calls[0]?.[0])).not.toContain("crd_A17");
  });

  it("preserves the actual target project, raw template, title, and description before and after rejecting or replacing a launch", async () => {
    const base = metaData();
    queryData.set(META_KEY, {
      ...base,
      meta: {
        ...base.meta,
        projects: [
          {
            id: "prj_1",
            name: "海岸编辑部",
            summary: "",
            isDefault: true,
            defaultTemplateId: "tpl_1",
            defaultCwd: "",
          },
          {
            id: "prj_2",
            name: "深海项目",
            summary: "",
            isDefault: false,
            defaultTemplateId: "tpl_2",
            defaultCwd: "",
          },
        ],
        templates: [
          { id: "tpl_1", name: "页面改版", stages: [] },
          { id: "tpl_2", name: "深海流程", stages: [] },
        ],
      },
    });
    renderPanel();
    let view = renderPanel();
    await press(view, "深海项目");
    renderPanel();
    await press(renderPanel(), "深海流程");
    view = renderPanel();
    setInput(view, 0, "已有标题");
    renderPanel();
    setInput(renderPanel(), 1, "已有说明");
    view = renderPanel();
    expect(view.text).toContain("目标 · folio.example / 深海项目");

    const first = saveLaunch({ cardId: "crd_A17", title: "岛屿行记 · 专题首页", version: 2 });
    const pending = renderPanel({ revision: 2, params: { canvasDraftId: first.draftId } });
    expect(pending.text).toContain("面板已有草稿。换为「岛屿行记 · 专题首页」v2？");
    expect(pending.text).toContain("目标 · folio.example / 深海项目");
    expect(pending.byLabel("深海项目").props.accessibilityState).toMatchObject({ selected: true });
    expect(pending.byLabel("深海流程").props.accessibilityState).toMatchObject({ selected: true });
    expect(pending.inputs()[0]?.props.value).toBe("已有标题");
    expect(pending.inputs()[1]?.props.value).toBe("已有说明");

    await press(pending, "保留原稿");
    const kept = renderPanel({ revision: 2, params: { canvasDraftId: first.draftId } });
    expect(kept.text).not.toContain("面板已有草稿。换为");
    expect(kept.text).toContain("目标 · folio.example / 深海项目");
    expect(kept.byLabel("深海项目").props.accessibilityState).toMatchObject({ selected: true });
    expect(kept.byLabel("深海流程").props.accessibilityState).toMatchObject({ selected: true });
    expect(kept.inputs()[0]?.props.value).toBe("已有标题");
    expect(kept.inputs()[1]?.props.value).toBe("已有说明");

    const second = saveLaunch({ cardId: "crd_A17", title: "岛屿行记 · 专题首页", version: 2 });
    const secondPending = renderPanel({ revision: 3, params: { canvasDraftId: second.draftId } });
    await press(secondPending, "换成此稿");
    const replaced = renderPanel({ revision: 3, params: { canvasDraftId: second.draftId } });
    expect(replaced.text).toContain("目标 · folio.example / 深海项目");
    expect(replaced.byLabel("深海项目").props.accessibilityState).toMatchObject({ selected: true });
    expect(replaced.byLabel("深海流程").props.accessibilityState).toMatchObject({ selected: true });
    expect(replaced.inputs()[0]?.props.value).toBe("已有标题");
    expect(replaced.inputs()[1]?.props.value).toBe("已有说明");
    expect(replaced.text).toContain("v2");
    seedPreflightForActive("panel", { cards: [cardEval()], files: [htmlFile()], digest: "dig_target" });
    const ready = renderPanel({ revision: 3, params: { canvasDraftId: second.draftId } });
    rpc.submit.mockImplementationOnce(async (input: Record<string, unknown>) => ({
      state: "ready",
      operation: operation({ clientSubmissionId: input.clientSubmissionId as string }),
    }));
    await press(ready, "创建任务并上传");
    expect(rpc.submit.mock.calls[0]?.[0]).toMatchObject({
      createInput: {
        title: "已有标题",
        description: "已有说明",
        projectId: "prj_2",
        templateId: "tpl_2",
      },
    });
  });
});

describe("operation recovery actions and timeline receipt", () => {
  it("offers explicit original-task start after reconciled uploads without resending attachments", async () => {
    resetHooks();
    tabState = mergePersistedHandoffSubmission({}, {
      clientSubmissionId: "sub_waiting",
      handoffId: "hnd_waiting",
    });
    rpc.get.mockResolvedValueOnce({
      state: "ready",
      operation: operation({
        handoffId: "hnd_waiting",
        clientSubmissionId: "sub_waiting",
        files: [
          { ...htmlFile(), status: "uploaded", attachmentId: "att_1" },
          { ...notesFile(), status: "unknown" },
        ],
        startState: "unknown",
        closed: false,
      }),
    });
    renderPanel();
    await flush();
    const unknown = renderPanel();
    expect(unknown.byLabel("核对原任务附件")).toBeDefined();
    rpc.reconcile.mockResolvedValueOnce({
      state: "ready",
      operation: operation({
        handoffId: "hnd_waiting",
        clientSubmissionId: "sub_waiting",
        files: [
          { ...htmlFile(), status: "uploaded", attachmentId: "att_1" },
          { ...notesFile(), status: "uploaded", attachmentId: "att_2" },
        ],
        startState: "waiting",
        closed: false,
      }),
    });
    await press(unknown, "核对原任务附件");
    const reconciled = renderPanel();
    expect(reconciled.text).toContain("待启动");
    expect(reconciled.byLabel("启动原任务")).toBeDefined();
    expect(reconciled.find((el) => el.props.accessibilityLabel === "仅重试启动")).toHaveLength(0);
    expect(reconciled.find((el) => el.props.accessibilityLabel === "仅补传失败项")).toHaveLength(0);
    rpc.start.mockResolvedValueOnce({
      state: "ready",
      operation: operation({
        handoffId: "hnd_waiting",
        clientSubmissionId: "sub_waiting",
        files: [
          { ...htmlFile(), status: "uploaded", attachmentId: "att_1" },
          { ...notesFile(), status: "uploaded", attachmentId: "att_2" },
        ],
        startState: "started",
        closed: true,
      }),
    });
    await press(reconciled, "启动原任务");
    expect(rpc.start).toHaveBeenCalledWith({ handoffId: "hnd_waiting" });
    expect(rpc.retryUploads).not.toHaveBeenCalled();
    const started = renderPanel();
    expect(started.text).toContain("已启动");
  });

  it("shows the pending upload count and distinguishes unsent files from explicit failures", async () => {
    resetHooks();
    tabState = mergePersistedHandoffSubmission({}, {
      clientSubmissionId: "sub_pending",
      handoffId: "hnd_pending",
    });
    rpc.get.mockResolvedValueOnce({
      state: "ready",
      operation: operation({
        handoffId: "hnd_pending",
        clientSubmissionId: "sub_pending",
        files: [
          { ...htmlFile(), status: "uploaded", attachmentId: "att_1" },
          { ...notesFile(), status: "pending" },
        ],
        startState: "waiting",
        closed: false,
      }),
    });
    renderPanel();
    await flush();
    const result = renderPanel();
    expect(result.text).toContain("有 1 件尚未上传");
    expect(result.text).toContain("补传 1 件待上传项至原任务");
    expect(result.text).not.toContain("0 件");
    expect(result.byLabel("仅补传待发送项")).toBeDefined();
    rpc.retryUploads.mockResolvedValueOnce({
      state: "ready",
      operation: operation({
        handoffId: "hnd_pending",
        clientSubmissionId: "sub_pending",
        files: [
          { ...htmlFile(), status: "uploaded", attachmentId: "att_1" },
          { ...notesFile(), status: "uploaded", attachmentId: "att_2" },
        ],
        startState: "waiting",
        closed: false,
      }),
    });
    await press(result, "仅补传待发送项");
    expect(rpc.retryUploads).toHaveBeenCalledWith({
      handoffId: "hnd_pending",
      storageGeneration: "gen_test_1",
    });
  });

  it("distinguishes observed start, forbidden start, and timeline failure without meaningless retry", async () => {
    resetHooks();
    tabState = mergePersistedHandoffSubmission({}, {
      clientSubmissionId: "sub_observed",
      handoffId: "hnd_observed",
    });
    rpc.get.mockResolvedValueOnce({
      state: "ready",
      operation: operation({
        handoffId: "hnd_observed",
        clientSubmissionId: "sub_observed",
        startState: "observed",
        startMessage: "从原单观察到流程已绑定或运行；未收到启动回执。",
        timelineMessage: "已写入来源对话。",
        closed: true,
      }),
    });
    renderPanel();
    await flush();
    const observed = renderPanel();
    expect(observed.text).toContain("已观测到运行");
    expect(observed.text).toContain("从原单观察到流程已绑定或运行；未收到启动回执。");
    expect(observed.text).toContain("来源时间线");
    expect(observed.text).toContain("已写入来源对话。");
    expect(observed.text).toContain("已登记");
    expect(observed.find((el) => el.props.accessibilityLabel === "仅重试启动")).toHaveLength(0);
    expect(observed.find((el) => el.props.accessibilityLabel === "启动原任务")).toHaveLength(0);

    resetHooks();
    tabState = mergePersistedHandoffSubmission({}, {
      clientSubmissionId: "sub_forbidden",
      handoffId: "hnd_forbidden",
    });
    rpc.get.mockResolvedValueOnce({
      state: "ready",
      operation: operation({
        handoffId: "hnd_forbidden",
        clientSubmissionId: "sub_forbidden",
        startState: "forbidden",
        startMessage: "当前令牌缺少 workflow:write 权限，无法启动流程。",
        timelineMessage: "时间线写入失败：无权限。",
        closed: false,
      }),
    });
    renderPanel();
    await flush();
    const forbidden = renderPanel();
    expect(forbidden.text).toContain("无权限启动");
    expect(forbidden.text).toContain("当前令牌缺少 workflow:write 权限，无法启动流程。");
    expect(forbidden.text).toContain("时间线写入失败：无权限。");
    expect(forbidden.find((el) => el.props.accessibilityLabel === "仅重试启动")).toHaveLength(0);
    expect(forbidden.find((el) => el.props.accessibilityLabel === "启动原任务")).toHaveLength(0);
    expect(forbidden.find((el) => el.props.accessibilityLabel === "新建下一个任务")).toHaveLength(0);
  });

  it("starts the next handoff after a closed success and processes a queued launch", async () => {
    const firstDraft = saveLaunch({ cardId: "crd_A17", title: "第一个任务", version: 2 });
    const firstParams = { canvasDraftId: firstDraft.draftId };
    renderPanel({ params: firstParams });
    renderPanel({ params: firstParams });
    seedPreflightForActive("panel", {
      cards: [cardEval({ title: "第一个任务" })],
      files: [htmlFile()],
      digest: "dig_first",
    });
    const firstForm = renderPanel({ params: firstParams });
    rpc.submit.mockImplementationOnce(async (input: Record<string, unknown>) => ({
      state: "ready",
      operation: operation({
        handoffId: "hnd_first",
        clientSubmissionId: input.clientSubmissionId as string,
        title: "第一个任务",
        startState: "started",
        closed: true,
      }),
    }));
    await press(firstForm, "创建任务并上传");
    resetHooks();
    rpc.get.mockResolvedValueOnce({ state: "ready", operation: operation({
      handoffId: "hnd_first", clientSubmissionId: rpc.submit.mock.calls[0]![0].clientSubmissionId as string,
      title: "第一个任务", startState: "started", closed: true,
    }) });
    renderPanel();
    await flush();
    const result = renderPanel();
    expect(result.text).toContain("Folio 任务已创建");
    expect(result.byLabel("新建下一个任务")).toBeDefined();
    expect(tabState).toMatchObject({ folioHandoff: { handoffId: "hnd_first" } });

    const nextDraft = saveLaunch({ cardId: "crd_B22", title: "第二个任务", version: 1 });
    const queued = renderPanel({
      revision: 2,
      params: { canvasDraftId: nextDraft.draftId },
    });
    expect(queued.text).toContain("Folio 任务已创建");
    expect(queued.byLabel("新建下一个任务")).toBeDefined();
    await press(queued, "新建下一个任务");
    const nextForm = renderPanel({
      revision: 2,
      params: { canvasDraftId: nextDraft.draftId },
    });
    expect(nextForm.text).toContain("新建 Folio 任务");
    expect(nextForm.text).not.toContain("1 / 1 已入库");
    expect(nextForm.inputs()[0]?.props.value).toBe("第二个任务");
    expect(tabState).toEqual({});
    seedPreflightForActive("panel", {
      cards: [
        cardEval({
          cardId: "crd_B22",
          title: "第二个任务",
          version: 1,
          openNoteCount: 0,
          htmlByteLength: 900_000,
          imageCount: 1,
        }),
      ],
      files: [htmlFile("crd_B22", 1)],
      digest: "dig_second",
    });
    const secondForm = renderPanel({
      revision: 2,
      params: { canvasDraftId: nextDraft.draftId },
    });
    expect(secondForm.byLabel("创建任务并上传").props.disabled).toBe(false);
    rpc.submit.mockImplementationOnce(async (input: Record<string, unknown>) => ({
      state: "ready",
      operation: operation({
        handoffId: "hnd_second",
        clientSubmissionId: input.clientSubmissionId as string,
        title: "第二个任务",
        startState: "started",
        closed: true,
      }),
    }));
    await press(secondForm, "创建任务并上传");
    expect(rpc.submit).toHaveBeenCalledTimes(2);
    expect(rpc.submit.mock.calls[1]?.[0]).toMatchObject({
      createInput: { title: "第二个任务" },
      selections: [{ cardId: "crd_B22", version: 1, includeNotes: false, originalAssetIds: [] }],
    });
    const secondResult = renderPanel({
      revision: 2,
      params: { canvasDraftId: nextDraft.draftId },
    });
    expect(secondResult.text).toContain("第二个任务");
    expect(tabState).toMatchObject({ folioHandoff: { handoffId: "hnd_second" } });
  });

  it("clears only a matching persisted reference for a completed operation and never discards unsettled or unknown states", async () => {
    resetHooks();
    tabState = mergePersistedHandoffSubmission({ other: 1 }, {
      clientSubmissionId: "sub_closed",
      handoffId: "hnd_closed",
    });
    rpc.get.mockResolvedValueOnce({
      state: "ready",
      operation: operation({
        handoffId: "hnd_closed",
        clientSubmissionId: "sub_closed",
        startState: "started",
        closed: true,
      }),
    });
    renderPanel();
    await flush();
    const result = renderPanel();
    expect(tabState).toMatchObject({ folioHandoff: { handoffId: "hnd_closed" } });
    // A different pending tab reference must not be cleared by leaving this result.
    tabState = mergePersistedHandoffSubmission({ other: 1 }, {
      clientSubmissionId: "sub_other",
      handoffId: "hnd_other",
    });
    await press(result, "新建下一个任务");
    expect(tabState).toEqual({
      other: 1,
      folioHandoff: { clientSubmissionId: "sub_other", handoffId: "hnd_other" },
    });

    resetHooks();
    tabState = mergePersistedHandoffSubmission({}, {
      clientSubmissionId: "sub_unknown",
      handoffId: "hnd_unknown",
    });
    rpc.get.mockResolvedValueOnce({
      state: "ready",
      operation: operation({
        handoffId: "hnd_unknown",
        clientSubmissionId: "sub_unknown",
        files: [{ ...htmlFile(), status: "unknown" }],
        startState: "unknown",
        closed: false,
      }),
    });
    renderPanel();
    await flush();
    const unsettled = renderPanel();
    expect(unsettled.find((el) => el.props.accessibilityLabel === "新建下一个任务")).toHaveLength(0);
    expect(unsettled.byLabel("核对原任务附件")).toBeDefined();
  });
});
