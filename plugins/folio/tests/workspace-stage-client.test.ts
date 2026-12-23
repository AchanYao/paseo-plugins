import { describe, expect, it, vi } from "vitest";
import { folioMessages } from "../client/i18n.js";
import {
  classifyWorkspaceBadgeTone,
  formatWorkspaceBadgePresentation,
  type WorkspaceBadgeTranslator,
} from "../client/workspace-stage-logic.js";
import {
  createHeaderButtonSync,
  createWorkspaceStatesStore,
} from "../client/workspace-states-store.js";
import type { FolioWorkspaceStateEntry } from "../shared/workspace-states.js";

function makeEntry(overrides: Partial<FolioWorkspaceStateEntry> = {}): FolioWorkspaceStateEntry {
  return {
    workspaceId: "wks_1",
    taskId: "tsk_1",
    taskTitle: "示例任务",
    status: "in_progress",
    workflowState: "running",
    stageName: "实现与自测",
    stageKind: "agent",
    attentionReason: "",
    tone: "info",
    showBadge: true,
    folioState: "ready",
    folioMessage: "",
    siteUrl: "http://127.0.0.1:47321",
    siteError: "",
    taskUrl: "http://127.0.0.1:47321/tasks/tsk_1",
    sourceArchived: false,
    updatedAt: "2026-12-23T05:00:00.000Z",
    ...overrides,
  };
}

function lookupResource(resources: Record<string, unknown>, key: string): string {
  const parts = key.split(".");
  let current: unknown = resources;
  for (const part of parts) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return key;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "string" ? current : key;
}

function makeTranslator(locale: "en" | "zh-CN"): { t: WorkspaceBadgeTranslator } {
  const resource = folioMessages.resources[locale] as Record<string, unknown>;
  const render = (key: string, options?: Record<string, string>) => {
    const template = lookupResource(resource, key);
    if (!options) return template;
    return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
      options[name] !== undefined ? options[name] : `{{${name}}}`,
    );
  };
  return {
    t: {
      text: (key) => render(key),
      stageWithState: (stage, state) => render("badge.stageWithState", { stage, state }),
    },
  };
}

describe("classifyWorkspaceBadgeTone", () => {
  it("maps danger, warning, info, and muted states consistently", () => {
    expect(classifyWorkspaceBadgeTone({ status: "in_progress", workflowState: "failed", attentionReason: "" })).toBe("danger");
    expect(classifyWorkspaceBadgeTone({ status: "blocked", workflowState: "running", attentionReason: "" })).toBe("danger");
    expect(classifyWorkspaceBadgeTone({ status: "in_progress", workflowState: "running", attentionReason: "permission" })).toBe("danger");
    expect(classifyWorkspaceBadgeTone({ status: "in_progress", workflowState: "running", attentionReason: "workflow_failed" })).toBe("danger");

    expect(classifyWorkspaceBadgeTone({ status: "in_progress", workflowState: "waiting_human", attentionReason: "" })).toBe("warning");
    expect(classifyWorkspaceBadgeTone({ status: "in_progress", workflowState: "awaiting_delivery", attentionReason: "" })).toBe("warning");
    expect(classifyWorkspaceBadgeTone({ status: "awaiting_review", workflowState: "running", attentionReason: "" })).toBe("warning");
    expect(classifyWorkspaceBadgeTone({ status: "in_progress", workflowState: "running", attentionReason: "needs_check" })).toBe("warning");

    expect(classifyWorkspaceBadgeTone({ status: "in_progress", workflowState: "running", attentionReason: "" })).toBe("info");
    expect(classifyWorkspaceBadgeTone({ status: "in_progress", workflowState: "waiting_timer", attentionReason: "" })).toBe("muted");
    expect(classifyWorkspaceBadgeTone({ status: "in_progress", workflowState: "waiting_slot", attentionReason: "" })).toBe("muted");
    expect(classifyWorkspaceBadgeTone({ status: "in_progress", workflowState: "waiting_dependencies", attentionReason: "" })).toBe("muted");
    expect(classifyWorkspaceBadgeTone({ status: "ready", workflowState: "idle", attentionReason: "" })).toBe("muted");
  });
});

describe("formatWorkspaceBadgePresentation", () => {
  it("returns null when showBadge is false or entry is absent", () => {
    const { t } = makeTranslator("zh-CN");
    expect(formatWorkspaceBadgePresentation(undefined, t)).toBeNull();
    expect(formatWorkspaceBadgePresentation(makeEntry({ showBadge: false }), t)).toBeNull();
  });

  it("renders localized labels in both zh-CN and en while preserving custom stage names", () => {
    const zh = makeTranslator("zh-CN");
    const en = makeTranslator("en");

    const waitingHuman = makeEntry({
      stageName: "独立审查",
      stageKind: "human_only",
      workflowState: "waiting_human",
      attentionReason: "awaiting_review",
      tone: "warning",
    });
    expect(formatWorkspaceBadgePresentation(waitingHuman, zh.t)).toMatchObject({
      label: "独立审查 · 待人工审核",
      tone: "warning",
      icon: "AlertTriangle",
    });
    expect(formatWorkspaceBadgePresentation(waitingHuman, en.t)).toMatchObject({
      label: "独立审查 · Human review",
      tone: "warning",
      icon: "AlertTriangle",
    });

    const timer = makeEntry({
      stageName: "冷却",
      workflowState: "waiting_timer",
      tone: "muted",
    });
    expect(formatWorkspaceBadgePresentation(timer, zh.t)).toMatchObject({
      label: "冷却 · 定时等待",
      tone: "muted",
      icon: "Clock",
    });
    expect(formatWorkspaceBadgePresentation(timer, en.t)).toMatchObject({
      label: "冷却 · Timer wait",
      tone: "muted",
      icon: "Clock",
    });

    // Old Folio without stageName falls back to localized workflowState.
    const oldFolio = makeEntry({
      stageName: "",
      workflowState: "running",
      tone: "info",
    });
    expect(formatWorkspaceBadgePresentation(oldFolio, zh.t)?.label).toBe("运行中");
    expect(formatWorkspaceBadgePresentation(oldFolio, en.t)?.label).toBe("Running");

    const permission = makeEntry({
      stageName: "实现与自测",
      attentionReason: "permission",
      tone: "danger",
    });
    expect(formatWorkspaceBadgePresentation(permission, zh.t)?.tone).toBe("danger");
    expect(formatWorkspaceBadgePresentation(permission, zh.t)?.icon).toBe("AlertCircle");

    // I2: status=blocked / status=awaiting_review must stay aligned with tone when workflowState=running.
    const blockedStatus = makeEntry({
      stageName: "实现",
      status: "blocked",
      workflowState: "running",
      attentionReason: "",
    });
    expect(formatWorkspaceBadgePresentation(blockedStatus, zh.t)).toMatchObject({
      label: "实现 · 受阻",
      tone: "danger",
      icon: "AlertCircle",
    });
    expect(formatWorkspaceBadgePresentation(blockedStatus, en.t)).toMatchObject({
      label: "实现 · Blocked",
      tone: "danger",
      icon: "AlertCircle",
    });

    const reviewStatus = makeEntry({
      stageName: "评审",
      status: "awaiting_review",
      workflowState: "running",
      attentionReason: "",
    });
    expect(formatWorkspaceBadgePresentation(reviewStatus, zh.t)).toMatchObject({
      label: "评审 · 待验收",
      tone: "warning",
      icon: "AlertTriangle",
    });
    expect(formatWorkspaceBadgePresentation(reviewStatus, en.t)).toMatchObject({
      label: "评审 · In review",
      tone: "warning",
      icon: "AlertTriangle",
    });
  });
});

describe("createWorkspaceStatesStore & createHeaderButtonSync", () => {
  it("shares a single snapshot and notifies listeners on updates", () => {
    const store = createWorkspaceStatesStore();
    const listener = vi.fn();
    const unsub = store.subscribe(listener);

    expect(store.getWorkspaceState("wks_1")).toBeUndefined();
    store.apply({
      siteUrl: "http://127.0.0.1:47321",
      siteError: "",
      folioState: "ready",
      folioMessage: "",
      items: [makeEntry()],
      updatedAt: "2026-12-23T05:00:00.000Z",
    });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getWorkspaceState("wks_1")?.taskId).toBe("tsk_1");
    expect(store.getWorkspaceState("wks_plain")).toBeUndefined();

    unsub();
    store.apply({
      siteUrl: "",
      siteError: "",
      folioState: "idle",
      folioMessage: "",
      items: [],
      updatedAt: "2026-12-23T05:01:00.000Z",
    });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("registers header buttons only for Folio workspaces, opens valid task URL, rejects invalid URL, and cleans up", async () => {
    const registered = new Map<string, { remove: ReturnType<typeof vi.fn>; onPress: () => void | Promise<void> }>();
    const addHeaderButton = vi.fn((contribution) => {
      const remove = vi.fn();
      const record = {
        remove,
        onPress: contribution.button.behavior.onPress as () => void | Promise<void>,
      };
      registered.set(contribution.workspaceId, record);
      return { update: vi.fn(), remove };
    });
    const openUrl = vi.fn(async () => {});

    const sync = createHeaderButtonSync({
      addHeaderButton,
      openUrl,
      formatError: (kind, detail) => `${kind}:${detail}`,
    });

    sync.apply([
      makeEntry({ workspaceId: "wks_valid", taskId: "tsk_1", taskUrl: "http://127.0.0.1:47321/tasks/tsk_1" }),
      makeEntry({ workspaceId: "wks_invalid", taskId: "tsk_2", siteUrl: "", siteError: "Folio 地址不能为空。", taskUrl: "" }),
    ]);

    expect(Array.from(registered.keys()).sort()).toEqual(["wks_invalid", "wks_valid"]);

    await registered.get("wks_valid")!.onPress();
    expect(openUrl).toHaveBeenCalledWith("http://127.0.0.1:47321/tasks/tsk_1");

    await expect(registered.get("wks_invalid")!.onPress()).rejects.toThrow("unconfigured:Folio 地址不能为空。");

    // Removing wks_valid removes its registration while keeping wks_invalid.
    sync.apply([makeEntry({ workspaceId: "wks_invalid", taskId: "tsk_2", siteUrl: "", siteError: "Folio 地址不能为空。", taskUrl: "" })]);
    expect(registered.get("wks_valid")!.remove).toHaveBeenCalledTimes(1);
    expect(registered.get("wks_invalid")!.remove).not.toHaveBeenCalled();

    sync.dispose();
    expect(registered.get("wks_invalid")!.remove).toHaveBeenCalledTimes(1);
  });
});
