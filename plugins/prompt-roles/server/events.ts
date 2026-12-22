import type { PromptRolesWatchEvent } from "../shared/contract.js";

interface Subscriber {
  agentId?: string;
  listener: (event: PromptRolesWatchEvent) => void;
}

export class PromptRolesEventBus {
  private readonly subscribers = new Set<Subscriber>();

  subscribe(
    agentId: string | undefined,
    listener: (event: PromptRolesWatchEvent) => void,
  ): () => void {
    const entry: Subscriber = { agentId, listener };
    this.subscribers.add(entry);
    return () => {
      this.subscribers.delete(entry);
    };
  }

  emit(event: PromptRolesWatchEvent): void {
    for (const sub of this.subscribers) {
      if (
        event.type === "session-role-updated" &&
        sub.agentId &&
        event.agentId &&
        sub.agentId !== event.agentId
      ) {
        continue;
      }
      sub.listener(event);
    }
  }

  clear(): void {
    this.subscribers.clear();
  }
}
