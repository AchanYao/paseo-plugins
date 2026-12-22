export type FolioTaskSourceFields = {
  workspacePath?: string;
  agentId?: string;
  agentTitle?: string;
  hostId?: string;
  hostLabel?: string;
  workspaceId?: string;
  workspaceName?: string;
  workspaceBranch?: string;
};

type AgentLike = { id: string; hostId?: string; title?: string | null };
type WorkspaceLike = {
  id: string;
  hostId?: string;
  name?: string;
  title?: string | null;
  directory: string;
  branch?: string | null;
};

function present(value: string | null | undefined): string | undefined {
  const trimmed = (value ?? "").trim();
  return trimmed || undefined;
}

export function slashSourceFields(input: { agent: AgentLike; workspace: WorkspaceLike }): FolioTaskSourceFields {
  return {
    workspacePath: present(input.workspace.directory),
    agentId: present(input.agent.id),
    agentTitle: present(input.agent.title),
    hostId: present(input.agent.hostId) ?? present(input.workspace.hostId),
    workspaceId: present(input.workspace.id),
    workspaceName: present(input.workspace.name) ?? present(input.workspace.title),
    workspaceBranch: present(input.workspace.branch),
  };
}

export function panelSourceFields(input: {
  host: { id: string; label: string };
  workspace: WorkspaceLike | null | undefined;
  conversationAgentId?: string | null;
  agentTitle?: string | null;
}): FolioTaskSourceFields {
  const agentId = present(input.conversationAgentId);
  return {
    workspacePath: present(input.workspace?.directory),
    agentId,
    agentTitle: agentId ? present(input.agentTitle) : undefined,
    hostId: present(input.host.id),
    hostLabel: present(input.host.label),
    workspaceId: present(input.workspace?.id),
    workspaceName: present(input.workspace?.name) ?? present(input.workspace?.title),
    workspaceBranch: present(input.workspace?.branch),
  };
}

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
  params: Readonly<Record<string, string | number | undefined>>;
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
