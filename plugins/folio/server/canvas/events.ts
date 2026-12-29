import type { CanvasWatchCardEvent } from "../../shared/canvas/contract.js";

type Listener = (event: CanvasWatchCardEvent) => void;

interface SubscriptionEntry {
  workspaceId: string;
  cardId?: string;
  listener: Listener;
}

export class CanvasEventBus {
  private readonly entries = new Set<SubscriptionEntry>();

  subscribe(workspaceId: string, cardId: string | undefined, listener: Listener): () => void {
    const entry: SubscriptionEntry = { workspaceId, cardId, listener };
    this.entries.add(entry);
    return () => {
      this.entries.delete(entry);
    };
  }

  emit(event: CanvasWatchCardEvent): void {
    for (const entry of this.entries) {
      if (entry.workspaceId !== event.workspaceId) continue;
      if (entry.cardId && entry.cardId !== event.cardId) continue;
      try {
        entry.listener(event);
      } catch {
        // Isolate subscriber exceptions so other live listeners keep updating.
      }
    }
  }

  clear(): void {
    this.entries.clear();
  }

  get listenerCount(): number {
    return this.entries.size;
  }
}
