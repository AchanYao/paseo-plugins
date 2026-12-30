import type { FolioCanvasSettings } from "../shared/canvas-settings.js";
import type { FolioTemplateShortcut } from "../shared/template-shortcuts.js";

export type FolioSettingsFormValues = {
  url: string;
  healthUrl: string;
  token: string;
  enableAgentTools: boolean;
  templateShortcuts: FolioTemplateShortcut[];
  canvas: FolioCanvasSettings;
};

export type CanvasStorageValidationResult = {
  ok: boolean;
  normalized: string;
  resolvedRoot: string | null;
  error: string | null;
  activeBaseDir: string | null;
  isCustom: boolean;
  hostPlatform: "win32" | "posix";
};

export type CanvasSettingsValidationContext = {
  candidateStorageDir: string;
  revision: string;
  instance: number;
};

export function sameCanvasSettings(left: FolioCanvasSettings, right: FolioCanvasSettings): boolean {
  return (
    left.enabled === right.enabled &&
    left.enableAgentTools === right.enableAgentTools &&
    left.allowFolioStageAgents === right.allowFolioStageAgents &&
    left.storageDir === right.storageDir
  );
}

export function canvasSettingsStatusLabel(input: {
  saving: boolean;
  error: boolean;
  dirty: boolean;
  saved: boolean;
}): string {
  if (input.saving) return "正在保存…";
  if (input.error) return "未保存";
  if (input.dirty) return "有未保存的更改";
  if (input.saved) return "已保存到本机";
  return "";
}

export function canvasStageToolsHint(enableAgentTools: boolean): string {
  return enableAgentTools ? "仅限交互式阶段会话。" : "需先开启 Agent 画布工具。";
}

export function shouldShowCanvasActiveRoot(input: {
  draftStorageDir: string;
  savedStorageDir: string;
  error: string;
}): boolean {
  return input.draftStorageDir.trim() !== input.savedStorageDir || Boolean(input.error);
}

/**
 * A host validation result may only update/commit the current form when the
 * candidate path, form instance, and baseline revision are all unchanged.
 */
export function isCanvasStorageValidationCurrent(
  request: CanvasSettingsValidationContext,
  current: CanvasSettingsValidationContext & { cancelled: boolean },
): boolean {
  if (current.cancelled) return false;
  return (
    request.candidateStorageDir === current.candidateStorageDir &&
    request.revision === current.revision &&
    request.instance === current.instance
  );
}
