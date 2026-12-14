import type { PluginClientContext } from "@getpaseo/plugin/client";
import { FolioScreen, FolioSidebarItem } from "./client/screen.js";
import { FolioSettingsScreen } from "./client/settings.js";

export default function contribute(client: PluginClientContext) {
  const openSettings = () => client.openSettings("folio");
  client.addScreen({
    id: "folio",
    title: "Folio",
    Component: (props) => <FolioScreen {...props} openSettings={openSettings} />,
  });
  client.addSidebarHeaderItem({ id: "folio", title: "Folio", Component: FolioSidebarItem });
  client.addSettingsScreen({ id: "folio", title: "Folio", icon: "NotebookPen", Component: FolioSettingsScreen });
  return () => {};
}
