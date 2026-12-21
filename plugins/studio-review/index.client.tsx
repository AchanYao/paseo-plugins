import type { PluginClientContext } from "@getpaseo/plugin/client";
import { StudioScreen, StudioSidebarItem } from "./client/screen.js";
import { StudioSettingsScreen } from "./client/settings.js";
import {
  STUDIO_SCREEN_ID,
  STUDIO_SETTINGS_ID,
  STUDIO_SIDEBAR_ITEM_ID,
  studioAttachmentSource,
} from "./shared/contract.js";

export default function contribute(client: PluginClientContext) {
  const openSettings = () => client.openSettings(STUDIO_SETTINGS_ID);

  const removeScreen = client.addScreen({
    id: STUDIO_SCREEN_ID,
    title: "Studio",
    Component: (props) => <StudioScreen {...props} openSettings={openSettings} />,
  });

  const removeSidebarItem = client.addSidebarHeaderItem({
    id: STUDIO_SIDEBAR_ITEM_ID,
    title: "Studio",
    Component: StudioSidebarItem,
  });

  const removeSettings = client.addSettingsScreen({
    id: STUDIO_SETTINGS_ID,
    title: "Studio Review",
    icon: "Film",
    Component: StudioSettingsScreen,
  });

  const removeAttachmentSource = client.addAttachmentSource(studioAttachmentSource);

  const removeCommand = client.addCommandCenterItem({
    id: "studio-review-open",
    title: "Open Studio Review",
    icon: "Film",
    keywords: ["studio", "review", "deliverables", "drop", "kits", "media", "mp4"],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: STUDIO_SCREEN_ID });
    },
  });

  return () => {
    removeCommand();
    removeAttachmentSource();
    removeSettings();
    removeSidebarItem();
    removeScreen();
  };
}
