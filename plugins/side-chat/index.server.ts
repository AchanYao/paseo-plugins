import type { PluginServerContext } from "@getpaseo/plugin/server";
import { SideChatEventBus } from "./server/events.js";
import {
  executeSideAsk,
  summarizeSideAskSettings,
  type CommandRunner,
} from "./server/side-ask.js";
import { SideChatStore, resolveSideChatBaseDir } from "./server/storage.js";
import {
  sideChatAddNoteRpc,
  sideChatAddQuoteRpc,
  sideChatAskRpc,
  sideChatCreateThreadRpc,
  sideChatDeleteMessageRpc,
  sideChatDeleteQuoteRpc,
  sideChatDeleteThreadRpc,
  sideChatFetchRecentRepliesRpc,
  sideChatGetSessionRpc,
  sideChatSearchAttachmentsRpc,
  sideChatSettings,
  sideChatStorageInfoRpc,
  sideChatUpdateMessageRpc,
  sideChatUpdateQuoteRpc,
  sideChatWatchSessionSub,
  type SideChatSettingsValues,
} from "./shared/contract.js";
import { extractRecentRepliesFromTimeline } from "./shared/format.js";

export interface SideChatServerDeps {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  commandRunner?: CommandRunner;
}

const DEFAULT_SETTINGS_VALUES: SideChatSettingsValues = sideChatSettings.schema.parse({});

export function contributeWithDeps(server: PluginServerContext, deps: SideChatServerDeps = {}) {
  const env = deps.env ?? process.env;
  const settings = server.registerSettings(sideChatSettings);
  const events = new SideChatEventBus();

  const readSettingsSafe = async (): Promise<{
    values: SideChatSettingsValues;
    readError?: string;
  }> => {
    try {
      const read = await settings.read();
      if (read.status !== "ready") {
        return {
          values: DEFAULT_SETTINGS_VALUES,
          readError: `插件设置读取失败：${read.error}`,
        };
      }
      return { values: read.values };
    } catch (err) {
      return {
        values: DEFAULT_SETTINGS_VALUES,
        readError: `插件设置读取异常：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };

  const store = new SideChatStore(async () => {
    const { values, readError } = await readSettingsSafe();
    if (readError) {
      return {
        ...resolveSideChatBaseDir({ savedStorageDir: "", env }),
        error: readError,
      };
    }
    return resolveSideChatBaseDir({ savedStorageDir: values.storageDir, env });
  });

  server.handle(sideChatGetSessionRpc, async (input) => {
    const session = await store.getSession(input.workspaceId, input.agentId);
    return { session };
  });

  server.handle(sideChatCreateThreadRpc, async (input) => {
    const result = await store.createThread(input);
    events.emit({
      type: "threads-updated",
      workspaceId: result.session.workspaceId,
      agentId: result.session.agentId,
      updatedAt: result.session.updatedAt,
    });
    return result;
  });

  server.handle(sideChatDeleteThreadRpc, async (input) => {
    const session = await store.deleteThread(input);
    events.emit({
      type: "threads-updated",
      workspaceId: session.workspaceId,
      agentId: session.agentId,
      updatedAt: session.updatedAt,
    });
    return { session };
  });

  server.handle(sideChatAddNoteRpc, async (input) => {
    const result = await store.addNote(input);
    events.emit({
      type: "threads-updated",
      workspaceId: result.session.workspaceId,
      agentId: result.session.agentId,
      updatedAt: result.session.updatedAt,
    });
    return result;
  });

  server.handle(sideChatAskRpc, async (input) => {
    const { values } = await readSettingsSafe();
    const askContext = await store.prepareAskContext({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      threadId: input.threadId,
      anchor: input.anchor,
    });

    const reply = await executeSideAsk({
      question: input.question,
      priorMessages: askContext.priorMessages,
      anchor: askContext.effectiveAnchor,
      settings: values,
      env,
      fetchImpl: deps.fetchImpl,
      commandRunner: deps.commandRunner,
    });

    const recorded = await store.recordAskExchange({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      threadId: input.threadId,
      preferredThreadId: askContext.resolvedThreadId,
      anchor: input.anchor,
      question: input.question,
      replyText: reply.replyText,
      replyRole: reply.replyRole,
      executionMeta: reply.executionMeta,
    });

    events.emit({
      type: "threads-updated",
      workspaceId: recorded.session.workspaceId,
      agentId: recorded.session.agentId,
      updatedAt: recorded.session.updatedAt,
    });
    return recorded;
  });

  server.handle(sideChatUpdateMessageRpc, async (input) => {
    const result = await store.updateMessage(input);
    events.emit({
      type: "threads-updated",
      workspaceId: result.session.workspaceId,
      agentId: result.session.agentId,
      updatedAt: result.session.updatedAt,
    });
    return result;
  });

  server.handle(sideChatDeleteMessageRpc, async (input) => {
    const result = await store.deleteMessage(input);
    events.emit({
      type: "threads-updated",
      workspaceId: result.session.workspaceId,
      agentId: result.session.agentId,
      updatedAt: result.session.updatedAt,
    });
    return result;
  });

  server.handle(sideChatAddQuoteRpc, async (input) => {
    const result = await store.addQuote(input);
    events.emit({
      type: "quotes-updated",
      workspaceId: result.session.workspaceId,
      agentId: result.session.agentId,
      updatedAt: result.session.updatedAt,
    });
    return result;
  });

  server.handle(sideChatUpdateQuoteRpc, async (input) => {
    const result = await store.updateQuote(input);
    events.emit({
      type: "quotes-updated",
      workspaceId: result.session.workspaceId,
      agentId: result.session.agentId,
      updatedAt: result.session.updatedAt,
    });
    return result;
  });

  server.handle(sideChatDeleteQuoteRpc, async (input) => {
    const session = await store.deleteQuote(input);
    events.emit({
      type: "quotes-updated",
      workspaceId: session.workspaceId,
      agentId: session.agentId,
      updatedAt: session.updatedAt,
    });
    return { session };
  });

  server.handle(sideChatFetchRecentRepliesRpc, async (input, context) => {
    try {
      const page = await context.paseo.agents.ref(input.agentId).timeline.refetch({
        direction: "tail",
        limit: input.limit,
        wholeTurns: true,
      });
      const candidates = extractRecentRepliesFromTimeline(page.entries, 12);
      return { candidates };
    } catch (err) {
      return {
        candidates: [],
        error: `无法读取当前会话最近回复：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  });

  server.handle(sideChatSearchAttachmentsRpc, async (input) => {
    const items = await store.searchAttachmentItems(input.query);
    return { items };
  });

  server.handle(sideChatStorageInfoRpc, async (input) => {
    const [storageInfo, { values }] = await Promise.all([
      store.getStorageInfo(input.workspaceId),
      readSettingsSafe(),
    ]);
    return {
      ...storageInfo,
      sideAskSummary: summarizeSideAskSettings(values, env),
      hasEnvApiKey: Boolean(env.SIDE_CHAT_API_KEY?.trim()),
    };
  });

  server.handle(sideChatWatchSessionSub, (input, { push, signal }) => {
    return events.subscribe(input.workspaceId, input.agentId, (event) => {
      if (signal.aborted) return;
      void push(event).catch((err) => {
        if (!signal.aborted) {
          console.error(
            "[side-chat] subscription push failed:",
            err instanceof Error ? err.message : String(err),
          );
        }
      });
    });
  });

  return () => {
    events.clear();
  };
}

export default function contribute(server: PluginServerContext) {
  return contributeWithDeps(server);
}
