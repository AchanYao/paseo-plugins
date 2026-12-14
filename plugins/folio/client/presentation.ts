import type { FolioStatus } from "../shared/contract.js";
import { canOpenFolio } from "../shared/url.js";
import type { UrlSource } from "../shared/url.js";

export type StatusColor = "statusSuccess" | "statusWarning" | "statusDanger";

export function statusLabel(state: FolioStatus["state"]): string {
  if (state === "online") return "在线";
  if (state === "offline") return "离线";
  return "异常";
}

export function statusColor(state: FolioStatus["state"]): StatusColor {
  if (state === "online") return "statusSuccess";
  if (state === "offline") return "statusWarning";
  return "statusDanger";
}

export function siteModeLabel(demo: boolean): string {
  return demo ? "示例" : "日常";
}

export function openEnabledForStatus(status: Pick<FolioStatus, "url">): boolean {
  return canOpenFolio(status.url);
}

export function urlSourceLabel(source: UrlSource): string {
  if (source === "plugin_env") return "环境变量 FOLIO_PLUGIN_URL";
  if (source === "settings") return "插件设置";
  if (source === "folio_env") return "环境变量 FOLIO_BASE_URL";
  if (source === "config") return "本机 Folio 配置";
  return "默认本机地址";
}
