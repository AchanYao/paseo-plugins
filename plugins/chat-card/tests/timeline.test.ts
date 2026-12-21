import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { describe, expect, it, vi } from "vitest";
import { MAX_CONTACT_NAME_CHARS } from "../shared/contract.js";
import {
  extractChatMessagesFromTimeline,
  fetchAgentConversation,
} from "../server/timeline.js";

type FakePaseo = PluginHandlerContext["paseo"];

describe("timeline extraction and Paseo conversation loader", () => {
  it("extracts only user_message and assistant_message, skipping tool_call, reasoning, error, and system noise", () => {
    const messages = extractChatMessagesFromTimeline([
      {
        seqStart: 1,
        timestamp: "2026-12-22T01:00:00.000Z",
        item: { type: "user_message", text: "帮我查一下错误日志", messageId: "u1" },
      },
      {
        seqStart: 2,
        timestamp: "2026-12-22T01:00:01.000Z",
        item: { type: "reasoning", text: "internal chain of thought" },
      },
      {
        seqStart: 3,
        timestamp: "2026-12-22T01:00:02.000Z",
        item: { type: "tool_call", callId: "c1", name: "run_command", status: "completed" },
      },
      {
        seqStart: 4,
        timestamp: "2026-12-22T01:00:03.000Z",
        item: { type: "todo", items: [] },
      },
      {
        seqStart: 5,
        timestamp: "2026-12-22T01:00:04.000Z",
        item: { type: "error", message: "transient error" },
      },
      {
        seqStart: 6,
        timestamp: "2026-12-22T01:00:05.000Z",
        item: { type: "assistant_message", text: "已经定位到问题，是缓存失效导致的。", messageId: "a1" },
      },
      {
        seqStart: 7,
        timestamp: "2026-12-22T01:00:06.000Z",
        item: { type: "user_message", text: "<system-reminder>hidden</system-reminder>" },
      },
      {
        seqStart: 8,
        timestamp: "2026-12-22T01:00:07.000Z",
        item: {
          type: "user_message",
          text: "",
          images: [{ mimeType: "image/png", size: 100, path: "/tmp/a.png" }],
        },
      },
    ]);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ id: "u1", side: "me", text: "帮我查一下错误日志" });
    expect(messages[1]).toMatchObject({
      id: "a1",
      side: "them",
      text: "已经定位到问题，是缓存失效导致的。",
    });
    expect(messages[2]).toMatchObject({ id: "u-8", side: "me", text: "[图片]" });
  });

  it("deduplicates colliding message IDs cleanly", () => {
    const messages = extractChatMessagesFromTimeline([
      { seqStart: 1, item: { type: "user_message", text: "first", messageId: "dup" } },
      { seqStart: 2, item: { type: "assistant_message", text: "second", messageId: "dup" } },
    ]);
    expect(messages.map((m) => m.id)).toEqual(["dup", "dup-2"]);
  });

  it("paginates backward through timeline.refetch and returns chronological messages + auto-matched avatar", async () => {
    const refetch = vi
      .fn()
      .mockResolvedValueOnce({
        epoch: "ep-1",
        reset: false,
        staleCursor: false,
        gap: false,
        hasOlder: true,
        startCursor: { epoch: "ep-1", seq: 10 },
        agent: {
          title: "架构讨论",
          provider: "google",
          runtimeInfo: { model: "gemini-2.5-pro" },
        },
        entries: [
          { seqStart: 10, timestamp: "2026-12-22T01:02:00.000Z", item: { type: "user_message", text: "第二个问题" } },
          { seqStart: 11, timestamp: "2026-12-22T01:02:10.000Z", item: { type: "assistant_message", text: "第二个回答" } },
        ],
      })
      .mockResolvedValueOnce({
        epoch: "ep-1",
        reset: false,
        staleCursor: false,
        gap: false,
        hasOlder: false,
        startCursor: { epoch: "ep-1", seq: 1 },
        agent: null,
        entries: [
          { seqStart: 1, timestamp: "2026-12-22T01:00:00.000Z", item: { type: "user_message", text: "第一个问题" } },
          { seqStart: 2, timestamp: "2026-12-22T01:00:10.000Z", item: { type: "assistant_message", text: "第一个回答" } },
        ],
      });

    const fakePaseo = {
      agents: {
        ref: () => ({
          current: () => null,
          refresh: vi.fn(),
          timeline: { refetch },
        }),
      },
    } as unknown as FakePaseo;

    const result = await fetchAgentConversation(fakePaseo, "agt_123");
    expect(refetch).toHaveBeenCalledTimes(2);
    expect(result.contactName).toBe("架构讨论");
    expect(result.avatarPresetId).toBe("gemini");
    expect(result.model).toBe("gemini-2.5-pro");
    expect(result.truncated).toBe(false);
    expect(result.messages.map((m) => m.text)).toEqual([
      "第一个问题",
      "第一个回答",
      "第二个问题",
      "第二个回答",
    ]);
  });

  it("halves page limit on 'Logical message too large' and retries on epoch reset during cursor pagination", async () => {
    const refetch = vi
      .fn()
      .mockRejectedValueOnce(new Error("Logical message too large"))
      .mockResolvedValueOnce({
        epoch: "ep-1",
        reset: false,
        staleCursor: false,
        gap: false,
        hasOlder: true,
        startCursor: { epoch: "ep-1", seq: 10 },
        agent: null,
        entries: [
          { seqStart: 10, timestamp: "2026-12-22T01:05:00.000Z", item: { type: "user_message", text: "旧页" } },
        ],
      })
      .mockResolvedValueOnce({
        epoch: "ep-1",
        reset: true,
        staleCursor: false,
        gap: false,
        hasOlder: false,
        startCursor: null,
        agent: null,
        entries: [],
      })
      .mockResolvedValueOnce({
        epoch: "ep-2",
        reset: false,
        staleCursor: false,
        gap: false,
        hasOlder: false,
        startCursor: null,
        agent: { title: "", provider: "openai", runtimeInfo: { model: "gpt-5" } },
        entries: [
          { seqStart: 1, timestamp: "2026-12-22T01:05:00.000Z", item: { type: "user_message", text: "重试成功" } },
        ],
      });

    const fakePaseo = {
      agents: {
        ref: () => ({
          current: () => null,
          refresh: vi.fn(),
          timeline: { refetch },
        }),
      },
    } as unknown as FakePaseo;

    const result = await fetchAgentConversation(fakePaseo, "agt_retry");
    expect(refetch).toHaveBeenCalledTimes(4);
    expect(result.contactName).toBe("GPT");
    expect(result.avatarPresetId).toBe("gpt");
    expect(result.messages.map((m) => m.text)).toEqual(["重试成功"]);
  });

  it("accepts reset: true on initial cursorless tail snapshot and clamps long agent titles", async () => {
    const longTitle = "超长对话标题".repeat(25);
    const refetch = vi.fn().mockResolvedValueOnce({
      epoch: "ep-tail",
      reset: true,
      staleCursor: false,
      gap: false,
      hasOlder: false,
      startCursor: null,
      agent: { title: longTitle, provider: "anthropic", runtimeInfo: { model: "claude-sonnet-4" } },
      entries: [
        { seqStart: 1, timestamp: "2026-12-22T01:06:00.000Z", item: { type: "user_message", text: "首页快照" } },
      ],
    });

    const fakePaseo = {
      agents: {
        ref: () => ({
          current: () => null,
          refresh: vi.fn(),
          timeline: { refetch },
        }),
      },
    } as unknown as FakePaseo;

    const result = await fetchAgentConversation(fakePaseo, "agt_tail_reset");
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(result.contactName.length).toBeLessThanOrEqual(MAX_CONTACT_NAME_CHARS);
    expect(result.messages.map((m) => m.text)).toEqual(["首页快照"]);
  });
});
