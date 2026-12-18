export const PRIORITY_OPTIONS = [
  { value: "", label: "不指定" },
  { value: "low", label: "低" },
  { value: "medium", label: "普通" },
  { value: "high", label: "高" },
  { value: "urgent", label: "紧急" },
] as const;

export function parseSlashArgs(args: string): { kind: "open-panel" } | { kind: "create"; title: string } {
  const title = args.trim();
  return title ? { kind: "create", title } : { kind: "open-panel" };
}

export function validateCreateDraft(input: {
  title: string;
  projectId: string;
  description: string;
  acceptanceCriteria: string;
  priority: string;
  templateId: string;
  autoStart: boolean;
}):
  | {
      ok: true;
      values: {
        title: string;
        projectId: string;
        description: string;
        acceptanceCriteria: string;
        priority: string;
        templateId: string;
        autoStart: boolean;
      };
    }
  | { ok: false; message: string } {
  const title = input.title.trim();
  if (!title) return { ok: false, message: "请填写任务标题。" };
  if (title.length > 160) return { ok: false, message: "标题不能超过 160 字。" };
  const projectId = input.projectId.trim();
  if (!projectId) return { ok: false, message: "请选择一个项目。" };
  return {
    ok: true,
    values: {
      title,
      projectId,
      description: input.description.trim(),
      acceptanceCriteria: input.acceptanceCriteria.trim(),
      priority: input.priority.trim(),
      templateId: input.templateId.trim(),
      autoStart: input.autoStart,
    },
  };
}

type LayoutTabLike = {
  id: string;
  panelId: string;
  params: Readonly<Record<string, string | number>>;
};

type LayoutPaneLike = {
  activeTabId: string | null;
};

/** Prefer an agent tab active in a pane; fall back to any open agent tab in the workspace. */
export function findConversationAgentId(input: {
  tabs: readonly LayoutTabLike[];
  panes: readonly LayoutPaneLike[];
}): string | null {
  const agentOf = (tab: LayoutTabLike): string | null => {
    if (tab.panelId !== "paseo/agent") return null;
    const value = tab.params.agentId;
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed || null;
  };
  const byId = new Map(input.tabs.map((tab) => [tab.id, tab]));
  for (const pane of input.panes) {
    if (!pane.activeTabId) continue;
    const tab = byId.get(pane.activeTabId);
    const agentId = tab ? agentOf(tab) : null;
    if (agentId) return agentId;
  }
  for (const tab of input.tabs) {
    const agentId = agentOf(tab);
    if (agentId) return agentId;
  }
  return null;
}
