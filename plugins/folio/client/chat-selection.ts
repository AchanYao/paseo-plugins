import { shortAgentId } from "./attach-logic.js";
import type { FolioTaskSourceFields } from "./create-logic.js";

export const FOLIO_CHAT_SELECTION_ACTION_ID = "add-folio";
export const FOLIO_CHAT_SELECTION_ACTION_TITLE = "Add Folio";
export const FOLIO_CHAT_SELECTION_ACTION_ICON = "NotebookPen";
export const SELECTION_DRAFT_MAX_ENTRIES = 20;
export const SELECTION_TITLE_MAX_LENGTH = 60;

/**
 * Local optional types aligned with Paseo `client.addChatSelectionAction`
 * (`AchanYao/paseo` commit `08112e2fc`). Published `@getpaseo/plugin@0.22.1`
 * does not export these declarations yet, so the plugin guards at runtime.
 */
export interface FolioChatSelectionAnchorSnapshot {
  readonly renderedText: string;
  readonly occurrence: number;
  readonly rowId?: string;
  readonly prefix?: string;
  readonly suffix?: string;
}

export interface FolioChatSelectionSnapshot {
  readonly text: string;
  readonly role: "user" | "assistant";
  readonly messageId: string | null;
  readonly streamMessageId: string | null;
  readonly rowId: string | null;
  readonly anchor?: FolioChatSelectionAnchorSnapshot;
}

export interface FolioChatSelectionWorkspaceLike {
  readonly id: string;
  readonly hostId?: string;
  readonly name?: string;
  readonly title?: string | null;
  readonly directory: string;
  readonly branch?: string | null;
}

export interface FolioChatSelectionAgentLike {
  readonly id: string;
  readonly title?: string | null;
  readonly background?: boolean;
  readonly archivedAt?: string | null;
  readonly labels?: Readonly<Record<string, string | undefined>>;
}

export interface FolioChatSelectionContext {
  readonly host: {
    readonly id: string;
    readonly label: string;
  };
  readonly workspaceId: string | null;
  readonly workspace: FolioChatSelectionWorkspaceLike | null;
  readonly agentId: string;
  readonly agent: FolioChatSelectionAgentLike | null;
  readonly selection: FolioChatSelectionSnapshot;
}

export interface FolioChatSelectionWorkspaceLayoutLike {
  open(
    target: { panelId: string; params?: Record<string, string | number | undefined> },
    options?: { placement?: { type: "beside" } },
  ): unknown;
}

export interface FolioChatSelectionActionContext extends FolioChatSelectionContext {
  readonly workspaceLayout: FolioChatSelectionWorkspaceLayoutLike | null;
}

export interface FolioChatSelectionActionContribution {
  id: string;
  title: string;
  icon?: string;
  when?: (context: FolioChatSelectionContext) => boolean;
  onSelect(context: FolioChatSelectionActionContext): void | Promise<void>;
}

export interface FolioChatSelectionActionClient {
  addChatSelectionAction?: (contribution: FolioChatSelectionActionContribution) => () => void;
}

export type FolioSelectionSource = {
  hostId?: string;
  hostLabel?: string;
  workspaceId?: string;
  workspaceName?: string;
  workspaceBranch?: string;
  workspaceDirectory?: string;
  agentId: string;
  agentTitle?: string;
  selectionRole: "user" | "assistant";
  selectionMessageId?: string;
};

export type FolioSelectionDraft = {
  draftId: string;
  title: string;
  description: string;
  source: FolioSelectionSource;
  createdAt: number;
};

export interface SelectionDraftStore {
  save(context: FolioChatSelectionContext): FolioSelectionDraft;
  get(draftId: string | undefined): FolioSelectionDraft | null;
  consume(draftId: string | undefined): FolioSelectionDraft | null;
  clear(): void;
  size(): number;
}

function present(value: string | null | undefined): string | undefined {
  const trimmed = (value ?? "").trim();
  return trimmed || undefined;
}

function stripMarkdownPrefixAndInline(rawLine: string): string {
  let line = rawLine.trim();
  // Skip bare code fences and horizontal rules so title falls through to real content.
  if (!line || /^```|^~~~/.test(line) || /^[-*_]{3,}$/.test(line)) {
    return "";
  }
  // Strip stacked block prefixes such as `> - [ ] ` or `## `.
  let previous = "";
  while (line !== previous) {
    previous = line;
    line = line
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s*/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+[.)]\s+/, "")
      .replace(/^\[[ xX]\]\s+/, "")
      .trim();
  }
  line = line
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/^[`*_]+|[`*_]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return line;
}

/** Extracts an editable single-line title draft from selected chat text. */
export function extractSelectionTitleDraft(
  text: string,
  maxLength: number = SELECTION_TITLE_MAX_LENGTH,
): string {
  const lines = text.split(/\r?\n/);
  let cleaned = "";
  for (const rawLine of lines) {
    const candidate = stripMarkdownPrefixAndInline(rawLine);
    if (candidate) {
      cleaned = candidate;
      break;
    }
  }
  if (!cleaned) return "";
  if (cleaned.length <= maxLength) return cleaned;
  if (maxLength <= 1) return "…";
  return `${cleaned.slice(0, maxLength - 1).trimEnd()}…`;
}

let fallbackDraftSeq = 0;

function defaultDraftId(): string {
  fallbackDraftSeq += 1;
  return `sel_${Date.now().toString(36)}_${fallbackDraftSeq.toString(36)}`;
}

/** Bounded in-memory draft store so long selections never bloat persisted workspace tab params. */
export function createSelectionDraftStore(options?: {
  maxEntries?: number;
  makeId?: () => string;
  now?: () => number;
}): SelectionDraftStore {
  const maxEntries = Math.max(1, options?.maxEntries ?? SELECTION_DRAFT_MAX_ENTRIES);
  const makeId = options?.makeId ?? defaultDraftId;
  const now = options?.now ?? (() => Date.now());
  const entries = new Map<string, FolioSelectionDraft>();

  return {
    save(context: FolioChatSelectionContext): FolioSelectionDraft {
      const description = context.selection.text.trim();
      const draftId = makeId();
      const workspaceId = present(context.workspace?.id) ?? present(context.workspaceId);
      const source: FolioSelectionSource = {
        agentId: context.agentId.trim(),
        selectionRole: context.selection.role,
        ...(present(context.host.id) ? { hostId: present(context.host.id) } : {}),
        ...(present(context.host.label) ? { hostLabel: present(context.host.label) } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(present(context.workspace?.name) ?? present(context.workspace?.title)
          ? { workspaceName: present(context.workspace?.name) ?? present(context.workspace?.title) }
          : {}),
        ...(present(context.workspace?.branch) ? { workspaceBranch: present(context.workspace?.branch) } : {}),
        ...(present(context.workspace?.directory)
          ? { workspaceDirectory: present(context.workspace?.directory) }
          : {}),
        ...(present(context.agent?.title) ? { agentTitle: present(context.agent?.title) } : {}),
        ...(present(context.selection.messageId) ?? present(context.selection.streamMessageId)
          ? { selectionMessageId: present(context.selection.messageId) ?? present(context.selection.streamMessageId) }
          : {}),
      };
      const draft: FolioSelectionDraft = {
        draftId,
        title: extractSelectionTitleDraft(description),
        description,
        source,
        createdAt: now(),
      };
      entries.set(draftId, draft);
      while (entries.size > maxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
      }
      return draft;
    },
    get(draftId: string | undefined): FolioSelectionDraft | null {
      const key = present(draftId);
      if (!key) return null;
      return entries.get(key) ?? null;
    },
    consume(draftId: string | undefined): FolioSelectionDraft | null {
      const key = present(draftId);
      if (!key) return null;
      const found = entries.get(key) ?? null;
      if (found) entries.delete(key);
      return found;
    },
    clear(): void {
      entries.clear();
    },
    size(): number {
      return entries.size;
    },
  };
}

export const selectionDraftStore = createSelectionDraftStore();

export function canShowChatSelectionAction(context: FolioChatSelectionContext): boolean {
  return context.selection.text.trim().length > 0 && context.workspace !== null;
}

export function selectionRoleLabel(role: "user" | "assistant"): string {
  return role === "assistant" ? "助手消息" : "用户消息";
}

/** Formats the compact read-only provenance banner shown at the top of the create panel. */
export function formatSelectionSourceBanner(source: FolioSelectionSource): string {
  const sessionLabel = present(source.agentTitle) ?? shortAgentId(source.agentId);
  const roleLabel = selectionRoleLabel(source.selectionRole);
  const workspaceName = present(source.workspaceName) ?? present(source.workspaceId);
  const workspaceBranch = present(source.workspaceBranch);
  const workspaceLabel =
    workspaceName && workspaceBranch ? `${workspaceName}/${workspaceBranch}` : workspaceName || workspaceBranch || "";
  const hostLabel = present(source.hostLabel) ?? present(source.hostId);
  return [sessionLabel, roleLabel, workspaceLabel, hostLabel].filter(Boolean).join(" · ");
}

/** Builds submission source fields strictly from the locked selection snapshot. */
export function selectionSourceFields(
  source: FolioSelectionSource,
  fallbackWorkspace?: {
    id?: string | null;
    name?: string | null;
    title?: string | null;
    branch?: string | null;
    directory?: string | null;
  } | null,
): FolioTaskSourceFields {
  const sameWorkspace =
    !source.workspaceId || !fallbackWorkspace?.id || source.workspaceId === fallbackWorkspace.id;
  const fallback = sameWorkspace ? fallbackWorkspace : null;
  return {
    hostId: present(source.hostId),
    hostLabel: present(source.hostLabel),
    workspaceId: present(source.workspaceId) ?? present(fallback?.id),
    workspaceName: present(source.workspaceName) ?? present(fallback?.name) ?? present(fallback?.title),
    workspaceBranch: present(source.workspaceBranch) ?? present(fallback?.branch),
    workspacePath: present(source.workspaceDirectory) ?? present(fallback?.directory),
    agentId: present(source.agentId),
    agentTitle: present(source.agentTitle),
    selectionRole: source.selectionRole,
    selectionMessageId: present(source.selectionMessageId),
  };
}

/**
 * Registers the official Paseo chat selection action (`Add Folio`) with runtime feature
 * detection so older Paseo builds and native mobile apps load without error.
 */
export function registerFolioChatSelectionAction(
  client: FolioChatSelectionActionClient,
  store: SelectionDraftStore,
): () => void {
  const maybeAdd = client.addChatSelectionAction;
  if (typeof maybeAdd !== "function") {
    return () => {};
  }
  return maybeAdd.call(client, {
    id: FOLIO_CHAT_SELECTION_ACTION_ID,
    title: FOLIO_CHAT_SELECTION_ACTION_TITLE,
    icon: FOLIO_CHAT_SELECTION_ACTION_ICON,
    when: canShowChatSelectionAction,
    onSelect(context) {
      if (!context.workspaceLayout) {
        throw new Error("当前划词消息所在工作区不可用，无法打开新建 Folio 任务侧栏。");
      }
      if (context.selection.text.trim().length === 0) {
        throw new Error("选区内容为空，无法创建任务草稿。");
      }
      const draft = store.save(context);
      return context.workspaceLayout.open(
        { panelId: "create-task", params: { draftId: draft.draftId } },
        { placement: { type: "beside" } },
      ) as void | Promise<void>;
    },
  });
}
