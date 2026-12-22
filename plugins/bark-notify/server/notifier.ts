import { execFile as nodeExecFile } from "node:child_process";
import crypto from "node:crypto";
import type { PluginHookAgent } from "@getpaseo/plugin/server";
import {
  DEFAULT_REQUEST_TIMEOUT_MS,
  type BarkNotifySettingsValues,
  type DeliveryLogEntry,
  type NotifyChannel,
  type NotifyEventType,
  type NotifyPriority,
} from "../shared/contract.js";
import {
  buildBarkPushTarget,
  redactSensitiveText,
  redactUrl,
  validateHttpUrl,
} from "../shared/redact.js";
import type { NotifyEventBus } from "./events.js";
import type { DeliveryLogRingBuffer, NotificationPolicyEngine } from "./policy.js";

export const OSASCRIPT_DISPLAY_NOTIFICATION =
  "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run";

export const MACOS_NOTIFICATION_TARGET = "macOS Notification Center";

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; windowsHide?: boolean },
  callback: (error: Error | null, stdout?: string, stderr?: string) => void,
) => void;

export interface NotifierOptions {
  policy: NotificationPolicyEngine;
  logs: DeliveryLogRingBuffer;
  events?: NotifyEventBus;
  fetchFn?: typeof fetch;
  execFileFn?: ExecFileLike;
  platform?: string;
  now?: () => Date;
  requestTimeoutMs?: number;
}

export interface DispatchNotificationInput {
  settings: BarkNotifySettingsValues;
  eventType: NotifyEventType;
  priority: NotifyPriority;
  title: string;
  body: string;
  agent?: PluginHookAgent;
  turnDurationSeconds?: number;
  signal?: AbortSignal;
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { timeout?: number; windowsHide?: boolean },
  callback: (error: Error | null, stdout?: string, stderr?: string) => void,
): void {
  nodeExecFile(file, [...args], options, (err, stdout, stderr) => {
    callback(err, String(stdout ?? ""), String(stderr ?? ""));
  });
}

export function isBackgroundOrSubagent(agent: PluginHookAgent | undefined): boolean {
  if (!agent) return false;
  if (agent.background === true) return true;
  if (typeof agent.parentAgentId === "string" && agent.parentAgentId.trim().length > 0) {
    return true;
  }
  return false;
}

export function formatAgentLabel(agent: PluginHookAgent): string {
  const title = agent.title?.trim();
  if (title) {
    return title.length > 48 ? `${title.slice(0, 48)}…` : title;
  }
  const shortId = agent.id.slice(0, 8);
  return `${agent.provider} (${shortId})`;
}

export function formatDurationBrief(seconds: number | undefined): string | null {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return null;
  if (seconds < 60) {
    return `${Math.max(1, Math.round(seconds))}s`;
  }
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return rem > 0 ? `${mins}m${rem}s` : `${mins}m`;
}

function isSingleErrorTimeout(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; code?: string; killed?: boolean; signal?: string };
  return (
    e.name === "AbortError" ||
    e.name === "TimeoutError" ||
    e.code === "ABORT_ERR" ||
    e.code === "ETIMEDOUT" ||
    e.code === "UND_ERR_CONNECT_TIMEOUT" ||
    e.code === "UND_ERR_HEADERS_TIMEOUT" ||
    e.killed === true ||
    e.signal === "SIGTERM"
  );
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (isSingleErrorTimeout(err)) return true;
  if (err && typeof err === "object" && "cause" in err) {
    return isSingleErrorTimeout((err as { cause?: unknown }).cause);
  }
  return false;
}

function formatErrorWithCause(err: unknown): string {
  const base = err instanceof Error ? err.message : String(err);
  if (err && typeof err === "object" && "cause" in err) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause && typeof cause === "object") {
      const c = cause as { code?: unknown; message?: unknown };
      const code = typeof c.code === "string" ? c.code : "";
      const msg = typeof c.message === "string" ? c.message : "";
      const detail = [code, msg].filter(Boolean).join(": ");
      if (detail && !base.includes(detail)) {
        return `${base} (${detail})`;
      }
    }
  }
  return base;
}

export class MultiChannelNotifier {
  private readonly policy: NotificationPolicyEngine;
  private readonly logs: DeliveryLogRingBuffer;
  private readonly events?: NotifyEventBus;
  private readonly fetchFn: typeof fetch;
  private readonly execFileFn: ExecFileLike;
  private readonly platform: string;
  private readonly now: () => Date;
  private readonly requestTimeoutMs: number;

  constructor(options: NotifierOptions) {
    this.policy = options.policy;
    this.logs = options.logs;
    this.events = options.events;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.execFileFn = options.execFileFn ?? defaultExecFile;
    this.platform = options.platform ?? process.platform;
    this.now = options.now ?? (() => new Date());
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  getPlatform(): string {
    return this.platform;
  }

  async dispatch(input: DispatchNotificationInput): Promise<DeliveryLogEntry[]> {
    const nowDate = this.now();
    const agentId = input.agent?.id ?? "system";

    const decision = this.policy.evaluate({
      settings: input.settings,
      eventType: input.eventType,
      agentId,
      isBackgroundOrSubagent: isBackgroundOrSubagent(input.agent),
      turnDurationSeconds: input.turnDurationSeconds,
      now: nowDate,
    });

    if (!decision.allow) {
      this.events?.emit({
        type: "stats-updated",
        updatedAt: nowDate.toISOString(),
      });
      return [];
    }

    const secrets = [input.settings.barkKey, input.settings.webhookUrl];
    const safeTitle = redactSensitiveText(input.title, secrets, 120) || "Paseo 通知";
    const safeBody =
      redactSensitiveText(input.body, secrets, { maxLength: 240, preserveNewlines: true }) ||
      "请打开 Paseo 查看详情。";

    const tasks: Array<Promise<DeliveryLogEntry>> = [];
    const isTest = input.eventType === "test";

    // 1. Bark channel
    if (input.settings.enableBark) {
      const hasKey = input.settings.barkKey.trim().length > 0;
      if (hasKey || isTest) {
        tasks.push(this.sendBark(input, safeTitle, safeBody, secrets));
      }
    }

    // 2. macOS Native Notification Center channel
    if (input.settings.enableMacos) {
      if (this.platform === "darwin" || isTest) {
        tasks.push(this.sendMacos(input, safeTitle, safeBody, secrets));
      }
    }

    // 3. Custom Webhook channel
    if (input.settings.enableWebhook) {
      const hasUrl = input.settings.webhookUrl.trim().length > 0;
      if (hasUrl || isTest) {
        tasks.push(this.sendWebhook(input, safeTitle, safeBody, secrets));
      }
    }

    if (tasks.length === 0) {
      return [];
    }

    this.policy.recordDispatched(agentId, input.eventType, nowDate);
    const results = await Promise.all(tasks);

    for (const entry of results) {
      this.logs.append(entry);
    }

    const latest = results[results.length - 1];
    this.events?.emit({
      type: "log-appended",
      latestId: latest?.id,
      updatedAt: this.now().toISOString(),
    });

    return results;
  }

  private async sendBark(
    input: DispatchNotificationInput,
    title: string,
    body: string,
    secrets: readonly string[],
  ): Promise<DeliveryLogEntry> {
    const startedMs = performance.now();
    const target = buildBarkPushTarget(input.settings.barkServerUrl, input.settings.barkKey);
    if (!target.ok) {
      const fallbackTarget = redactUrl(input.settings.barkServerUrl) || "https://api.day.app/***";
      return this.makeEntry({
        input,
        channel: "bark",
        target: fallbackTarget.endsWith("/***") ? fallbackTarget : `${fallbackTarget}/***`,
        title,
        status: "failed",
        latencyMs: Math.round(performance.now() - startedMs),
        errorReason: redactSensitiveText(target.message, secrets),
      });
    }

    const payload: Record<string, string> = {
      title,
      body,
      group: input.settings.barkGroup.trim() || "paseo",
      level: input.priority === "high" ? "timeSensitive" : "active",
    };
    const sound = input.settings.barkSound.trim();
    if (sound) {
      payload.sound = sound;
    }

    const { signal, cleanup, didTimeout } = this.createTimeoutSignal(input.signal);
    try {
      const response = await this.fetchFn(target.requestUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          accept: "application/json",
        },
        body: JSON.stringify(payload),
        redirect: "manual",
        signal,
      });

      const latencyMs = Math.max(0, Math.round(performance.now() - startedMs));

      if (response.status >= 300 && response.status < 400) {
        return this.makeEntry({
          input,
          channel: "bark",
          target: target.redactedTarget,
          title,
          status: "failed",
          latencyMs,
          errorReason: `已拒绝跟随 HTTP 重定向（HTTP ${response.status}）`,
        });
      }

      if (!response.ok) {
        return this.makeEntry({
          input,
          channel: "bark",
          target: target.redactedTarget,
          title,
          status: "failed",
          latencyMs,
          errorReason: `Bark 服务返回 HTTP ${response.status}`,
        });
      }

      // Optional Bark JSON code check without ever echoing raw response text on error.
      const contentType = response.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        const json = (await response.json().catch(() => null)) as { code?: unknown } | null;
        if (json && typeof json.code === "number" && json.code !== 200) {
          return this.makeEntry({
            input,
            channel: "bark",
            target: target.redactedTarget,
            title,
            status: "failed",
            latencyMs,
            errorReason: `Bark 响应业务状态码异常（code=${json.code}）`,
          });
        }
      }

      return this.makeEntry({
        input,
        channel: "bark",
        target: target.redactedTarget,
        title,
        status: "sent",
        latencyMs,
      });
    } catch (err) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startedMs));
      const reason =
        didTimeout() || isAbortOrTimeoutError(err)
          ? `请求超时（>${this.requestTimeoutMs}ms）`
          : redactSensitiveText(formatErrorWithCause(err), secrets) || "Bark 网络请求失败";
      return this.makeEntry({
        input,
        channel: "bark",
        target: target.redactedTarget,
        title,
        status: "failed",
        latencyMs,
        errorReason: reason,
      });
    } finally {
      cleanup();
    }
  }

  private async sendMacos(
    input: DispatchNotificationInput,
    title: string,
    body: string,
    secrets: readonly string[],
  ): Promise<DeliveryLogEntry> {
    const startedMs = performance.now();
    if (this.platform !== "darwin") {
      return this.makeEntry({
        input,
        channel: "macos",
        target: MACOS_NOTIFICATION_TARGET,
        title,
        status: "failed",
        latencyMs: Math.max(0, Math.round(performance.now() - startedMs)),
        errorReason: `当前守护进程宿主机非 macOS（platform=${this.platform}）`,
      });
    }

    return new Promise<DeliveryLogEntry>((resolve) => {
      this.execFileFn(
        "osascript",
        ["-e", OSASCRIPT_DISPLAY_NOTIFICATION, "--", title, body],
        { timeout: this.requestTimeoutMs, windowsHide: true },
        (err, _stdout, stderr) => {
          const latencyMs = Math.max(0, Math.round(performance.now() - startedMs));
          if (err) {
            const rawMsg = isAbortOrTimeoutError(err)
              ? `调用 macOS 通知中心超时（>${this.requestTimeoutMs}ms）`
              : redactSensitiveText(stderr || err.message, secrets) || "调用 osascript 失败";
            resolve(
              this.makeEntry({
                input,
                channel: "macos",
                target: MACOS_NOTIFICATION_TARGET,
                title,
                status: "failed",
                latencyMs,
                errorReason: rawMsg,
              }),
            );
            return;
          }
          resolve(
            this.makeEntry({
              input,
              channel: "macos",
              target: MACOS_NOTIFICATION_TARGET,
              title,
              status: "sent",
              latencyMs,
            }),
          );
        },
      );
    });
  }

  private async sendWebhook(
    input: DispatchNotificationInput,
    title: string,
    body: string,
    secrets: readonly string[],
  ): Promise<DeliveryLogEntry> {
    const startedMs = performance.now();
    const check = validateHttpUrl(input.settings.webhookUrl, "自定义 Webhook 地址", {
      allowQuery: true,
    });
    const redactedTarget = redactUrl(input.settings.webhookUrl) || "[unconfigured-webhook]";
    if (!check.ok) {
      return this.makeEntry({
        input,
        channel: "webhook",
        target: redactedTarget,
        title,
        status: "failed",
        latencyMs: Math.max(0, Math.round(performance.now() - startedMs)),
        errorReason: redactSensitiveText(check.message, secrets),
      });
    }

    // Never include `agent.cwd` so private host paths never leak to external webhook endpoints.
    const payload = {
      source: "paseo-bark-notify",
      eventType: input.eventType,
      priority: input.priority,
      title,
      body,
      text: `${title}\n${body}`,
      ...(input.agent
        ? {
            agent: {
              id: input.agent.id,
              title: input.agent.title,
              provider: input.agent.provider,
              workspaceId: input.agent.workspaceId,
            },
          }
        : {}),
      timestamp: this.now().toISOString(),
    };

    const { signal, cleanup, didTimeout } = this.createTimeoutSignal(input.signal);
    try {
      const response = await this.fetchFn(check.url, {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify(payload),
        redirect: "manual",
        signal,
      });
      const latencyMs = Math.max(0, Math.round(performance.now() - startedMs));

      if (response.status >= 300 && response.status < 400) {
        return this.makeEntry({
          input,
          channel: "webhook",
          target: redactUrl(check.url),
          title,
          status: "failed",
          latencyMs,
          errorReason: `已拦截 HTTP 重定向（HTTP ${response.status}，SSRF 防护）`,
        });
      }

      // Never read or echo upstream response body to avoid SSRF response-oracle leaks.
      if (!response.ok) {
        return this.makeEntry({
          input,
          channel: "webhook",
          target: redactUrl(check.url),
          title,
          status: "failed",
          latencyMs,
          errorReason: `Webhook 远端返回 HTTP ${response.status}`,
        });
      }

      return this.makeEntry({
        input,
        channel: "webhook",
        target: redactUrl(check.url),
        title,
        status: "sent",
        latencyMs,
      });
    } catch (err) {
      const latencyMs = Math.max(0, Math.round(performance.now() - startedMs));
      const reason =
        didTimeout() || isAbortOrTimeoutError(err)
          ? `Webhook 请求超时（>${this.requestTimeoutMs}ms）`
          : redactSensitiveText(formatErrorWithCause(err), secrets) || "Webhook 网络请求失败";
      return this.makeEntry({
        input,
        channel: "webhook",
        target: redactUrl(check.url),
        title,
        status: "failed",
        latencyMs,
        errorReason: reason,
      });
    } finally {
      cleanup();
    }
  }

  private createTimeoutSignal(parent?: AbortSignal): {
    signal: AbortSignal;
    cleanup: () => void;
    didTimeout: () => boolean;
  } {
    const controller = new AbortController();
    let timedOut = false;

    const onParentAbort = () => controller.abort();
    if (parent) {
      if (parent.aborted) {
        controller.abort();
      } else {
        parent.addEventListener("abort", onParentAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.requestTimeoutMs);

    return {
      signal: controller.signal,
      didTimeout: () => timedOut,
      cleanup: () => {
        clearTimeout(timer);
        if (parent) {
          parent.removeEventListener("abort", onParentAbort);
        }
      },
    };
  }

  private makeEntry(params: {
    input: DispatchNotificationInput;
    channel: NotifyChannel;
    target: string;
    title: string;
    status: "sent" | "failed";
    latencyMs: number;
    errorReason?: string;
  }): DeliveryLogEntry {
    return {
      id: `dlv_${crypto.randomBytes(6).toString("hex")}`,
      timestamp: this.now().toISOString(),
      eventType: params.input.eventType,
      priority: params.input.priority,
      channel: params.channel,
      target: params.target,
      ...(params.input.agent
        ? {
            agentId: params.input.agent.id,
            ...(params.input.agent.title?.trim()
              ? { agentTitle: params.input.agent.title.trim() }
              : {}),
          }
        : {}),
      title: params.title,
      status: params.status,
      latencyMs: params.latencyMs,
      ...(params.errorReason ? { errorReason: params.errorReason } : {}),
    };
  }
}
