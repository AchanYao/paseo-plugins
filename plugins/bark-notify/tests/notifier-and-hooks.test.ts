import type { PluginHookAgent, PluginServerContext } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";
import {
  MultiChannelNotifier,
  OSASCRIPT_DISPLAY_NOTIFICATION,
  isBackgroundOrSubagent,
} from "../server/notifier.js";
import { DeliveryLogRingBuffer, NotificationPolicyEngine } from "../server/policy.js";
import {
  barkNotifyClearLogsRpc,
  barkNotifySettings,
  barkNotifyStatusRpc,
  barkNotifyTestPushRpc,
  barkNotifyWatchLogsSub,
  type BarkNotifySettingsValues,
} from "../shared/contract.js";

function makeSettings(overrides: Partial<BarkNotifySettingsValues> = {}): BarkNotifySettingsValues {
  return {
    ...barkNotifySettings.schema.parse({}),
    ...overrides,
  };
}

function makeAgent(overrides: Partial<PluginHookAgent> = {}): PluginHookAgent {
  return {
    id: "agt_12345678",
    workspaceId: "wks_demo",
    parentAgentId: null,
    provider: "codex",
    cwd: "/workspace/sensitive-local-path",
    title: "重构鉴权模块",
    background: false,
    metadata: {},
    ...overrides,
  };
}

describe("Multi-channel notifier security & transport behavior (server/notifier.ts)", () => {
  it("dispatches Bark POST JSON with level=timeSensitive for permissions and redacts Bark key in logs", async () => {
    const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), init: init ?? {} });
      return new Response(JSON.stringify({ code: 200, message: "success" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const logs = new DeliveryLogRingBuffer();
    const notifier = new MultiChannelNotifier({
      policy: new NotificationPolicyEngine(),
      logs,
      fetchFn: fetchFn as unknown as typeof fetch,
      execFileFn: vi.fn(),
      platform: "darwin",
    });

    const entries = await notifier.dispatch({
      settings: makeSettings({
        enableBark: true,
        barkServerUrl: "https://api.day.app",
        barkKey: "MyTopSecretBarkKey42",
        barkGroup: "paseo-alerts",
        barkSound: "bell",
        enableMacos: false,
        enableWebhook: false,
      }),
      eventType: "permission_requested",
      priority: "high",
      title: "⚠️ Paseo 需确认权限",
      body: "工具执行确认：git push",
      agent: makeAgent(),
    });

    expect(entries).toHaveLength(1);
    expect(entries[0]?.status).toBe("sent");
    expect(entries[0]?.target).toBe("https://api.day.app/***");
    expect(JSON.stringify(entries)).not.toContain("MyTopSecretBarkKey42");

    expect(fetchCalls[0]?.url).toBe("https://api.day.app/MyTopSecretBarkKey42");
    expect(fetchCalls[0]?.init.redirect).toBe("manual");
    expect(JSON.parse(String(fetchCalls[0]?.init.body))).toEqual({
      title: "⚠️ Paseo 需确认权限",
      body: "工具执行确认：git push",
      group: "paseo-alerts",
      sound: "bell",
      level: "timeSensitive",
    });
  });

  it("redacts Bark key from thrown network errors and blocks Bark HTTP 3xx redirects", async () => {
    const logs = new DeliveryLogRingBuffer();
    const settings = makeSettings({
      enableBark: true,
      barkServerUrl: "https://api.day.app",
      barkKey: "MyTopSecretBarkKey42",
      enableMacos: false,
      enableWebhook: false,
      cooldownSeconds: 0,
    });

    const failingNotifier = new MultiChannelNotifier({
      policy: new NotificationPolicyEngine(),
      logs,
      fetchFn: vi.fn(async () => {
        const cause = Object.assign(new Error("connect ECONNRESET 203.0.113.10:443"), {
          code: "ECONNRESET",
        });
        throw new TypeError(
          "fetch to https://api.day.app/MyTopSecretBarkKey42 failed",
          { cause },
        );
      }) as unknown as typeof fetch,
      execFileFn: vi.fn(),
      platform: "darwin",
    });

    const failedEntries = await failingNotifier.dispatch({
      settings,
      eventType: "agent_finished",
      priority: "normal",
      title: "完成",
      body: "已完成",
      agent: makeAgent({ id: "agt_other" }),
    });
    expect(failedEntries[0]?.status).toBe("failed");
    expect(failedEntries[0]?.errorReason).toContain("https://api.day.app/***");
    expect(JSON.stringify(failedEntries)).not.toContain("MyTopSecretBarkKey42");

    const redirectNotifier = new MultiChannelNotifier({
      policy: new NotificationPolicyEngine(),
      logs,
      fetchFn: vi.fn(async () => {
        return new Response("", {
          status: 301,
          headers: { location: "http://evil.internal/steal" },
        });
      }) as unknown as typeof fetch,
      execFileFn: vi.fn(),
      platform: "darwin",
    });
    const redirEntries = await redirectNotifier.dispatch({
      settings,
      eventType: "test",
      priority: "high",
      title: "测试",
      body: "测试",
    });
    expect(redirEntries[0]?.status).toBe("failed");
    expect(redirEntries[0]?.errorReason).toContain("重定向");
    expect(redirEntries[0]?.errorReason).not.toContain("evil.internal");
  });

  it("invokes macOS osascript via execFile with '--' argv separator to prevent shell/AppleScript injection", async () => {
    const execCalls: Array<{ file: string; args: readonly string[] }> = [];
    const execFileFn = vi.fn(
      (
        file: string,
        args: readonly string[],
        _opts: { timeout?: number; windowsHide?: boolean },
        cb: (err: Error | null) => void,
      ) => {
        execCalls.push({ file, args });
        cb(null);
      },
    );

    const notifier = new MultiChannelNotifier({
      policy: new NotificationPolicyEngine(),
      logs: new DeliveryLogRingBuffer(),
      fetchFn: vi.fn() as unknown as typeof fetch,
      execFileFn,
      platform: "darwin",
    });

    const maliciousTitle = `-e "$(touch /tmp/pwn)" & do shell script "whoami"`;
    const maliciousBody = `\`id\` \\ "quote" \n newline`;

    const res = await notifier.dispatch({
      settings: makeSettings({
        enableBark: false,
        enableMacos: true,
        enableWebhook: false,
      }),
      eventType: "permission_requested",
      priority: "high",
      title: maliciousTitle,
      body: maliciousBody,
      agent: makeAgent(),
    });

    expect(res[0]?.status).toBe("sent");
    expect(execCalls[0]?.file).toBe("osascript");
    expect(execCalls[0]?.args).toEqual([
      "-e",
      OSASCRIPT_DISPLAY_NOTIFICATION,
      "--",
      maliciousTitle,
      maliciousBody,
    ]);
  });

  it("fails gracefully on non-darwin hosts for macOS notifications and detects background/subagents", async () => {
    expect(isBackgroundOrSubagent(makeAgent({ background: true }))).toBe(true);
    expect(isBackgroundOrSubagent(makeAgent({ parentAgentId: "agt_parent" }))).toBe(true);
    expect(isBackgroundOrSubagent(makeAgent({ background: false, parentAgentId: null }))).toBe(
      false,
    );

    const linuxExec = vi.fn();
    const linuxNotifier = new MultiChannelNotifier({
      policy: new NotificationPolicyEngine(),
      logs: new DeliveryLogRingBuffer(),
      fetchFn: vi.fn() as unknown as typeof fetch,
      execFileFn: linuxExec,
      platform: "linux",
    });
    const linuxRes = await linuxNotifier.dispatch({
      settings: makeSettings({ enableBark: false, enableMacos: true, enableWebhook: false }),
      eventType: "test",
      priority: "normal",
      title: "测试",
      body: "测试内容",
    });
    expect(linuxExec).not.toHaveBeenCalled();
    expect(linuxRes[0]?.status).toBe("failed");
    expect(linuxRes[0]?.errorReason).toContain("macOS");
  });

  it("enforces Webhook SSRF-safe redirect blocking, omits local cwd paths, and suppresses upstream HTTP error bodies", async () => {
    const webhookBodies: unknown[] = [];
    let mode: "ok" | "redirect" | "http500" = "ok";

    const fetchFn = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      webhookBodies.push(JSON.parse(String(init?.body)));
      if (mode === "redirect") {
        return new Response("", {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/iam" },
        });
      }
      if (mode === "http500") {
        return new Response("INTERNAL_DB_PASSWORD=super_secret_ssrf_oracle", { status: 502 });
      }
      return new Response("ok", { status: 200 });
    });

    const notifier = new MultiChannelNotifier({
      policy: new NotificationPolicyEngine(),
      logs: new DeliveryLogRingBuffer(),
      fetchFn: fetchFn as unknown as typeof fetch,
      execFileFn: vi.fn(),
      platform: "darwin",
    });

    const settings = makeSettings({
      enableBark: false,
      enableMacos: false,
      enableWebhook: true,
      webhookUrl: "https://hooks.example.com/services/T111/B222/WebhookSecretTokenXYZ",
      cooldownSeconds: 0,
    });

    const okEntries = await notifier.dispatch({
      settings,
      eventType: "agent_finished",
      priority: "normal",
      title: "任务完成",
      body: "耗时 12s",
      agent: makeAgent({ cwd: "/private/host/dir/project" }),
    });
    expect(okEntries[0]?.status).toBe("sent");
    expect(okEntries[0]?.target).toBe("https://hooks.example.com/***");
    expect(JSON.stringify(webhookBodies[0])).not.toContain("/private/host/dir/project");

    mode = "redirect";
    const redirEntries = await notifier.dispatch({
      settings,
      eventType: "agent_finished",
      priority: "normal",
      title: "任务完成",
      body: "耗时 12s",
      agent: makeAgent({ id: "agt_2" }),
    });
    expect(redirEntries[0]?.status).toBe("failed");
    expect(redirEntries[0]?.errorReason).not.toContain("169.254.169.254");

    mode = "http500";
    const errEntries = await notifier.dispatch({
      settings,
      eventType: "agent_finished",
      priority: "normal",
      title: "任务完成",
      body: "耗时 12s",
      agent: makeAgent({ id: "agt_3" }),
    });
    expect(errEntries[0]?.status).toBe("failed");
    expect(errEntries[0]?.errorReason).toContain("HTTP 502");
    expect(JSON.stringify(errEntries)).not.toContain("INTERNAL_DB_PASSWORD");
    expect(JSON.stringify(errEntries)).not.toContain("WebhookSecretTokenXYZ");
  });

  it("aborts slow HTTP requests on timeout cleanly", async () => {
    const slowFetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const abortErr = new Error("The operation was aborted");
            abortErr.name = "AbortError";
            reject(abortErr);
          });
        }),
    );

    const notifier = new MultiChannelNotifier({
      policy: new NotificationPolicyEngine(),
      logs: new DeliveryLogRingBuffer(),
      fetchFn: slowFetch as unknown as typeof fetch,
      execFileFn: vi.fn(),
      platform: "darwin",
      requestTimeoutMs: 40,
    });

    const entries = await notifier.dispatch({
      settings: makeSettings({
        enableBark: false,
        enableMacos: false,
        enableWebhook: true,
        webhookUrl: "https://hooks.example.com/secret-hook",
      }),
      eventType: "test",
      priority: "normal",
      title: "Timeout test",
      body: "Body",
    });

    expect(entries[0]?.status).toBe("failed");
    expect(entries[0]?.errorReason).toContain("超时");
  });
});

describe("index.server.ts exact Paseo SDK lifecycle hook wiring & RPCs", () => {
  it("wires agent.turn.before, agent.turn.after (completed/canceled/failed), agent.permission.before, and close/archive cleanup", async () => {
    let nowMs = Date.parse("2026-12-22T14:00:00.000Z");
    const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
    const fetchPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];

    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({
          status: "ready",
          revision: "1",
          values: makeSettings({
            enableBark: true,
            barkServerUrl: "https://api.day.app",
            barkKey: "LiveHookSecretKey001",
            enableMacos: false,
            enableWebhook: false,
            minTurnDurationSeconds: 5,
            cooldownSeconds: 10,
          }),
        }),
      }),
      handle: () => undefined,
      addHook: (name: string, handler: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
        hooks.set(name, handler);
        return () => {
          hooks.delete(name);
        };
      },
    } as unknown as PluginServerContext;

    const cleanup = contribute(fakeServer, {
      now: () => new Date(nowMs),
      fetchFn: vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        fetchPayloads.push({
          url: String(input),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return new Response(JSON.stringify({ code: 200 }), { status: 200 });
      }) as unknown as typeof fetch,
      execFileFn: vi.fn(),
      platform: "darwin",
    });

    expect([...hooks.keys()].sort()).toEqual([
      "agent.archive.after",
      "agent.close.after",
      "agent.permission.before",
      "agent.turn.after",
      "agent.turn.before",
    ]);

    const hookCtx = { signal: new AbortController().signal, paseo: {} };
    const fgAgent = makeAgent({ id: "agt_fg1", title: "修复数据库迁移" });

    // Quick 2s turn even when turn.before sent a turnId and turn.after sent turnId: null -> still matched & skipped!
    await hooks.get("agent.turn.before")!({ agent: fgAgent, turnId: "turn_asymmetric" }, hookCtx);
    nowMs += 2_000;
    await hooks.get("agent.turn.after")!(
      { agent: fgAgent, turnId: null, outcome: { kind: "completed" } },
      hookCtx,
    );
    expect(fetchPayloads).toHaveLength(0);

    // Quick 2s turn with matching turnId -> skipped
    await hooks.get("agent.turn.before")!({ agent: fgAgent, turnId: "turn_fast" }, hookCtx);
    nowMs += 2_000;
    await hooks.get("agent.turn.after")!(
      { agent: fgAgent, turnId: "turn_fast", outcome: { kind: "completed" } },
      hookCtx,
    );
    expect(fetchPayloads).toHaveLength(0);

    // 8s turn -> dispatched
    await hooks.get("agent.turn.before")!({ agent: fgAgent, turnId: "turn_long" }, hookCtx);
    nowMs += 8_000;
    await hooks.get("agent.turn.after")!(
      { agent: fgAgent, turnId: "turn_long", outcome: { kind: "completed" } },
      hookCtx,
    );
    expect(fetchPayloads).toHaveLength(1);
    expect(fetchPayloads[0]?.body.level).toBe("active");

    // Canceled turn -> ignored
    await hooks.get("agent.turn.before")!({ agent: fgAgent, turnId: "turn_cancel" }, hookCtx);
    nowMs += 10_000;
    await hooks.get("agent.turn.after")!(
      { agent: fgAgent, turnId: "turn_cancel", outcome: { kind: "canceled", reason: "user" } },
      hookCtx,
    );
    expect(fetchPayloads).toHaveLength(1);

    // Permission requested -> timeSensitive
    await hooks.get("agent.permission.before")!(
      {
        agent: fgAgent,
        request: {
          id: "perm_1",
          provider: "codex",
          name: "bash",
          kind: "tool",
          title: "执行生产迁移脚本",
          description: "psql -f migrate.sql",
        },
      },
      hookCtx,
    );
    expect(fetchPayloads).toHaveLength(2);
    expect(fetchPayloads[1]?.body.level).toBe("timeSensitive");

    // Failed turn -> timeSensitive with redacted error text
    await hooks.get("agent.turn.after")!(
      {
        agent: fgAgent,
        turnId: "turn_err",
        outcome: {
          kind: "failed",
          error: {
            code: "PROVIDER_ERROR",
            message: "Upstream https://api.day.app/LiveHookSecretKey001 crashed",
          },
        },
      },
      hookCtx,
    );
    expect(fetchPayloads).toHaveLength(3);
    expect(fetchPayloads[2]?.body.level).toBe("timeSensitive");
    expect(String(fetchPayloads[2]?.body.body)).not.toContain("LiveHookSecretKey001");
    expect(String(fetchPayloads[2]?.body.body)).toContain("https://api.day.app/***");

    await hooks.get("agent.close.after")!({ agent: fgAgent }, hookCtx);
    await hooks.get("agent.archive.after")!({ agent: fgAgent, archivedAt: "2026-12-22T15:00:00Z" }, hookCtx);

    await cleanup?.();
    expect(hooks.size).toBe(0);
  });

  it("serves status.get, test.send, logs.clear, logs.watch live subscription, and fails closed on invalid settings", async () => {
    let settingsState:
      | { status: "ready"; values: BarkNotifySettingsValues; revision: string }
      | { status: "invalid"; error: string; revision: string } = {
      status: "ready",
      revision: "1",
      values: makeSettings({
        enableBark: true,
        barkServerUrl: "https://api.day.app",
        barkKey: "RpcSecretBarkKey777",
        enableMacos: false,
        enableWebhook: false,
      }),
    };

    const hooks = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>();
    const rpcs = new Map<string, (input: unknown, ctx?: unknown) => unknown>();
    let fetchCalls = 0;

    const fakeServer = {
      registerSettings: () => ({ read: async () => settingsState }),
      handle: (contract: { name: string }, handler: (input: unknown, ctx?: unknown) => unknown) => {
        rpcs.set(contract.name, handler);
      },
      addHook: (name: string, handler: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
        hooks.set(name, handler);
        return () => hooks.delete(name);
      },
    } as unknown as PluginServerContext;

    const cleanup = contribute(fakeServer, {
      fetchFn: vi.fn(async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ code: 200 }), { status: 200 });
      }) as unknown as typeof fetch,
      execFileFn: vi.fn(),
      platform: "darwin",
    });

    const liveEvents: Array<{ type: string }> = [];
    const unsub = rpcs.get(barkNotifyWatchLogsSub.name)!(
      {},
      {
        push: async (ev: { type: string }) => {
          liveEvents.push(ev);
        },
        signal: new AbortController().signal,
      },
    ) as () => void;

    const testPush = (await rpcs.get(barkNotifyTestPushRpc.name)!({})) as {
      ok: boolean;
      entries: Array<{ eventType: string }>;
    };
    expect(testPush.ok).toBe(true);
    expect(testPush.entries[0]?.eventType).toBe("test");
    expect(fetchCalls).toBe(1);

    const status = (await rpcs.get(barkNotifyStatusRpc.name)!({})) as {
      barkConfigured: boolean;
      barkRedactedEndpoint: string | null;
      logs: unknown[];
    };
    expect(status.barkConfigured).toBe(true);
    expect(status.barkRedactedEndpoint).toBe("https://api.day.app/***");
    expect(status.logs).toHaveLength(1);
    expect(JSON.stringify(status)).not.toContain("RpcSecretBarkKey777");

    const cleared = (await rpcs.get(barkNotifyClearLogsRpc.name)!({})) as { cleared: number };
    expect(cleared.cleared).toBe(1);
    expect(liveEvents.map((e) => e.type)).toEqual(["log-appended", "logs-cleared"]);

    // Invalid settings fail closed in hooks and test push
    settingsState = { status: "invalid", error: "bad json", revision: "2" };
    await hooks.get("agent.permission.before")!(
      {
        agent: makeAgent(),
        request: { id: "perm_x", provider: "codex", name: "bash", kind: "tool" },
      },
      { signal: new AbortController().signal, paseo: {} },
    );
    expect(fetchCalls).toBe(1);

    const invalidTest = (await rpcs.get(barkNotifyTestPushRpc.name)!({})) as { ok: boolean };
    expect(invalidTest.ok).toBe(false);

    unsub();
    await cleanup?.();
  });
});
