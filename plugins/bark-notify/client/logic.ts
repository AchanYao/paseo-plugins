import {
  DEFAULT_BARK_SERVER_URL,
  TIME_HHMM_REGEX,
  type BarkNotifySettingsValues,
  type NotifyChannel,
  type NotifyEventType,
} from "../shared/contract.js";
import { bareHostname, resolveBarkEndpointConfig, validateHttpUrl } from "../shared/redact.js";

const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/;

export const CHANNEL_LABELS: Record<NotifyChannel, string> = {
  bark: "Bark 推送",
  macos: "macOS 通知",
  webhook: "Webhook",
};

export const EVENT_TYPE_LABELS: Record<NotifyEventType, string> = {
  permission_requested: "权限确认",
  agent_finished: "回复完成",
  agent_error: "运行报错",
  test: "测试推送",
};

export type SettingsFieldErrorKey =
  | "barkServerUrl"
  | "barkKey"
  | "barkGroup"
  | "barkSound"
  | "webhookUrl"
  | "minTurnDuration"
  | "cooldown"
  | "quietHours";

/**
 * Strips any accidental device-key path from `api.day.app/<key>` (including trailing-dot `api.day.app.`)
 * and strips credentials/queries so `Bark 服务器地址` never echoes a secret key in plain text.
 */
export function sanitizeDisplayedBarkServerUrl(rawServerUrl: string): string {
  const trimmed = rawServerUrl.trim();
  if (!trimmed) return DEFAULT_BARK_SERVER_URL;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return DEFAULT_BARK_SERVER_URL;
    }
    const host = bareHostname(parsed.hostname);
    if (host === "api.day.app") {
      return "https://api.day.app";
    }
    const formattedHost = host.includes(":") ? `[${host}]` : host;
    const portPart = parsed.port ? `:${parsed.port}` : "";
    const cleanPath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol}//${formattedHost}${portPart}${cleanPath}`;
  } catch {
    return DEFAULT_BARK_SERVER_URL;
  }
}

export interface SettingsDraftInput {
  enableBark: boolean;
  barkServerUrl: string;
  barkGroup: string;
  barkSound: string;
  enableMacos: boolean;
  enableWebhook: boolean;
  notifyOnPermission: boolean;
  notifyOnFinished: boolean;
  notifyOnError: boolean;
  minTurnDurationText: string;
  cooldownText: string;
  includeBackgroundAgents: boolean;
  quietHoursEnabled: boolean;
  quietHoursStart: string;
  quietHoursEnd: string;
  allowPermissionInQuietHours: boolean;
}

export function createInitialDraft(values: BarkNotifySettingsValues): SettingsDraftInput {
  return {
    enableBark: values.enableBark,
    barkServerUrl: sanitizeDisplayedBarkServerUrl(values.barkServerUrl),
    barkGroup: values.barkGroup,
    barkSound: values.barkSound,
    enableMacos: values.enableMacos,
    enableWebhook: values.enableWebhook,
    notifyOnPermission: values.notifyOnPermission,
    notifyOnFinished: values.notifyOnFinished,
    notifyOnError: values.notifyOnError,
    minTurnDurationText: String(values.minTurnDurationSeconds),
    cooldownText: String(values.cooldownSeconds),
    includeBackgroundAgents: values.includeBackgroundAgents,
    quietHoursEnabled: values.quietHoursEnabled,
    quietHoursStart: values.quietHoursStart,
    quietHoursEnd: values.quietHoursEnd,
    allowPermissionInQuietHours: values.allowPermissionInQuietHours,
  };
}

export function isSettingsDraftDirty(params: {
  draft: SettingsDraftInput;
  values: BarkNotifySettingsValues;
  typedBarkKey: string | null;
  typedWebhookUrl: string | null;
}): boolean {
  const { draft, values, typedBarkKey, typedWebhookUrl } = params;
  if (typedBarkKey !== null || typedWebhookUrl !== null) return true;
  const baseline = createInitialDraft(values);
  return (
    draft.enableBark !== baseline.enableBark ||
    draft.barkServerUrl.trim() !== baseline.barkServerUrl.trim() ||
    draft.barkGroup.trim() !== baseline.barkGroup.trim() ||
    draft.barkSound.trim() !== baseline.barkSound.trim() ||
    draft.enableMacos !== baseline.enableMacos ||
    draft.enableWebhook !== baseline.enableWebhook ||
    draft.notifyOnPermission !== baseline.notifyOnPermission ||
    draft.notifyOnFinished !== baseline.notifyOnFinished ||
    draft.notifyOnError !== baseline.notifyOnError ||
    draft.minTurnDurationText.trim() !== baseline.minTurnDurationText ||
    draft.cooldownText.trim() !== baseline.cooldownText ||
    draft.includeBackgroundAgents !== baseline.includeBackgroundAgents ||
    draft.quietHoursEnabled !== baseline.quietHoursEnabled ||
    draft.quietHoursStart.trim() !== baseline.quietHoursStart ||
    draft.quietHoursEnd.trim() !== baseline.quietHoursEnd ||
    draft.allowPermissionInQuietHours !== baseline.allowPermissionInQuietHours
  );
}

function parseBoundedInt(
  raw: string,
  min: number,
  max: number,
  label: string,
): { ok: true; value: number } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, message: `${label}须为 ${min}–${max} 之间的非负整数。` };
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num < min || num > max) {
    return { ok: false, message: `${label}须在 ${min}–${max} 秒之间。` };
  }
  return { ok: true, value: num };
}

function hasNonRootPathname(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    return parsed.pathname !== "" && parsed.pathname !== "/";
  } catch {
    return false;
  }
}

export function validateAndNormalizeSettingsDraft(params: {
  draft: SettingsDraftInput;
  previousValues: BarkNotifySettingsValues;
  typedBarkKey: string | null;
  typedWebhookUrl: string | null;
}):
  | {
      ok: true;
      values: BarkNotifySettingsValues;
      clearedBarkKeyOnServerChange: boolean;
      extractedFromFullUrl: boolean;
    }
  | { ok: false; message: string; field: SettingsFieldErrorKey } {
  const { draft, previousValues, typedBarkKey, typedWebhookUrl } = params;

  // 1. Bark Server URL + Key
  const barkResolved = resolveBarkEndpointConfig({
    rawServerUrl: draft.barkServerUrl,
    previousServerUrl: sanitizeDisplayedBarkServerUrl(previousValues.barkServerUrl),
    previousBarkKey: previousValues.barkKey,
    typedBarkKey,
  });
  if (!barkResolved.ok) {
    const isKeyFieldError =
      typedBarkKey !== null &&
      (barkResolved.message.includes("Bark Key") || barkResolved.message.includes("推送地址"));
    return {
      ok: false,
      message: barkResolved.message,
      field: isKeyFieldError ? "barkKey" : "barkServerUrl",
    };
  }

  // Prevent accidentally storing a self-hosted Bark URL with a plaintext device key in `barkServerUrl`
  // when `barkKey` is empty.
  if (!barkResolved.barkKey && hasNonRootPathname(barkResolved.barkServerUrl)) {
    return {
      ok: false,
      field: "barkServerUrl",
      message:
        "检测到 Bark 服务器地址包含路径但尚未填写 Bark Key。为防止密钥明文保存在地址栏，请将完整 https://.../<Key> 链接粘贴到下方「Bark Key（掩码保护）」中（若为自建子路径服务，请同时填写下方 Bark Key）。",
    };
  }

  const barkGroup = draft.barkGroup.trim() || "paseo";
  if (barkGroup.length > 80 || CONTROL_CHARS_REGEX.test(barkGroup)) {
    return {
      ok: false,
      field: "barkGroup",
      message: "Bark 通知分组长度不能超过 80 个字符，且不能包含控制字符。",
    };
  }

  const barkSound = draft.barkSound.trim();
  if (barkSound.length > 80 || CONTROL_CHARS_REGEX.test(barkSound)) {
    return {
      ok: false,
      field: "barkSound",
      message: "Bark 提示音名称长度不能超过 80 个字符，且不能包含控制字符。",
    };
  }

  // 2. Webhook URL
  const candidateWebhookRaw =
    typedWebhookUrl !== null ? typedWebhookUrl.trim() : previousValues.webhookUrl.trim();
  let normalizedWebhookUrl = "";
  if (candidateWebhookRaw) {
    const hookCheck = validateHttpUrl(candidateWebhookRaw, "自定义 Webhook 地址", {
      allowQuery: true,
    });
    if (!hookCheck.ok) {
      return { ok: false, field: "webhookUrl", message: hookCheck.message };
    }
    normalizedWebhookUrl = hookCheck.url;
  } else if (draft.enableWebhook) {
    return {
      ok: false,
      field: "webhookUrl",
      message: "开启自定义 Webhook 时，请填写合法的 http:// 或 https:// 地址。",
    };
  }

  // 3. Numeric thresholds
  const minDur = parseBoundedInt(
    draft.minTurnDurationText,
    0,
    86400,
    "对话完成最短耗时阈值",
  );
  if (!minDur.ok) {
    return { ok: false, field: "minTurnDuration", message: minDur.message };
  }

  const cooldown = parseBoundedInt(draft.cooldownText, 0, 3600, "冷却去重时间");
  if (!cooldown.ok) {
    return { ok: false, field: "cooldown", message: cooldown.message };
  }

  // 4. Quiet hours
  const qStart = draft.quietHoursStart.trim();
  const qEnd = draft.quietHoursEnd.trim();
  if (!TIME_HHMM_REGEX.test(qStart) || !TIME_HHMM_REGEX.test(qEnd)) {
    return {
      ok: false,
      field: "quietHours",
      message: "免打扰时间格式须为 24 小时制 HH:MM（例如 23:00 至 08:00）。",
    };
  }
  if (draft.quietHoursEnabled && qStart === qEnd) {
    return {
      ok: false,
      field: "quietHours",
      message: "启用免打扰时段时，开始时间与结束时间不能相同。",
    };
  }

  return {
    ok: true,
    values: {
      enableBark: draft.enableBark,
      barkServerUrl: barkResolved.barkServerUrl,
      barkKey: barkResolved.barkKey,
      barkGroup,
      barkSound,
      enableMacos: draft.enableMacos,
      enableWebhook: draft.enableWebhook,
      webhookUrl: normalizedWebhookUrl,
      notifyOnPermission: draft.notifyOnPermission,
      notifyOnFinished: draft.notifyOnFinished,
      notifyOnError: draft.notifyOnError,
      minTurnDurationSeconds: minDur.value,
      cooldownSeconds: cooldown.value,
      includeBackgroundAgents: draft.includeBackgroundAgents,
      quietHoursEnabled: draft.quietHoursEnabled,
      quietHoursStart: qStart,
      quietHoursEnd: qEnd,
      allowPermissionInQuietHours: draft.allowPermissionInQuietHours,
    },
    clearedBarkKeyOnServerChange: barkResolved.clearedPreviousKeyOnServerChange,
    extractedFromFullUrl: barkResolved.extractedFromFullUrl,
  };
}

export function formatLogTime(isoTimestamp: string): string {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return isoTimestamp;
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}
