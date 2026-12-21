import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const BARK_NOTIFY_SETTINGS_ID = "bark-notify";
export const DEFAULT_BARK_SERVER_URL = "https://api.day.app";
export const MAX_DELIVERY_LOG_ENTRIES = 50;
export const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
export const TIME_HHMM_REGEX = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export const notifyEventTypeSchema = z.enum([
  "permission_requested",
  "agent_finished",
  "agent_error",
  "test",
]);
export type NotifyEventType = z.infer<typeof notifyEventTypeSchema>;

export const notifyPrioritySchema = z.enum(["high", "normal"]);
export type NotifyPriority = z.infer<typeof notifyPrioritySchema>;

export const notifyChannelSchema = z.enum(["bark", "macos", "webhook"]);
export type NotifyChannel = z.infer<typeof notifyChannelSchema>;

export const deliveryStatusSchema = z.enum(["sent", "failed"]);
export type DeliveryStatus = z.infer<typeof deliveryStatusSchema>;

export const barkNotifySettings = defineSettings({
  id: BARK_NOTIFY_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: z.object({
    enableBark: z.boolean().default(true),
    barkServerUrl: z.string().default(DEFAULT_BARK_SERVER_URL),
    barkKey: z.string().default(""),
    barkGroup: z.string().max(80).default("paseo"),
    barkSound: z.string().max(80).default("bell"),
    enableMacos: z.boolean().default(true),
    enableWebhook: z.boolean().default(false),
    webhookUrl: z.string().default(""),
    notifyOnPermission: z.boolean().default(true),
    notifyOnFinished: z.boolean().default(true),
    notifyOnError: z.boolean().default(true),
    minTurnDurationSeconds: z.number().int().min(0).max(86400).default(5),
    cooldownSeconds: z.number().int().min(0).max(3600).default(15),
    includeBackgroundAgents: z.boolean().default(false),
    quietHoursEnabled: z.boolean().default(false),
    quietHoursStart: z.string().regex(TIME_HHMM_REGEX, "时间格式须为 HH:MM").default("23:00"),
    quietHoursEnd: z.string().regex(TIME_HHMM_REGEX, "时间格式须为 HH:MM").default("08:00"),
    allowPermissionInQuietHours: z.boolean().default(true),
  }),
});

export type BarkNotifySettingsValues = z.output<typeof barkNotifySettings.schema>;
export type SaveBarkNotifySettings = (
  values: BarkNotifySettingsValues,
  revision: string,
) => Promise<boolean>;

export const deliveryLogEntrySchema = z.object({
  id: z.string().min(1),
  timestamp: z.string(),
  eventType: notifyEventTypeSchema,
  priority: notifyPrioritySchema,
  channel: notifyChannelSchema,
  target: z.string().min(1),
  agentId: z.string().optional(),
  agentTitle: z.string().optional(),
  title: z.string(),
  status: deliveryStatusSchema,
  latencyMs: z.number().int().nonnegative(),
  errorReason: z.string().optional(),
});
export type DeliveryLogEntry = z.infer<typeof deliveryLogEntrySchema>;

export const suppressedCountsSchema = z.object({
  quietHours: z.number().int().nonnegative(),
  cooldown: z.number().int().nonnegative(),
  minDuration: z.number().int().nonnegative(),
  background: z.number().int().nonnegative(),
  disabledEvent: z.number().int().nonnegative(),
});
export type SuppressedCounts = z.infer<typeof suppressedCountsSchema>;

export const barkNotifyStatusRpc = defineRpc({
  name: "bark-notify.status.get",
  input: z.object({}),
  output: z.object({
    platform: z.string(),
    barkConfigured: z.boolean(),
    barkRedactedEndpoint: z.string().nullable(),
    webhookConfigured: z.boolean(),
    webhookRedactedEndpoint: z.string().nullable(),
    quietHoursActiveNow: z.boolean(),
    logs: z.array(deliveryLogEntrySchema).max(MAX_DELIVERY_LOG_ENTRIES),
    suppressedCounts: suppressedCountsSchema,
  }),
});
export type BarkNotifyStatusOutput = z.output<typeof barkNotifyStatusRpc.output>;

export const barkNotifyTestPushRpc = defineRpc({
  name: "bark-notify.test.send",
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    summary: z.string(),
    entries: z.array(deliveryLogEntrySchema),
  }),
});
export type BarkNotifyTestPushOutput = z.output<typeof barkNotifyTestPushRpc.output>;

export const barkNotifyClearLogsRpc = defineRpc({
  name: "bark-notify.logs.clear",
  input: z.object({}),
  output: z.object({
    cleared: z.number().int().nonnegative(),
  }),
});

export const barkNotifyWatchEventSchema = z.object({
  type: z.enum(["log-appended", "logs-cleared", "stats-updated"]),
  latestId: z.string().optional(),
  updatedAt: z.string(),
});
export type BarkNotifyWatchEvent = z.infer<typeof barkNotifyWatchEventSchema>;

export const barkNotifyWatchLogsSub = defineSubscription({
  name: "bark-notify.logs.watch",
  input: z.object({}),
  event: barkNotifyWatchEventSchema,
});
