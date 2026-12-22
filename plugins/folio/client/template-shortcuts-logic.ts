import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { folioCreateTaskRpc, type FolioTemplate } from "../shared/contract.js";
import {
  buildSlashCommandSnapshots,
  FOLIO_MAX_TEMPLATE_SHORTCUTS,
  PAGE_DESIGN_PRESET,
  resolvePageDesignPreset,
  type FolioSlashCommandSnapshot,
  type FolioTemplateShortcut,
  validateSlashCommand,
} from "../shared/template-shortcuts.js";
import { parseSlashArgs, slashSourceFields } from "./create-logic.js";

export type SlashCommandContribution = Parameters<PluginClientContext["addSlashCommand"]>[0];

export function nextShortcutId(existing: readonly FolioTemplateShortcut[], prefix = "sc"): string {
  const taken = new Set(existing.map((entry) => entry.id.trim()));
  let index = existing.length + 1;
  while (taken.has(`${prefix}_${index}`)) index += 1;
  return `${prefix}_${index}`;
}

export function createEmptyShortcutDraft(
  existing: readonly FolioTemplateShortcut[],
  templates: readonly FolioTemplate[] = [],
): FolioTemplateShortcut {
  const firstTemplate = templates[0];
  return {
    id: nextShortcutId(existing, "shortcut"),
    enabled: true,
    toolName: "",
    templateId: firstTemplate?.id ?? "",
    templateName: firstTemplate?.name ?? "",
    triggerHint: "",
    slashCommand: "",
    defaultProjectId: "",
    autoStart: true,
  };
}

export function applyPageDesignPreset(
  existing: readonly FolioTemplateShortcut[],
  templates: readonly FolioTemplate[],
):
  | { ok: true; next: FolioTemplateShortcut[]; added: FolioTemplateShortcut; message: string }
  | { ok: false; message: string } {
  if (existing.length >= FOLIO_MAX_TEMPLATE_SHORTCUTS) {
    return {
      ok: false,
      message: `流程模板快捷映射已达上限（${FOLIO_MAX_TEMPLATE_SHORTCUTS} 条），请先删除不用的条目。`,
    };
  }
  const duplicateTool = existing.find((item) => item.toolName.trim() === PAGE_DESIGN_PRESET.toolName);
  if (duplicateTool) {
    return {
      ok: false,
      message: `已存在工具名「${PAGE_DESIGN_PRESET.toolName}」的快捷映射，请直接编辑现有条目。`,
    };
  }
  const resolved = resolvePageDesignPreset(templates);
  const slashTaken = existing.some((item) => item.slashCommand.trim() === PAGE_DESIGN_PRESET.slashCommand);
  const added: FolioTemplateShortcut = {
    id: nextShortcutId(existing, "page_design"),
    enabled: true,
    toolName: PAGE_DESIGN_PRESET.toolName,
    templateId: resolved.templateId,
    templateName: resolved.templateName,
    triggerHint: PAGE_DESIGN_PRESET.triggerHint,
    slashCommand: slashTaken ? "" : PAGE_DESIGN_PRESET.slashCommand,
    defaultProjectId: "",
    autoStart: true,
  };
  const next = [...existing, added];
  const noteParts = [
    resolved.matchedFromSite
      ? `已填入「${resolved.templateName}」（${resolved.templateId}）`
      : `当前站点未匹配到同名模板，已预填示例模板 ID（${resolved.templateId}），保存前请核对`,
    slashTaken ? `斜杠命令 /${PAGE_DESIGN_PRESET.slashCommand} 已被占用，已留空供调整` : `命令 /${added.slashCommand}`,
    "请点击下方「保存」生效。",
  ];
  return { ok: true, next, added, message: noteParts.join("；") };
}

export function upsertShortcut(
  existing: readonly FolioTemplateShortcut[],
  entry: FolioTemplateShortcut,
): FolioTemplateShortcut[] {
  const index = existing.findIndex((item) => item.id === entry.id);
  if (index === -1) return [...existing, entry];
  return existing.map((item, idx) => (idx === index ? entry : item));
}

export function toggleShortcutEnabled(
  existing: readonly FolioTemplateShortcut[],
  id: string,
  enabled: boolean,
): FolioTemplateShortcut[] {
  return existing.map((item) => (item.id === id ? { ...item, enabled } : item));
}

export function removeShortcut(
  existing: readonly FolioTemplateShortcut[],
  id: string,
): FolioTemplateShortcut[] {
  return existing.filter((item) => item.id !== id);
}

export function formatShortcutDescription(snapshot: FolioSlashCommandSnapshot): string {
  const name = snapshot.templateName || snapshot.templateId;
  const action = snapshot.autoStart ? "创建并启动" : "仅记待办";
  return `按「${name}」模板${action} Folio 任务；留空打开预选模板的提单面板`;
}

export function slashSnapshotSignature(shortcuts: readonly FolioSlashCommandSnapshot[]): string {
  return JSON.stringify(
    shortcuts.map((item) => [
      item.id,
      item.slashCommand,
      item.templateId,
      item.templateName,
      item.defaultProjectId,
      item.autoStart,
    ]),
  );
}

/** Keeps dynamic slash commands in sync with daemon snapshots without touching static /folio. */
export function createSlashCommandSync(deps: {
  addSlashCommand: (contribution: SlashCommandContribution) => PluginCleanup;
}): {
  apply: (shortcuts: readonly FolioSlashCommandSnapshot[]) => void;
  dispose: () => void;
  activeCommands: () => string[];
} {
  let cleanups: PluginCleanup[] = [];
  let activeNames: string[] = [];
  let lastSignature = "";
  let disposed = false;

  const clear = () => {
    const toRun = cleanups;
    cleanups = [];
    activeNames = [];
    for (const cleanup of toRun) {
      try {
        void cleanup();
      } catch {
        // Ignore cleanup failures so remaining commands still unregister.
      }
    }
  };

  const apply = (rawShortcuts: readonly FolioSlashCommandSnapshot[]) => {
    if (disposed) return;
    const valid = buildSlashCommandSnapshots(
      rawShortcuts.map((item) => ({
        id: item.id,
        enabled: true,
        toolName: item.toolName,
        templateId: item.templateId,
        templateName: item.templateName,
        triggerHint: item.triggerHint,
        slashCommand: item.slashCommand,
        defaultProjectId: item.defaultProjectId,
        autoStart: item.autoStart,
      })),
    ).filter((item) => validateSlashCommand(item.slashCommand).ok);

    const signature = slashSnapshotSignature(valid);
    if (signature === lastSignature && cleanups.length === valid.length) return;
    lastSignature = signature;
    clear();

    for (const snapshot of valid) {
      const stop = deps.addSlashCommand({
        name: snapshot.slashCommand,
        description: formatShortcutDescription(snapshot),
        argumentHint: "<标题>",
        context: "agent",
        async onSubmit({ args, agent, workspace, workspaceLayout, rpc }) {
          const parsed = parseSlashArgs(args);
          if (parsed.kind === "open-panel") {
            const params: { templateId?: string; projectId?: string } = {
              templateId: snapshot.templateId,
            };
            if (snapshot.defaultProjectId) params.projectId = snapshot.defaultProjectId;
            workspaceLayout.open(
              { panelId: "create-task", params },
              { placement: { type: "beside" } },
            );
            return;
          }
          const response = await rpc(folioCreateTaskRpc, {
            title: parsed.title,
            templateId: snapshot.templateId,
            ...(snapshot.defaultProjectId ? { projectId: snapshot.defaultProjectId } : {}),
            autoStart: snapshot.autoStart,
            wakeOnComplete: true,
            verifyTemplateExists: true,
            shortcutLabel: `/${snapshot.slashCommand}`,
            ...slashSourceFields({ agent, workspace }),
          });
          if (response.result.state !== "created") {
            throw new Error(response.result.message);
          }
        },
      });
      cleanups.push(stop);
      activeNames.push(snapshot.slashCommand);
    }
  };

  const dispose = () => {
    disposed = true;
    lastSignature = "";
    clear();
  };

  return {
    apply,
    dispose,
    activeCommands: () => [...activeNames],
  };
}
