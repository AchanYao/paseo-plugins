import {
  CANVAS_HANDOFF_LAUNCH_DRAFT_TTL_MS,
  CANVAS_HANDOFF_LAUNCH_MAX_ENTRIES,
  canvasHandoffLaunchDraftSchema,
  canvasHandoffLaunchSourceSchema,
  type CanvasHandoffLaunchCard,
  type CanvasHandoffLaunchDraft,
  type CanvasHandoffLaunchSource,
} from "../shared/handoff.js";

export interface HandoffLaunchStore {
  /** One-shot launch draft produced by a Canvas/Review "交给 Folio" press. */
  save(input: { source: CanvasHandoffLaunchSource; card: CanvasHandoffLaunchCard; storageGeneration: string }): CanvasHandoffLaunchDraft;
  /** Peek without consuming. */
  get(draftId: string | undefined): CanvasHandoffLaunchDraft | null;
  /** One-use: returns and removes the draft so a later open without params cannot reuse it. */
  consume(draftId: string | undefined): CanvasHandoffLaunchDraft | null;
  clear(): void;
  size(): number;
}

function present(value: string | null | undefined): string | undefined {
  const trimmed = (value ?? "").trim();
  return trimmed || undefined;
}

function normalizeSource(source: CanvasHandoffLaunchSource): CanvasHandoffLaunchSource {
  return {
    hostId: source.hostId.trim(),
    hostLabel: present(source.hostLabel),
    workspaceId: source.workspaceId.trim(),
    workspaceName: present(source.workspaceName),
    workspaceBranch: present(source.workspaceBranch),
    workspaceDirectory: present(source.workspaceDirectory),
    agentId: source.agentId.trim(),
    agentTitle: present(source.agentTitle),
  };
}

function normalizeCard(card: CanvasHandoffLaunchCard): CanvasHandoffLaunchCard {
  return {
    cardId: card.cardId.trim(),
    title: card.title.trim(),
    version: card.version,
  };
}

function defaultDraftId(): string {
  const random = Math.random().toString(36).slice(2, 10);
  return `hnd_${Date.now().toString(36)}_${random}`;
}

export function createHandoffLaunchStore(options?: {
  maxEntries?: number;
  ttlMs?: number;
  now?: () => number;
  nextDraftId?: () => string;
}): HandoffLaunchStore {
  const maxEntries = options?.maxEntries ?? CANVAS_HANDOFF_LAUNCH_MAX_ENTRIES;
  const ttlMs = options?.ttlMs ?? CANVAS_HANDOFF_LAUNCH_DRAFT_TTL_MS;
  const now = options?.now ?? (() => Date.now());
  const nextDraftId = options?.nextDraftId ?? defaultDraftId;
  const drafts = new Map<string, CanvasHandoffLaunchDraft>();

  const prune = () => {
    const cutoff = now() - ttlMs;
    for (const [id, draft] of drafts) {
      if (draft.createdAt < cutoff) drafts.delete(id);
    }
    // Map preserves insertion order; evict oldest first when over capacity.
    while (drafts.size > maxEntries) {
      const oldest = drafts.keys().next().value;
      if (oldest === undefined) break;
      drafts.delete(oldest);
    }
  };

  return {
    save(input) {
      prune();
      const source = canvasHandoffLaunchSourceSchema.parse(normalizeSource(input.source));
      const card = normalizeCard(input.card);
      if (!card.cardId || !card.title) {
        throw new Error("画布交接草稿缺少卡标识或标题。");
      }
      if (!Number.isInteger(card.version) || card.version < 1) {
        throw new Error("画布交接草稿版本号无效。");
      }
      let draftId = nextDraftId();
      while (drafts.has(draftId)) draftId = nextDraftId();
      const draft = canvasHandoffLaunchDraftSchema.parse({
        draftId,
        source,
        card,
        storageGeneration: input.storageGeneration,
        createdAt: now(),
      });
      drafts.set(draftId, draft);
      prune();
      return draft;
    },
    get(draftId) {
      if (!draftId) return null;
      prune();
      return drafts.get(draftId) ?? null;
    },
    consume(draftId) {
      if (!draftId) return null;
      prune();
      const draft = drafts.get(draftId) ?? null;
      if (draft) drafts.delete(draftId);
      return draft;
    },
    clear() {
      drafts.clear();
    },
    size() {
      prune();
      return drafts.size;
    },
  };
}

/** Client-local, memory-only launch map for one-shot Canvas → create-panel handoffs. */
export const handoffLaunchStore = createHandoffLaunchStore();
