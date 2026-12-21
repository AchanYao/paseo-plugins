import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributeWithDeps } from "../index.server.js";
import { defaultCommandRunner, executeSideAsk, tokenizeCommandArgv } from "../server/side-ask.js";
import { SideChatStore } from "../server/storage.js";
import {
  sideChatAddNoteRpc,
  sideChatAddQuoteRpc,
  sideChatAskRpc,
  sideChatFetchRecentRepliesRpc,
  sideChatGetSessionRpc,
  sideChatSettings,
  sideChatStorageInfoRpc,
  sideChatUpdateMessageRpc,
  sideChatWatchSessionSub,
  type SideChatSettingsValues,
} from "../shared/contract.js";

function makeSettings(overrides: Partial<SideChatSettingsValues> = {}): SideChatSettingsValues {
  return {
    ...sideChatSettings.schema.parse({}),
    ...overrides,
  };
}

describe("Side-Ask execution modes and daemon server RPC/subscription handlers", () => {
  let tmpRoot = "";

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-side-ask-test-"));
  });

  afterEach(async () => {
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("runs scratchpad mode with zero network calls and zero process spawns", async () => {
    const spyFetch = vi.fn();
    const spyCmd = vi.fn();
    const res = await executeSideAsk({
      question: "是否应该把 token 放进 HttpOnly Cookie？",
      priorMessages: [],
      anchor: {
        kind: "file",
        filePath: "src/session.ts",
        excerpt: "res.cookie('sid', token)",
      },
      settings: makeSettings({ sideAskMode: "scratchpad" }),
      fetchImpl: spyFetch as unknown as typeof fetch,
      commandRunner: spyCmd,
    });

    expect(spyFetch).not.toHaveBeenCalled();
    expect(spyCmd).not.toHaveBeenCalled();
    expect(res.replyRole).toBe("draft");
    expect(res.replyText).toContain("草稿推演");
    expect(res.replyText).toContain("src/session.ts");
    expect(res.executionMeta.mode).toBe("scratchpad-fallback");
  });

  it("makes zero broken network calls when endpoint mode is selected without a configured URL", async () => {
    const spyFetch = vi.fn();
    const res = await executeSideAsk({
      question: "空 URL 时会发生什么？",
      priorMessages: [],
      settings: makeSettings({
        sideAskMode: "endpoint",
        endpointUrl: "   ",
        fallbackToScratchpad: true,
      }),
      fetchImpl: spyFetch as unknown as typeof fetch,
    });

    expect(spyFetch).not.toHaveBeenCalled();
    expect(res.replyRole).toBe("draft");
    expect(res.executionMeta.fallbackReason).toContain("未发起任何网络请求");
  });

  it("executes OpenAI-compatible HTTP endpoint requests and falls back cleanly on HTTP failure", async () => {
    let capturedAuth = "";
    let capturedBody: Record<string, unknown> = {};

    const okFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      capturedAuth = headers.authorization ?? "";
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: "建议使用 SameSite=Lax + HttpOnly，结论：启用双检保护。" } }],
        }),
      } as Response;
    });

    const okRes = await executeSideAsk({
      question: "Cookie 属性怎么配？",
      priorMessages: [],
      anchor: { kind: "turn", turnId: "turn_3", excerpt: "Set-Cookie header draft" },
      settings: makeSettings({
        sideAskMode: "endpoint",
        endpointUrl: "http://127.0.0.1:11434/v1/chat/completions",
        endpointModel: "qwen2.5-coder",
      }),
      env: { SIDE_CHAT_API_KEY: "env-secret-key" },
      fetchImpl: okFetch as unknown as typeof fetch,
    });

    expect(okFetch).toHaveBeenCalledTimes(1);
    expect(capturedAuth).toBe("Bearer env-secret-key");
    expect(capturedBody.model).toBe("qwen2.5-coder");
    expect(JSON.stringify(capturedBody.messages)).toContain("Set-Cookie header draft");
    expect(okRes.replyRole).toBe("assistant");
    expect(okRes.replyText).toContain("SameSite=Lax");
    expect(okRes.executionMeta.mode).toBe("endpoint");

    const failFetch = vi.fn(async () => ({ ok: false, status: 503 }) as Response);
    const fallbackRes = await executeSideAsk({
      question: "服务不可用时如何降级？",
      priorMessages: [],
      settings: makeSettings({
        sideAskMode: "endpoint",
        endpointUrl: "http://127.0.0.1:11434/v1/chat/completions",
        fallbackToScratchpad: true,
      }),
      fetchImpl: failFetch as unknown as typeof fetch,
    });
    expect(fallbackRes.replyRole).toBe("draft");
    expect(fallbackRes.executionMeta.mode).toBe("scratchpad-fallback");
    expect(fallbackRes.executionMeta.fallbackReason).toContain("HTTP 503");
  });

  it("tokenizes local command arguments safely without shell evaluation and executes commandRunner", async () => {
    expect(tokenizeCommandArgv('ollama run "qwen2.5:7b" --prompt \'{{prompt}}\'')).toEqual([
      "ollama",
      "run",
      "qwen2.5:7b",
      "--prompt",
      "{{prompt}}",
    ]);
    expect(() => tokenizeCommandArgv('ollama "unterminated')).toThrow(/未闭合的引号/);

    const runner = vi.fn(async ({ executable, args, stdinText }) => {
      return `exec=${executable};args=${args.length};stdinHasQuestion=${stdinText.includes("为什么用原子重命名")}`;
    });

    const cmdRes = await executeSideAsk({
      question: "为什么用原子重命名",
      priorMessages: [],
      settings: makeSettings({
        sideAskMode: "command",
        localCommand: "local-helper --fast",
      }),
      commandRunner: runner,
    });

    expect(runner).toHaveBeenCalledTimes(1);
    expect(cmdRes.replyRole).toBe("assistant");
    expect(cmdRes.replyText).toBe("exec=local-helper;args=1;stdinHasQuestion=true");
    expect(cmdRes.executionMeta.mode).toBe("command");
  });

  it("executes defaultCommandRunner via real child_process with stdin, exit-code checks, and SIGKILL timeout escalation", async () => {
    const out = await defaultCommandRunner({
      executable: process.execPath,
      args: [
        "-e",
        'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write("ECHO:"+d.trim()))',
      ],
      stdinText: "hello-side-chat",
      timeoutMs: 5000,
    });
    expect(out).toBe("ECHO:hello-side-chat");

    await expect(
      defaultCommandRunner({
        executable: process.execPath,
        args: ["-e", 'process.stderr.write("bad flag");process.exit(2)'],
        stdinText: "",
        timeoutMs: 5000,
      }),
    ).rejects.toThrow(/退出码 2.*bad flag/);

    // Ignore SIGTERM to verify SIGKILL escalation terminates hung helper cleanly
    await expect(
      defaultCommandRunner({
        executable: process.execPath,
        args: ["-e", 'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],
        stdinText: "",
        timeoutMs: 120,
      }),
    ).rejects.toThrow(/执行超时/);
  });

  it("reuses turn-anchored threads and preserves resolvedThreadId across concurrent thread creations during Side-Ask", async () => {
    const store = new SideChatStore(() => ({ baseDir: tmpRoot, isCustom: true }));
    const turnThread = await store.createThread({
      workspaceId: "ws-race",
      agentId: "ag-race",
      title: "回合锚定副聊",
      anchor: { kind: "turn", turnId: "turn_77", excerpt: "initial turn excerpt" },
      initialNote: "第一条观察",
    });

    const ctx = await store.prepareAskContext({
      workspaceId: "ws-race",
      agentId: "ag-race",
      anchor: { kind: "turn", turnId: "turn_77" },
    });
    expect(ctx.resolvedThreadId).toBe(turnThread.thread.id);

    // Simulate another thread created while Side-Ask is in flight
    await store.createThread({
      workspaceId: "ws-race",
      agentId: "ag-race",
      title: "中途新建的空白副聊",
    });

    const recorded = await store.recordAskExchange({
      workspaceId: "ws-race",
      agentId: "ag-race",
      preferredThreadId: ctx.resolvedThreadId,
      anchor: { kind: "turn", turnId: "turn_77" },
      question: "继续追问该回合",
      replyText: "答复已写回原回合线程",
      replyRole: "draft",
      executionMeta: { mode: "scratchpad-fallback" },
    });

    expect(recorded.thread.id).toBe(turnThread.thread.id);
    expect(recorded.thread.messages).toHaveLength(3);
  });

  it("wires RPCs, timeline recentReplies extraction, storage info, and live subscriptions end-to-end", async () => {
    const handlers = new Map<string, (input: unknown, ctx?: unknown) => unknown>();
    let currentSettings = makeSettings({ storageDir: tmpRoot, sideAskMode: "scratchpad" });

    const fakeServer = {
      registerSettings: () => ({
        read: async () => ({ status: "ready" as const, values: currentSettings, revision: "r1" }),
      }),
      handle: (contract: { name: string }, fn: (input: unknown, ctx?: unknown) => unknown) => {
        handlers.set(contract.name, fn);
      },
    } as unknown as PluginServerContext;

    const cleanup = contributeWithDeps(fakeServer, {
      env: { SIDE_CHAT_API_KEY: "present-in-env" },
    });

    try {
      const pushedEvents: unknown[] = [];
      const abortController = new AbortController();
      const unsub = handlers.get(sideChatWatchSessionSub.name)!(
        { workspaceId: "ws-srv", agentId: "ag-srv" },
        {
          push: async (ev: unknown) => {
            pushedEvents.push(ev);
          },
          signal: abortController.signal,
        },
      ) as () => void;

      const noteOut = (await handlers.get(sideChatAddNoteRpc.name)!({
        workspaceId: "ws-srv",
        agentId: "ag-srv",
        text: "主线不动，先记下重构边界",
      })) as { thread: { id: string }; message: { id: string } };

      await handlers.get(sideChatUpdateMessageRpc.name)!({
        workspaceId: "ws-srv",
        agentId: "ag-srv",
        threadId: noteOut.thread.id,
        messageId: noteOut.message.id,
        isConclusion: true,
      });

      const askOut = (await handlers.get(sideChatAskRpc.name)!({
        workspaceId: "ws-srv",
        agentId: "ag-srv",
        threadId: noteOut.thread.id,
        question: "草稿快问验证",
      })) as { replyMessage: { role: string } };
      expect(askOut.replyMessage.role).toBe("draft");

      await handlers.get(sideChatAddQuoteRpc.name)!({
        workspaceId: "ws-srv",
        agentId: "ag-srv",
        turnId: "t-1",
        excerpt: "时间线关键回复",
        annotation: "准备回注",
      });

      expect(pushedEvents.length).toBeGreaterThanOrEqual(4);
      unsub();

      const fetched = (await handlers.get(sideChatGetSessionRpc.name)!({
        workspaceId: "ws-srv",
        agentId: "ag-srv",
      })) as { session: { threads: Array<{ messages: unknown[] }>; quotes: unknown[] } };
      expect(fetched.session.threads[0]?.messages).toHaveLength(3);
      expect(fetched.session.quotes).toHaveLength(1);

      let capturedRefetchOpts: unknown = null;
      const timelineRes = (await handlers.get(sideChatFetchRecentRepliesRpc.name)!(
        { agentId: "ag-srv", limit: 60 },
        {
          paseo: {
            agents: {
              ref: () => ({
                timeline: {
                  refetch: async (opts: unknown) => {
                    capturedRefetchOpts = opts;
                    return {
                      entries: [
                        {
                          turnId: "turn-88",
                          seqStart: 10,
                          item: {
                            type: "assistant_message",
                            id: "msg-88",
                            text: "这是主会话最近一条完整回复。",
                          },
                        },
                      ],
                    };
                  },
                },
              }),
            },
          },
        },
      )) as { candidates: Array<{ excerpt: string; turnId?: string }> };
      expect(capturedRefetchOpts).toEqual({
        direction: "tail",
        limit: 60,
        wholeTurns: true,
      });
      expect(timelineRes.candidates).toHaveLength(1);
      expect(timelineRes.candidates[0]).toMatchObject({
        turnId: "turn-88",
        excerpt: "这是主会话最近一条完整回复。",
      });

      currentSettings = makeSettings({ storageDir: tmpRoot, sideAskMode: "endpoint", endpointUrl: "" });
      const info = (await handlers.get(sideChatStorageInfoRpc.name)!({
        workspaceId: "ws-srv",
      })) as { baseDir: string; isCustom: boolean; hasEnvApiKey: boolean; sideAskSummary: string };
      expect(info.baseDir).toBe(tmpRoot);
      expect(info.isCustom).toBe(true);
      expect(info.hasEnvApiKey).toBe(true);
      expect(info.sideAskSummary).toContain("自动回退草稿模式");
    } finally {
      cleanup();
    }
  });
});
