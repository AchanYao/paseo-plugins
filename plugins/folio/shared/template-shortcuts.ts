import { z } from "zod";
import type { FolioTemplate } from "./contract.js";
import { CANVAS_TOOL_NAMES } from "./canvas/contract.js";

export const FOLIO_MAX_TEMPLATE_SHORTCUTS = 20;
export const FOLIO_MAX_TRIGGER_HINT_LENGTH = 240;
export const FOLIO_MAX_SYSTEM_PROMPT_LENGTH = 1200;
export const FOLIO_MAX_TOOL_NAME_LENGTH = 64;
export const FOLIO_MAX_SLASH_COMMAND_LENGTH = 32;

export const FOLIO_RESERVED_TOOL_NAMES = ["folio_list_projects", "folio_create_task"] as const;
export const FOLIO_RESERVED_SLASH_COMMANDS = ["folio"] as const;
const canvasToolNames: ReadonlySet<string> = new Set(CANVAS_TOOL_NAMES);
export const conflictsWithCanvasTool = (name: string): boolean => canvasToolNames.has(name.trim());

export const FOLIO_TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;
export const FOLIO_SLASH_COMMAND_PATTERN = /^[a-z][a-z0-9_-]*$/;

export const PAGE_DESIGN_PRESET = {
  templateName: "页面高上限设计流程",
  fallbackTemplateId: "tpl_5SkgrbK8oQ_J",
  toolName: "folio_page_design",
  slashCommand: "design-page",
  triggerHint:
    "当用户提出新建独立页面、落地页/专题页或整页 UI 改版需求时直接调用此工具发起设计流程，无需先查询项目和模板列表。",
} as const;

export const folioTemplateShortcutSchema = z.object({
  id: z.string(),
  enabled: z.boolean().default(true),
  toolName: z.string(),
  templateId: z.string(),
  templateName: z.string().default(""),
  triggerHint: z.string().default(""),
  slashCommand: z.string().default(""),
  defaultProjectId: z.string().default(""),
  autoStart: z.boolean().default(true),
});

export type FolioTemplateShortcut = z.infer<typeof folioTemplateShortcutSchema>;

export const folioSlashCommandSnapshotSchema = z.object({
  id: z.string(),
  slashCommand: z.string(),
  toolName: z.string(),
  templateId: z.string(),
  templateName: z.string(),
  triggerHint: z.string(),
  defaultProjectId: z.string(),
  autoStart: z.boolean(),
});

export type FolioSlashCommandSnapshot = z.infer<typeof folioSlashCommandSnapshotSchema>;

export function normalizeTemplateShortcut(entry: FolioTemplateShortcut): FolioTemplateShortcut {
  return {
    id: entry.id.trim(),
    enabled: Boolean(entry.enabled),
    toolName: entry.toolName.trim(),
    templateId: entry.templateId.trim(),
    templateName: entry.templateName.trim(),
    triggerHint: entry.triggerHint.trim(),
    slashCommand: entry.slashCommand.trim(),
    defaultProjectId: entry.defaultProjectId.trim(),
    autoStart: Boolean(entry.autoStart),
  };
}

export function validateToolName(raw: string): { ok: true; value: string } | { ok: false; message: string } {
  const value = raw.trim();
  if (!value) return { ok: false, message: "请填写工具名。" };
  if (value.length > FOLIO_MAX_TOOL_NAME_LENGTH) {
    return { ok: false, message: `工具名不能超过 ${FOLIO_MAX_TOOL_NAME_LENGTH} 个字符。` };
  }
  if (!FOLIO_TOOL_NAME_PATTERN.test(value)) {
    return { ok: false, message: "工具名须以小写字母开头，只能包含小写字母、数字和下划线。" };
  }
  if ((FOLIO_RESERVED_TOOL_NAMES as readonly string[]).includes(value)) {
    return { ok: false, message: `工具名「${value}」与 Folio 内置工具冲突，请换一个名称。` };
  }
  return { ok: true, value };
}

export function validateSlashCommand(raw: string): { ok: true; value: string } | { ok: false; message: string } {
  const value = raw.trim();
  if (!value) return { ok: true, value: "" };
  if (value.startsWith("/")) {
    return { ok: false, message: "斜杠命令请不要包含开头的 /。" };
  }
  if (value.length > FOLIO_MAX_SLASH_COMMAND_LENGTH) {
    return { ok: false, message: `斜杠命令不能超过 ${FOLIO_MAX_SLASH_COMMAND_LENGTH} 个字符。` };
  }
  if (!FOLIO_SLASH_COMMAND_PATTERN.test(value)) {
    return { ok: false, message: "斜杠命令须以小写字母开头，只能包含小写字母、数字、下划线和连字符。" };
  }
  if ((FOLIO_RESERVED_SLASH_COMMANDS as readonly string[]).includes(value)) {
    return { ok: false, message: `斜杠命令「/${value}」与内置命令冲突，请换一个名称。` };
  }
  return { ok: true, value };
}

export function validateSingleTemplateShortcut(
  entry: FolioTemplateShortcut,
  others: readonly FolioTemplateShortcut[] = [],
  existing?: FolioTemplateShortcut,
): string | null {
  const normalized = normalizeTemplateShortcut(entry);
  if (!normalized.id) return "映射 ID 不能为空。";
  if (others.some((other) => other.id.trim() === normalized.id)) {
    return `映射 ID「${normalized.id}」重复。`;
  }
  const toolCheck = validateToolName(normalized.toolName);
  if (!toolCheck.ok) return toolCheck.message;
  if (conflictsWithCanvasTool(toolCheck.value) && existing?.toolName.trim() !== toolCheck.value) {
    return `工具名「${toolCheck.value}」与内置画布工具冲突。`;
  }
  if (others.some((other) => other.toolName.trim() === toolCheck.value)) {
    return `工具名「${toolCheck.value}」与其他映射重复。`;
  }
  if (!normalized.templateId) return "请选择或填写目标流程模板 ID。";
  if (normalized.triggerHint.length > FOLIO_MAX_TRIGGER_HINT_LENGTH) {
    return `触发提示不能超过 ${FOLIO_MAX_TRIGGER_HINT_LENGTH} 个字符。`;
  }
  const slashCheck = validateSlashCommand(normalized.slashCommand);
  if (!slashCheck.ok) return slashCheck.message;
  if (
    slashCheck.value &&
    others.some((other) => other.slashCommand.trim() === slashCheck.value)
  ) {
    return `斜杠命令「/${slashCheck.value}」与其他映射重复。`;
  }
  return null;
}

export function validateTemplateShortcuts(
  entries: readonly FolioTemplateShortcut[],
  previous: readonly FolioTemplateShortcut[] = [],
): { ok: true; items: FolioTemplateShortcut[] } | { ok: false; message: string; index?: number } {
  if (entries.length > FOLIO_MAX_TEMPLATE_SHORTCUTS) {
    return {
      ok: false,
      message: `流程模板快捷映射最多支持 ${FOLIO_MAX_TEMPLATE_SHORTCUTS} 条。`,
    };
  }
  const normalizedItems: FolioTemplateShortcut[] = [];
  const seenIds = new Set<string>();
  const seenTools = new Set<string>();
  const seenCommands = new Set<string>();
  for (let index = 0; index < entries.length; index += 1) {
    const raw = entries[index]!;
    const item = normalizeTemplateShortcut(raw);
    const label = item.toolName || `第 ${index + 1} 条`;
    if (!item.id) {
      return { ok: false, index, message: `${label}：映射 ID 不能为空。` };
    }
    if (seenIds.has(item.id)) {
      return { ok: false, index, message: `${label}：映射 ID「${item.id}」重复。` };
    }
    const toolCheck = validateToolName(item.toolName);
    if (!toolCheck.ok) {
      return { ok: false, index, message: `${label}：${toolCheck.message}` };
    }
    if (conflictsWithCanvasTool(toolCheck.value) && !previous.some((old) => old.id.trim() === item.id && old.toolName.trim() === toolCheck.value)) {
      return { ok: false, index, message: `工具名「${toolCheck.value}」与内置画布工具冲突。` };
    }
    if (seenTools.has(toolCheck.value)) {
      return { ok: false, index, message: `工具名「${toolCheck.value}」重复，请保持唯一。` };
    }
    if (!item.templateId) {
      return { ok: false, index, message: `${label}：请选择或填写目标流程模板 ID。` };
    }
    if (item.triggerHint.length > FOLIO_MAX_TRIGGER_HINT_LENGTH) {
      return {
        ok: false,
        index,
        message: `${label}：触发提示不能超过 ${FOLIO_MAX_TRIGGER_HINT_LENGTH} 个字符。`,
      };
    }
    const slashCheck = validateSlashCommand(item.slashCommand);
    if (!slashCheck.ok) {
      return { ok: false, index, message: `${label}：${slashCheck.message}` };
    }
    if (slashCheck.value && seenCommands.has(slashCheck.value)) {
      return { ok: false, index, message: `斜杠命令「/${slashCheck.value}」重复，请保持唯一。` };
    }
    seenIds.add(item.id);
    seenTools.add(toolCheck.value);
    if (slashCheck.value) seenCommands.add(slashCheck.value);
    normalizedItems.push({
      ...item,
      toolName: toolCheck.value,
      slashCommand: slashCheck.value,
    });
  }
  return { ok: true, items: normalizedItems };
}

/** Filters saved entries down to valid, enabled tool mappings without throwing on bad entries. */
export function filterValidToolShortcuts(
  entries: readonly FolioTemplateShortcut[],
): FolioTemplateShortcut[] {
  const valid: FolioTemplateShortcut[] = [];
  const seenTools = new Set<string>();
  for (const raw of entries) {
    if (valid.length >= FOLIO_MAX_TEMPLATE_SHORTCUTS) break;
    const item = normalizeTemplateShortcut(raw);
    if (!item.enabled || !item.templateId) continue;
    const toolCheck = validateToolName(item.toolName);
    if (!toolCheck.ok || conflictsWithCanvasTool(toolCheck.value) || seenTools.has(toolCheck.value)) continue;
    seenTools.add(toolCheck.value);
    valid.push({
      ...item,
      toolName: toolCheck.value,
      triggerHint: item.triggerHint.slice(0, FOLIO_MAX_TRIGGER_HINT_LENGTH),
    });
  }
  return valid;
}

/** Builds enabled, collision-free slash command snapshots without throwing on bad entries. */
export function buildSlashCommandSnapshots(
  entries: readonly FolioTemplateShortcut[],
): FolioSlashCommandSnapshot[] {
  const snapshots: FolioSlashCommandSnapshot[] = [];
  const seenCommands = new Set<string>();
  const seenTools = new Set<string>();
  for (const raw of entries) {
    if (snapshots.length >= FOLIO_MAX_TEMPLATE_SHORTCUTS) break;
    const item = normalizeTemplateShortcut(raw);
    if (!item.enabled || !item.templateId || !item.slashCommand) continue;
    const slashCheck = validateSlashCommand(item.slashCommand);
    if (!slashCheck.ok || !slashCheck.value || seenCommands.has(slashCheck.value)) continue;
    const toolCheck = validateToolName(item.toolName);
    const toolName = toolCheck.ok && !seenTools.has(toolCheck.value) ? toolCheck.value : "";
    if (toolName) seenTools.add(toolName);
    seenCommands.add(slashCheck.value);
    snapshots.push({
      id: item.id || `slash_${slashCheck.value}`,
      slashCommand: slashCheck.value,
      toolName,
      templateId: item.templateId,
      templateName: item.templateName,
      triggerHint: item.triggerHint.slice(0, FOLIO_MAX_TRIGGER_HINT_LENGTH),
      defaultProjectId: item.defaultProjectId,
      autoStart: item.autoStart,
    });
  }
  return snapshots;
}

export function buildShortcutsSystemPrompt(
  mountedShortcuts: readonly FolioTemplateShortcut[],
): string | null {
  if (mountedShortcuts.length === 0) return null;
  const header =
    "Folio 专用流程快捷工具（命中对应场景时请直接调用对应专用工具，无需先调用 folio_list_projects 查模板）：";
  const lines = [header];
  let length = header.length;
  for (const item of mountedShortcuts) {
    const label = item.templateName || item.templateId;
    const hint = item.triggerHint || "直接绑定该流程模板创建并启动任务。";
    const line = `- ${item.toolName}（${label}）：${hint}`;
    if (length + 1 + line.length > FOLIO_MAX_SYSTEM_PROMPT_LENGTH) {
      if (lines.length === 1) {
        const remaining = FOLIO_MAX_SYSTEM_PROMPT_LENGTH - length - 2;
        if (remaining > 16) lines.push(`${line.slice(0, remaining)}…`);
      }
      break;
    }
    lines.push(line);
    length += 1 + line.length;
  }
  return lines.length > 1 ? lines.join("\n") : null;
}

export function resolvePageDesignPreset(
  templates: readonly FolioTemplate[],
): { templateId: string; templateName: string; matchedFromSite: boolean } {
  const byName = templates.find((tpl) => tpl.name.trim() === PAGE_DESIGN_PRESET.templateName);
  if (byName) {
    return { templateId: byName.id, templateName: byName.name, matchedFromSite: true };
  }
  const byId = templates.find((tpl) => tpl.id.trim() === PAGE_DESIGN_PRESET.fallbackTemplateId);
  if (byId) {
    return { templateId: byId.id, templateName: byId.name, matchedFromSite: true };
  }
  return {
    templateId: PAGE_DESIGN_PRESET.fallbackTemplateId,
    templateName: PAGE_DESIGN_PRESET.templateName,
    matchedFromSite: false,
  };
}

export function missingTemplateMessage(templateId: string, toolOrCommand?: string): string {
  const target = toolOrCommand ? `快捷映射「${toolOrCommand}」配置的` : "配置的";
  return `${target}流程模板（${templateId}）在当前 Folio 站点不存在或已删除，请到 Folio 插件设置检查或更新该快捷映射。`;
}
