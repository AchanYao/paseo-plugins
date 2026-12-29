import type { PluginTheme } from "@getpaseo/plugin";
import type { SandboxBadgeItem, SandboxThemeTokens } from "../../shared/canvas/bridge.js";
import {
  ASSET_CHUNK_MAX_BASE64_CHARS,
  ASSET_ID_REGEX,
  type CanvasAnnotation,
  type CanvasCardDetail,
  type DecisionChoice,
} from "../../shared/canvas/contract.js";

const HTML_MEDIA_TAG_RE = /<(?:video|audio)\b/i;
const DATA_CANVAS_ASSET_ATTR_RE = /data-canvas-asset=["'](ast_[a-f0-9]{12})["']/gi;
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function extractReferencedAssetIds(html: string): string[] {
  if (!html) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  DATA_CANVAS_ASSET_ATTR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DATA_CANVAS_ASSET_ATTR_RE.exec(html)) !== null) {
    const id = match[1];
    if (id && ASSET_ID_REGEX.test(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function encodeBase64Pure(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  if (len === 0) return "";
  const parts: string[] = [];
  // Build in bounded segments to avoid excessive string concatenation churn on large images.
  const segmentBytes = 24 * 1024;
  for (let start = 0; start < len; start += segmentBytes) {
    const end = Math.min(len, start + segmentBytes);
    let out = "";
    let i = start;
    while (i + 2 < end) {
      const triple = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
      out +=
        BASE64_ALPHABET[(triple >>> 18) & 63]! +
        BASE64_ALPHABET[(triple >>> 12) & 63]! +
        BASE64_ALPHABET[(triple >>> 6) & 63]! +
        BASE64_ALPHABET[triple & 63]!;
      i += 3;
    }
    const rem = end - i;
    if (rem === 1) {
      const b0 = bytes[i]!;
      out +=
        BASE64_ALPHABET[(b0 >>> 2) & 63]! +
        BASE64_ALPHABET[(b0 << 4) & 63]! +
        "==";
    } else if (rem === 2) {
      const pair = (bytes[i]! << 8) | bytes[i + 1]!;
      out +=
        BASE64_ALPHABET[(pair >>> 10) & 63]! +
        BASE64_ALPHABET[(pair >>> 4) & 63]! +
        BASE64_ALPHABET[(pair << 2) & 63]! +
        "=";
    }
    parts.push(out);
  }
  return parts.join("");
}

/**
 * Splits raw binary image bytes into standalone base64 chunks, each strictly within
 * `maxChunkBase64Chars` (default 1 MiB) so postMessage stays well below Paseo's 4 MB cap.
 */
export function bytesToBase64Chunks(
  bytes: Uint8Array,
  maxChunkBase64Chars: number = ASSET_CHUNK_MAX_BASE64_CHARS,
): string[] {
  if (bytes.byteLength === 0) return [];
  const safeMaxChars = Math.max(4, Math.floor(maxChunkBase64Chars / 4) * 4);
  const maxRawBytes = Math.max(3, Math.floor(safeMaxChars / 4) * 3);
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += maxRawBytes) {
    const end = Math.min(bytes.byteLength, offset + maxRawBytes);
    chunks.push(encodeBase64Pure(bytes.subarray(offset, end)));
  }
  return chunks;
}

export function hasHtmlMediaElements(html: string): boolean {
  return HTML_MEDIA_TAG_RE.test(html);
}

export function resolveDraftAnnotationComment(input: {
  text: string;
  tag?: string;
  timecodeLabel?: string;
  decisionChoice?: DecisionChoice;
}): string {
  const trimmed = input.text.trim();
  if (trimmed) return trimmed;
  if (input.decisionChoice) {
    return input.tag
      ? `选择方案：${input.decisionChoice.optionLabel}（${input.tag}）`
      : `选择方案：${input.decisionChoice.optionLabel}`;
  }
  if (input.tag) {
    return input.timecodeLabel ? `[${input.timecodeLabel}] ${input.tag}` : input.tag;
  }
  return "";
}

export type ReviewAnnotationFilter = "open" | "resolved" | "all";

export function isHtmlFrameSupported(frameComponent: unknown): boolean {
  return Boolean(frameComponent);
}

export function extractThemeTokens(theme: PluginTheme): SandboxThemeTokens {
  return {
    surface0: theme.colors.surface0,
    surface1: theme.colors.surface1,
    surface2: theme.colors.surface2,
    border: theme.colors.border,
    foreground: theme.colors.foreground,
    foregroundMuted: theme.colors.foregroundMuted,
    accent: theme.colors.accent,
    accentForeground: theme.colors.accentForeground,
    statusSuccess: theme.colors.statusSuccess,
    statusWarning: theme.colors.statusWarning,
    statusDanger: theme.colors.statusDanger,
  };
}

export function toSandboxBadges(
  annotations: readonly CanvasAnnotation[],
  activeVersion: number,
): SandboxBadgeItem[] {
  return annotations
    .filter((ann) => {
      if (ann.status === "open") return true;
      return ann.resolvedInVersion === activeVersion || ann.version === activeVersion;
    })
    .map((ann) => ({
      id: ann.id,
      number: ann.number,
      status: ann.status,
      kind: ann.target.kind,
      label: ann.target.label,
      ...(ann.target.semanticId ? { semanticId: ann.target.semanticId } : {}),
      ...(ann.target.selector ? { selector: ann.target.selector } : {}),
      ...(ann.timecodeLabel ? { timecodeLabel: ann.timecodeLabel } : {}),
      ...(ann.tag ? { tag: ann.tag } : {}),
      ...(ann.decisionChoice ? { decisionOptionId: ann.decisionChoice.optionId } : {}),
      rect: ann.target.rect,
    }));
}

export function nextAnnotationDraftNumber(annotations: readonly CanvasAnnotation[]): number {
  let maxNumber = 0;
  for (const ann of annotations) {
    if (ann.number > maxNumber) maxNumber = ann.number;
  }
  return maxNumber + 1;
}

export function visibleInlineAnnotations(
  annotations: readonly CanvasAnnotation[],
  expanded: boolean,
): {
  openAnnotations: CanvasAnnotation[];
  visible: CanvasAnnotation[];
  hiddenCount: number;
} {
  const openAnnotations = annotations.filter((ann) => ann.status === "open");
  if (expanded || openAnnotations.length <= 2) {
    return { openAnnotations, visible: openAnnotations, hiddenCount: 0 };
  }
  return {
    openAnnotations,
    visible: openAnnotations.slice(0, 2),
    hiddenCount: openAnnotations.length - 2,
  };
}

export function filterReviewAnnotations(
  annotations: readonly CanvasAnnotation[],
  filter: ReviewAnnotationFilter,
): CanvasAnnotation[] {
  if (filter === "all") return [...annotations];
  return annotations.filter((ann) => ann.status === filter);
}

export function resolvedNumbersInVersion(
  annotations: readonly CanvasAnnotation[],
  version: number,
): number[] {
  return annotations
    .filter((ann) => ann.status === "resolved" && ann.resolvedInVersion === version)
    .map((ann) => ann.number)
    .sort((a, b) => a - b);
}

export function buildFeedbackSendState(
  agentStatus: string | null | undefined,
  openCount: number,
): {
  label: string;
  hint: string;
  isQueueing: boolean;
} {
  const isQueueing = agentStatus === "running" || agentStatus === "initializing";
  const countSuffix = openCount > 0 ? ` (${openCount})` : "";
  if (isQueueing) {
    return {
      label: `排队发送${countSuffix}`,
      hint:
        agentStatus === "initializing"
          ? "Agent 正在启动，批注将排队等待就绪后执行"
          : "Agent 运行中自动排队，不中断当前回合",
      isQueueing: true,
    };
  }
  return {
    label: `直接发送${countSuffix}`,
    hint: "",
    isQueueing: false,
  };
}

/**
 * Resolves the target agentId for the Review Panel so switching cards never sends annotations
 * to a previous card's Agent. Prefers `card.agentId`, falling back to `params.agentId` only when
 * `card.agentId` is absent and the panel is still viewing the originally targeted card.
 */
export function resolveReviewAgentId(input: {
  cardAgentId?: string | null;
  paramsCardId?: string | null;
  activeCardId?: string | null;
  paramsAgentId?: string | null;
}): string {
  const fromCard = input.cardAgentId?.trim();
  if (fromCard) return fromCard;
  if (!input.paramsCardId || input.paramsCardId === input.activeCardId) {
    return input.paramsAgentId?.trim() ?? "";
  }
  return "";
}

/**
 * Resolves the target composer for FeedbackBar.
 * When `agentId` is bound, NEVER silently falls back to an unrelated `focused[0]` composer.
 */
export function resolveTargetComposer<T>(input: {
  agentId: string;
  byAgent: readonly T[];
  focused: readonly T[];
}): T | null {
  if (input.agentId.trim()) {
    return input.byAgent[0] ?? null;
  }
  return input.focused[0] ?? null;
}

export function shouldRefetchOnSubscriptionStatus(
  previousStatus: string | null,
  nextStatus: string,
): boolean {
  return nextStatus === "live" && previousStatus !== "live";
}

export function subscriptionStatusNotice(
  status: string,
  errorMessage?: string | null,
): string {
  if (status === "error") {
    return errorMessage
      ? `实时同步已断开（${errorMessage}），将在重连后自动刷新。`
      : "实时同步已断开，将在重连后自动刷新。";
  }
  if (status === "closed") {
    return "实时同步连接已关闭，重新打开卡片或面板可恢复刷新。";
  }
  return "";
}

export function resolveFollowVersion(input: {
  previousLatestVersion: number | null;
  currentSelectedVersion: number | null;
  nextLatestVersion: number;
}): number {
  if (input.currentSelectedVersion === null) return input.nextLatestVersion;
  if (
    input.previousLatestVersion !== null &&
    input.currentSelectedVersion === input.previousLatestVersion &&
    input.nextLatestVersion > input.previousLatestVersion
  ) {
    return input.nextLatestVersion;
  }
  return Math.min(input.currentSelectedVersion, input.nextLatestVersion);
}

export function countAnnotationsByStatus(card: Pick<CanvasCardDetail, "annotations">): {
  open: number;
  resolved: number;
  total: number;
} {
  let open = 0;
  let resolved = 0;
  for (const ann of card.annotations) {
    if (ann.status === "open") open += 1;
    else resolved += 1;
  }
  return { open, resolved, total: card.annotations.length };
}
