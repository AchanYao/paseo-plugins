import {
  MAX_DELIVERY_LOG_ENTRIES,
  TIME_HHMM_REGEX,
  type BarkNotifySettingsValues,
  type DeliveryLogEntry,
  type NotifyEventType,
  type SuppressedCounts,
} from "../shared/contract.js";

export type PolicySuppressionReason =
  | "disabled_event"
  | "background"
  | "min_duration"
  | "quiet_hours"
  | "cooldown";

export type PolicyDecision =
  | { allow: true }
  | { allow: false; reason: PolicySuppressionReason };

export interface PolicyEvaluateInput {
  settings: BarkNotifySettingsValues;
  eventType: NotifyEventType;
  agentId: string;
  isBackgroundOrSubagent: boolean;
  turnDurationSeconds?: number;
  now?: Date;
}

const MAX_COOLDOWN_ENTRIES = 500;

export function parseHhMmToMinutes(hhmm: string): number | null {
  const trimmed = hhmm.trim();
  if (!TIME_HHMM_REGEX.test(trimmed)) return null;
  const [hoursStr, minutesStr] = trimmed.split(":");
  const hours = Number(hoursStr);
  const minutes = Number(minutesStr);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  return hours * 60 + minutes;
}

/**
 * Checks whether `now` (in daemon local wall-clock time) falls inside `[startHhMm, endHhMm)`.
 * Supports midnight wraparound such as `23:00` -> `08:00`.
 */
export function isWithinQuietHours(startHhMm: string, endHhMm: string, now: Date = new Date()): boolean {
  const start = parseHhMmToMinutes(startHhMm);
  const end = parseHhMmToMinutes(endHhMm);
  if (start === null || end === null || start === end) return false;

  const current = now.getHours() * 60 + now.getMinutes();
  if (start < end) {
    return current >= start && current < end;
  }
  // Midnight wraparound (e.g. 23:00 -> 08:00)
  return current >= start || current < end;
}

export class NotificationPolicyEngine {
  private readonly lastDispatchedAt = new Map<string, number>();
  private readonly suppressed: SuppressedCounts = {
    quietHours: 0,
    cooldown: 0,
    minDuration: 0,
    background: 0,
    disabledEvent: 0,
  };

  evaluate(input: PolicyEvaluateInput): PolicyDecision {
    const { settings, eventType } = input;
    // Manual test pushes always bypass anti-spam guardrails.
    if (eventType === "test") {
      return { allow: true };
    }

    // 1. Event-type filter
    if (
      (eventType === "permission_requested" && !settings.notifyOnPermission) ||
      (eventType === "agent_finished" && !settings.notifyOnFinished) ||
      (eventType === "agent_error" && !settings.notifyOnError)
    ) {
      this.suppressed.disabledEvent += 1;
      return { allow: false, reason: "disabled_event" };
    }

    // 2. Background / Subagent filter
    if (input.isBackgroundOrSubagent && !settings.includeBackgroundAgents) {
      this.suppressed.background += 1;
      return { allow: false, reason: "background" };
    }

    // 3. Min-turn duration filter (applies to normal completed turns only; never mutes errors or permissions)
    if (
      eventType === "agent_finished" &&
      settings.minTurnDurationSeconds > 0 &&
      input.turnDurationSeconds !== undefined &&
      input.turnDurationSeconds < settings.minTurnDurationSeconds
    ) {
      this.suppressed.minDuration += 1;
      return { allow: false, reason: "min_duration" };
    }

    const now = input.now ?? new Date();

    // 4. Quiet hours check (with optional high-priority permission override)
    if (settings.quietHoursEnabled) {
      const permissionBypass =
        eventType === "permission_requested" && settings.allowPermissionInQuietHours;
      if (!permissionBypass && isWithinQuietHours(settings.quietHoursStart, settings.quietHoursEnd, now)) {
        this.suppressed.quietHours += 1;
        return { allow: false, reason: "quiet_hours" };
      }
    }

    // 5. Cooldown / deduplication per (agentId, eventType)
    if (settings.cooldownSeconds > 0) {
      const key = this.cooldownKey(input.agentId, eventType);
      const previousMs = this.lastDispatchedAt.get(key);
      const cooldownMs = settings.cooldownSeconds * 1000;
      if (previousMs !== undefined && now.getTime() - previousMs < cooldownMs) {
        this.suppressed.cooldown += 1;
        return { allow: false, reason: "cooldown" };
      }
    }

    return { allow: true };
  }

  recordDispatched(agentId: string, eventType: NotifyEventType, now: Date = new Date()): void {
    if (eventType === "test") return;
    const key = this.cooldownKey(agentId, eventType);
    // Re-insert so Map iteration order stays oldest-first for bounded LRU pruning.
    this.lastDispatchedAt.delete(key);
    this.lastDispatchedAt.set(key, now.getTime());
    while (this.lastDispatchedAt.size > MAX_COOLDOWN_ENTRIES) {
      const oldestKey = this.lastDispatchedAt.keys().next().value;
      if (oldestKey === undefined) break;
      this.lastDispatchedAt.delete(oldestKey);
    }
  }

  clearAgent(agentId: string): void {
    const prefix = `${agentId}::`;
    for (const key of this.lastDispatchedAt.keys()) {
      if (key.startsWith(prefix)) {
        this.lastDispatchedAt.delete(key);
      }
    }
  }

  getSuppressedCounts(): SuppressedCounts {
    return { ...this.suppressed };
  }

  private cooldownKey(agentId: string, eventType: NotifyEventType): string {
    return `${agentId}::${eventType}`;
  }
}

export class DeliveryLogRingBuffer {
  private readonly capacity: number;
  private readonly entries: DeliveryLogEntry[] = [];

  constructor(capacity = MAX_DELIVERY_LOG_ENTRIES) {
    this.capacity = Math.max(1, capacity);
  }

  append(entry: DeliveryLogEntry): void {
    this.entries.unshift({ ...entry });
    if (this.entries.length > this.capacity) {
      this.entries.length = this.capacity;
    }
  }

  list(): DeliveryLogEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  clear(): number {
    const count = this.entries.length;
    this.entries.length = 0;
    return count;
  }
}
