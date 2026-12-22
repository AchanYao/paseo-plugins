import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  MAX_CONTACT_NAME_CHARS,
  MAX_MESSAGE_TEXT_CHARS,
  MAX_RENDER_MESSAGES,
  type ChatCardAvatarPresetId,
  type ChatCardMessage,
} from "../shared/contract.js";
import { displayNameForModel, resolveAvatarPresetId } from "../shared/logic.js";

export interface TimelineEntryLike {
  seqStart?: number;
  seqEnd?: number;
  timestamp?: string | number | Date | null;
  item?: unknown;
}

const MAX_FETCH_PAGES = 20;
const INITIAL_PAGE_LIMIT = 150;

function parseTimestampMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function clampText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= MAX_MESSAGE_TEXT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_MESSAGE_TEXT_CHARS - 1)}…`;
}

/**
 * Convert raw Paseo timeline entries into clean user/assistant chat messages,
 * skipping reasoning, tool_call, todo, error, notification, compaction, plugin, and system noise.
 */
export function extractChatMessagesFromTimeline(
  entries: readonly TimelineEntryLike[],
): ChatCardMessage[] {
  const out: ChatCardMessage[] = [];
  const usedIds = new Set<string>();

  const nextUniqueId = (base: string): string => {
    const sanitized = base.slice(0, 180) || `msg-${out.length}`;
    if (!usedIds.has(sanitized)) {
      usedIds.add(sanitized);
      return sanitized;
    }
    let suffix = 2;
    while (usedIds.has(`${sanitized}-${suffix}`)) {
      suffix += 1;
    }
    const candidate = `${sanitized}-${suffix}`;
    usedIds.add(candidate);
    return candidate;
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || typeof entry !== "object") continue;
    const item = entry.item;
    if (!item || typeof item !== "object") continue;

    const record = item as Record<string, unknown>;
    const type = typeof record.type === "string" ? record.type : "";
    if (type !== "user_message" && type !== "assistant_message") {
      continue;
    }

    const side = type === "user_message" ? "me" : "them";
    const rawText = typeof record.text === "string" ? record.text.trim() : "";
    const images = Array.isArray(record.images) ? record.images : [];

    let body = rawText;
    if (side === "me" && images.length > 0) {
      const tag = images.length > 1 ? `[图片 ×${images.length}]` : "[图片]";
      body = body ? `${body}\n${tag}` : tag;
    }

    if (!body || body.startsWith("<system")) {
      continue;
    }

    const rawId =
      (typeof record.messageId === "string" && record.messageId.trim()) ||
      (typeof record.clientMessageId === "string" && record.clientMessageId.trim()) ||
      `${side === "me" ? "u" : "a"}-${entry.seqStart ?? i}`;

    out.push({
      id: nextUniqueId(rawId),
      side,
      text: clampText(body),
      at: parseTimestampMs(entry.timestamp),
    });
  }

  return out;
}

export interface AgentConversationSnapshot {
  agentId: string;
  contactName: string;
  model: string;
  provider: string;
  avatarPresetId: ChatCardAvatarPresetId;
  messages: ChatCardMessage[];
  truncated: boolean;
}

function readAgentMeta(agent: unknown): {
  title: string;
  model: string;
  provider: string;
} {
  if (!agent || typeof agent !== "object") {
    return { title: "", model: "", provider: "" };
  }
  const rec = agent as Record<string, unknown>;
  const runtimeInfo =
    rec.runtimeInfo && typeof rec.runtimeInfo === "object"
      ? (rec.runtimeInfo as Record<string, unknown>)
      : null;
  const title = typeof rec.title === "string" ? rec.title.trim() : "";
  const provider = typeof rec.provider === "string" ? rec.provider.trim() : "";
  const model =
    (typeof runtimeInfo?.model === "string" && runtimeInfo.model.trim()) ||
    (typeof rec.model === "string" && rec.model.trim()) ||
    "";
  return { title, model, provider };
}

/**
 * Fetch an agent's projected timeline via Paseo server SDK and return clean chat turns + metadata.
 */
export async function fetchAgentConversation(
  paseo: PluginHandlerContext["paseo"],
  agentId: string,
): Promise<AgentConversationSnapshot> {
  const handle = paseo.agents.ref(agentId);

  const loadOnce = async (): Promise<{
    entries: TimelineEntryLike[];
    agentSnapshot: unknown;
    truncated: boolean;
  }> => {
    const pages: TimelineEntryLike[][] = [];
    let cursor: { epoch: string; seq: number } | undefined;
    let epoch: string | undefined;
    let pageLimit = INITIAL_PAGE_LIMIT;
    let collectedMessages = 0;
    let agentSnapshot: unknown = handle.current();
    let truncated = false;

    for (let pageCount = 0; pageCount < MAX_FETCH_PAGES; pageCount++) {
      let page;
      try {
        page = await handle.timeline.refetch({
          direction: cursor ? "before" : "tail",
          ...(cursor ? { cursor } : {}),
          limit: pageLimit,
          projection: "projected",
        });
      } catch (err) {
        if (
          err instanceof Error &&
          err.message === "Logical message too large" &&
          pageLimit > 1
        ) {
          pageLimit = Math.max(1, Math.floor(pageLimit / 2));
          pageCount -= 1;
          continue;
        }
        throw err;
      }

      if (page.agent) {
        agentSnapshot = page.agent;
      }

      if (
        (cursor && (page.reset || page.staleCursor || page.gap)) ||
        (epoch !== undefined && page.epoch !== epoch)
      ) {
        throw new TimelineEpochChangedError();
      }
      epoch = page.epoch;

      const entries = Array.isArray(page.entries) ? page.entries : [];
      pages.push(entries);
      collectedMessages += extractChatMessagesFromTimeline(entries).length;

      if (!page.hasOlder) {
        break;
      }

      if (collectedMessages >= MAX_RENDER_MESSAGES || pageCount === MAX_FETCH_PAGES - 1) {
        truncated = true;
        break;
      }

      const start = page.startCursor;
      if (
        !start ||
        start.epoch !== page.epoch ||
        !Number.isSafeInteger(start.seq) ||
        start.seq <= 0 ||
        (cursor && start.seq >= cursor.seq)
      ) {
        truncated = true;
        break;
      }
      cursor = start;
    }

    return {
      entries: pages.reverse().flat(),
      agentSnapshot,
      truncated,
    };
  };

  let loaded;
  try {
    loaded = await loadOnce();
  } catch (err) {
    if (err instanceof TimelineEpochChangedError) {
      loaded = await loadOnce();
    } else {
      throw err;
    }
  }

  let agentSnapshot = loaded.agentSnapshot;
  if (!agentSnapshot && typeof handle.refresh === "function") {
    try {
      const refreshed = await handle.refresh();
      if (refreshed?.agent) {
        agentSnapshot = refreshed.agent;
      }
    } catch {
      // Metadata refresh is best-effort; messages are still usable.
    }
  }

  const allMessages = extractChatMessagesFromTimeline(loaded.entries);
  const clipped =
    allMessages.length > MAX_RENDER_MESSAGES
      ? allMessages.slice(-MAX_RENDER_MESSAGES)
      : allMessages;
  const truncated = loaded.truncated || allMessages.length > MAX_RENDER_MESSAGES;

  const meta = readAgentMeta(agentSnapshot);
  const avatarPresetId = resolveAvatarPresetId(meta.model || meta.provider, "claude");
  const rawContactName = meta.title || displayNameForModel(meta.model, meta.provider, "助手");
  const contactName =
    rawContactName.length > MAX_CONTACT_NAME_CHARS
      ? `${rawContactName.slice(0, MAX_CONTACT_NAME_CHARS - 1)}…`
      : rawContactName;

  return {
    agentId,
    contactName,
    model: meta.model,
    provider: meta.provider,
    avatarPresetId,
    messages: clipped,
    truncated,
  };
}

class TimelineEpochChangedError extends Error {
  constructor() {
    super("Timeline changed while reading history");
  }
}
