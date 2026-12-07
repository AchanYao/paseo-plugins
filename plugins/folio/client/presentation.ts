import type { FolioStatus } from "../shared/contract.js";
import { canOpenFolio } from "../shared/url.js";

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
