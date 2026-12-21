import type { PluginServerContext } from "@getpaseo/plugin/server";
import { NotifyEventBus } from "./server/events.js";
import {
  MultiChannelNotifier,
  formatAgentLabel,
  formatDurationBrief,
  type ExecFileLike,
} from "./server/notifier.js";
import {
  DeliveryLogRingBuffer,
  NotificationPolicyEngine,
  isWithinQuietHours,
} from "./server/policy.js";
import {
  barkNotifyClearLogsRpc,
  barkNotifySettings,
  barkNotifyStatusRpc,
  barkNotifyTestPushRpc,
  barkNotifyWatchLogsSub,
  type BarkNotifySettingsValues,
} from "./shared/contract.js";
import { buildBarkPushTarget, redactUrl, validateHttpUrl } from "./shared/redact.js";

export interface ServerContributeDeps {
  fetchFn?: typeof fetch;
  execFileFn?: ExecFileLike;
  platform?: string;
  now?: () => Date;
  requestTimeoutMs?: number;
}

const MAX_ACTIVE_TURN_TIMERS = 1000;

const PERMISSION_KIND_LABELS: Record<string, string> = {
  tool: "工具执行确认",
  plan: "计划审批请求",
  question: "等待回答问题",
  mode: "模式切换确认",
  other: "权限确认请求",
};

function makeTurnTimerKey(agentId: string, turnId: string | null): string {
  return `${agentId}::${turnId ?? "__latest__"}`;
}

export default function contribute(server: PluginServerContext, deps: ServerContributeDeps = {}) {
  const nowFn = deps.now ?? (() => new Date());
  const settings = server.registerSettings(barkNotifySettings);
  const events = new NotifyEventBus();
  const policy = new NotificationPolicyEngine();
  const logs = new DeliveryLogRingBuffer();
  const notifier = new MultiChannelNotifier({
    policy,
    logs,
    events,
    fetchFn: deps.fetchFn,
    execFileFn: deps.execFileFn,
    platform: deps.platform,
    now: nowFn,
    requestTimeoutMs: deps.requestTimeoutMs,
  });

  const turnStartedAt = new Map<string, number>();

  const readReadySettings = async (): Promise<BarkNotifySettingsValues | null> => {
    try {
      const state = await settings.read();
      if (state.status !== "ready") {
        return null;
      }
      return state.values;
    } catch {
      return null;
    }
  };

  const recordTurnStart = (agentId: string, turnId: string | null) => {
    const key = makeTurnTimerKey(agentId, turnId);
    turnStartedAt.delete(key);
    turnStartedAt.set(key, nowFn().getTime());
    while (turnStartedAt.size > MAX_ACTIVE_TURN_TIMERS) {
      const oldest = turnStartedAt.keys().next().value;
      if (oldest === undefined) break;
      turnStartedAt.delete(oldest);
    }
  };

  const consumeTurnDurationSeconds = (agentId: string, turnId: string | null): number | undefined => {
    const exactKey = makeTurnTimerKey(agentId, turnId);
    let startedMs = turnStartedAt.get(exactKey);
    if (startedMs !== undefined) {
      turnStartedAt.delete(exactKey);
    } else {
      const fallbackKey = makeTurnTimerKey(agentId, null);
      if (fallbackKey !== exactKey) {
        startedMs = turnStartedAt.get(fallbackKey);
        if (startedMs !== undefined) {
          turnStartedAt.delete(fallbackKey);
        }
      }
    }

    // If provider sent a non-null turnId in `turn.before` and `turnId: null` in `turn.after`,
    // consume the most recent pending timer recorded for this agent so it neither leaks nor bypasses min-duration.
    if (startedMs === undefined) {
      const prefix = `${agentId}::`;
      let latestMatchKey: string | undefined;
      for (const key of turnStartedAt.keys()) {
        if (key.startsWith(prefix)) {
          latestMatchKey = key;
        }
      }
      if (latestMatchKey !== undefined) {
        startedMs = turnStartedAt.get(latestMatchKey);
        turnStartedAt.delete(latestMatchKey);
      }
    }

    if (startedMs === undefined) return undefined;
    return Math.max(0, (nowFn().getTime() - startedMs) / 1000);
  };

  const clearAgentTimers = (agentId: string) => {
    const prefix = `${agentId}::`;
    for (const key of turnStartedAt.keys()) {
      if (key.startsWith(prefix)) {
        turnStartedAt.delete(key);
      }
    }
    policy.clearAgent(agentId);
  };

  // RPC 1: Status + Redacted Endpoints + Recent Delivery Logs
  server.handle(barkNotifyStatusRpc, async () => {
    const current = await readReadySettings();
    const barkTarget = current
      ? buildBarkPushTarget(current.barkServerUrl, current.barkKey)
      : ({ ok: false } as const);
    const webhookValid =
      current && current.webhookUrl.trim()
        ? validateHttpUrl(current.webhookUrl, "自定义 Webhook 地址", { allowQuery: true })
        : ({ ok: false } as const);
    const quietHoursActiveNow = Boolean(
      current?.quietHoursEnabled &&
        isWithinQuietHours(current.quietHoursStart, current.quietHoursEnd, nowFn()),
    );

    return {
      platform: notifier.getPlatform(),
      barkConfigured: barkTarget.ok,
      barkRedactedEndpoint: barkTarget.ok ? barkTarget.redactedTarget : null,
      webhookConfigured: webhookValid.ok,
      webhookRedactedEndpoint:
        current && current.webhookUrl.trim() ? redactUrl(current.webhookUrl) : null,
      quietHoursActiveNow,
      logs: logs.list(),
      suppressedCounts: policy.getSuppressedCounts(),
    };
  });

  // RPC 2: Send Test Push
  server.handle(barkNotifyTestPushRpc, async () => {
    const current = await readReadySettings();
    if (!current) {
      return {
        ok: false,
        summary: "插件设置无法读取，请先检查或重置配置后再试。",
        entries: [],
      };
    }

    if (!current.enableBark && !current.enableMacos && !current.enableWebhook) {
      return {
        ok: false,
        summary: "当前未启用任何通知通道，请先开启至少一个通道并保存。",
        entries: [],
      };
    }

    const entries = await notifier.dispatch({
      settings: current,
      eventType: "test",
      priority: "high",
      title: "🔔 Paseo 测试通知",
      body: "Bark 与多通道通知插件运行正常！",
    });

    const sentCount = entries.filter((e) => e.status === "sent").length;
    const failedCount = entries.filter((e) => e.status === "failed").length;

    if (entries.length === 0) {
      return {
        ok: false,
        summary: "没有可投递的通道，请检查通道配置。",
        entries: [],
      };
    }

    if (failedCount === 0) {
      return {
        ok: true,
        summary: `测试推送已成功送达 ${sentCount} 个通道。`,
        entries,
      };
    }

    const firstReason = entries.find((e) => e.status === "failed")?.errorReason ?? "请查看投递记录";
    return {
      ok: false,
      summary:
        sentCount > 0
          ? `部分通道送达（成功 ${sentCount}，失败 ${failedCount}：${firstReason}）`
          : `测试推送失败（共 ${failedCount} 个通道：${firstReason}）`,
      entries,
    };
  });

  // RPC 3: Clear Delivery Logs
  server.handle(barkNotifyClearLogsRpc, async () => {
    const cleared = logs.clear();
    events.emit({
      type: "logs-cleared",
      updatedAt: nowFn().toISOString(),
    });
    return { cleared };
  });

  // Subscription: Live Delivery Log Stream
  server.handle(barkNotifyWatchLogsSub, (_input, { push, signal }) => {
    return events.subscribe((event) => {
      if (signal.aborted) return;
      void push(event).catch(() => {
        // Ignore subscriber disconnect race
      });
    });
  });

  // Lifecycle Hook 1: Turn started -> record timestamp for min-duration filter
  const offTurnBefore = server.addHook("agent.turn.before", async ({ agent, turnId }) => {
    recordTurnStart(agent.id, turnId);
  });

  // Lifecycle Hook 2: Permission requested -> high-priority timeSensitive alert
  const offPermissionBefore = server.addHook(
    "agent.permission.before",
    async ({ agent, request }, context) => {
      if (context?.signal?.aborted) return;
      const current = await readReadySettings();
      if (!current) return;

      const label = formatAgentLabel(agent);
      const kindLabel = PERMISSION_KIND_LABELS[request.kind] ?? "权限确认请求";
      const headline = request.title?.trim() || request.name?.trim() || "";
      const desc = request.description?.trim() || "";
      const detail = [headline, desc].filter(Boolean).join(" — ");

      await notifier.dispatch({
        settings: current,
        eventType: "permission_requested",
        priority: "high",
        title: `⚠️ Paseo 需确认权限 · ${label}`,
        body: detail ? `${kindLabel}：${detail}` : `${kindLabel}，请回到 Paseo 处理。`,
        agent,
        signal: context?.signal,
      });
    },
  );

  // Lifecycle Hook 3: Turn ended -> completed (normal priority + min-duration) or failed (high priority)
  const offTurnAfter = server.addHook(
    "agent.turn.after",
    async ({ agent, turnId, outcome }, context) => {
      const durationSeconds = consumeTurnDurationSeconds(agent.id, turnId);
      if (outcome.kind === "canceled" || context?.signal?.aborted) {
        return;
      }

      const current = await readReadySettings();
      if (!current) return;

      const label = formatAgentLabel(agent);

      if (outcome.kind === "completed") {
        const durText = formatDurationBrief(durationSeconds);
        await notifier.dispatch({
          settings: current,
          eventType: "agent_finished",
          priority: "normal",
          title: `✅ Paseo 任务已完成 · ${label}`,
          body: durText
            ? `本轮回复已完成（耗时 ${durText}），请查看结果。`
            : "本轮回复已完成，请查看结果。",
          agent,
          turnDurationSeconds: durationSeconds,
          signal: context?.signal,
        });
        return;
      }

      if (outcome.kind === "failed") {
        const codePrefix = outcome.error.code ? `[${outcome.error.code}] ` : "";
        const errText = outcome.error.message?.trim() || "运行过程中发生未捕获异常";
        await notifier.dispatch({
          settings: current,
          eventType: "agent_error",
          priority: "high",
          title: `❌ Paseo 运行出错 · ${label}`,
          body: `${codePrefix}${errText}`,
          agent,
          turnDurationSeconds: durationSeconds,
          signal: context?.signal,
        });
      }
    },
  );

  // Lifecycle Hook 4 & 5: Cleanup per-agent turn timers and cooldown entries on close/archive
  const offCloseAfter = server.addHook("agent.close.after", async ({ agent }) => {
    clearAgentTimers(agent.id);
  });

  const offArchiveAfter = server.addHook("agent.archive.after", async ({ agent }) => {
    clearAgentTimers(agent.id);
  });

  return () => {
    offTurnBefore();
    offPermissionBefore();
    offTurnAfter();
    offCloseAfter();
    offArchiveAfter();
    turnStartedAt.clear();
    events.clear();
  };
}
