import { describe, expect, it } from "vitest";
import {
  DeliveryLogRingBuffer,
  NotificationPolicyEngine,
  isWithinQuietHours,
} from "../server/policy.js";
import { barkNotifySettings, type BarkNotifySettingsValues } from "../shared/contract.js";

function baseSettings(overrides: Partial<BarkNotifySettingsValues> = {}): BarkNotifySettingsValues {
  return {
    ...barkNotifySettings.schema.parse({}),
    ...overrides,
  };
}

function localDate(hours: number, minutes: number): Date {
  return new Date(2026, 11, 22, hours, minutes, 0, 0);
}

describe("Smart anti-spam guardrails (server/policy.ts)", () => {
  it("evaluates midnight-wraparound quiet hours (23:00–08:00) accurately across midnight boundaries", () => {
    expect(isWithinQuietHours("23:00", "08:00", localDate(22, 59))).toBe(false);
    expect(isWithinQuietHours("23:00", "08:00", localDate(23, 0))).toBe(true);
    expect(isWithinQuietHours("23:00", "08:00", localDate(0, 0))).toBe(true);
    expect(isWithinQuietHours("23:00", "08:00", localDate(1, 35))).toBe(true);
    expect(isWithinQuietHours("23:00", "08:00", localDate(7, 59))).toBe(true);
    expect(isWithinQuietHours("23:00", "08:00", localDate(8, 0))).toBe(false);
  });

  it("evaluates same-day quiet hours windows and treats equal start/end as an empty window", () => {
    expect(isWithinQuietHours("12:30", "14:00", localDate(12, 29))).toBe(false);
    expect(isWithinQuietHours("12:30", "14:00", localDate(12, 30))).toBe(true);
    expect(isWithinQuietHours("12:30", "14:00", localDate(13, 59))).toBe(true);
    expect(isWithinQuietHours("12:30", "14:00", localDate(14, 0))).toBe(false);
    expect(isWithinQuietHours("00:00", "00:00", localDate(0, 0))).toBe(false);
  });

  it("mutes completed and error alerts during active quiet hours", () => {
    const engine = new NotificationPolicyEngine();
    const quietSettings = baseSettings({
      quietHoursEnabled: true,
      quietHoursStart: "23:00",
      quietHoursEnd: "08:00",
      cooldownSeconds: 0,
    });
    const at2am = localDate(2, 0);

    expect(
      engine.evaluate({
        settings: quietSettings,
        eventType: "agent_finished",
        agentId: "agent_1",
        isBackgroundOrSubagent: false,
        turnDurationSeconds: 20,
        now: at2am,
      }),
    ).toEqual({ allow: false, reason: "quiet_hours" });

    expect(
      engine.evaluate({
        settings: quietSettings,
        eventType: "agent_error",
        agentId: "agent_1",
        isBackgroundOrSubagent: false,
        now: at2am,
      }),
    ).toEqual({ allow: false, reason: "quiet_hours" });
  });

  it("honors allowPermissionInQuietHours override (true allows permission alerts, false mutes them)", () => {
    const engine = new NotificationPolicyEngine();
    const at2am = localDate(2, 0);

    expect(
      engine.evaluate({
        settings: baseSettings({
          quietHoursEnabled: true,
          quietHoursStart: "23:00",
          quietHoursEnd: "08:00",
          allowPermissionInQuietHours: true,
        }),
        eventType: "permission_requested",
        agentId: "agent_1",
        isBackgroundOrSubagent: false,
        now: at2am,
      }),
    ).toEqual({ allow: true });

    expect(
      engine.evaluate({
        settings: baseSettings({
          quietHoursEnabled: true,
          quietHoursStart: "23:00",
          quietHoursEnd: "08:00",
          allowPermissionInQuietHours: false,
        }),
        eventType: "permission_requested",
        agentId: "agent_1",
        isBackgroundOrSubagent: false,
        now: at2am,
      }),
    ).toEqual({ allow: false, reason: "quiet_hours" });
  });

  it("deduplicates per (agentId, eventType) within cooldownSeconds without blocking other events or agents", () => {
    const engine = new NotificationPolicyEngine();
    const settings = baseSettings({ cooldownSeconds: 15, quietHoursEnabled: false });
    const t0 = new Date("2026-12-22T10:00:00.000Z");

    expect(
      engine.evaluate({
        settings,
        eventType: "permission_requested",
        agentId: "agent_A",
        isBackgroundOrSubagent: false,
        now: t0,
      }),
    ).toEqual({ allow: true });
    engine.recordDispatched("agent_A", "permission_requested", t0);

    const t4 = new Date(t0.getTime() + 4_000);
    expect(
      engine.evaluate({
        settings,
        eventType: "permission_requested",
        agentId: "agent_A",
        isBackgroundOrSubagent: false,
        now: t4,
      }),
    ).toEqual({ allow: false, reason: "cooldown" });

    // Different eventType on same agent -> allowed
    expect(
      engine.evaluate({
        settings,
        eventType: "agent_error",
        agentId: "agent_A",
        isBackgroundOrSubagent: false,
        now: t4,
      }),
    ).toEqual({ allow: true });

    // Different agent on same eventType -> allowed
    expect(
      engine.evaluate({
        settings,
        eventType: "permission_requested",
        agentId: "agent_B",
        isBackgroundOrSubagent: false,
        now: t4,
      }),
    ).toEqual({ allow: true });

    // After 15s -> allowed again
    const t15 = new Date(t0.getTime() + 15_000);
    expect(
      engine.evaluate({
        settings,
        eventType: "permission_requested",
        agentId: "agent_A",
        isBackgroundOrSubagent: false,
        now: t15,
      }),
    ).toEqual({ allow: true });
  });

  it("filters quick turns (< minTurnDurationSeconds) for agent_finished while allowing errors and unknown durations", () => {
    const engine = new NotificationPolicyEngine();
    const daytime = localDate(10, 0);

    expect(
      engine.evaluate({
        settings: baseSettings({ minTurnDurationSeconds: 5 }),
        eventType: "agent_finished",
        agentId: "fg_1",
        isBackgroundOrSubagent: false,
        turnDurationSeconds: 2.1,
        now: daytime,
      }),
    ).toEqual({ allow: false, reason: "min_duration" });

    expect(
      engine.evaluate({
        settings: baseSettings({ minTurnDurationSeconds: 5 }),
        eventType: "agent_finished",
        agentId: "fg_1",
        isBackgroundOrSubagent: false,
        turnDurationSeconds: undefined,
        now: daytime,
      }),
    ).toEqual({ allow: true });

    expect(
      engine.evaluate({
        settings: baseSettings({ minTurnDurationSeconds: 60, notifyOnError: true }),
        eventType: "agent_error",
        agentId: "fg_1",
        isBackgroundOrSubagent: false,
        turnDurationSeconds: 0.3,
        now: daytime,
      }),
    ).toEqual({ allow: true });
  });

  it("filters background/subagent sessions unless includeBackgroundAgents is true and honors event toggles", () => {
    const engine = new NotificationPolicyEngine();
    const daytime = localDate(10, 0);

    expect(
      engine.evaluate({
        settings: baseSettings({ includeBackgroundAgents: false }),
        eventType: "agent_finished",
        agentId: "sub_1",
        isBackgroundOrSubagent: true,
        turnDurationSeconds: 30,
        now: daytime,
      }),
    ).toEqual({ allow: false, reason: "background" });

    expect(
      engine.evaluate({
        settings: baseSettings({ includeBackgroundAgents: true }),
        eventType: "agent_finished",
        agentId: "sub_1",
        isBackgroundOrSubagent: true,
        turnDurationSeconds: 30,
        now: daytime,
      }),
    ).toEqual({ allow: true });

    expect(
      engine.evaluate({
        settings: baseSettings({ notifyOnError: false }),
        eventType: "agent_error",
        agentId: "fg_1",
        isBackgroundOrSubagent: false,
        now: daytime,
      }),
    ).toEqual({ allow: false, reason: "disabled_event" });
  });

  it("lets test pushes bypass all guardrails and caps DeliveryLogRingBuffer at 50 newest entries", () => {
    const engine = new NotificationPolicyEngine();
    expect(
      engine.evaluate({
        settings: baseSettings({
          notifyOnPermission: false,
          notifyOnFinished: false,
          notifyOnError: false,
          quietHoursEnabled: true,
          quietHoursStart: "00:00",
          quietHoursEnd: "23:59",
        }),
        eventType: "test",
        agentId: "test",
        isBackgroundOrSubagent: true,
        turnDurationSeconds: 0,
        now: localDate(10, 0),
      }),
    ).toEqual({ allow: true });

    const buffer = new DeliveryLogRingBuffer(50);
    for (let i = 1; i <= 58; i += 1) {
      buffer.append({
        id: `log_${i}`,
        timestamp: `2026-12-22T01:00:${String(i % 60).padStart(2, "0")}.000Z`,
        eventType: "agent_finished",
        priority: "normal",
        channel: "bark",
        target: "https://api.day.app/***",
        title: `Entry ${i}`,
        status: "sent",
        latencyMs: i,
      });
    }

    const logs = buffer.list();
    expect(logs).toHaveLength(50);
    expect(logs[0]?.id).toBe("log_58");
    expect(logs[49]?.id).toBe("log_9");
    expect(buffer.clear()).toBe(50);
    expect(buffer.list()).toHaveLength(0);
  });
});
