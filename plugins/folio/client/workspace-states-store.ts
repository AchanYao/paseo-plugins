import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { PluginText } from "@getpaseo/plugin";
import type {
  FolioWorkspaceStateEntry,
  FolioWorkspaceStatesEvent,
} from "../shared/workspace-states.js";
import { buildFolioTaskUrl } from "../shared/url.js";

export const FOLIO_HEADER_BUTTON_ID = "open-folio-task";

export type WorkspaceStatesStore = {
  getSnapshot(): ReadonlyMap<string, FolioWorkspaceStateEntry>;
  getWorkspaceState(workspaceId: string): FolioWorkspaceStateEntry | undefined;
  subscribe(listener: () => void): () => void;
  apply(event: FolioWorkspaceStatesEvent): void;
  clear(): void;
};

/** Shared client-side store so all sidebar row badges read one subscription with zero per-row RPCs. */
export function createWorkspaceStatesStore(): WorkspaceStatesStore {
  let byWorkspace: ReadonlyMap<string, FolioWorkspaceStateEntry> = new Map();
  const listeners = new Set<() => void>();

  function notify() {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Keep other subscribers healthy.
      }
    }
  }

  return {
    getSnapshot() {
      return byWorkspace;
    },
    getWorkspaceState(workspaceId) {
      return byWorkspace.get(workspaceId);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    apply(event) {
      const next = new Map<string, FolioWorkspaceStateEntry>();
      for (const item of event.items) {
        if (item.workspaceId) next.set(item.workspaceId, item);
      }
      byWorkspace = next;
      notify();
    },
    clear() {
      if (byWorkspace.size === 0) return;
      byWorkspace = new Map();
      notify();
    },
  };
}

export type HeaderButtonErrorKind = "unconfigured" | "invalid" | "open_failed";

type HeaderButtonAddFn = PluginClientContext["addHeaderButton"];
type HeaderButtonRegistration = ReturnType<HeaderButtonAddFn>;

export type HeaderButtonSync = {
  apply(items: readonly FolioWorkspaceStateEntry[]): void;
  dispose(): void;
};

/**
 * Syncs one workspace header button per Folio-associated workspace. Non-Folio workspaces receive
 * no registration. Clicking with an unconfigured or invalid site rejects so Paseo surfaces a toast.
 */
export function createHeaderButtonSync(options: {
  addHeaderButton: HeaderButtonAddFn;
  openUrl: (url: string) => Promise<void>;
  title?: PluginText;
  label?: PluginText;
  formatError: (kind: HeaderButtonErrorKind, detail: string) => string;
}): HeaderButtonSync {
  const registrations = new Map<string, HeaderButtonRegistration>();
  const latestByWorkspace = new Map<string, FolioWorkspaceStateEntry>();
  let disposed = false;

  const buttonTitle: PluginText = options.title ?? "打开 Folio 任务";
  const buttonLabel: PluginText = options.label ?? "Folio";

  function handlePress(workspaceId: string): Promise<void> {
    const entry = latestByWorkspace.get(workspaceId);
    if (!entry) {
      return Promise.reject(new Error(options.formatError("open_failed", "task not linked")));
    }
    if (!entry.siteUrl) {
      const kind: HeaderButtonErrorKind = entry.siteError.includes("不能为空") ? "unconfigured" : "invalid";
      return Promise.reject(new Error(options.formatError(kind, entry.siteError || "invalid URL")));
    }
    const target = entry.taskUrl ? { ok: true as const, url: entry.taskUrl } : buildFolioTaskUrl(entry.siteUrl, entry.taskId);
    if (!target.ok) {
      return Promise.reject(new Error(options.formatError("invalid", target.message)));
    }
    return options.openUrl(target.url).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(options.formatError("open_failed", detail));
    });
  }

  return {
    apply(items) {
      if (disposed) return;
      const seen = new Set<string>();
      for (const item of items) {
        if (!item.workspaceId || !item.taskId) continue;
        seen.add(item.workspaceId);
        latestByWorkspace.set(item.workspaceId, item);
        if (!registrations.has(item.workspaceId)) {
          const workspaceId = item.workspaceId;
          const registration = options.addHeaderButton({
            id: FOLIO_HEADER_BUTTON_ID,
            workspaceId,
            button: {
              title: buttonTitle,
              label: buttonLabel,
              icon: "ExternalLink",
              behavior: {
                kind: "action",
                onPress: () => handlePress(workspaceId),
              },
            },
          });
          registrations.set(workspaceId, registration);
        }
      }
      for (const existingId of Array.from(registrations.keys())) {
        if (!seen.has(existingId)) {
          const reg = registrations.get(existingId);
          registrations.delete(existingId);
          latestByWorkspace.delete(existingId);
          reg?.remove();
        }
      }
    },
    dispose() {
      disposed = true;
      for (const reg of registrations.values()) {
        reg.remove();
      }
      registrations.clear();
      latestByWorkspace.clear();
    },
  };
}
