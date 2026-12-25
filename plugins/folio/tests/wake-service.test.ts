import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deliverViaPaseoCli, findCliAgentInList } from "../server/wake-cli.js";
import { createWakeService, type PaseoWakeApiLike } from "../server/wake-service.js";
import { createWakeStore } from "../server/wake-store.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "folio-wake-svc-"));
  tempDirs.push(dir);
  return dir;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeFakePaseo(agents: Record<string, { archivedAt?: string | null; background?: boolean; labels?: Record<string, string> }>): {
  paseo: PaseoWakeApiLike;
  sends: Array<{ agentId: string; text: string; options: unknown }>;
} {
  const sends: Array<{ agentId: string; text: string; options: unknown }> = [];
  const paseo: PaseoWakeApiLike = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => {
          const item = agents[id];
          if (!item) return null;
          return {
            agent: {
              id,
              archivedAt: item.archivedAt ?? null,
              background: item.background ?? false,
              labels: item.labels ?? {},
            },
          };
        },
        send: async (text, options) => {
          sends.push({ agentId: id, text, options });
        },
      }),
    },
  };
  return { paseo, sends };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("wake-service", () => {
  it("rejects explicit opt-out, stage sessions, background sessions, and archived agents", async () => {
    const dir = await makeTempDir();
    const store = createWakeStore({ dataDir: dir });
    const { paseo } = makeFakePaseo({
      free: {},
      stage: { labels: { "folio.task_id": "tsk_other" } },
      bg: { background: true },
      arch: { archivedAt: "2026-12-22T00:00:00.000Z" },
    });
    const service = createWakeService({
      store,
      resolveAccess: async () => ({
        ok: true,
        siteUrl: "https://folio.example",
        healthUrl: "https://folio.example",
        token: "tok",
      }),
      fetchImpl: vi.fn(),
    });

    expect(
      (
        await service.registerWatch({
          taskId: "tsk_off",
          title: "关闭",
          projectName: "p",
          sourceAgentId: "free",
          siteUrl: "https://folio.example",
          healthUrl: "https://folio.example",
          wakeOnComplete: false,
          paseo,
        })
      ).registered,
    ).toBe(false);

    expect(
      (
        await service.registerWatch({
          taskId: "tsk_stage",
          title: "阶段",
          projectName: "p",
          sourceAgentId: "stage",
          siteUrl: "https://folio.example",
          healthUrl: "https://folio.example",
          paseo,
        })
      ).registered,
    ).toBe(false);

    expect(
      (
        await service.registerWatch({
          taskId: "tsk_bg",
          title: "后台",
          projectName: "p",
          sourceAgentId: "bg",
          siteUrl: "https://folio.example",
          healthUrl: "https://folio.example",
          paseo,
        })
      ).registered,
    ).toBe(false);

    expect(
      (
        await service.registerWatch({
          taskId: "tsk_arch",
          title: "已归档",
          projectName: "p",
          sourceAgentId: "arch",
          siteUrl: "https://folio.example",
          healthUrl: "https://folio.example",
          paseo,
        })
      ).registered,
    ).toBe(false);

    expect(await store.read()).toEqual({});
    service.stop();
  });

  it("does not poll when idle, wakes once on waiting_human while staying watching, then wakes once on terminal state", async () => {
    const dir = await makeTempDir();
    const store = createWakeStore({ dataDir: dir });
    const { paseo, sends } = makeFakePaseo({ "agt-free": {} });

    let phase: "running" | "waiting_human" | "done" = "running";
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push(url);
      expect(init.redirect).toBe("manual");
      expect(init.credentials).toBe("omit");
      if (url.endsWith("/api/agent/v1/inbox")) {
        return jsonResponse({ items: [] });
      }
      if (new URL(url).pathname === "/api/agent/v1/tasks") {
        return jsonResponse({
          tasks: [
            {
              id: "tsk_1",
              title: "自动唤醒任务",
              projectName: "paseo-plugin",
              status: phase === "done" ? "done" : phase === "waiting_human" ? "awaiting_review" : "in_progress",
              workflowState: phase === "done" ? "completed" : phase === "waiting_human" ? "waiting_human" : "running",
              nextAction: phase === "done" ? "已收尾" : phase === "waiting_human" ? "等待人工审批" : "正在执行",
            },
          ],
        });
      }
      if (url.endsWith("/api/agent/v1/tasks/tsk_1")) {
        return jsonResponse({
          task: {
            id: "tsk_1",
            title: "自动唤醒任务",
            projectName: "paseo-plugin",
            status: phase === "done" ? "done" : "awaiting_review",
            workflowState: phase === "done" ? "completed" : "waiting_human",
          },
          stages: [
            {
              id: "stg_1",
              name: phase === "done" ? "归档与复盘" : "人工审批",
              position: 5,
              status: phase === "done" ? "delivered" : "active",
            },
          ],
          runs: [
            {
              id: "run_1",
              taskStageId: "stg_1",
              attempt: 1,
              finishedAt: "2026-12-23T01:00:00.000Z",
              deliverySummary: phase === "done" ? "PR 已合并并通过双端验收。" : "请审批方案。",
            },
          ],
          comments: [],
        });
      }
      return jsonResponse({ error: { message: "not found" } }, 404);
    });

    const service = createWakeService({
      store,
      resolveAccess: async () => ({
        ok: true,
        siteUrl: "https://folio.example",
        healthUrl: "https://folio.example",
        token: "secret-tok",
      }),
      fetchImpl,
      pollIntervalMs: 60_000,
    });

    // Zero idle requests
    await service.pollOnce();
    expect(calls).toHaveLength(0);

    const reg = await service.registerWatch({
      taskId: "tsk_1",
      title: "自动唤醒任务",
      projectName: "paseo-plugin",
      sourceAgentId: "agt-free",
      siteUrl: "https://folio.example",
      healthUrl: "https://folio.example",
      paseo,
    });
    expect(reg.registered).toBe(true);

    // Non-terminal running: Phase 1 only (tasks + inbox), NO detail fetch, NO send
    await service.pollOnce();
    expect(calls).toEqual([
      "https://folio.example/api/agent/v1/tasks?summary=true&activeOnly=true",
      "https://folio.example/api/agent/v1/inbox",
    ]);
    expect(sends).toHaveLength(0);

    // waiting_human: sends ONE human-attention wake and stays watching
    phase = "waiting_human";
    await service.pollOnce();
    expect(sends).toHaveLength(1);
    expect(sends[0]?.text).toContain("[Folio 任务等待人工] 自动唤醒任务 (tsk_1)");
    expect(sends[0]?.text).toContain("人工审批");
    expect((await store.read()).tsk_1?.status).toBe("watching");

    // Repeated poll in same human node: no duplicate
    await service.pollOnce();
    expect(sends).toHaveLength(1);

    // Transition to done: Phase 1 + Phase 2 detail + single queued terminal send
    phase = "done";
    await service.pollOnce();
    expect(sends).toHaveLength(2);
    expect(sends[1]?.agentId).toBe("agt-free");
    expect(sends[1]?.options).toEqual({
      activeTurnBehavior: "queue",
      messageId: "folio-wake:tsk_1:agt-free",
    });
    expect(sends[1]?.text).toContain("[Folio 任务已完成] 自动唤醒任务 (tsk_1)");
    expect(sends[1]?.text).toContain("归档与复盘");
    expect(sends[1]?.text).toContain("PR 已合并并通过双端验收。");

    // Subsequent poll and fresh service instance after reload must never duplicate wake
    await service.pollOnce();
    expect(sends).toHaveLength(2);
    service.stop();

    const reloaded = createWakeService({
      store: createWakeStore({ dataDir: dir }),
      resolveAccess: async () => ({
        ok: true,
        siteUrl: "https://folio.example",
        healthUrl: "https://folio.example",
        token: "secret-tok",
      }),
      fetchImpl,
      pollIntervalMs: 60_000,
    });
    reloaded.capturePaseo(paseo);
    await reloaded.pollOnce();
    expect(sends).toHaveLength(2);
    expect(reloaded.hasActiveTimer()).toBe(false);
    reloaded.stop();
  });

  it("handles 404 task deletion, archived source agent hook, and siteOrigin isolation", async () => {
    const dir = await makeTempDir();
    const store = createWakeStore({ dataDir: dir });
    const { paseo, sends } = makeFakePaseo({ "agt-1": {}, "agt-2": {}, "agt-3": {} });

    const fetched: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      fetched.push(url);
      if (new URL(url).pathname === "/api/agent/v1/tasks") {
        return jsonResponse({ tasks: [] });
      }
      if (url.endsWith("/api/agent/v1/tasks/tsk_deleted")) {
        return jsonResponse({ error: { message: "not found" } }, 404);
      }
      return jsonResponse({ tasks: [] });
    });

    const service = createWakeService({
      store,
      resolveAccess: async () => ({
        ok: true,
        siteUrl: "https://site-a.example",
        healthUrl: "https://site-a.example",
        token: "tok",
      }),
      fetchImpl,
      pollIntervalMs: 60_000,
    });

    await service.registerWatch({
      taskId: "tsk_deleted",
      title: "删除任务",
      projectName: "p",
      sourceAgentId: "agt-1",
      siteUrl: "https://site-a.example",
      healthUrl: "https://site-a.example",
      paseo,
    });
    await service.registerWatch({
      taskId: "tsk_arch_later",
      title: "归档原会话",
      projectName: "p",
      sourceAgentId: "agt-2",
      siteUrl: "https://site-a.example",
      healthUrl: "https://site-a.example",
      paseo,
    });
    await service.registerWatch({
      taskId: "tsk_other_site",
      title: "其他站点任务",
      projectName: "p",
      sourceAgentId: "agt-3",
      siteUrl: "https://site-b.example",
      healthUrl: "https://site-b.example",
      paseo,
    });

    expect(await service.onAgentArchived("agt-2")).toBe(1);
    await service.pollOnce();

    const data = await store.read();
    expect(data.tsk_deleted?.status).toBe("skipped_deleted");
    expect(data.tsk_arch_later?.status).toBe("skipped_archived");
    expect(data.tsk_other_site?.status).toBe("watching");
    expect(fetched.some((url) => url.includes("tsk_other_site"))).toBe(false);
    expect(sends).toHaveLength(0);
    service.stop();
  });

  it("recovers cold-start pending_delivery via CLI fallback and immediately flushes on capturePaseo", async () => {
    const dir = await makeTempDir();
    const store = createWakeStore({ dataDir: dir });
    await store.update((watches) => {
      watches.tsk_cold = {
        taskId: "tsk_cold",
        title: "冷启动任务",
        projectName: "p",
        sourceAgentId: "agt-cold",
        hostId: "",
        workspaceId: "",
        siteOrigin: "https://folio.example",
        siteUrl: "https://folio.example",
        status: "pending_delivery",
        createdAt: "2026-12-23T00:00:00.000Z",
        updatedAt: "2026-12-23T00:00:00.000Z",
        expiresAt: "2027-01-06T00:00:00.000Z",
        deliveryAttempts: 0,
        nextAttemptAt: null,
        lastError: "",
        terminalKind: "completed",
        finalStatus: "done",
        finalWorkflowState: "completed",
        endedStageName: "收尾",
        summary: "ok",
        message: "[Folio 任务已完成] 冷启动任务 (tsk_cold)",
        deliveredAt: null,
        deliveredVia: null,
        activeAttentionKey: null,
        lastNotifiedAttentionKey: null,
        attentionEpisode: 0,
        pendingAttention: null,
      };
      return { changed: true, result: undefined };
    });

    // Repeated CLI failures while waiting for cachedPaseo must NOT exhaust deliveryAttempts to expired
    let currentNow = new Date("2026-12-23T00:00:00.000Z");
    const cliFallback = vi.fn(async () => ({ status: "retry" as const, error: "paseo ENOENT" }));
    const service = createWakeService({
      store,
      now: () => currentNow,
      resolveAccess: async () => ({
        ok: true,
        siteUrl: "https://folio.example",
        healthUrl: "https://folio.example",
        token: "tok",
      }),
      cliFallback,
      pollIntervalMs: 60_000,
    });
    for (let i = 0; i < 12; i += 1) {
      await service.pollOnce();
      currentNow = new Date(currentNow.getTime() + 180_000);
    }
    expect(cliFallback).toHaveBeenCalledTimes(12);
    expect((await store.read()).tsk_cold?.status).toBe("pending_delivery");
    expect((await store.read()).tsk_cold?.deliveryAttempts).toBe(0);

    // Client connects and injects PaseoApi -> bypasses backoff and wakes immediately via SDK
    const { paseo, sends } = makeFakePaseo({ "agt-cold": {} });
    service.capturePaseo(paseo);
    await vi.waitFor(async () => {
      expect((await store.read()).tsk_cold?.status).toBe("woken");
    });
    expect(sends).toHaveLength(1);
    expect((await store.read()).tsk_cold?.deliveredVia).toBe("sdk");
    service.stop();
  });

  it("delivers via headless CLI using real paseo agent ls -a -g --json shape and exact id match", async () => {
    const dir = await makeTempDir();
    const calls: Array<{ cmd: string; args: string[]; promptContent?: string }> = [];
    const realList = [
      {
        id: "agt-cli-prefix-other",
        shortId: "agt-cli",
        name: "Other",
        archivedAt: null,
        background: false,
        labels: {},
      },
      {
        id: "agt-cli",
        shortId: "agt-cli",
        name: "Target",
        provider: "codex",
        status: "idle",
        cwd: "/work",
        createdAt: "2026-12-23T00:00:00.000Z",
        updatedAt: "2026-12-23T00:00:00.000Z",
        archivedAt: null,
        background: false,
        labels: {},
        workspaceId: "wks-1",
      },
    ];
    const result = await deliverViaPaseoCli({
      sourceAgentId: "agt-cli",
      message: "你好\n多行内容",
      paseoHome: "/custom/paseo",
      tempDir: dir,
      execImpl: async (cmd, args) => {
        if (args[1] === "ls") {
          calls.push({ cmd, args });
          return { stdout: JSON.stringify(realList), stderr: "" };
        }
        const pfIndex = args.indexOf("--prompt-file");
        const promptFile = pfIndex >= 0 ? args[pfIndex + 1] : undefined;
        const promptContent = promptFile ? await fs.readFile(promptFile, "utf8") : undefined;
        calls.push({ cmd, args, promptContent });
        return { stdout: "", stderr: "" };
      },
    });

    expect(result).toEqual({ status: "sent" });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).toEqual(["agent", "ls", "-a", "-g", "--json", "--home", "/custom/paseo"]);
    expect(calls[1]?.args).toContain("--behavior");
    expect(calls[1]?.args).toContain("queue");
    expect(calls[1]?.args).toContain("--no-wait");
    expect(calls[1]?.promptContent).toBe("你好\n多行内容");
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("handles CLI eligibility filters, exact id misses, and leading-dash ids safely", async () => {
    const dir = await makeTempDir();
    const listJson = JSON.stringify([
      { id: "agt-arch", archivedAt: "2026-12-22T00:00:00.000Z", background: false, labels: {} },
      { id: "agt-bg", archivedAt: null, background: true, labels: {} },
      { id: "agt-stage", archivedAt: null, background: false, labels: { "folio.task_id": "tsk_9" } },
      { id: "agt-prefix-123", archivedAt: null, background: false, labels: {} },
    ]);

    const execMock = vi.fn(async (_cmd: string, args: string[]) => {
      if (args[1] === "ls") return { stdout: listJson, stderr: "" };
      throw new Error("should not send");
    });

    expect(await deliverViaPaseoCli({ sourceAgentId: "agt-arch", message: "m", tempDir: dir, execImpl: execMock })).toEqual({ status: "skipped_archived" });
    expect(await deliverViaPaseoCli({ sourceAgentId: "agt-bg", message: "m", tempDir: dir, execImpl: execMock })).toEqual({ status: "skipped_ineligible" });
    expect(await deliverViaPaseoCli({ sourceAgentId: "agt-stage", message: "m", tempDir: dir, execImpl: execMock })).toEqual({ status: "skipped_ineligible" });
    // Prefix must NOT match
    expect(await deliverViaPaseoCli({ sourceAgentId: "agt-prefix", message: "m", tempDir: dir, execImpl: execMock })).toEqual({ status: "skipped_missing" });
    // Invalid non-array / PascalCase inspect payload must retry instead of falsely succeeding
    expect(findCliAgentInList(JSON.stringify({ Id: "agt-prefix", Archived: false }), "agt-prefix")).toEqual({ ok: false });

    const beforeDash = execMock.mock.calls.length;
    expect(await deliverViaPaseoCli({ sourceAgentId: "--help", message: "m", tempDir: dir, execImpl: execMock })).toEqual({ status: "skipped_missing" });
    expect(execMock.mock.calls.length).toBe(beforeDash);
  });

  it("skips wake when Phase 1 is terminal but Phase 2 detail recovered to non-terminal", async () => {
    const dir = await makeTempDir();
    const store = createWakeStore({ dataDir: dir });
    const { paseo, sends } = makeFakePaseo({ "agt-1": {} });

    const fetchImpl = vi.fn(async (url: string) => {
      if (new URL(url).pathname === "/api/agent/v1/tasks") {
        return jsonResponse({
          tasks: [{ id: "tsk_flaky", title: "恢复任务", projectName: "p", status: "blocked", workflowState: "blocked" }],
        });
      }
      return jsonResponse({
        task: { id: "tsk_flaky", title: "恢复任务", projectName: "p", status: "in_progress", workflowState: "running" },
        stages: [],
        runs: [],
        comments: [],
      });
    });

    const service = createWakeService({
      store,
      resolveAccess: async () => ({
        ok: true,
        siteUrl: "https://folio.example",
        healthUrl: "https://folio.example",
        token: "tok",
      }),
      fetchImpl,
      pollIntervalMs: 60_000,
    });
    await service.registerWatch({
      taskId: "tsk_flaky",
      title: "恢复任务",
      projectName: "p",
      sourceAgentId: "agt-1",
      siteUrl: "https://folio.example",
      healthUrl: "https://folio.example",
      paseo,
    });

    await service.pollOnce();
    expect(sends).toHaveLength(0);
    expect((await store.read()).tsk_flaky?.status).toBe("watching");
    service.stop();
  });

  it("fails closed when siteOrigin is empty, checks missing-list non-404 detail, and handles TTL/SDK retry caps", async () => {
    const dir = await makeTempDir();
    const store = createWakeStore({ dataDir: dir });
    let currentNow = new Date("2026-12-23T00:00:00.000Z");
    const sends: string[] = [];
    let failSdk = true;
    const paseo: PaseoWakeApiLike = {
      agents: {
        ref: (id) => ({
          refresh: async () => ({ agent: { id, archivedAt: null, background: false, labels: {} } }),
          send: async (text) => {
            if (failSdk) throw new Error("temporary socket error");
            sends.push(text);
          },
        }),
      },
    };

    const fetched: string[] = [];
    const fetchImpl = vi.fn(async (url: string) => {
      fetched.push(url);
      if (new URL(url).pathname === "/api/agent/v1/tasks") return jsonResponse({ tasks: [] });
      if (url.endsWith("/api/agent/v1/tasks/tsk_hidden_running")) {
        return jsonResponse({
          task: { id: "tsk_hidden_running", title: "仍在跑", projectName: "p", status: "in_progress", workflowState: "running" },
        });
      }
      if (url.endsWith("/api/agent/v1/tasks/tsk_hidden_done")) {
        return jsonResponse({
          task: { id: "tsk_hidden_done", title: "已完成", projectName: "p", status: "done", workflowState: "completed" },
        });
      }
      return jsonResponse({}, 404);
    });

    await store.update((map) => {
      const base = {
        projectName: "p",
        sourceAgentId: "agt-1",
        hostId: "",
        workspaceId: "",
        siteUrl: "https://folio.example",
        createdAt: currentNow.toISOString(),
        updatedAt: currentNow.toISOString(),
        expiresAt: new Date(currentNow.getTime() + 14 * 24 * 60 * 60 * 1000).toISOString(),
        deliveryAttempts: 0,
        nextAttemptAt: null,
        lastError: "",
        terminalKind: null,
        finalStatus: "",
        finalWorkflowState: "",
        endedStageName: "",
        summary: "",
        message: "",
        deliveredAt: null,
        deliveredVia: null,
        activeAttentionKey: null,
        lastNotifiedAttentionKey: null,
        attentionEpisode: 0,
        pendingAttention: null,
      };
      map.tsk_no_origin = { ...base, taskId: "tsk_no_origin", title: "无站点", siteOrigin: "", status: "watching" };
      map.tsk_hidden_running = { ...base, taskId: "tsk_hidden_running", title: "仍在跑", siteOrigin: "https://folio.example", status: "watching" };
      map.tsk_hidden_done = { ...base, taskId: "tsk_hidden_done", title: "已完成", siteOrigin: "https://folio.example", status: "watching" };
      map.tsk_ttl = {
        ...base,
        taskId: "tsk_ttl",
        title: "过期任务",
        siteOrigin: "https://folio.example",
        status: "watching",
        expiresAt: new Date(currentNow.getTime() - 1000).toISOString(),
      };
      return { changed: true, result: undefined };
    });

    const service = createWakeService({
      store,
      now: () => currentNow,
      resolveAccess: async () => ({
        ok: true,
        siteUrl: "https://folio.example",
        healthUrl: "https://folio.example",
        token: "tok",
      }),
      fetchImpl,
      pollIntervalMs: 60_000,
      initialDelayMs: 60_000,
    });
    await service.start();
    expect(service.hasActiveTimer()).toBe(true);

    service.capturePaseo(paseo);
    await service.pollOnce();

    expect(fetched.some((u) => u.includes("tsk_no_origin"))).toBe(false);
    expect((await store.read()).tsk_no_origin?.status).toBe("watching");
    expect((await store.read()).tsk_ttl?.status).toBe("expired");
    expect((await store.read()).tsk_hidden_running?.status).toBe("watching");
    expect((await store.read()).tsk_hidden_done?.status).toBe("pending_delivery");

    // Exhaust SDK delivery attempts (1st failed inside pollOnce, next 9 fail below)
    for (let i = 0; i < 9; i += 1) {
      currentNow = new Date(currentNow.getTime() + 180_000);
      await service.flushPending();
    }
    expect((await store.read()).tsk_hidden_done?.status).toBe("expired");
    expect((await store.read()).tsk_hidden_done?.deliveryAttempts).toBe(10);
    failSdk = false;
    expect(sends).toHaveLength(0);
    service.stop();
  });
});
