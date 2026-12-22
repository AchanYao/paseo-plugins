import type { SideChatWatchSessionEvent } from "../shared/contract.js";
import { sanitizeStorageKey } from "./storage.js";

type Listener = (event: SideChatWatchSessionEvent) => void;

export class SideChatEventBus {
  private readonly listeners = new Map<string, Set<Listener>>();

  private keyFor(workspaceId: string, agentId: string): string {
    return `${sanitizeStorageKey(workspaceId, "workspaceId")}:${sanitizeStorageKey(agentId, "agentId")}`;
  }

  subscribe(workspaceId: string, agentId: string, listener: Listener): () => void {
    const key = this.keyFor(workspaceId, agentId);
    let bucket = this.listeners.get(key);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(key, bucket);
    }
    bucket.add(listener);
    return () => {
      const current = this.listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(key);
      }
    };
  }

  emit(event: SideChatWatchSessionEvent): void {
    const key = this.keyFor(event.workspaceId, event.agentId);
    const bucket = this.listeners.get(key);
    if (!bucket) return;
    for (const listener of [...bucket]) {
      listener(event);
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}
