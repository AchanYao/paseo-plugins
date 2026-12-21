import type { BarkNotifyWatchEvent } from "../shared/contract.js";

type Listener = (event: BarkNotifyWatchEvent) => void;

export class NotifyEventBus {
  private readonly listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: BarkNotifyWatchEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  clear(): void {
    this.listeners.clear();
  }
}
