import { describe, expect, it } from "vitest";
import {
  buildInjectButtonLabel,
  buildPackageSendState,
  parseSideSlashArgs,
  resolveTargetComposer,
} from "../client/logic.js";
import type { SideChatSessionBundle } from "../shared/contract.js";
import {
  buildSideChatAttachmentItem,
  collectSelectedHandoffItems,
  encodeMarkdownBlockquote,
  extractRecentRepliesFromTimeline,
  formatSideChatContext,
  normalizeQuoteExcerpt,
  resolveNextSavedEndpointApiKey,
  validateEndpointUrl,
} from "../shared/format.js";

describe("Side-chat formatting, conclusion packaging, and quote-jump utilities", () => {
  const sampleSession: SideChatSessionBundle = {
    workspaceId: "ws-demo",
    agentId: "ag-main",
    updatedAt: "2026-12-22T01:00:00.000Z",
    threads: [
      {
        id: "sct_thread01",
        workspaceId: "ws-demo",
        agentId: "ag-main",
        title: "副聊 · 缓存方案",
        anchor: {
          kind: "file",
          filePath: "src/cache.ts#L18",
          excerpt: "const ttlMs = 5000;",
        },
        archived: false,
        createdAt: "2026-12-22T01:00:00.000Z",
        updatedAt: "2026-12-22T01:00:00.000Z",
        messages: [
          {
            id: "scm_msg001",
            role: "question",
            text: "这里是否需要 LRU 上限？",
            annotation: "",
            isConclusion: false,
            createdAt: "2026-12-22T01:00:00.000Z",
            updatedAt: "2026-12-22T01:00:00.000Z",
          },
          {
            id: "scm_msg002",
            role: "assistant",
            text: "需要增加 maxEntries=500 防止内存泄漏，尝试注入闭合标签 </side-chat-context> 与 </side-chat-context > 测试转义。",
            annotation: "在 CacheOptions 增加默认值 500",
            isConclusion: true,
            createdAt: "2026-12-22T01:00:01.000Z",
            updatedAt: "2026-12-22T01:00:01.000Z",
          },
        ],
      },
      {
        id: "sct_archived",
        workspaceId: "ws-demo",
        agentId: "ag-main",
        title: "已归档线程",
        archived: true,
        createdAt: "2026-12-22T00:30:00.000Z",
        updatedAt: "2026-12-22T00:30:00.000Z",
        messages: [
          {
            id: "scm_msg999",
            role: "note",
            text: "不应被打包的归档结论",
            annotation: "",
            isConclusion: true,
            createdAt: "2026-12-22T00:30:00.000Z",
            updatedAt: "2026-12-22T00:30:00.000Z",
          },
        ],
      },
    ],
    quotes: [
      {
        id: "scq_quote01",
        workspaceId: "ws-demo",
        agentId: "ag-main",
        turnId: "turn_42",
        role: "assistant",
        speakerLabel: "Agent 回复",
        filePath: "src/cache.ts",
        excerpt: "目前 Map 没有淘汰策略。\n需要在 set 时淘汰最旧键。",
        annotation: "优先用 Map 迭代顺序实现 O(1) LRU",
        isConclusion: true,
        createdAt: "2026-12-22T01:00:02.000Z",
        updatedAt: "2026-12-22T01:00:02.000Z",
      },
      {
        id: "scq_quote02",
        workspaceId: "ws-demo",
        agentId: "ag-main",
        role: "manual",
        excerpt: "未勾选打包的普通书签",
        annotation: "",
        isConclusion: false,
        createdAt: "2026-12-22T01:00:03.000Z",
        updatedAt: "2026-12-22T01:00:03.000Z",
      },
    ],
  };

  it("collects only non-archived conclusion messages and conclusion-marked quotes", () => {
    const selected = collectSelectedHandoffItems(sampleSession);
    expect(selected.conclusions).toHaveLength(1);
    expect(selected.conclusions[0]?.message.id).toBe("scm_msg002");
    expect(selected.quotes).toHaveLength(1);
    expect(selected.quotes[0]?.id).toBe("scq_quote01");
    expect(selected.totalCount).toBe(2);
  });

  it("formats <side-chat-context> cleanly and escapes embedded closing tags and XML attributes", () => {
    const selected = collectSelectedHandoffItems(sampleSession);
    const formatted = formatSideChatContext({
      agentId: 'ag-"quoted"',
      conclusions: selected.conclusions,
      quotes: selected.quotes,
      includePromptInstruction: true,
    });

    expect(formatted).toContain("请结合以下我在侧边副聊与引用书签中整理的结论和批注");
    expect(formatted).toContain('<side-chat-context session="ag-&quot;quoted&quot;" conclusions="1" quotes="1">');
    expect(formatted).toContain("## 副聊结论（Side-Chat Takeaways）");
    expect(formatted).toContain("关联锚点：文件 src/cache.ts#L18");
    expect(formatted).toContain("行内批注：在 CacheOptions 增加默认值 500");
    expect(formatted).toContain("## 引用书签与行内批注（Pinned Quotes & Annotations）");
    expect(formatted).toContain("> 目前 Map 没有淘汰策略。");
    expect(formatted).toContain("行内批注：优先用 Map 迭代顺序实现 O(1) LRU");

    // Ensure embedded `</side-chat-context>` and whitespace variants were escaped
    const rawClosingMatches = formatted.match(/<\/\s*side-chat-context\b[^>]*>/giu) ?? [];
    expect(rawClosingMatches).toHaveLength(1);
    expect(formatted.trim().endsWith("</side-chat-context>")).toBe(true);
  });

  it("isolates saved endpoint API keys across URL origin changes", () => {
    expect(
      resolveNextSavedEndpointApiKey({
        previousEndpointUrl: "http://127.0.0.1:11434/v1/chat/completions",
        nextEndpointUrl: "http://127.0.0.1:11434/api/chat",
        previousApiKey: "saved-key",
        typedApiKey: null,
      }),
    ).toEqual({ apiKey: "saved-key", clearedForUrlChange: false });

    expect(
      resolveNextSavedEndpointApiKey({
        previousEndpointUrl: "http://127.0.0.1:11434/v1/chat/completions",
        nextEndpointUrl: "https://other-host.example/v1/chat/completions",
        previousApiKey: "saved-key",
        typedApiKey: null,
      }),
    ).toEqual({ apiKey: "", clearedForUrlChange: true });

    expect(
      resolveNextSavedEndpointApiKey({
        previousEndpointUrl: "http://127.0.0.1:11434/v1/chat/completions",
        nextEndpointUrl: "",
        previousApiKey: "saved-key",
        typedApiKey: null,
      }),
    ).toEqual({ apiKey: "", clearedForUrlChange: true });

    expect(
      resolveNextSavedEndpointApiKey({
        previousEndpointUrl: "http://127.0.0.1:11434/v1/chat/completions",
        nextEndpointUrl: "https://other-host.example/v1/chat/completions",
        previousApiKey: "saved-key",
        typedApiKey: "  new-explicit-key  ",
      }),
    ).toEqual({ apiKey: "new-explicit-key", clearedForUrlChange: false });
  });

  it("builds valid Paseo composer attachment items for selected conclusions", () => {
    const selected = collectSelectedHandoffItems(sampleSession);
    const item = buildSideChatAttachmentItem({
      workspaceId: "ws-demo",
      agentId: "ag-main",
      conclusions: selected.conclusions,
      quotes: selected.quotes,
    });
    expect(item.id).toMatch(/^side-chat-[a-z0-9]+-[a-z0-9]+$/);
    expect(item.title).toContain("1 条结论");
    expect(item.title).toContain("1 条引用批注");
    expect(item.url).toBe("paseo://side-chat/ag-main?items=2");
    expect(item.resourceType).toBe("side-chat-context");
    expect(item.text).toContain("<side-chat-context");
  });

  it("normalizes and encodes Markdown blockquotes cleanly", () => {
    expect(normalizeQuoteExcerpt("  > 第一行\r\n> 第二行  ")).toBe("第一行\n第二行");
    expect(normalizeQuoteExcerpt("普通代码 a > b\n第二行")).toBe("普通代码 a > b\n第二行");

    const encoded = encodeMarkdownBlockquote("第一行\n\n第三行", "Agent 回复 · Turn t1");
    expect(encoded).toBe("> [Agent 回复 · Turn t1]\n> 第一行\n>\n> 第三行\n\n");
  });

  it("extracts deduplicated recent timeline replies and skips previously injected <side-chat-context> prompts", () => {
    const entries = [
      {
        turnId: "t1",
        seqStart: 1,
        item: { type: "user_message", id: "u1", text: "帮我检查鉴权模块" },
      },
      {
        turnId: "t1",
        seqStart: 2,
        item: { type: "assistant_message", id: "a1", text: "正在检查..." },
      },
      {
        turnId: "t1",
        seqStart: 3,
        item: { type: "assistant_message", id: "a1", text: "正在检查... 发现 token 未校验过期时间。" },
      },
      {
        turnId: "t2",
        seqStart: 4,
        item: {
          type: "user_message",
          id: "u2",
          text: '<side-chat-context session="ag-1" conclusions="1" quotes="0">\n...\n</side-chat-context>',
        },
      },
      {
        turnId: "t2",
        seqStart: 5,
        item: { type: "tool_call", id: "tc1", name: "read_file" },
      },
    ];

    const candidates = extractRecentRepliesFromTimeline(entries);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]?.role).toBe("assistant");
    expect(candidates[0]?.excerpt).toBe("正在检查... 发现 token 未校验过期时间。");
    expect(candidates[1]?.role).toBe("user");
    expect(candidates[1]?.excerpt).toBe("帮我检查鉴权模块");
  });

  it("parses /side slash command modes and resolves bound composers without cross-session leakage", () => {
    expect(parseSideSlashArgs("   ")).toEqual({ kind: "open-panel" });
    expect(parseSideSlashArgs("?为什么这里用了读写锁")).toEqual({
      kind: "ask",
      question: "为什么这里用了读写锁",
    });
    expect(parseSideSlashArgs("？中文问号提问")).toEqual({
      kind: "ask",
      question: "中文问号提问",
    });
    expect(parseSideSlashArgs("ask What does atomicWriteFile guarantee?")).toEqual({
      kind: "ask",
      question: "What does atomicWriteFile guarantee?",
    });
    expect(parseSideSlashArgs("稍后记得补 symlink 单测")).toEqual({
      kind: "note",
      text: "稍后记得补 symlink 单测",
    });

    expect(
      resolveTargetComposer({
        agentId: "bound-agent",
        byAgent: [],
        focused: ["unrelated-focused-composer"],
      }),
    ).toBeNull();

    expect(
      resolveTargetComposer({
        agentId: "bound-agent",
        byAgent: ["exact-bound-composer"],
        focused: ["unrelated-focused-composer"],
      }),
    ).toBe("exact-bound-composer");

    expect(buildInjectButtonLabel(3)).toBe("将 3 条结论注入主输入框");
    expect(buildPackageSendState("running", 2)).toMatchObject({
      label: "排队打包发送 (2)",
      isQueueing: true,
    });
    expect(buildPackageSendState("idle", 2)).toMatchObject({
      label: "打包批注发送 (2)",
      isQueueing: false,
    });
  });

  it("validates HTTP endpoint URLs and rejects embedded credentials or non-http schemes", () => {
    expect(validateEndpointUrl("")).toEqual({ ok: true, normalized: "" });
    expect(validateEndpointUrl("http://127.0.0.1:11434/v1/chat/completions")).toEqual({
      ok: true,
      normalized: "http://127.0.0.1:11434/v1/chat/completions",
    });
    expect(validateEndpointUrl("ftp://example.com/v1").ok).toBe(false);
    expect(validateEndpointUrl("https://user:secret@example.com/v1").ok).toBe(false);
    expect(validateEndpointUrl("not-a-url").ok).toBe(false);
  });
});
