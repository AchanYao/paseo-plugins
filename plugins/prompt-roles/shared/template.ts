import type {
  PromptRolesAttachmentItem,
  PromptTemplate,
  RolePreset,
} from "./contract.js";
import { formatActiveRoleAttachment } from "./role-prompt.js";

/**
 * Matches `{{variable}}` or `{{variable|fallback}}` placeholders.
 * Variable names support ASCII alphanumerics, `_`, `.`, `-`, and CJK characters.
 */
const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_\u4e00-\u9fa5.-]+)(?:\s*\|\s*([^}]+?))?\s*\}\}/g;

const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_ROOT_ONLY_RE = /^[A-Za-z]:[\\/]+$/;
const POSIX_ROOT_ONLY_RE = /^\/+$/;
const UNC_PATH_RE = /^(?:\\\\|\/\/)/;
const TRAVERSAL_SEGMENT_RE = /(^|[\\/])\.\.([\\/]|$)/;

export interface TemplateVariableSpec {
  name: string;
  inlineDefault?: string;
}

export interface RenderPromptResult {
  text: string;
  variables: TemplateVariableSpec[];
  missingVariables: string[];
}

export function extractTemplateVariables(body: string): TemplateVariableSpec[] {
  const seen = new Map<string, TemplateVariableSpec>();
  for (const match of body.matchAll(PLACEHOLDER_RE)) {
    const name = match[1]?.trim();
    if (!name) continue;
    const inlineDefault = match[2]?.trim();
    const existing = seen.get(name);
    if (!existing) {
      seen.set(name, inlineDefault !== undefined ? { name, inlineDefault } : { name });
    } else if (existing.inlineDefault === undefined && inlineDefault !== undefined) {
      existing.inlineDefault = inlineDefault;
    }
  }
  return Array.from(seen.values());
}

/**
 * Interpolates `{{variable}}` placeholders safely using a replacement callback so
 * special replacement tokens (`$&`, `$$`, `$1`) inside user values are never expanded.
 */
export function renderPromptTemplate(
  body: string,
  values: Readonly<Record<string, string | undefined>>,
  options?: {
    defaultValues?: Readonly<Record<string, string | undefined>>;
    keepUnresolved?: boolean;
  },
): RenderPromptResult {
  const variables = extractTemplateVariables(body);
  const missingSet = new Set<string>();
  const keepUnresolved = options?.keepUnresolved ?? true;

  const text = body.replace(
    PLACEHOLDER_RE,
    (fullMatch: string, rawName: string, rawInlineDefault?: string) => {
      const name = rawName.trim();
      const explicit = values[name];
      if (typeof explicit === "string" && explicit.trim().length > 0) {
        return explicit.trim();
      }
      const fromTemplateDefaults = options?.defaultValues?.[name];
      if (typeof fromTemplateDefaults === "string" && fromTemplateDefaults.trim().length > 0) {
        return fromTemplateDefaults.trim();
      }
      const inlineDefault = rawInlineDefault?.trim();
      if (inlineDefault && inlineDefault.length > 0) {
        return inlineDefault;
      }
      missingSet.add(name);
      return keepUnresolved ? fullMatch : "";
    },
  );

  return {
    text,
    variables,
    missingVariables: Array.from(missingSet),
  };
}

export interface ParsedPromptSlashArgs {
  query: string;
  variables: Record<string, string>;
}

/**
 * Parses `/prompt` arguments such as:
 *   `review file=src/app.ts goal="check concurrency"`
 * Returns the leading query/slug plus key=value pairs.
 */
export function parsePromptSlashArgs(rawArgs: string): ParsedPromptSlashArgs {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return { query: "", variables: {} };
  }

  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (const ch of trimmed) {
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== null) {
      escaping = true;
      continue;
    }
    if ((ch === '"' || ch === "'") && (quote === null || quote === ch)) {
      quote = quote === null ? ch : null;
      continue;
    }
    if (/\s/.test(ch) && quote === null) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }

  const queryParts: string[] = [];
  const variables: Record<string, string> = {};

  for (const token of tokens) {
    const eqIndex = token.indexOf("=");
    if (eqIndex > 0) {
      const key = token.slice(0, eqIndex).trim();
      const val = token.slice(eqIndex + 1).trim();
      if (/^[a-zA-Z0-9_\u4e00-\u9fa5.-]+$/.test(key) && val.length > 0) {
        variables[key] = val;
        continue;
      }
    }
    queryParts.push(token);
  }

  return {
    query: queryParts.join(" ").trim(),
    variables,
  };
}

export function filterPrompts(
  prompts: readonly PromptTemplate[],
  options: {
    query?: string;
    tag?: string | null;
    pinnedOnly?: boolean;
  },
): PromptTemplate[] {
  const q = (options.query ?? "").trim().toLowerCase();
  const tag = options.tag?.trim() || null;

  const filtered = prompts.filter((item) => {
    if (options.pinnedOnly && !item.pinned) return false;
    if (tag && !item.tags.includes(tag)) return false;
    if (!q) return true;
    const haystack = [
      item.title,
      item.slug,
      item.description,
      item.tags.join(" "),
      item.body,
    ]
      .join("\n")
      .toLowerCase();
    return haystack.includes(q);
  });

  return filtered.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.builtin !== b.builtin) return a.builtin ? 1 : -1;
    return a.title.localeCompare(b.title, "zh-CN");
  });
}

export function filterRoles(
  roles: readonly RolePreset[],
  query?: string,
): RolePreset[] {
  const q = (query ?? "").trim().toLowerCase();
  const filtered = roles.filter((role) => {
    if (!q) return true;
    const haystack = [
      role.name,
      role.slug,
      role.summary,
      role.tone,
      role.focusAreas.join(" "),
      role.instructions,
    ]
      .join("\n")
      .toLowerCase();
    return haystack.includes(q);
  });

  return filtered.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.builtin !== b.builtin) return a.builtin ? 1 : -1;
    return a.name.localeCompare(b.name, "zh-CN");
  });
}

export function findPromptByQuery(
  prompts: readonly PromptTemplate[],
  query: string,
): PromptTemplate | null {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return null;

  const exact = prompts.find(
    (p) =>
      p.slug.toLowerCase() === normalized ||
      p.id.toLowerCase() === normalized ||
      p.title.toLowerCase() === normalized,
  );
  if (exact) return exact;

  const startsWith = prompts.find(
    (p) =>
      p.slug.toLowerCase().startsWith(normalized) ||
      p.title.toLowerCase().startsWith(normalized),
  );
  if (startsWith) return startsWith;

  return filterPrompts(prompts, { query: normalized })[0] ?? null;
}

export function findRoleByQuery(
  roles: readonly RolePreset[],
  query: string,
): RolePreset | null {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return null;

  const exact = roles.find(
    (r) =>
      r.slug.toLowerCase() === normalized ||
      r.id.toLowerCase() === normalized ||
      r.name.toLowerCase() === normalized,
  );
  if (exact) return exact;

  const startsWith = roles.find(
    (r) =>
      r.slug.toLowerCase().startsWith(normalized) ||
      r.name.toLowerCase().startsWith(normalized),
  );
  if (startsWith) return startsWith;

  return filterRoles(roles, normalized)[0] ?? null;
}

export function collectAllPromptTags(
  prompts: readonly PromptTemplate[],
  defaultTags: readonly string[],
): string[] {
  const set = new Set<string>(defaultTags);
  for (const prompt of prompts) {
    for (const tag of prompt.tags) {
      if (tag.trim()) set.add(tag.trim());
    }
  }
  return Array.from(set);
}

export function buildPromptAttachmentItem(
  prompt: PromptTemplate,
  renderedText?: string,
): PromptRolesAttachmentItem {
  const text = renderedText ?? renderPromptTemplate(prompt.body, {}, { defaultValues: prompt.defaultValues }).text;
  return {
    id: `prompt:${prompt.id}`,
    identifier: `/${prompt.slug}`,
    title: prompt.title,
    subtitle: `${prompt.tags.join(" · ")}${prompt.pinned ? " · 已置顶" : ""}`,
    url: `https://paseo.local/prompt-roles/prompts/${encodeURIComponent(prompt.id)}`,
    text,
    resourceType: "prompt-template",
  };
}

export function buildRoleAttachmentItem(role: RolePreset): PromptRolesAttachmentItem {
  return {
    id: `role:${role.id}`,
    identifier: `@${role.slug}`,
    title: `协作角色：${role.name}`,
    subtitle: role.summary,
    url: `https://paseo.local/prompt-roles/roles/${encodeURIComponent(role.id)}`,
    text: formatActiveRoleAttachment(role),
    resourceType: "role-preset",
  };
}

export type StoragePlatform = "posix" | "win32" | "any";

export type StorageDirValidation =
  | { ok: true; normalized: string; isCustom: boolean }
  | { ok: false; message: string };

/**
 * Validates custom plugin storage directory input.
 * Empty string means use the default daemon-private directory (`PASEO_HOME/prompt-roles-data`).
 * Rejects UNC paths, filesystem/drive roots, NUL bytes, traversal segments (`..`),
 * and paths whose format does not match the target host platform.
 */
export function validateStorageDir(
  raw: string,
  platform: StoragePlatform = "any",
): StorageDirValidation {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, normalized: "", isCustom: false };
  }
  if (trimmed.includes("\0")) {
    return { ok: false, message: "存储目录不能包含空字符。" };
  }
  if (UNC_PATH_RE.test(trimmed)) {
    return { ok: false, message: "不支持 UNC 网络路径作为存储目录，请填写本机专用目录。" };
  }
  if (TRAVERSAL_SEGMENT_RE.test(trimmed)) {
    return { ok: false, message: "存储目录不能包含 `..` 路径穿越段，请填写规范化的绝对路径。" };
  }

  const isPosixAbs = trimmed.startsWith("/");
  const isWinAbs = WINDOWS_ABS_RE.test(trimmed);

  if (platform === "posix" && !isPosixAbs) {
    return {
      ok: false,
      message: "当前宿主机为 POSIX 系统，自定义存储目录必须是以 `/` 开头的绝对路径（例如 /var/lib/paseo/prompt-roles-data）。",
    };
  }
  if (platform === "win32" && !isWinAbs) {
    return {
      ok: false,
      message: "当前宿主机为 Windows 系统，自定义存储目录必须是带盘符的绝对路径（例如 C:\\paseo\\prompt-roles-data）。",
    };
  }
  if (platform === "any" && !isPosixAbs && !isWinAbs) {
    return {
      ok: false,
      message: "自定义存储目录必须是绝对路径（例如 /var/lib/paseo/prompt-roles-data 或 C:\\paseo\\prompt-roles-data），或留空使用默认目录。",
    };
  }

  if (POSIX_ROOT_ONLY_RE.test(trimmed) || WINDOWS_ROOT_ONLY_RE.test(trimmed)) {
    return {
      ok: false,
      message: "不能将系统根目录（`/` 或盘符根目录如 `C:\\`）设为存储目录，请指定专用子目录。",
    };
  }

  const normalized = trimmed.replace(/[\\/]+$/, "");
  return { ok: true, normalized, isCustom: true };
}
