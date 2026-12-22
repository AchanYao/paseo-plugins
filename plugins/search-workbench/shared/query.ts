import type {
  EntityType,
  LifecycleState,
  SearchFilterState,
  UpdatedRange,
} from "./contract.js";

const VALID_TYPES = new Map<string, EntityType>([
  ["agent", "agent"],
  ["agents", "agent"],
  ["workspace", "workspace"],
  ["workspaces", "workspace"],
  ["ws", "workspace"],
]);

const VALID_STATES = new Map<string, LifecycleState>([
  ["active", "active"],
  ["background", "background"],
  ["bg", "background"],
  ["archived", "archived"],
  ["archive", "archived"],
]);

const VALID_UPDATED = new Map<string, UpdatedRange>([
  ["24h", "24h"],
  ["1d", "24h"],
  ["7d", "7d"],
  ["30d", "30d"],
  ["90d", "90d"],
]);

const VALID_STATUS_ALIASES = new Map<string, string>([
  ["running", "running"],
  ["attention", "attention"],
  ["needs_attention", "attention"],
  ["error", "error"],
  ["idle", "idle"],
  ["needs_input", "needs_input"],
  ["failed", "failed"],
  ["waiting", "waiting"],
  ["done", "done"],
  ["closed", "closed"],
  ["initializing", "initializing"],
]);

const KNOWN_KEYS = new Set([
  "type",
  "state",
  "updated",
  "project",
  "status",
  "provider",
  "model",
  "branch",
]);

const CJK_CHAR_RE = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
const LATIN_DIGIT_RE = /[A-Za-z0-9]/;

export function createEmptyFilters(): SearchFilterState {
  return {
    types: [],
    states: [],
    updated: null,
    projects: [],
    statuses: [],
    providers: [],
    models: [],
    branches: [],
    keywords: [],
  };
}

/**
 * Normalizes full-width ASCII (`！`..`～`, including full-width `：`), full-width spaces (`\u3000`),
 * and typographic double quotes (`“`/`”`) to their ASCII equivalents while preserving CJK text.
 */
export function normalizeInputText(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code === 0x3000) {
      out += " ";
    } else if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCharCode(code - 0xfee0);
    } else if (code === 0x201c || code === 0x201d) {
      out += '"';
    } else {
      out += raw[i];
    }
  }
  return out;
}

/** Canonical case-insensitive + full-width normalized string for matching across query & filter. */
export function normalizeForMatch(raw: string): string {
  return normalizeInputText(raw).toLowerCase();
}

const ENCLOSING_PUNCT_RE = /[()[\]{}【】（）「」『』,，、;；]/g;

/**
 * Splits a whitespace-delimited keyword fragment into tokens, separating adjacent CJK
 * and Latin/digit runs (e.g., `"paseo搜索"` -> `["paseo", "搜索"]`, `"paseo-搜索"` -> `["paseo", "搜索"]`,
 * `"搜索(v2)"` -> `["搜索", "v2"]`), while preserving intra-Latin tokens like `"folio-v5kn9p4d"`.
 */
export function tokenizeKeywordText(raw: string): string[] {
  const normalized = normalizeInputText(raw).replace(ENCLOSING_PUNCT_RE, " ").trim();
  if (!normalized) return [];

  const tokens: string[] = [];
  const words = normalized.split(/\s+/).filter(Boolean);
  for (const word of words) {
    let current = "";
    let pendingOther = "";
    let prevKind: "cjk" | "latin" | null = null;

    for (const ch of word) {
      const kind: "cjk" | "latin" | "other" = CJK_CHAR_RE.test(ch)
        ? "cjk"
        : LATIN_DIGIT_RE.test(ch)
          ? "latin"
          : "other";

      if (kind === "other") {
        if (current) {
          pendingOther += ch;
        } else {
          current += ch;
        }
        continue;
      }

      if (prevKind !== null && prevKind !== kind) {
        if (current) tokens.push(current);
        current = ch;
        pendingOther = "";
      } else {
        current += pendingOther + ch;
        pendingOther = "";
      }
      prevKind = kind;
    }

    if (current || pendingOther) {
      tokens.push(current + pendingOther);
    }
  }
  return tokens;
}

interface RawToken {
  text: string;
  wholeQuoted: boolean;
  hasQuotedSegment: boolean;
}

function scanQueryTokens(input: string): RawToken[] {
  const tokens: RawToken[] = [];
  let i = 0;
  const len = input.length;

  const readQuotedChunk = (): string => {
    let buf = "";
    i += 1; // skip opening "
    while (i < len && input[i] !== '"') {
      if (input[i] === "\\" && i + 1 < len) {
        const next = input[i + 1];
        if (next === '"' || next === "\\") {
          buf += next;
          i += 2;
          continue;
        }
      }
      buf += input[i];
      i += 1;
    }
    if (i < len && input[i] === '"') i += 1;
    return buf;
  };

  while (i < len) {
    while (i < len && /\s/.test(input[i] ?? "")) i += 1;
    if (i >= len) break;

    if (input[i] === '"') {
      const trimmed = readQuotedChunk().trim();
      if (trimmed) {
        tokens.push({ text: trimmed, wholeQuoted: true, hasQuotedSegment: true });
      }
      continue;
    }

    let buf = "";
    let hasQuotedSegment = false;
    while (i < len && !/\s/.test(input[i] ?? "")) {
      if (input[i] === '"') {
        hasQuotedSegment = true;
        buf += readQuotedChunk();
      } else {
        buf += input[i];
        i += 1;
      }
    }
    if (buf) {
      tokens.push({ text: buf, wholeQuoted: false, hasQuotedSegment });
    }
  }

  return tokens;
}

function pushUniqueCI(target: string[], value: string): void {
  const trimmed = value.trim();
  if (!trimmed) return;
  const lower = trimmed.toLowerCase();
  if (target.some((item) => item.toLowerCase() === lower)) return;
  target.push(trimmed);
}

function pushUniqueExact<T extends string>(target: T[], value: T): void {
  if (!target.includes(value)) {
    target.push(value);
  }
}

export function parseSearchQuery(raw: string): SearchFilterState {
  const filters = createEmptyFilters();
  const normalized = normalizeInputText(raw);
  const tokens = scanQueryTokens(normalized);

  for (const token of tokens) {
    if (token.wholeQuoted) {
      pushUniqueCI(filters.keywords, token.text);
      continue;
    }

    const colonIdx = token.text.indexOf(":");
    if (colonIdx > 0) {
      const key = token.text.slice(0, colonIdx).toLowerCase();
      const val = token.text.slice(colonIdx + 1).trim();
      if (KNOWN_KEYS.has(key) && val) {
        const lowerVal = val.toLowerCase();
        switch (key) {
          case "type": {
            const mapped = VALID_TYPES.get(lowerVal);
            if (mapped) {
              pushUniqueExact(filters.types, mapped);
              continue;
            }
            break;
          }
          case "state": {
            const mapped = VALID_STATES.get(lowerVal);
            if (mapped) {
              pushUniqueExact(filters.states, mapped);
              continue;
            }
            break;
          }
          case "updated": {
            const mapped = VALID_UPDATED.get(lowerVal);
            if (mapped) {
              filters.updated = mapped;
              continue;
            }
            break;
          }
          case "status": {
            const mapped = VALID_STATUS_ALIASES.get(lowerVal) ?? lowerVal;
            pushUniqueCI(filters.statuses, mapped);
            continue;
          }
          case "project": {
            pushUniqueCI(filters.projects, val);
            continue;
          }
          case "provider": {
            pushUniqueCI(filters.providers, val);
            continue;
          }
          case "model": {
            pushUniqueCI(filters.models, val);
            continue;
          }
          case "branch": {
            pushUniqueCI(filters.branches, val);
            continue;
          }
        }
      }
    }

    if (token.hasQuotedSegment) {
      pushUniqueCI(filters.keywords, token.text);
    } else {
      for (const kw of tokenizeKeywordText(token.text)) {
        pushUniqueCI(filters.keywords, kw);
      }
    }
  }

  return filters;
}

function escapeQuotedValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatQueryValue(value: string): string {
  const normalized = normalizeInputText(value);
  if (/[\s"\\]/.test(normalized) || /["“”\u3000]/.test(value)) {
    return `"${escapeQuotedValue(value)}"`;
  }
  return value;
}

function formatKeywordValue(keyword: string): string {
  const normalized = normalizeInputText(keyword);
  const colonIdx = normalized.indexOf(":");
  const looksLikeKnownFilter =
    colonIdx > 0 && KNOWN_KEYS.has(normalized.slice(0, colonIdx).toLowerCase());
  const tokenized = tokenizeKeywordText(keyword);
  const wouldAlter =
    tokenized.length !== 1 || tokenized[0]?.toLowerCase() !== normalized.toLowerCase();
  if (/[\s"\\]/.test(normalized) || /["“”\u3000]/.test(keyword) || looksLikeKnownFilter || wouldAlter) {
    return `"${escapeQuotedValue(keyword)}"`;
  }
  return keyword;
}

export function serializeSearchQuery(filters: SearchFilterState): string {
  const parts: string[] = [];

  for (const t of filters.types) parts.push(`type:${t}`);
  for (const s of filters.states) parts.push(`state:${s}`);
  if (filters.updated) parts.push(`updated:${filters.updated}`);
  for (const p of filters.projects) parts.push(`project:${formatQueryValue(p)}`);
  for (const st of filters.statuses) parts.push(`status:${formatQueryValue(st)}`);
  for (const pr of filters.providers) parts.push(`provider:${formatQueryValue(pr)}`);
  for (const m of filters.models) parts.push(`model:${formatQueryValue(m)}`);
  for (const b of filters.branches) parts.push(`branch:${formatQueryValue(b)}`);
  for (const kw of filters.keywords) parts.push(formatKeywordValue(kw));

  return parts.join(" ");
}

export type FacetDimension =
  | "types"
  | "states"
  | "updated"
  | "projects"
  | "statuses"
  | "providers"
  | "models"
  | "branches";

export function toggleFacetValue(
  filters: SearchFilterState,
  dimension: FacetDimension,
  value: string | null,
): SearchFilterState {
  if (dimension === "updated") {
    const nextVal = value as UpdatedRange | null;
    return {
      ...filters,
      updated: filters.updated === nextVal ? null : nextVal,
    };
  }
  if (!value) return filters;

  const list = filters[dimension] as string[];
  const lower = value.toLowerCase();
  const exists = list.some((item) => item.toLowerCase() === lower);
  const nextList = exists
    ? list.filter((item) => item.toLowerCase() !== lower)
    : [...list, value];

  return {
    ...filters,
    [dimension]: nextList,
  };
}

export interface ActiveFilterPill {
  id: string;
  kind:
    | "types"
    | "states"
    | "updated"
    | "project"
    | "status"
    | "provider"
    | "model"
    | "branch"
    | "keywords";
  value?: string;
  label: string;
  compactLabel: string;
  accent?: boolean;
}

const TYPE_LABELS: Record<EntityType, string> = {
  agent: "Agent",
  workspace: "Workspace",
};

const STATE_LABELS: Record<LifecycleState, string> = {
  active: "活跃",
  background: "后台",
  archived: "已归档",
};

const UPDATED_LABELS: Record<UpdatedRange, string> = {
  "24h": "近 24 小时",
  "7d": "近 7 天",
  "30d": "近 30 天",
  "90d": "近 90 天",
};

const STATUS_LABELS: Record<string, string> = {
  running: "运行中",
  attention: "需关注",
  error: "异常",
  idle: "空闲/完成",
  needs_input: "待输入",
  failed: "失败",
  waiting: "等待中",
  done: "完成",
  closed: "已关闭",
  initializing: "初始化中",
};

export function buildActiveFilterPills(filters: SearchFilterState): ActiveFilterPill[] {
  const pills: ActiveFilterPill[] = [];

  if (filters.types.length > 0) {
    const joined = filters.types.map((t) => TYPE_LABELS[t]).join(" · ");
    const compactJoined = filters.types.map((t) => (t === "workspace" ? "WS" : "Agent")).join("·");
    pills.push({
      id: "types",
      kind: "types",
      label: `类型 ${joined}`,
      compactLabel: `类型:${compactJoined}`,
    });
  }

  if (filters.states.length > 0) {
    const joined = filters.states.map((s) => STATE_LABELS[s]).join(" · ");
    pills.push({
      id: "states",
      kind: "states",
      label: `生命周期 ${joined}`,
      compactLabel: joined,
    });
  }

  for (const project of filters.projects) {
    pills.push({
      id: `project:${project.toLowerCase()}`,
      kind: "project",
      value: project,
      label: `项目 ${project}`,
      compactLabel: `项目:${project}`,
    });
  }

  if (filters.statuses.length > 0) {
    for (const status of filters.statuses) {
      const display = STATUS_LABELS[status.toLowerCase()] ?? status;
      pills.push({
        id: `status:${status.toLowerCase()}`,
        kind: "status",
        value: status,
        label: `运行状态 ${display}`,
        compactLabel: display,
      });
    }
  }

  for (const provider of filters.providers) {
    pills.push({
      id: `provider:${provider.toLowerCase()}`,
      kind: "provider",
      value: provider,
      label: `Provider ${provider}`,
      compactLabel: provider,
    });
  }

  for (const model of filters.models) {
    pills.push({
      id: `model:${model.toLowerCase()}`,
      kind: "model",
      value: model,
      label: `模型 ${model}`,
      compactLabel: model,
    });
  }

  for (const branch of filters.branches) {
    pills.push({
      id: `branch:${branch.toLowerCase()}`,
      kind: "branch",
      value: branch,
      label: `分支 ${branch}`,
      compactLabel: `⎇ ${branch}`,
    });
  }

  if (filters.updated) {
    pills.push({
      id: `updated:${filters.updated}`,
      kind: "updated",
      value: filters.updated,
      label: `时间 ${UPDATED_LABELS[filters.updated]}`,
      compactLabel: UPDATED_LABELS[filters.updated].replace(/\s+/g, ""),
    });
  }

  if (filters.keywords.length > 0) {
    const quoted = filters.keywords.map((k) => `"${k}"`).join(" + ");
    const prefix = filters.keywords.length > 1 ? "中英拆词 " : "关键词 ";
    pills.push({
      id: "keywords",
      kind: "keywords",
      label: `${prefix}${quoted}`,
      compactLabel: quoted,
      accent: true,
    });
  }

  return pills;
}

export function removeFilterPill(
  filters: SearchFilterState,
  pill: ActiveFilterPill,
): SearchFilterState {
  switch (pill.kind) {
    case "types":
      return { ...filters, types: [] };
    case "states":
      return { ...filters, states: [] };
    case "updated":
      return { ...filters, updated: null };
    case "keywords":
      return { ...filters, keywords: [] };
    case "project":
      return {
        ...filters,
        projects: filters.projects.filter((v) => v.toLowerCase() !== pill.value?.toLowerCase()),
      };
    case "status":
      return {
        ...filters,
        statuses: filters.statuses.filter((v) => v.toLowerCase() !== pill.value?.toLowerCase()),
      };
    case "provider":
      return {
        ...filters,
        providers: filters.providers.filter((v) => v.toLowerCase() !== pill.value?.toLowerCase()),
      };
    case "model":
      return {
        ...filters,
        models: filters.models.filter((v) => v.toLowerCase() !== pill.value?.toLowerCase()),
      };
    case "branch":
      return {
        ...filters,
        branches: filters.branches.filter((v) => v.toLowerCase() !== pill.value?.toLowerCase()),
      };
  }
}

export function countActiveFilterDimensions(filters: SearchFilterState): number {
  let count = 0;
  if (filters.types.length > 0) count += 1;
  if (filters.states.length > 0) count += 1;
  if (filters.updated !== null) count += 1;
  if (filters.projects.length > 0) count += 1;
  if (filters.statuses.length > 0) count += 1;
  if (filters.providers.length > 0) count += 1;
  if (filters.models.length > 0) count += 1;
  if (filters.branches.length > 0) count += 1;
  return count;
}

export function hasAnyActiveFilter(filters: SearchFilterState): boolean {
  return countActiveFilterDimensions(filters) > 0 || filters.keywords.length > 0;
}

export interface HighlightSegment {
  text: string;
  matched: boolean;
}

/**
 * Splits `text` into matched/unmatched spans for case-insensitive keyword highlighting.
 */
export function splitHighlightSegments(
  text: string,
  keywords: readonly string[],
): HighlightSegment[] {
  if (!text) return [];
  const terms = keywords
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (terms.length === 0) {
    return [{ text, matched: false }];
  }

  const lower = text.toLowerCase();
  const mask = new Uint8Array(text.length);
  for (const term of terms) {
    let idx = lower.indexOf(term);
    while (idx !== -1) {
      for (let k = idx; k < idx + term.length; k += 1) {
        mask[k] = 1;
      }
      idx = lower.indexOf(term, idx + 1);
    }
  }

  const segments: HighlightSegment[] = [];
  let start = 0;
  let currentMatched = mask[0] === 1;
  for (let i = 1; i < text.length; i += 1) {
    const m = mask[i] === 1;
    if (m !== currentMatched) {
      segments.push({ text: text.slice(start, i), matched: currentMatched });
      start = i;
      currentMatched = m;
    }
  }
  segments.push({ text: text.slice(start), matched: currentMatched });
  return segments;
}
