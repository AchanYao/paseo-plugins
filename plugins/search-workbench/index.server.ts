import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { SearchIndexService } from "./server/indexer.js";
import {
  ArchivedWorkspaceStore,
  SavedViewsStore,
  resolveSearchDataDir,
} from "./server/storage.js";
import {
  searchQueryRpc,
  searchRefreshRpc,
  searchViewsDeleteRpc,
  searchViewsListRpc,
  searchViewsSaveRpc,
} from "./shared/contract.js";

export default function contribute(server: PluginServerContext) {
  const getBaseDir = () => resolveSearchDataDir();
  const viewsStore = new SavedViewsStore(getBaseDir);
  const archiveStore = new ArchivedWorkspaceStore(getBaseDir);
  const indexService = new SearchIndexService({ archiveStore });

  server.handle(searchQueryRpc, async (input, context) => {
    return indexService.query(context.paseo, input);
  });

  server.handle(searchRefreshRpc, async (_input, context) => {
    return indexService.refresh(context.paseo);
  });

  server.handle(searchViewsListRpc, async () => {
    const views = await viewsStore.listViews();
    return { views };
  });

  server.handle(searchViewsSaveRpc, async (input) => {
    return viewsStore.saveView(input);
  });

  server.handle(searchViewsDeleteRpc, async (input) => {
    return viewsStore.deleteView(input.id);
  });

  const removers: Array<() => void> = [];

  removers.push(
    server.addHook("workspace.archive.after", async ({ workspace }) => {
      const cached = indexService.lookupCachedWorkspace(workspace.id);
      const cwdName = workspace.cwd
        ? path.basename(workspace.cwd.replace(/[\\/]+$/, "")) || null
        : null;
      try {
        await archiveStore.recordArchivedWorkspace({
          id: workspace.id,
          name: workspace.name ?? cached?.name ?? null,
          projectId: workspace.projectId ?? cached?.projectId ?? null,
          projectName: cached?.projectName ?? null,
          cwdName,
          branch: cached?.branch ?? null,
          archivedAt: workspace.archivedAt ?? new Date().toISOString(),
        });
      } catch (err) {
        console.error(
          "[search-workbench] failed to persist archived workspace metadata:",
          err instanceof Error ? err.message : String(err),
        );
      } finally {
        indexService.markDirty();
      }
    }),
  );

  const structuralHooks = [
    "workspace.create.after",
    "agent.create.after",
    "agent.archive.after",
    "agent.close.after",
  ] as const;

  for (const hookName of structuralHooks) {
    removers.push(
      server.addHook(hookName, async () => {
        indexService.markDirty();
      }),
    );
  }

  const softDirtyHooks = [
    "agent.turn.before",
    "agent.turn.after",
    "agent.permission.before",
    "agent.permission.after",
  ] as const;

  for (const hookName of softDirtyHooks) {
    removers.push(
      server.addHook(hookName, async () => {
        indexService.markSoftDirty();
      }),
    );
  }

  return () => {
    for (let i = removers.length - 1; i >= 0; i -= 1) {
      removers[i]?.();
    }
  };
}
