import type { CanvasStageReceipt } from "../../shared/canvas/contract.js";

export type StageExportNotice = CanvasStageReceipt | { state: "transport_unknown"; message: string; taskUrl?: string };
export type StageExportEntry = {
  scope: string;
  versionScope: string;
  item: string;
  receipt: StageExportNotice | null;
};

/** Session-local display, shared by timeline and review frames. The daemon owns write deduplication. */
export function createStageReceiptStore() {
  const entries = new Map<string, StageExportEntry>();
  const listeners = new Set<() => void>();
  let revision = 0;
  const publish = () => {
    revision += 1;
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    snapshot: () => revision,
    byVersion(versionScope: string) {
      const result: StageExportEntry[] = [];
      for (const entry of entries.values()) if (entry.versionScope === versionScope) result.push(entry);
      return result;
    },
    pending(scope: string) {
      for (const entry of entries.values()) if (entry.scope === scope && !entry.receipt) return true;
      return false;
    },
    begin(scope: string, versionScope: string, item: string) {
      const key = JSON.stringify([versionScope, item]);
      const previous = entries.get(key);
      if (previous && previous.receipt?.state !== "rejected") return null;
      if (entries.size >= 256 && !previous) {
        let evicted = false;
        for (const [id, entry] of entries) {
          if (entry.receipt?.state === "rejected" || entry.receipt?.state === "uploaded") {
            evicted = entries.delete(id);
            break;
          }
        }
        if (!evicted) return null;
      }
      const entry = { scope, versionScope, item, receipt: null };
      entries.delete(key);
      entries.set(key, entry);
      publish();
      return (receipt: StageExportNotice) => {
        if (entries.get(key) !== entry) return;
        entries.set(key, { ...entry, receipt });
        publish();
      };
    },
    dismissRejections(versionScope: string) {
      let changed = false;
      for (const [key, entry] of entries) {
        if (entry.versionScope === versionScope && entry.receipt?.state === "rejected") changed = entries.delete(key) || changed;
      }
      if (changed) publish();
    },
  };
}

export const stageReceiptStore = createStageReceiptStore();
