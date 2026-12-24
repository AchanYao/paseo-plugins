import type { FolioTaskCommentItem, FolioTaskCommentKind, FolioTaskDetail } from "../shared/contract.js";

export type TaskActionTab = "comment" | "edit" | "close";

export const TASK_PRIORITY_OPTIONS = [
  { value: "none", label: "不指定" },
  { value: "low", label: "低" },
  { value: "medium", label: "普通" },
  { value: "high", label: "高" },
  { value: "urgent", label: "紧急" },
] as const;

export const TASK_COMMENT_KIND_OPTIONS: ReadonlyArray<{ value: FolioTaskCommentKind; label: string }> = [
  { value: "note", label: "备注" },
  { value: "question", label: "疑问" },
  { value: "change_request", label: "变更" },
  { value: "review", label: "评审" },
];

export const COMMENT_KIND_LABELS: Readonly<Record<string, string>> = {
  note: "备注",
  question: "疑问",
  change_request: "变更",
  decision: "决策",
  review: "评审",
  handoff: "交接",
};

export function commentKindLabel(kind: string): string {
  const key = kind.trim().toLowerCase();
  return COMMENT_KIND_LABELS[key] ?? (kind.trim() || "备注");
}

export function normalizePriorityValue(priority: string | null | undefined): string {
  const normalized = (priority ?? "").trim().toLowerCase();
  if (!normalized) return "none";
  return TASK_PRIORITY_OPTIONS.some((item) => item.value === normalized) ? normalized : "none";
}

export function isTaskClosable(status: string): boolean {
  return status.trim().toLowerCase() !== "closed";
}

export function recentTaskComments(
  comments: readonly FolioTaskCommentItem[],
  limit = 5,
): FolioTaskCommentItem[] {
  if (comments.length === 0 || limit <= 0) return [];
  const sorted = comments.slice().sort((a, b) => {
    if (a.seq !== b.seq) return b.seq - a.seq;
    return b.createdAt.localeCompare(a.createdAt);
  });
  return sorted.slice(0, limit);
}

export function commentPreviewText(comment: Pick<FolioTaskCommentItem, "summary" | "body">, maxChars = 160): string {
  const raw = (comment.body || comment.summary || "").replace(/\r\n/g, "\n").trim();
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function validateCommentDraft(body: string): { ok: true; body: string } | { ok: false; message: string } {
  const trimmed = body.trim();
  if (!trimmed) return { ok: false, message: "请输入评论内容。" };
  if (trimmed.length > 20_000) return { ok: false, message: "评论内容不能超过 20000 字。" };
  return { ok: true, body: trimmed };
}

export type TaskEditDraft = {
  title: string;
  description: string;
  acceptanceCriteria: string;
  nextAction: string;
  priority: string;
};

export function editDraftFromDetail(detail: Pick<FolioTaskDetail, "title" | "description" | "acceptanceCriteria" | "nextAction" | "priority">): TaskEditDraft {
  return {
    title: detail.title,
    description: detail.description,
    acceptanceCriteria: detail.acceptanceCriteria,
    nextAction: detail.nextAction,
    priority: normalizePriorityValue(detail.priority),
  };
}

export function buildTaskEditPatch(
  draft: TaskEditDraft,
  initial: TaskEditDraft,
):
  | {
      ok: true;
      patch: {
        title?: string;
        description?: string;
        acceptanceCriteria?: string;
        nextAction?: string;
        priority?: string;
      };
    }
  | { ok: false; message: string } {
  const title = draft.title.trim();
  if (!title) return { ok: false, message: "任务标题不能为空。" };
  if (title.length > 160) return { ok: false, message: "任务标题不能超过 160 字。" };
  const description = draft.description.trim();
  if (description.length > 20_000) return { ok: false, message: "任务描述不能超过 20000 字。" };
  const acceptanceCriteria = draft.acceptanceCriteria.trim();
  if (acceptanceCriteria.length > 4_000) return { ok: false, message: "验收标准不能超过 4000 字。" };
  const nextAction = draft.nextAction.trim();
  if (nextAction.length > 500) return { ok: false, message: "下一步说明不能超过 500 字。" };

  const patch: {
    title?: string;
    description?: string;
    acceptanceCriteria?: string;
    nextAction?: string;
    priority?: string;
  } = {};
  if (title !== initial.title.trim()) patch.title = title;
  if (description !== initial.description.trim()) patch.description = description;
  if (acceptanceCriteria !== initial.acceptanceCriteria.trim()) patch.acceptanceCriteria = acceptanceCriteria;
  if (nextAction !== initial.nextAction.trim()) patch.nextAction = nextAction;
  const priority = normalizePriorityValue(draft.priority);
  if (priority !== normalizePriorityValue(initial.priority)) patch.priority = priority;

  if (Object.keys(patch).length === 0) {
    return { ok: false, message: "没有需要保存的修改。" };
  }
  return { ok: true, patch };
}

export function validateCloseDraft(reason: string): { ok: true; reason: string } | { ok: false; message: string } {
  const trimmed = reason.trim();
  if (!trimmed) return { ok: false, message: "请填写关闭原因。" };
  if (trimmed.length > 2_000) return { ok: false, message: "关闭原因不能超过 2000 字。" };
  return { ok: true, reason: trimmed };
}
