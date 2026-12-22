import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import {
  MAX_MESSAGES_PER_THREAD,
  MAX_QUOTES_PER_SESSION,
  MAX_THREADS_PER_SESSION,
  MESSAGE_ID_REGEX,
  QUOTE_ID_REGEX,
  THREAD_ID_REGEX,
  sideChatQuoteSchema,
  sideChatThreadSchema,
  type SideChatAnchor,
  type SideChatAttachmentItem,
  type SideChatExecutionMeta,
  type SideChatMessage,
  type SideChatMessageRole,
  type SideChatQuote,
  type SideChatQuoteRole,
  type SideChatSessionBundle,
  type SideChatThread,
} from "../shared/contract.js";
import {
  buildSideChatAttachmentItem,
  collectSelectedHandoffItems,
  nextDefaultThreadTitle,
  normalizeQuoteExcerpt,
  validateStorageDir,
  type StoragePlatform,
} from "../shared/format.js";

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const storedSessionSchema = z.object({
  version: z.literal(1).default(1),
  workspaceId: z.string().min(1),
  agentId: z.string().min(1),
  threads: z.array(sideChatThreadSchema),
  quotes: z.array(sideChatQuoteSchema),
  updatedAt: z.string(),
});

type StoredSessionData = z.infer<typeof storedSessionSchema>;

export interface ResolvedBaseDir {
  baseDir: string;
  isCustom: boolean;
  error?: string;
}

export function hostStoragePlatform(nodePlatform: NodeJS.Platform = process.platform): StoragePlatform {
  return nodePlatform === "win32" ? "win32" : "posix";
}

export function resolveSideChatBaseDir(input: {
  savedStorageDir: string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  platform?: StoragePlatform;
}): ResolvedBaseDir {
  const env = input.env ?? process.env;
  const home = input.homedir ?? os.homedir();
  const defaultBase = path.join(env.PASEO_HOME?.trim() || path.join(home, ".paseo"), "side-chat-data");
  const platform = input.platform ?? hostStoragePlatform();

  const validation = validateStorageDir(input.savedStorageDir, platform);
  if (!validation.ok) {
    return {
      baseDir: defaultBase,
      isCustom: false,
      error: validation.message,
    };
  }
  if (!validation.isCustom) {
    return { baseDir: defaultBase, isCustom: false };
  }
  return { baseDir: path.resolve(validation.normalized), isCustom: true };
}

export function sanitizeStorageKey(rawId: string, label = "id"): string {
  const trimmed = rawId.trim();
  if (!trimmed) {
    throw new Error(`${label} 不能为空。`);
  }
  if (trimmed.includes("\0")) {
    throw new Error(`${label} 不能包含空字符。`);
  }
  const safe = trimmed
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .replace(/\.\.+/g, "_")
    .replace(/^\.+/, "")
    .replace(/\.+$/, "");
  const isReserved = WINDOWS_RESERVED_NAME_RE.test(safe);
  if (safe === trimmed && !isReserved && safe.length <= 80 && safe.length > 0) {
    return safe;
  }
  const hash = crypto.createHash("sha256").update(trimmed).digest("hex").slice(0, 12);
  const prefix = (safe && !isReserved ? safe : "key").slice(0, 32);
  return `${prefix}_${hash}`;
}

export function assertThreadId(threadId: string): void {
  if (!THREAD_ID_REGEX.test(threadId)) {
    throw new Error(`无效的副聊线程编号：${threadId}`);
  }
}

export function assertMessageId(messageId: string): void {
  if (!MESSAGE_ID_REGEX.test(messageId)) {
    throw new Error(`无效的副聊消息编号：${messageId}`);
  }
}

export function assertQuoteId(quoteId: string): void {
  if (!QUOTE_ID_REGEX.test(quoteId)) {
    throw new Error(`无效的引用书签编号：${quoteId}`);
  }
}

function generateId(prefix: "sct" | "scm" | "scq"): string {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}

function isInsideBase(baseReal: string, candidateReal: string): boolean {
  const rel = path.relative(baseReal, candidateReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function assertNoSymlinkPath(baseDir: string, targetPath: string, createBase: boolean): Promise<void> {
  if (createBase) {
    await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
  }
  const baseStat = await fs.lstat(baseDir);
  if (baseStat.isSymbolicLink()) {
    throw new Error("安全拦截：副聊存储根目录不能是符号链接。");
  }
  const baseReal = await fs.realpath(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isInsideBase(path.resolve(baseDir), resolvedTarget)) {
    throw new Error("安全拦截：目标路径超出副聊存储根目录范围。");
  }

  const rel = path.relative(path.resolve(baseDir), resolvedTarget);
  if (!rel) return;

  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = baseReal;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let stat;
    try {
      stat = await fs.lstat(cursor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new Error("安全拦截：检测到符号链接，拒绝越界读写。");
    }
    const segReal = await fs.realpath(cursor);
    if (!isInsideBase(baseReal, segReal)) {
      throw new Error("安全拦截：目标真实路径逃逸出副聊存储根目录。");
    }
  }
}

async function atomicWriteFile(baseDir: string, targetPath: string, content: string): Promise<void> {
  const parentDir = path.dirname(targetPath);
  await assertNoSymlinkPath(baseDir, parentDir, true);
  await fs.mkdir(parentDir, { recursive: true, mode: 0o700 });
  await assertNoSymlinkPath(baseDir, targetPath, false);

  const tempPath = `${targetPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(tempPath, "wx", 0o600);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function emptySession(workspaceId: string, agentId: string): StoredSessionData {
  return {
    version: 1,
    workspaceId,
    agentId,
    threads: [],
    quotes: [],
    updatedAt: new Date(0).toISOString(),
  };
}

function toBundle(data: StoredSessionData): SideChatSessionBundle {
  return {
    workspaceId: data.workspaceId,
    agentId: data.agentId,
    threads: [...data.threads].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    quotes: [...data.quotes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    updatedAt: data.updatedAt,
  };
}

export class SideChatStore {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly getBaseDir: () => Promise<ResolvedBaseDir> | ResolvedBaseDir) {}

  private async withLock<T>(workspaceId: string, agentId: string, fn: () => Promise<T>): Promise<T> {
    const key = `${sanitizeStorageKey(workspaceId, "workspaceId")}:${sanitizeStorageKey(agentId, "agentId")}`;
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.locks.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === tail) {
        this.locks.delete(key);
      }
    }
  }

  private async requireValidBaseDir(): Promise<string> {
    const resolved = await this.getBaseDir();
    if (resolved.error) {
      throw new Error(`副聊存储目录配置无效：${resolved.error}`);
    }
    return resolved.baseDir;
  }

  private sessionFilePath(baseDir: string, workspaceId: string, agentId: string): string {
    const wsKey = sanitizeStorageKey(workspaceId, "workspaceId");
    const agentKey = sanitizeStorageKey(agentId, "agentId");
    return path.join(baseDir, wsKey, "sessions", `${agentKey}.json`);
  }

  private async readStoredSession(
    baseDir: string,
    filePath: string,
    expected?: { workspaceId: string; agentId: string },
  ): Promise<{ status: "ok"; data: StoredSessionData } | { status: "missing" } | { status: "corrupt" }> {
    try {
      await assertNoSymlinkPath(baseDir, filePath, false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { status: "missing" };
      throw error;
    }
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const parsed = storedSessionSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) return { status: "corrupt" };
      if (
        expected &&
        (parsed.data.workspaceId !== expected.workspaceId || parsed.data.agentId !== expected.agentId)
      ) {
        return { status: "corrupt" };
      }
      return { status: "ok", data: parsed.data };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return { status: "missing" };
      if (error instanceof SyntaxError) return { status: "corrupt" };
      throw error;
    }
  }

  private async loadOrInitForMutation(
    baseDir: string,
    workspaceId: string,
    agentId: string,
  ): Promise<{ filePath: string; data: StoredSessionData }> {
    const filePath = this.sessionFilePath(baseDir, workspaceId, agentId);
    const read = await this.readStoredSession(baseDir, filePath, { workspaceId, agentId });
    if (read.status === "corrupt") {
      throw new Error(`会话 ${agentId} 的副聊存储文件已损坏，拒绝覆盖写入。`);
    }
    if (read.status === "missing") {
      return { filePath, data: emptySession(workspaceId, agentId) };
    }
    return { filePath, data: read.data };
  }

  async getStorageInfo(workspaceId?: string): Promise<{
    baseDir: string;
    resolvedWorkspaceDir: string;
    isCustom: boolean;
    error?: string;
  }> {
    const resolved = await this.getBaseDir();
    const resolvedWorkspaceDir = workspaceId?.trim()
      ? path.join(resolved.baseDir, sanitizeStorageKey(workspaceId, "workspaceId"))
      : resolved.baseDir;
    return {
      baseDir: resolved.baseDir,
      resolvedWorkspaceDir,
      isCustom: resolved.isCustom,
      ...(resolved.error ? { error: resolved.error } : {}),
    };
  }

  async getSession(workspaceId: string, agentId: string): Promise<SideChatSessionBundle> {
    const baseDir = await this.requireValidBaseDir();
    const filePath = this.sessionFilePath(baseDir, workspaceId, agentId);
    const read = await this.readStoredSession(baseDir, filePath, { workspaceId, agentId });
    if (read.status === "missing") {
      return toBundle(emptySession(workspaceId, agentId));
    }
    if (read.status === "corrupt") {
      throw new Error(`会话 ${agentId} 的副聊数据已损坏，无法读取。`);
    }
    return toBundle(read.data);
  }

  async createThread(input: {
    workspaceId: string;
    agentId: string;
    title?: string;
    anchor?: SideChatAnchor;
    initialNote?: string;
    markInitialConclusion?: boolean;
  }): Promise<{ session: SideChatSessionBundle; thread: SideChatThread }> {
    const baseDir = await this.requireValidBaseDir();
    if (input.anchor?.quoteId) {
      assertQuoteId(input.anchor.quoteId);
    }

    return this.withLock(input.workspaceId, input.agentId, async () => {
      const { filePath, data } = await this.loadOrInitForMutation(
        baseDir,
        input.workspaceId,
        input.agentId,
      );
      if (data.threads.length >= MAX_THREADS_PER_SESSION) {
        throw new Error(`当前会话副聊线程数量已达上限 (${MAX_THREADS_PER_SESSION})。`);
      }

      const now = new Date().toISOString();
      const title =
        input.title?.trim() ||
        nextDefaultThreadTitle(
          data.threads.filter((t) => !t.archived).map((t) => t.title),
          "副聊",
        );

      const messages: SideChatMessage[] = [];
      if (input.initialNote?.trim()) {
        messages.push({
          id: generateId("scm"),
          role: "note",
          text: input.initialNote.trim(),
          annotation: "",
          isConclusion: Boolean(input.markInitialConclusion),
          createdAt: now,
          updatedAt: now,
        });
      }

      let resolvedAnchor = input.anchor;
      if (resolvedAnchor?.quoteId) {
        const matchedQuote = data.quotes.find((q) => q.id === resolvedAnchor?.quoteId);
        if (matchedQuote && !resolvedAnchor.excerpt) {
          resolvedAnchor = {
            ...resolvedAnchor,
            turnId: resolvedAnchor.turnId ?? matchedQuote.turnId,
            itemId: resolvedAnchor.itemId ?? matchedQuote.itemId,
            filePath: resolvedAnchor.filePath ?? matchedQuote.filePath,
            excerpt: matchedQuote.excerpt,
          };
        }
      }

      const thread: SideChatThread = {
        id: generateId("sct"),
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        title,
        ...(resolvedAnchor ? { anchor: resolvedAnchor } : {}),
        messages,
        archived: false,
        createdAt: now,
        updatedAt: now,
      };

      const nextQuotes = resolvedAnchor?.quoteId
        ? data.quotes.map((q) =>
            q.id === resolvedAnchor.quoteId
              ? { ...q, linkedThreadId: thread.id, updatedAt: now }
              : q,
          )
        : data.quotes;

      const nextData: StoredSessionData = {
        ...data,
        threads: [...data.threads, thread],
        quotes: nextQuotes,
        updatedAt: now,
      };
      await atomicWriteFile(baseDir, filePath, JSON.stringify(nextData, null, 2));
      return { session: toBundle(nextData), thread };
    });
  }

  async deleteThread(input: {
    workspaceId: string;
    agentId: string;
    threadId: string;
  }): Promise<SideChatSessionBundle> {
    const baseDir = await this.requireValidBaseDir();
    assertThreadId(input.threadId);

    return this.withLock(input.workspaceId, input.agentId, async () => {
      const { filePath, data } = await this.loadOrInitForMutation(
        baseDir,
        input.workspaceId,
        input.agentId,
      );
      const nextThreads = data.threads.filter((t) => t.id !== input.threadId);
      if (nextThreads.length === data.threads.length) {
        throw new Error(`未找到副聊线程 ${input.threadId}。`);
      }
      const now = new Date().toISOString();
      const nextQuotes = data.quotes.map((q) =>
        q.linkedThreadId === input.threadId
          ? { ...q, linkedThreadId: undefined, updatedAt: now }
          : q,
      );
      const nextData: StoredSessionData = {
        ...data,
        threads: nextThreads,
        quotes: nextQuotes,
        updatedAt: now,
      };
      await atomicWriteFile(baseDir, filePath, JSON.stringify(nextData, null, 2));
      return toBundle(nextData);
    });
  }

  async addNote(input: {
    workspaceId: string;
    agentId: string;
    threadId?: string;
    text: string;
    annotation?: string;
    isConclusion?: boolean;
    anchor?: SideChatAnchor;
  }): Promise<{ session: SideChatSessionBundle; thread: SideChatThread; message: SideChatMessage }> {
    const text = input.text.trim();
    if (!text) throw new Error("笔记内容不能为空。");
    if (input.threadId) assertThreadId(input.threadId);
    if (input.anchor?.quoteId) assertQuoteId(input.anchor.quoteId);

    const baseDir = await this.requireValidBaseDir();
    return this.withLock(input.workspaceId, input.agentId, async () => {
      const { filePath, data } = await this.loadOrInitForMutation(
        baseDir,
        input.workspaceId,
        input.agentId,
      );
      const now = new Date().toISOString();
      const message: SideChatMessage = {
        id: generateId("scm"),
        role: "note",
        text,
        annotation: input.annotation?.trim() ?? "",
        isConclusion: Boolean(input.isConclusion),
        createdAt: now,
        updatedAt: now,
      };

      const { nextThreads, updatedThread, linkedQuoteId } = this.appendMessagesToResolvedThread({
        data,
        threadId: input.threadId,
        anchor: input.anchor,
        newMessages: [message],
        now,
      });

      const nextQuotes = linkedQuoteId
        ? data.quotes.map((q) =>
            q.id === linkedQuoteId ? { ...q, linkedThreadId: updatedThread.id, updatedAt: now } : q,
          )
        : data.quotes;

      const nextData: StoredSessionData = {
        ...data,
        threads: nextThreads,
        quotes: nextQuotes,
        updatedAt: now,
      };
      await atomicWriteFile(baseDir, filePath, JSON.stringify(nextData, null, 2));
      return { session: toBundle(nextData), thread: updatedThread, message };
    });
  }

  /**
   * Reads context for an upcoming Side-Ask without holding the write lock during network/process I/O.
   */
  async prepareAskContext(input: {
    workspaceId: string;
    agentId: string;
    threadId?: string;
    anchor?: SideChatAnchor;
  }): Promise<{
    resolvedThreadId?: string;
    priorMessages: SideChatMessage[];
    effectiveAnchor?: SideChatAnchor;
  }> {
    if (input.threadId) assertThreadId(input.threadId);
    if (input.anchor?.quoteId) assertQuoteId(input.anchor.quoteId);
    const session = await this.getSession(input.workspaceId, input.agentId);
    const activeThreads = session.threads.filter((t) => !t.archived);
    const targetThread = input.threadId
      ? session.threads.find((t) => t.id === input.threadId)
      : input.anchor && input.anchor.kind !== "session"
        ? activeThreads.find(
            (t) =>
              (input.anchor?.quoteId && t.anchor?.quoteId === input.anchor.quoteId) ||
              (input.anchor?.filePath && t.anchor?.filePath === input.anchor.filePath) ||
              (input.anchor?.turnId && t.anchor?.turnId === input.anchor.turnId),
          )
        : activeThreads[0];

    let effectiveAnchor = input.anchor ?? targetThread?.anchor;
    if (effectiveAnchor?.quoteId && !effectiveAnchor.excerpt) {
      const matchedQuote = session.quotes.find((q) => q.id === effectiveAnchor?.quoteId);
      if (matchedQuote) {
        effectiveAnchor = {
          ...effectiveAnchor,
          turnId: effectiveAnchor.turnId ?? matchedQuote.turnId,
          itemId: effectiveAnchor.itemId ?? matchedQuote.itemId,
          filePath: effectiveAnchor.filePath ?? matchedQuote.filePath,
          excerpt: matchedQuote.excerpt,
        };
      }
    }

    return {
      ...(targetThread ? { resolvedThreadId: targetThread.id } : {}),
      priorMessages: targetThread ? targetThread.messages.slice(-12) : [],
      ...(effectiveAnchor ? { effectiveAnchor } : {}),
    };
  }

  async recordAskExchange(input: {
    workspaceId: string;
    agentId: string;
    threadId?: string;
    preferredThreadId?: string;
    anchor?: SideChatAnchor;
    question: string;
    replyText: string;
    replyRole: Extract<SideChatMessageRole, "assistant" | "draft">;
    executionMeta: SideChatExecutionMeta;
  }): Promise<{
    session: SideChatSessionBundle;
    thread: SideChatThread;
    questionMessage: SideChatMessage;
    replyMessage: SideChatMessage;
  }> {
    const question = input.question.trim();
    const replyText = input.replyText.trim();
    if (!question) throw new Error("副聊提问不能为空。");
    if (!replyText) throw new Error("副聊回复不能为空。");
    if (input.threadId) assertThreadId(input.threadId);
    if (input.preferredThreadId) assertThreadId(input.preferredThreadId);
    if (input.anchor?.quoteId) assertQuoteId(input.anchor.quoteId);

    const baseDir = await this.requireValidBaseDir();
    return this.withLock(input.workspaceId, input.agentId, async () => {
      const { filePath, data } = await this.loadOrInitForMutation(
        baseDir,
        input.workspaceId,
        input.agentId,
      );
      const qTime = new Date();
      const rTime = new Date(qTime.getTime() + 1);
      const questionMessage: SideChatMessage = {
        id: generateId("scm"),
        role: "question",
        text: question,
        annotation: "",
        isConclusion: false,
        createdAt: qTime.toISOString(),
        updatedAt: qTime.toISOString(),
      };
      const replyMessage: SideChatMessage = {
        id: generateId("scm"),
        role: input.replyRole,
        text: replyText,
        annotation: "",
        isConclusion: false,
        executionMeta: input.executionMeta,
        createdAt: rTime.toISOString(),
        updatedAt: rTime.toISOString(),
      };

      const targetThreadId =
        input.threadId ??
        (input.preferredThreadId &&
        data.threads.some((t) => t.id === input.preferredThreadId && !t.archived)
          ? input.preferredThreadId
          : undefined);

      const { nextThreads, updatedThread, linkedQuoteId } = this.appendMessagesToResolvedThread({
        data,
        threadId: targetThreadId,
        anchor: input.anchor,
        newMessages: [questionMessage, replyMessage],
        now: rTime.toISOString(),
      });

      const nextQuotes = linkedQuoteId
        ? data.quotes.map((q) =>
            q.id === linkedQuoteId
              ? { ...q, linkedThreadId: updatedThread.id, updatedAt: rTime.toISOString() }
              : q,
          )
        : data.quotes;

      const nextData: StoredSessionData = {
        ...data,
        threads: nextThreads,
        quotes: nextQuotes,
        updatedAt: rTime.toISOString(),
      };
      await atomicWriteFile(baseDir, filePath, JSON.stringify(nextData, null, 2));
      return {
        session: toBundle(nextData),
        thread: updatedThread,
        questionMessage,
        replyMessage,
      };
    });
  }

  private appendMessagesToResolvedThread(input: {
    data: StoredSessionData;
    threadId?: string;
    anchor?: SideChatAnchor;
    newMessages: SideChatMessage[];
    now: string;
  }): {
    nextThreads: SideChatThread[];
    updatedThread: SideChatThread;
    linkedQuoteId?: string;
  } {
    const { data, threadId, anchor, newMessages, now } = input;

    let resolvedAnchor = anchor;
    if (resolvedAnchor?.quoteId && !resolvedAnchor.excerpt) {
      const matchedQuote = data.quotes.find((q) => q.id === resolvedAnchor?.quoteId);
      if (matchedQuote) {
        resolvedAnchor = {
          ...resolvedAnchor,
          turnId: resolvedAnchor.turnId ?? matchedQuote.turnId,
          itemId: resolvedAnchor.itemId ?? matchedQuote.itemId,
          filePath: resolvedAnchor.filePath ?? matchedQuote.filePath,
          excerpt: matchedQuote.excerpt,
        };
      }
    }

    if (threadId) {
      const target = data.threads.find((t) => t.id === threadId);
      if (!target) {
        throw new Error(`未找到副聊线程 ${threadId}。`);
      }
      if (target.messages.length + newMessages.length > MAX_MESSAGES_PER_THREAD) {
        throw new Error(`副聊线程 ${threadId} 消息数已达上限 (${MAX_MESSAGES_PER_THREAD})。`);
      }
      const updatedThread: SideChatThread = {
        ...target,
        ...(resolvedAnchor && !target.anchor ? { anchor: resolvedAnchor } : {}),
        messages: [...target.messages, ...newMessages],
        updatedAt: now,
      };
      return {
        nextThreads: data.threads.map((t) => (t.id === threadId ? updatedThread : t)),
        updatedThread,
        linkedQuoteId: resolvedAnchor?.quoteId,
      };
    }

    // Reuse latest non-archived thread unless an explicit new quote/file anchor was passed that has no thread yet.
    const sortedActive = [...data.threads]
      .filter((t) => !t.archived)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const reusable =
      resolvedAnchor && resolvedAnchor.kind !== "session"
        ? sortedActive.find(
            (t) =>
              (resolvedAnchor.quoteId && t.anchor?.quoteId === resolvedAnchor.quoteId) ||
              (resolvedAnchor.filePath && t.anchor?.filePath === resolvedAnchor.filePath) ||
              (resolvedAnchor.turnId && t.anchor?.turnId === resolvedAnchor.turnId),
          )
        : sortedActive[0];

    if (reusable && reusable.messages.length + newMessages.length <= MAX_MESSAGES_PER_THREAD) {
      const updatedThread: SideChatThread = {
        ...reusable,
        messages: [...reusable.messages, ...newMessages],
        updatedAt: now,
      };
      return {
        nextThreads: data.threads.map((t) => (t.id === reusable.id ? updatedThread : t)),
        updatedThread,
        linkedQuoteId: resolvedAnchor?.quoteId,
      };
    }

    if (data.threads.length >= MAX_THREADS_PER_SESSION) {
      throw new Error(`当前会话副聊线程数量已达上限 (${MAX_THREADS_PER_SESSION})。`);
    }

    const createdThread: SideChatThread = {
      id: generateId("sct"),
      workspaceId: data.workspaceId,
      agentId: data.agentId,
      title: nextDefaultThreadTitle(sortedActive.map((t) => t.title), "副聊"),
      ...(resolvedAnchor ? { anchor: resolvedAnchor } : {}),
      messages: newMessages,
      archived: false,
      createdAt: now,
      updatedAt: now,
    };
    return {
      nextThreads: [...data.threads, createdThread],
      updatedThread: createdThread,
      linkedQuoteId: resolvedAnchor?.quoteId,
    };
  }

  async updateMessage(input: {
    workspaceId: string;
    agentId: string;
    threadId: string;
    messageId: string;
    text?: string;
    annotation?: string;
    isConclusion?: boolean;
  }): Promise<{ session: SideChatSessionBundle; thread: SideChatThread; message: SideChatMessage }> {
    assertThreadId(input.threadId);
    assertMessageId(input.messageId);
    const baseDir = await this.requireValidBaseDir();

    return this.withLock(input.workspaceId, input.agentId, async () => {
      const { filePath, data } = await this.loadOrInitForMutation(
        baseDir,
        input.workspaceId,
        input.agentId,
      );
      const targetThread = data.threads.find((t) => t.id === input.threadId);
      if (!targetThread) {
        throw new Error(`未找到副聊线程 ${input.threadId}。`);
      }

      const now = new Date().toISOString();
      let updatedMsg: SideChatMessage | null = null;
      const nextMessages = targetThread.messages.map((msg) => {
        if (msg.id !== input.messageId) return msg;
        const nextText = input.text !== undefined ? input.text.trim() : msg.text;
        if (!nextText) throw new Error("消息内容不能为空。");
        updatedMsg = {
          ...msg,
          text: nextText,
          annotation: input.annotation !== undefined ? input.annotation.trim() : msg.annotation,
          isConclusion: input.isConclusion !== undefined ? input.isConclusion : msg.isConclusion,
          updatedAt: now,
        };
        return updatedMsg;
      });
      if (!updatedMsg) {
        throw new Error(`未找到副聊消息 ${input.messageId}。`);
      }

      const updatedThread: SideChatThread = {
        ...targetThread,
        messages: nextMessages,
        updatedAt: now,
      };
      const nextData: StoredSessionData = {
        ...data,
        threads: data.threads.map((t) => (t.id === input.threadId ? updatedThread : t)),
        updatedAt: now,
      };
      await atomicWriteFile(baseDir, filePath, JSON.stringify(nextData, null, 2));
      return { session: toBundle(nextData), thread: updatedThread, message: updatedMsg };
    });
  }

  async deleteMessage(input: {
    workspaceId: string;
    agentId: string;
    threadId: string;
    messageId: string;
  }): Promise<{ session: SideChatSessionBundle; thread: SideChatThread }> {
    assertThreadId(input.threadId);
    assertMessageId(input.messageId);
    const baseDir = await this.requireValidBaseDir();

    return this.withLock(input.workspaceId, input.agentId, async () => {
      const { filePath, data } = await this.loadOrInitForMutation(
        baseDir,
        input.workspaceId,
        input.agentId,
      );
      const targetThread = data.threads.find((t) => t.id === input.threadId);
      if (!targetThread) {
        throw new Error(`未找到副聊线程 ${input.threadId}。`);
      }
      const nextMessages = targetThread.messages.filter((m) => m.id !== input.messageId);
      if (nextMessages.length === targetThread.messages.length) {
        throw new Error(`未找到副聊消息 ${input.messageId}。`);
      }
      const now = new Date().toISOString();
      const updatedThread: SideChatThread = {
        ...targetThread,
        messages: nextMessages,
        updatedAt: now,
      };
      const nextData: StoredSessionData = {
        ...data,
        threads: data.threads.map((t) => (t.id === input.threadId ? updatedThread : t)),
        updatedAt: now,
      };
      await atomicWriteFile(baseDir, filePath, JSON.stringify(nextData, null, 2));
      return { session: toBundle(nextData), thread: updatedThread };
    });
  }

  async addQuote(input: {
    workspaceId: string;
    agentId: string;
    turnId?: string;
    itemId?: string;
    seqStart?: number;
    role?: SideChatQuoteRole;
    speakerLabel?: string;
    filePath?: string;
    excerpt: string;
    annotation?: string;
    isConclusion?: boolean;
  }): Promise<{ session: SideChatSessionBundle; quote: SideChatQuote }> {
    const excerpt = normalizeQuoteExcerpt(input.excerpt);
    if (!excerpt) {
      throw new Error("引用片段内容不能为空。");
    }
    const baseDir = await this.requireValidBaseDir();

    return this.withLock(input.workspaceId, input.agentId, async () => {
      const { filePath, data } = await this.loadOrInitForMutation(
        baseDir,
        input.workspaceId,
        input.agentId,
      );
      if (data.quotes.length >= MAX_QUOTES_PER_SESSION) {
        throw new Error(`当前会话引用书签数量已达上限 (${MAX_QUOTES_PER_SESSION})。`);
      }

      const now = new Date().toISOString();
      const annotation = input.annotation?.trim() ?? "";
      const quote: SideChatQuote = {
        id: generateId("scq"),
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        ...(input.turnId?.trim() ? { turnId: input.turnId.trim() } : {}),
        ...(input.itemId?.trim() ? { itemId: input.itemId.trim() } : {}),
        ...(input.seqStart !== undefined ? { seqStart: input.seqStart } : {}),
        role: input.role ?? (input.filePath?.trim() ? "file" : "assistant"),
        ...(input.speakerLabel?.trim() ? { speakerLabel: input.speakerLabel.trim() } : {}),
        ...(input.filePath?.trim() ? { filePath: input.filePath.trim() } : {}),
        excerpt,
        annotation,
        isConclusion: input.isConclusion ?? annotation.length > 0,
        createdAt: now,
        updatedAt: now,
      };

      const nextData: StoredSessionData = {
        ...data,
        quotes: [...data.quotes, quote],
        updatedAt: now,
      };
      await atomicWriteFile(baseDir, filePath, JSON.stringify(nextData, null, 2));
      return { session: toBundle(nextData), quote };
    });
  }

  async updateQuote(input: {
    workspaceId: string;
    agentId: string;
    quoteId: string;
    excerpt?: string;
    filePath?: string;
    annotation?: string;
    isConclusion?: boolean;
    linkedThreadId?: string;
  }): Promise<{ session: SideChatSessionBundle; quote: SideChatQuote }> {
    assertQuoteId(input.quoteId);
    if (input.linkedThreadId) assertThreadId(input.linkedThreadId);
    const baseDir = await this.requireValidBaseDir();

    return this.withLock(input.workspaceId, input.agentId, async () => {
      const { filePath, data } = await this.loadOrInitForMutation(
        baseDir,
        input.workspaceId,
        input.agentId,
      );
      const now = new Date().toISOString();
      let updatedQuote: SideChatQuote | null = null;
      const nextQuotes = data.quotes.map((quote) => {
        if (quote.id !== input.quoteId) return quote;
        const nextExcerpt =
          input.excerpt !== undefined ? normalizeQuoteExcerpt(input.excerpt) : quote.excerpt;
        if (!nextExcerpt) throw new Error("引用片段内容不能为空。");
        const nextFilePath =
          input.filePath !== undefined ? input.filePath.trim() || undefined : quote.filePath;
        const nextAnnotation =
          input.annotation !== undefined ? input.annotation.trim() : quote.annotation;
        updatedQuote = {
          ...quote,
          excerpt: nextExcerpt,
          ...(nextFilePath ? { filePath: nextFilePath } : { filePath: undefined }),
          annotation: nextAnnotation,
          isConclusion: input.isConclusion !== undefined ? input.isConclusion : quote.isConclusion,
          ...(input.linkedThreadId ? { linkedThreadId: input.linkedThreadId } : {}),
          updatedAt: now,
        };
        return updatedQuote;
      });
      if (!updatedQuote) {
        throw new Error(`未找到引用书签 ${input.quoteId}。`);
      }

      const nextData: StoredSessionData = {
        ...data,
        quotes: nextQuotes,
        updatedAt: now,
      };
      await atomicWriteFile(baseDir, filePath, JSON.stringify(nextData, null, 2));
      return { session: toBundle(nextData), quote: updatedQuote };
    });
  }

  async deleteQuote(input: {
    workspaceId: string;
    agentId: string;
    quoteId: string;
  }): Promise<SideChatSessionBundle> {
    assertQuoteId(input.quoteId);
    const baseDir = await this.requireValidBaseDir();

    return this.withLock(input.workspaceId, input.agentId, async () => {
      const { filePath, data } = await this.loadOrInitForMutation(
        baseDir,
        input.workspaceId,
        input.agentId,
      );
      const nextQuotes = data.quotes.filter((q) => q.id !== input.quoteId);
      if (nextQuotes.length === data.quotes.length) {
        throw new Error(`未找到引用书签 ${input.quoteId}。`);
      }
      const now = new Date().toISOString();
      const nextThreads = data.threads.map((thread) => {
        if (thread.anchor?.quoteId !== input.quoteId) return thread;
        const { quoteId: _removed, ...restAnchor } = thread.anchor;
        const nextKind: SideChatAnchor["kind"] = restAnchor.filePath
          ? "file"
          : restAnchor.turnId
            ? "turn"
            : restAnchor.excerpt
              ? "quote"
              : "session";
        return {
          ...thread,
          anchor: { ...restAnchor, kind: nextKind },
          updatedAt: now,
        };
      });
      const nextData: StoredSessionData = {
        ...data,
        threads: nextThreads,
        quotes: nextQuotes,
        updatedAt: now,
      };
      await atomicWriteFile(baseDir, filePath, JSON.stringify(nextData, null, 2));
      return toBundle(nextData);
    });
  }

  async searchAttachmentItems(query: string): Promise<SideChatAttachmentItem[]> {
    const baseDir = await this.requireValidBaseDir();
    try {
      await assertNoSymlinkPath(baseDir, baseDir, false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      throw error;
    }

    let workspaceEntries;
    try {
      workspaceEntries = await fs.readdir(baseDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      throw error;
    }

    const q = query.trim().toLowerCase();
    const matchedSessions: StoredSessionData[] = [];

    for (const wsEntry of workspaceEntries) {
      if (!wsEntry.isDirectory() || wsEntry.isSymbolicLink()) continue;
      const sessionsDir = path.join(baseDir, wsEntry.name, "sessions");
      try {
        await assertNoSymlinkPath(baseDir, sessionsDir, false);
      } catch {
        continue;
      }
      let sessionFiles;
      try {
        sessionFiles = await fs.readdir(sessionsDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const fileEntry of sessionFiles) {
        if (!fileEntry.isFile() || fileEntry.isSymbolicLink()) continue;
        if (!fileEntry.name.endsWith(".json")) continue;
        const fPath = path.join(sessionsDir, fileEntry.name);
        let read;
        try {
          read = await this.readStoredSession(baseDir, fPath);
        } catch {
          continue;
        }
        if (read.status !== "ok") continue;
        const selection = collectSelectedHandoffItems(read.data);
        if (selection.totalCount === 0) continue;

        if (
          !q ||
          read.data.agentId.toLowerCase().includes(q) ||
          selection.conclusions.some(
            (c) =>
              c.threadTitle.toLowerCase().includes(q) ||
              c.message.text.toLowerCase().includes(q) ||
              c.message.annotation.toLowerCase().includes(q),
          ) ||
          selection.quotes.some(
            (quote) =>
              quote.excerpt.toLowerCase().includes(q) ||
              quote.annotation.toLowerCase().includes(q) ||
              (quote.filePath?.toLowerCase().includes(q) ?? false),
          )
        ) {
          matchedSessions.push(read.data);
        }
      }
    }

    matchedSessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return matchedSessions.slice(0, 20).map((session) => {
      const selection = collectSelectedHandoffItems(session);
      return buildSideChatAttachmentItem({
        workspaceId: session.workspaceId,
        agentId: session.agentId,
        conclusions: selection.conclusions,
        quotes: selection.quotes,
      });
    });
  }
}
