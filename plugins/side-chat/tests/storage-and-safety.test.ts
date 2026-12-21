import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  SideChatStore,
  assertMessageId,
  assertQuoteId,
  assertThreadId,
  resolveSideChatBaseDir,
  sanitizeStorageKey,
} from "../server/storage.js";
import { validateStorageDir } from "../shared/format.js";

describe("SideChatStore persistence, session isolation, and path/ID safety", () => {
  let tmpRoot = "";
  let store: SideChatStore;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-side-chat-test-"));
    store = new SideChatStore(() => ({ baseDir: tmpRoot, isCustom: true }));
  });

  afterEach(async () => {
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("isolates side threads and quotes strictly per (workspaceId, agentId) session", async () => {
    await store.addNote({
      workspaceId: "ws-alpha",
      agentId: "agent-one",
      text: "会话一的独立草稿结论",
      isConclusion: true,
    });
    await store.addQuote({
      workspaceId: "ws-alpha",
      agentId: "agent-one",
      turnId: "turn_1",
      excerpt: "会话一引用内容",
      annotation: "仅属于会话一",
    });

    await store.addNote({
      workspaceId: "ws-alpha",
      agentId: "agent-two",
      text: "会话二的另一条支线笔记",
    });

    const one = await store.getSession("ws-alpha", "agent-one");
    const two = await store.getSession("ws-alpha", "agent-two");
    const empty = await store.getSession("ws-beta", "agent-one");

    expect(one.threads).toHaveLength(1);
    expect(one.threads[0]?.messages[0]?.text).toBe("会话一的独立草稿结论");
    expect(one.quotes).toHaveLength(1);

    expect(two.threads).toHaveLength(1);
    expect(two.threads[0]?.messages[0]?.text).toBe("会话二的另一条支线笔记");
    expect(two.quotes).toHaveLength(0);

    expect(empty.threads).toHaveLength(0);
    expect(empty.quotes).toHaveLength(0);
  });

  it("auto-numbers default thread titles and unlinks quotes when a thread is deleted", async () => {
    const qRes = await store.addQuote({
      workspaceId: "ws-1",
      agentId: "agent-1",
      turnId: "t-9",
      filePath: "src/auth.ts",
      excerpt: "> Quoted markdown line 1\n> Quoted markdown line 2",
    });
    expect(qRes.quote.excerpt).toBe("Quoted markdown line 1\nQuoted markdown line 2");

    const t1 = await store.createThread({
      workspaceId: "ws-1",
      agentId: "agent-1",
      anchor: { kind: "quote", quoteId: qRes.quote.id },
    });
    const t2 = await store.createThread({
      workspaceId: "ws-1",
      agentId: "agent-1",
    });
    const t3 = await store.createThread({
      workspaceId: "ws-1",
      agentId: "agent-1",
    });

    expect(t1.thread.title).toBe("副聊");
    expect(t1.thread.anchor?.excerpt).toBe("Quoted markdown line 1\nQuoted markdown line 2");
    expect(t2.thread.title).toBe("副聊 (1)");
    expect(t3.thread.title).toBe("副聊 (2)");

    const afterLink = await store.getSession("ws-1", "agent-1");
    expect(afterLink.quotes[0]?.linkedThreadId).toBe(t1.thread.id);

    const afterDelete = await store.deleteThread({
      workspaceId: "ws-1",
      agentId: "agent-1",
      threadId: t1.thread.id,
    });
    expect(afterDelete.threads.map((t) => t.id)).not.toContain(t1.thread.id);
    expect(afterDelete.quotes[0]?.linkedThreadId).toBeUndefined();
  });

  it("updates message conclusion flags, inline annotations, and quote bookmarks atomically", async () => {
    const added = await store.addNote({
      workspaceId: "ws-1",
      agentId: "agent-1",
      text: "初步思路",
    });
    expect(added.message.isConclusion).toBe(false);

    const updated = await store.updateMessage({
      workspaceId: "ws-1",
      agentId: "agent-1",
      threadId: added.thread.id,
      messageId: added.message.id,
      text: "定稿结论：采用原子写入 + 读写锁",
      annotation: "同步补充符号链接校验",
      isConclusion: true,
    });
    expect(updated.message.isConclusion).toBe(true);
    expect(updated.message.annotation).toBe("同步补充符号链接校验");

    const quoteAdded = await store.addQuote({
      workspaceId: "ws-1",
      agentId: "agent-1",
      excerpt: "atomicWriteFile uses wx flag",
    });
    expect(quoteAdded.quote.isConclusion).toBe(false);

    const quoteUpdated = await store.updateQuote({
      workspaceId: "ws-1",
      agentId: "agent-1",
      quoteId: quoteAdded.quote.id,
      annotation: "保持 0600 权限",
      isConclusion: true,
      filePath: "server/storage.ts",
    });
    expect(quoteUpdated.quote.annotation).toBe("保持 0600 权限");
    expect(quoteUpdated.quote.isConclusion).toBe(true);
    expect(quoteUpdated.quote.filePath).toBe("server/storage.ts");

    const items = await store.searchAttachmentItems("0600");
    expect(items).toHaveLength(1);
    expect(items[0]?.text).toContain("<side-chat-context");
    expect(items[0]?.text).toContain("定稿结论：采用原子写入 + 读写锁");
    expect(items[0]?.text).toContain("保持 0600 权限");

    const afterQuoteDelete = await store.deleteQuote({
      workspaceId: "ws-1",
      agentId: "agent-1",
      quoteId: quoteAdded.quote.id,
    });
    expect(afterQuoteDelete.quotes).toHaveLength(0);

    const afterMsgDelete = await store.deleteMessage({
      workspaceId: "ws-1",
      agentId: "agent-1",
      threadId: added.thread.id,
      messageId: added.message.id,
    });
    expect(afterMsgDelete.thread.messages).toHaveLength(0);
  });

  it("serializes concurrent writes to the same session without losing notes or quotes", async () => {
    await Promise.all([
      store.addNote({ workspaceId: "ws-concurrent", agentId: "ag-1", text: "note-1", isConclusion: true }),
      store.addNote({ workspaceId: "ws-concurrent", agentId: "ag-1", text: "note-2", isConclusion: true }),
      store.addNote({ workspaceId: "ws-concurrent", agentId: "ag-1", text: "note-3", isConclusion: false }),
      store.addQuote({ workspaceId: "ws-concurrent", agentId: "ag-1", excerpt: "quote-A" }),
      store.addQuote({ workspaceId: "ws-concurrent", agentId: "ag-1", excerpt: "quote-B" }),
    ]);

    const finalSession = await store.getSession("ws-concurrent", "ag-1");
    const totalMessages = finalSession.threads.reduce((acc, t) => acc + t.messages.length, 0);
    expect(totalMessages).toBe(3);
    expect(finalSession.quotes).toHaveLength(2);
  });

  it("validates entity IDs strictly against traversal and prefix spoofing", () => {
    expect(() => assertThreadId("sct_valid123")).not.toThrow();
    expect(() => assertMessageId("scm_valid_456")).not.toThrow();
    expect(() => assertQuoteId("scq_valid-789")).not.toThrow();

    expect(() => assertThreadId("../etc/passwd")).toThrow(/无效的副聊线程编号/);
    expect(() => assertThreadId("scm_wrong_prefix")).toThrow(/无效的副聊线程编号/);
    expect(() => assertMessageId("scm_bad/slash")).toThrow(/无效的副聊消息编号/);
    expect(() => assertQuoteId("scq_short")).not.toThrow();
    expect(() => assertQuoteId("scq_a")).toThrow(/无效的引用书签编号/);
  });

  it("validates custom storage directories across platforms and rejects traversal, UNC, and roots", () => {
    expect(validateStorageDir("", "posix")).toEqual({ ok: true, normalized: "", isCustom: false });
    expect(validateStorageDir("/var/data/paseo-side-chat/", "posix")).toEqual({
      ok: true,
      normalized: "/var/data/paseo-side-chat",
      isCustom: true,
    });
    expect(validateStorageDir("D:\\paseo\\side-chat\\", "win32")).toEqual({
      ok: true,
      normalized: "D:\\paseo\\side-chat",
      isCustom: true,
    });

    expect(validateStorageDir("relative/dir", "posix").ok).toBe(false);
    expect(validateStorageDir("/var/data/../escape", "posix").ok).toBe(false);
    expect(validateStorageDir("/", "posix").ok).toBe(false);
    expect(validateStorageDir("C:\\", "win32").ok).toBe(false);
    expect(validateStorageDir("//server/share/side-chat", "any").ok).toBe(false);
    expect(validateStorageDir("/var/data/\0bad", "posix").ok).toBe(false);

    const fallback = resolveSideChatBaseDir({
      savedStorageDir: "../bad",
      env: { PASEO_HOME: "/tmp/paseo-home-unit" },
      platform: "posix",
    });
    expect(fallback.isCustom).toBe(false);
    expect(fallback.baseDir).toBe(path.join("/tmp/paseo-home-unit", "side-chat-data"));
    expect(fallback.error).toBeTruthy();
  });

  it("sanitizes arbitrary workspaceId and agentId keys including Windows reserved device names", () => {
    expect(sanitizeStorageKey("ws-normal_01")).toBe("ws-normal_01");
    expect(sanitizeStorageKey("../evil/../../path")).not.toContain("..");
    expect(sanitizeStorageKey("../evil/../../path")).not.toContain("/");
    expect(sanitizeStorageKey("CON")).not.toBe("CON");
    expect(sanitizeStorageKey("nul.json")).not.toBe("nul.json");
    expect(() => sanitizeStorageKey("   ")).toThrow(/不能为空/);
    expect(() => sanitizeStorageKey("bad\0id")).toThrow(/空字符/);
  });

  it("blocks symlinked base directories and inner symlink escapes", async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "paseo-outside-"));
    const symlinkBase = path.join(tmpRoot, "symlink-root");
    await fs.symlink(outsideDir, symlinkBase);

    try {
      const symlinkStore = new SideChatStore(() => ({ baseDir: symlinkBase, isCustom: true }));
      await expect(
        symlinkStore.addNote({ workspaceId: "ws-1", agentId: "ag-1", text: "blocked" }),
      ).rejects.toThrow(/符号链接/);

      // Inner session symlink escape check
      const wsDir = path.join(tmpRoot, "ws-inner", "sessions");
      await fs.mkdir(path.dirname(wsDir), { recursive: true });
      await fs.symlink(outsideDir, wsDir);
      await expect(
        store.addNote({ workspaceId: "ws-inner", agentId: "ag-1", text: "blocked" }),
      ).rejects.toThrow(/符号链接/);
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("fails closed without overwriting when an existing session file is corrupted", async () => {
    await store.addNote({ workspaceId: "ws-corrupt", agentId: "ag-1", text: "initial" });
    const sessionFile = path.join(tmpRoot, "ws-corrupt", "sessions", "ag-1.json");
    await fs.writeFile(sessionFile, "{ broken json", "utf8");

    await expect(store.getSession("ws-corrupt", "ag-1")).rejects.toThrow(/损坏/);
    await expect(
      store.addNote({ workspaceId: "ws-corrupt", agentId: "ag-1", text: "do not overwrite" }),
    ).rejects.toThrow(/拒绝覆盖/);
  });
});
