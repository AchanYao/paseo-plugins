import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BarkNotifySettingsScreen } from "./client/settings.js";
import { BARK_NOTIFY_SETTINGS_ID } from "./shared/contract.js";

export default function contribute(client: PluginClientContext) {
  const removeSettings = client.addSettingsScreen({
    id: BARK_NOTIFY_SETTINGS_ID,
    title: "Bark 与多通道通知",
    icon: "Bell",
    Component: BarkNotifySettingsScreen,
  });

  const removeCommand = client.addCommandCenterItem({
    id: "bark-notify-open-settings",
    title: "打开 Bark 与多通道通知设置",
    icon: "Bell",
    keywords: ["bark", "notify", "webhook", "macos", "通知", "推送", "免打扰"],
    context: "global",
    onSelect({ openSettings }) {
      openSettings(BARK_NOTIFY_SETTINGS_ID);
    },
  });

  return () => {
    removeCommand();
    removeSettings();
  };
}
