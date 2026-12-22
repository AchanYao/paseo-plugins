import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  SearchWorkbenchScreen,
  SearchWorkbenchSidebarItem,
} from "./client/workbench-screen.js";
import {
  ACTION_OPEN_WORKBENCH_ID,
  DEFAULT_KEYBINDING_COMBO,
  WORKBENCH_SCREEN_ID,
} from "./shared/contract.js";

export default function contribute(client: PluginClientContext) {
  const removers: Array<() => void> = [];

  removers.push(
    client.addScreen({
      id: WORKBENCH_SCREEN_ID,
      title: "多条件搜索工作台",
      Component: SearchWorkbenchScreen,
    }),
  );

  removers.push(
    client.addSidebarHeaderItem({
      id: WORKBENCH_SCREEN_ID,
      title: "多条件搜索工作台",
      Component: SearchWorkbenchSidebarItem,
    }),
  );

  removers.push(
    client.addAction({
      id: ACTION_OPEN_WORKBENCH_ID,
      title: "打开多条件搜索工作台",
      icon: "Search",
      context: "global",
      run({ openScreen }) {
        openScreen({ screenId: WORKBENCH_SCREEN_ID });
      },
    }),
  );

  removers.push(
    client.addKeybinding({
      action: ACTION_OPEN_WORKBENCH_ID,
      combo: DEFAULT_KEYBINDING_COMBO,
    }),
  );

  removers.push(
    client.addCommandCenterItem({
      id: "search-workbench-cmd-open",
      action: ACTION_OPEN_WORKBENCH_ID,
      keywords: [
        "search",
        "filter",
        "facet",
        "workbench",
        "archived",
        "搜索",
        "筛选",
        "分面",
        "归档",
        "工作台",
      ],
    }),
  );

  return () => {
    for (let i = removers.length - 1; i >= 0; i -= 1) {
      removers[i]?.();
    }
  };
}
