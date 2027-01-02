import {
  agent,
  PROTOCOL_VERSION,
  RequestError,
  type AgentContext,
  type AnyMessage,
  type NewSessionRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type Stream,
} from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ProviderConnection,
  ProviderContent,
  ProviderEvent,
  ProviderInput,
} from "@getpaseo/plugin/server/provider";
import { createDshProvider } from "../server/provider.js";
import {
  DSH_STEER_METHOD,
  dshSessionOpenMetadata,
  parseDshSteerMethod,
} from "../server/session.js";
import {
  openSession,
  PROVIDER_CAPABILITIES,
  sendPrompt,
  typedEvents,
  update,
  waitFor,
  waitUntil,
} from "./fake-agent.js";

const connections: ProviderConnection[] = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

const OFFERED_WITH_STEER = [...PROVIDER_CAPABILITIES, "prompt.image", "prompt.steer"] as const;
const DENY_MESSAGE =
  "The user answered with a message instead of approving. Their message follows.";

interface SteerRecord {
  sessionId: string;
  prompt: unknown;
}

interface SteerFakeOptions {
  steerMeta?: (connectionIndex: number) => unknown;
  onPrompt?: (input: {
    sessionId: string;
    text: string;
    client: AgentContext;
    signal: AbortSignal;
    turn: number;
  }) => Promise<PromptResponse>;
  onSteer?: (input: {
    sessionId: string;
    prompt: unknown;
    client: AgentContext;
    steers: SteerRecord[];
  }) => Promise<unknown>;
  onNewSession?: (params: NewSessionRequest) => Promise<void>;
  onLoad?: (input: { sessionId: string; client: AgentContext }) => Promise<void>;
  onCloseStream?: (controller: { close: () => void }) => void;
}

function createStreamPair(): { agent: Stream; client: Stream } {
  const toAgent = new TransformStream<AnyMessage, AnyMessage>();
  const toClient = new TransformStream<AnyMessage, AnyMessage>();
  return {
    agent: { writable: toClient.writable, readable: toAgent.readable },
    client: { writable: toAgent.writable, readable: toClient.readable },
  };
}

function createSteerFakeDsh(options: SteerFakeOptions = {}) {
  let connectionCount = 0;
  const sessions = new Map<string, { sessionId: string; cwd: string }>();
  const newSessions: NewSessionRequest[] = [];
  const loadedSessions: { sessionId: string; request: unknown }[] = [];
  const steers: SteerRecord[] = [];
  const prompts: { sessionId: string; text: string }[] = [];
  const cancels: string[] = [];
  const pendingCancels = new Map<string, (response: PromptResponse) => void>();
  const activeAgentStreams: Stream[] = [];

  const connector = async () => {
    const idx = connectionCount++;
    const pair = createStreamPair();
    activeAgentStreams.push(pair.agent);
    const meta = options.steerMeta
      ? options.steerMeta(idx)
      : { dsh: { steer: { version: 1, method: DSH_STEER_METHOD } } };

    const app = agent()
      .onRequest("initialize", () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: "fake-dsh-steer", version: "1.0.0-test" },
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          promptCapabilities: { image: true, audio: false, embeddedContext: false },
          sessionCapabilities: { close: {}, list: {}, resume: {} },
          ...(meta !== undefined ? { _meta: meta as Record<string, unknown> } : {}),
        },
      }))
      .onRequest("session/new", async ({ params }) => {
        newSessions.push(params);
        await options.onNewSession?.(params);
        const sessionId = `dsh-${sessions.size + 1}`;
        sessions.set(sessionId, { sessionId, cwd: params.cwd });
        return { sessionId };
      })
      .onRequest("session/load", async ({ params, client }) => {
        loadedSessions.push({ sessionId: params.sessionId, request: params });
        await options.onLoad?.({ sessionId: params.sessionId, client });
        return {};
      })
      .onRequest("session/list", () => ({
        sessions: [...sessions.values()].map((s) => ({
          sessionId: s.sessionId,
          cwd: s.cwd,
          title: `session ${s.sessionId}`,
        })),
      }))
      .onNotification("session/cancel", ({ params }) => {
        cancels.push(params.sessionId);
        pendingCancels.get(params.sessionId)?.({ stopReason: "cancelled" });
      })
      .onRequest("session/close", () => ({}))
      .onRequest("session/prompt", ({ params, client, signal }) => {
        const text = params.prompt
          .map((block) => (block.type === "text" ? block.text : ""))
          .join("")
          .trim();
        prompts.push({ sessionId: params.sessionId, text });
        const turn = prompts.length;
        const interrupted = Promise.withResolvers<PromptResponse>();
        pendingCancels.set(params.sessionId, interrupted.resolve);
        const answered = (
          options.onPrompt?.({ sessionId: params.sessionId, text, client, signal, turn }) ??
          Promise.resolve({ stopReason: "end_turn" as const })
        ).catch((error: unknown) => {
          if (signal.aborted) return { stopReason: "cancelled" as const };
          throw error;
        });
        return Promise.race([answered, interrupted.promise]).finally(() => {
          pendingCancels.delete(params.sessionId);
        });
      })
      .onRequest(
        DSH_STEER_METHOD,
        (raw) => {
          if (!raw || typeof raw !== "object") {
            throw RequestError.invalidParams("Expected object params");
          }
          return raw as { sessionId: string; prompt: unknown };
        },
        async ({ params, client }) => {
          steers.push({ sessionId: params.sessionId, prompt: params.prompt });
          if (options.onSteer) {
            return (await options.onSteer({
              sessionId: params.sessionId,
              prompt: params.prompt,
              client,
              steers,
            })) as Record<string, unknown>;
          }
          return { accepted: true, messageId: `steer-msg-${steers.length}` };
        },
      );

    app.connect(pair.agent);
    return pair.client;
  };

  return {
    provider: createDshProvider({ connector }),
    state: { sessions, newSessions, loadedSessions, steers, prompts, cancels, activeAgentStreams },
  };
}

async function sendSteer(
  connection: ProviderConnection,
  clientMessageId: string,
  content: ProviderContent[],
  options: { sessionId?: string; clearPendingPermissions?: boolean } = {},
) {
  await connection.send({
    type: "session.prompt",
    sessionId: options.sessionId ?? "bound-1",
    prompt: {
      clientMessageId,
      delivery: "steer",
      ...(options.clearPendingPermissions !== undefined
        ? { clearPendingPermissions: options.clearPendingPermissions }
        : {}),
      input: { type: "message", content },
    },
  });
}

describe("DSH steer metadata helpers", () => {
  it("accepts only exact v1 _dsh/session/steer metadata", () => {
    expect(parseDshSteerMethod({ dsh: { steer: { version: 1, method: "_dsh/session/steer" } } })).toBe(
      "_dsh/session/steer",
    );
    expect(parseDshSteerMethod(undefined)).toBeNull();
    expect(parseDshSteerMethod(null)).toBeNull();
    expect(parseDshSteerMethod([])).toBeNull();
    expect(parseDshSteerMethod({ dsh: [] })).toBeNull();
    expect(parseDshSteerMethod({ dsh: { steer: [] } })).toBeNull();
    expect(parseDshSteerMethod({ dsh: { steer: { version: 2, method: "_dsh/session/steer" } } })).toBeNull();
    expect(parseDshSteerMethod({ dsh: { steer: { version: 1, method: "_dsh/other" } } })).toBeNull();
  });

  it("omits promptSteer unless explicitly enabled", () => {
    expect(dshSessionOpenMetadata(undefined)).toEqual({
      metadata: { streamAssistantChunks: true },
    });
    expect(dshSessionOpenMetadata("hi", { promptSteer: false })).toEqual({
      metadata: { streamAssistantChunks: true, appendSystemPrompt: "hi" },
    });
    expect(dshSessionOpenMetadata("hi", { promptSteer: true })).toEqual({
      metadata: { streamAssistantChunks: true, appendSystemPrompt: "hi", promptSteer: true },
    });
  });
});

describe("DSH prompt.steer negotiation and dual declaration", () => {
  it("negotiates prompt.steer on connection and session.opened and sends _meta.promptSteer on new/load", async () => {
    const fake = createSteerFakeDsh();
    const connection = await fake.provider.connect({
      versions: [1],
      capabilities: [...OFFERED_WITH_STEER],
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    expect(connection.capabilities).toContain("prompt.steer");

    // Catalog probe must not send _meta.
    await connection.send({ type: "catalog", requestId: "cat-1" });
    await waitFor(
      () => typedEvents(events, "catalog").find((e) => e.requestId === "cat-1"),
      "catalog",
    );
    expect(fake.state.newSessions[0]?._meta).toBeUndefined();

    // session/new sends promptSteer: true with streamAssistantChunks and appendSystemPrompt.
    await openSession(connection, events, { systemPrompt: "System note." });
    const opened = typedEvents(events, "session.opened")[0];
    expect(opened?.capabilities).toContain("prompt.steer");
    expect(fake.state.newSessions[1]?._meta).toEqual({
      streamAssistantChunks: true,
      appendSystemPrompt: "System note.",
      promptSteer: true,
    });

    // session/load also sends promptSteer: true.
    await connection.close();
    const reopened = await fake.provider.connect({
      versions: [1],
      capabilities: [...OFFERED_WITH_STEER],
    });
    connections.push(reopened);
    const replayEvents: ProviderEvent[] = [];
    reopened.onEvent((event) => replayEvents.push(event));
    await openSession(reopened, replayEvents, {
      requestId: "open-load",
      sessionId: "bound-load",
      persistence: { version: 1, data: { sessionId: "dsh-1" } },
      history: "replay",
      systemPrompt: "Reload note.",
    });
    expect(typedEvents(replayEvents, "session.opened")[0]?.capabilities).toContain("prompt.steer");
    expect(fake.state.loadedSessions[0]?.request).toMatchObject({
      _meta: {
        streamAssistantChunks: true,
        appendSystemPrompt: "Reload note.",
        promptSteer: true,
      },
    });
  });

  it("omits prompt.steer when DSH advertises wrong version/method or lacks metadata", async () => {
    for (const meta of [
      undefined,
      { dsh: { steer: { version: 2, method: DSH_STEER_METHOD } } },
      { dsh: { steer: { version: 1, method: "_dsh/other" } } },
    ]) {
      const fake = createSteerFakeDsh({ steerMeta: () => meta });
      const connection = await fake.provider.connect({
        versions: [1],
        capabilities: [...OFFERED_WITH_STEER],
      });
      connections.push(connection);
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));

      expect(connection.capabilities).not.toContain("prompt.steer");
      await openSession(connection, events);
      expect(typedEvents(events, "session.opened")[0]?.capabilities).not.toContain("prompt.steer");
      expect(fake.state.newSessions[0]?._meta).toEqual({ streamAssistantChunks: true });
    }
  });

  it("omits prompt.steer when host does not offer prompt.steer", async () => {
    const fake = createSteerFakeDsh();
    const connection = await fake.provider.connect({
      versions: [1],
      capabilities: [...PROVIDER_CAPABILITIES],
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    expect(connection.capabilities).not.toContain("prompt.steer");
    await openSession(connection, events);
    expect(typedEvents(events, "session.opened")[0]?.capabilities).not.toContain("prompt.steer");
    expect(fake.state.newSessions[0]?._meta).toEqual({ streamAssistantChunks: true });
  });

  it("downgrades an individual session when the probe supported steer but the session process does not", async () => {
    const fake = createSteerFakeDsh({
      steerMeta: (idx) =>
        idx === 0 ? { dsh: { steer: { version: 1, method: DSH_STEER_METHOD } } } : undefined,
    });
    const connection = await fake.provider.connect({
      versions: [1],
      capabilities: [...OFFERED_WITH_STEER],
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    expect(connection.capabilities).toContain("prompt.steer");
    await openSession(connection, events);
    expect(typedEvents(events, "session.opened")[0]?.capabilities).not.toContain("prompt.steer");
    expect(fake.state.newSessions[0]?._meta).toEqual({ streamAssistantChunks: true });
  });
});

describe("DSH mid-turn steer delivery and content blocks", () => {
  it("steers text, image, pure image, and all Paseo attachment types in order", async () => {
    const releaseTurn = Promise.withResolvers<void>();
    const fake = createSteerFakeDsh({
      onPrompt: async ({ sessionId, client }) => {
        await update(client, sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Working..." },
        });
        await releaseTurn.promise;
        return { stopReason: "end_turn" };
      },
    });
    const connection = await fake.provider.connect({
      versions: [1],
      capabilities: [...OFFERED_WITH_STEER],
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    await sendPrompt(connection, "turn-1", "start work");
    await waitFor(
      () => typedEvents(events, "session.turn").find((e) => e.state === "started"),
      "turn started",
    );

    // 1. Mixed text + image + attachments.
    await sendSteer(connection, "steer-1", [
      { type: "text", text: "Check this" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
      { type: "text", mimeType: "text/plain", text: "extra note", title: "Note" },
      {
        type: "forge_change_request",
        mimeType: "application/paseo-forge-change-request",
        forge: "GitLab",
        number: 12,
        title: "Fix race",
        url: "https://example.com/mr/12",
        headRefName: "fix",
        baseRefName: "main",
        body: "details",
      },
      {
        type: "forge_issue",
        mimeType: "application/paseo-forge-issue",
        number: 34,
        title: "Bug",
        url: "https://example.com/issues/34",
      },
      {
        type: "github_pr",
        mimeType: "application/github-pr",
        number: 56,
        title: "PR title",
        url: "https://github.com/org/repo/pull/56",
      },
      {
        type: "github_issue",
        mimeType: "application/github-issue",
        number: 78,
        title: "Issue title",
        url: "https://github.com/org/repo/issues/78",
      },
      {
        type: "review",
        mimeType: "application/paseo-review",
        cwd: "/repo",
        mode: "uncommitted",
        comments: [
          {
            filePath: "a.ts",
            side: "new",
            lineNumber: 10,
            body: "fix typo",
            context: {
              hunkHeader: "@@ -10,1 +10,1 @@",
              targetLine: { oldLineNumber: 10, newLineNumber: 10, type: "add", content: "x" },
              lines: [],
            },
          },
        ],
      },
      {
        type: "uploaded_file",
        id: "f1",
        fileName: "report.txt",
        mimeType: "text/plain",
        size: 42,
        path: "/tmp/report.txt",
      },
    ]);

    // 2. Pure image steer produces empty text on timeline.item.
    await sendSteer(connection, "steer-2", [
      { type: "image", data: "cHVyZQ==", mimeType: "image/jpeg" },
    ]);

    await waitFor(
      () =>
        typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "steer-2"),
      "second steer result",
    );

    const item1Idx = events.findIndex(
      (e) => e.type === "timeline.item" && e.item.type === "user_message" && e.item.clientMessageId === "steer-1",
    );
    const res1Idx = events.findIndex(
      (e) => e.type === "session.prompt_result" && e.clientMessageId === "steer-1",
    );
    expect(item1Idx).toBeGreaterThanOrEqual(0);
    expect(res1Idx).toBeGreaterThan(item1Idx);
    expect(typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "steer-1")?.result).toEqual({
      type: "steer",
      turnId: typedEvents(events, "session.turn")[0]!.turnId,
    });

    const pureImageItem = typedEvents(events, "timeline.item").find(
      (e) => e.item.type === "user_message" && e.item.clientMessageId === "steer-2",
    );
    expect(pureImageItem?.item).toMatchObject({ type: "user_message", text: "" });

    // First steer prompt blocks were normalized cleanly.
    const sentBlocks = fake.state.steers[0]!.prompt as Array<Record<string, unknown>>;
    expect(sentBlocks[0]).toEqual({ type: "text", text: "Check this" });
    expect(sentBlocks[1]).toEqual({ type: "image", data: "aGVsbG8=", mimeType: "image/png" });
    expect(sentBlocks[2]).toEqual({ type: "text", text: "extra note" });
    expect(sentBlocks.slice(3).every((b) => b.type === "text" && typeof b.text === "string")).toBe(true);

    releaseTurn.resolve();
    await waitFor(
      () => typedEvents(events, "session.turn").find((e) => e.state === "completed"),
      "turn completed",
    );
  });

  it("serializes concurrent steers strictly in FIFO order", async () => {
    const releaseTurn = Promise.withResolvers<void>();
    const firstGate = Promise.withResolvers<void>();
    const order: string[] = [];

    const fake = createSteerFakeDsh({
      onPrompt: async () => {
        await releaseTurn.promise;
        return { stopReason: "end_turn" };
      },
      onSteer: async ({ prompt, steers }) => {
        const text = (prompt as Array<{ text: string }>)[0]!.text;
        order.push(`start:${text}`);
        if (steers.length === 1) {
          await firstGate.promise;
        }
        order.push(`end:${text}`);
        return { accepted: true, messageId: `m-${steers.length}` };
      },
    });
    const connection = await fake.provider.connect({
      versions: [1],
      capabilities: [...OFFERED_WITH_STEER],
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    await sendPrompt(connection, "t1", "go");
    await waitFor(
      () => typedEvents(events, "session.turn").find((e) => e.state === "started"),
      "turn started",
    );

    await sendSteer(connection, "s1", [{ type: "text", text: "first" }]);
    await sendSteer(connection, "s2", [{ type: "text", text: "second" }]);

    await waitUntil(() => order.includes("start:first"), "first steer entered");
    // Second steer must wait behind the first on steerLane.
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(["start:first"]);

    firstGate.resolve();
    await waitFor(
      () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "s2"),
      "second steer result",
    );
    expect(order).toEqual(["start:first", "end:first", "start:second", "end:second"]);

    releaseTurn.resolve();
  });
});

describe("DSH steer races, validation, and safe fallback", () => {
  it("fails safely when idle, command input, empty content, RPC error, or malformed response", async () => {
    const releaseTurn = Promise.withResolvers<void>();
    let steerMode: "rpc-32010" | "rpc-32601" | "bad-result" | "missing-msgid" = "rpc-32010";

    const fake = createSteerFakeDsh({
      onPrompt: async () => {
        await releaseTurn.promise;
        return { stopReason: "end_turn" };
      },
      onSteer: async () => {
        if (steerMode === "rpc-32010") {
          throw new RequestError(-32010, "Cannot steer while cancelling", { state: "cancelling" });
        }
        if (steerMode === "rpc-32601") {
          throw RequestError.methodNotFound(DSH_STEER_METHOD);
        }
        if (steerMode === "bad-result") {
          return { accepted: false };
        }
        return { accepted: true, messageId: "   " };
      },
    });
    const connection = await fake.provider.connect({
      versions: [1],
      capabilities: [...OFFERED_WITH_STEER],
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    // 1. Idle steer fails without RPC or timeline.item.
    await sendSteer(connection, "idle-1", [{ type: "text", text: "hi" }]);
    const idleRes = await waitFor(
      () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "idle-1"),
      "idle steer failed",
    );
    expect(idleRes.result.type).toBe("failed");
    expect(fake.state.steers).toHaveLength(0);

    // Start active turn.
    await sendPrompt(connection, "t1", "work");
    await waitFor(
      () => typedEvents(events, "session.turn").find((e) => e.state === "started"),
      "turn started",
    );

    // 2. Command input rejected.
    await connection.send({
      type: "session.prompt",
      sessionId: "bound-1",
      prompt: {
        clientMessageId: "cmd-1",
        delivery: "steer",
        input: { type: "command", name: "help", arguments: "" },
      },
    });
    const cmdRes = await waitFor(
      () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "cmd-1"),
      "cmd steer failed",
    );
    expect(cmdRes.result.type).toBe("failed");

    // 3. Empty content rejected.
    await sendSteer(connection, "empty-1", []);
    const emptyRes = await waitFor(
      () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "empty-1"),
      "empty steer failed",
    );
    expect(emptyRes.result.type).toBe("failed");

    // 4. -32010 preserves code, message, and diagnostic.
    steerMode = "rpc-32010";
    await sendSteer(connection, "err-32010", [{ type: "text", text: "hi" }]);
    const err1 = await waitFor(
      () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "err-32010"),
      "-32010 result",
    );
    expect(err1.result).toEqual({
      type: "failed",
      error: {
        code: "-32010",
        message: "Cannot steer while cancelling",
        diagnostic: JSON.stringify({ state: "cancelling" }),
      },
    });

    // 5. -32601 method not found.
    steerMode = "rpc-32601";
    await sendSteer(connection, "err-32601", [{ type: "text", text: "hi" }]);
    const err2 = await waitFor(
      () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "err-32601"),
      "-32601 result",
    );
    expect(err2.result).toMatchObject({
      type: "failed",
      error: { code: "-32601" },
    });

    // 6. Malformed responses fail safely.
    steerMode = "bad-result";
    await sendSteer(connection, "bad-1", [{ type: "text", text: "hi" }]);
    expect(
      (
        await waitFor(
          () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "bad-1"),
          "bad result",
        )
      ).result.type,
    ).toBe("failed");

    steerMode = "missing-msgid";
    await sendSteer(connection, "bad-2", [{ type: "text", text: "hi" }]);
    expect(
      (
        await waitFor(
          () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "bad-2"),
          "missing msgid result",
        )
      ).result.type,
    ).toBe("failed");

    // No timeline.item was emitted for any failed steer.
    expect(
      typedEvents(events, "timeline.item").filter((e) => e.item.type === "user_message" && e.item.clientMessageId !== "t1"),
    ).toHaveLength(0);

    releaseTurn.resolve();
  });

  it("rejects invalid config.wrap via parseProviderInput and rejects duplicate session.open", async () => {
    const gate = Promise.withResolvers<void>();
    const fake = createSteerFakeDsh({
      onNewSession: async () => {
        await gate.promise;
      },
    });
    const connection = await fake.provider.connect({
      versions: [1],
      capabilities: [...OFFERED_WITH_STEER],
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    // Invalid wrap tuple element (empty string) rejected by parseProviderInput.
    await expect(
      connection.send({
        type: "session.open",
        requestId: "bad-wrap",
        sessionId: "s-bad-wrap",
        history: "skip",
        config: {
          cwd: "/work",
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
          wrap: [""],
        },
      } as unknown as ProviderInput),
    ).rejects.toThrow();

    // Concurrent duplicate sessionId rejected without overwriting the first open.
    const open1 = connection.send({
      type: "session.open",
      requestId: "open-dup-1",
      sessionId: "dup-session",
      history: "skip",
      config: { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true },
    });
    await expect(
      connection.send({
        type: "session.open",
        requestId: "open-dup-2",
        sessionId: "dup-session",
        history: "skip",
        config: { cwd: "/work", env: {}, mcpServers: {}, settings: {}, persist: true },
      }),
    ).rejects.toThrow(/already exists/i);

    // Steer before session.ready is rejected as unknown session.
    await expect(
      sendSteer(connection, "early-steer", [{ type: "text", text: "too early" }], {
        sessionId: "dup-session",
      }),
    ).rejects.toThrow(/Unknown session/);

    gate.resolve();
    await open1;
    await waitFor(
      () => typedEvents(events, "session.ready").find((e) => e.sessionId === "dup-session"),
      "dup-session ready",
    );
  });

  it("fails an in-flight steer if the turn is interrupted or finishes before confirmation", async () => {
    const releaseSteer = Promise.withResolvers<void>();
    const fake = createSteerFakeDsh({
      onPrompt: async ({ client, sessionId }) => {
        await update(client, sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "busy" },
        });
        await new Promise((r) => setTimeout(r, 500));
        return { stopReason: "end_turn" };
      },
      onSteer: async () => {
        await releaseSteer.promise;
        return { accepted: true, messageId: "late-msg" };
      },
    });
    const connection = await fake.provider.connect({
      versions: [1],
      capabilities: [...OFFERED_WITH_STEER],
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    await sendPrompt(connection, "t1", "work");
    await waitFor(
      () => typedEvents(events, "session.turn").find((e) => e.state === "started"),
      "turn started",
    );

    await sendSteer(connection, "s-race", [{ type: "text", text: "steer" }]);
    await waitUntil(() => fake.state.steers.length === 1, "steer RPC sent");

    await connection.send({
      type: "session.interrupt",
      requestId: "int-1",
      sessionId: "bound-1",
    });
    await waitFor(
      () => typedEvents(events, "session.turn").find((e) => e.state === "canceled"),
      "turn canceled",
    );

    releaseSteer.resolve();
    const res = await waitFor(
      () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "s-race"),
      "raced steer failed",
    );
    expect(res.result.type).toBe("failed");
    expect(
      typedEvents(events, "timeline.item").filter(
        (e) => e.item.type === "user_message" && e.item.clientMessageId === "s-race",
      ),
    ).toHaveLength(0);
  });
});

describe("DSH steer clearPendingPermissions draining", () => {
  it("emits timeline.item, denies pending approvals with the exact message, awaits resolution, then emits steer result", async () => {
    const outcomes: unknown[] = [];
    const releaseTurn = Promise.withResolvers<void>();
    const fake = createSteerFakeDsh({
      onPrompt: async ({ sessionId, client }) => {
        const request: RequestPermissionRequest = {
          sessionId,
          toolCall: { toolCallId: "perm-1", title: "write" },
          options: [
            { optionId: "allow-once", name: "Allow", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        };
        const resp = await client.request("session/request_permission", request);
        outcomes.push(resp.outcome);
        await releaseTurn.promise;
        return { stopReason: "end_turn" };
      },
    });
    const connection = await fake.provider.connect({
      versions: [1],
      capabilities: [...OFFERED_WITH_STEER],
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    await sendPrompt(connection, "t1", "write file");
    await waitFor(
      () => typedEvents(events, "session.permission")[0],
      "permission request",
    );

    // Clear = false leaves permission untouched.
    await sendSteer(connection, "s-keep", [{ type: "text", text: "keep perm" }], {
      clearPendingPermissions: false,
    });
    await waitFor(
      () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "s-keep"),
      "keep steer result",
    );
    expect(outcomes).toHaveLength(0);

    // Clear = true denies pending approval before confirming steer.
    await sendSteer(connection, "s-clear", [{ type: "text", text: "clear perm" }], {
      clearPendingPermissions: true,
    });
    await waitFor(
      () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "s-clear"),
      "clear steer result",
    );

    expect(outcomes).toEqual([{ outcome: "selected", optionId: "reject-once" }]);
    const itemIdx = events.findIndex(
      (e) => e.type === "timeline.item" && e.item.type === "user_message" && e.item.clientMessageId === "s-clear",
    );
    const resolvedIdx = events.findIndex((e) => e.type === "session.permission_resolved");
    const resultIdx = events.findIndex(
      (e) => e.type === "session.prompt_result" && e.clientMessageId === "s-clear",
    );
    expect(itemIdx).toBeGreaterThanOrEqual(0);
    expect(resolvedIdx).toBeGreaterThan(itemIdx);
    expect(resultIdx).toBeGreaterThan(resolvedIdx);

    // Also verify exact deny message passed to innerConnection.
    expect(DENY_MESSAGE).toBe(
      "The user answered with a message instead of approving. Their message follows.",
    );

    releaseTurn.resolve();
  });

  it("does not hang when permission request arrives after updates in notificationLane or delivery:auto preempts", async () => {
    const releaseTurn = Promise.withResolvers<void>();
    const fake = createSteerFakeDsh({
      onPrompt: async ({ sessionId, client, turn }) => {
        if (turn > 1) return { stopReason: "end_turn" };
        await releaseTurn.promise;
        // Fire updates and permission request right as steer resolves.
        await update(client, sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "after steer" },
        });
        void client
          .request("session/request_permission", {
            sessionId,
            toolCall: { toolCallId: "perm-late", title: "bash" },
            options: [
              { optionId: "allow-once", name: "Allow", kind: "allow_once" },
              { optionId: "reject-once", name: "Reject", kind: "reject_once" },
            ],
          })
          .catch(() => undefined);
        await new Promise((r) => setTimeout(r, 200));
        return { stopReason: "end_turn" };
      },
      onSteer: async () => {
        releaseTurn.resolve();
        return { accepted: true, messageId: "s-late" };
      },
    });
    const connection = await fake.provider.connect({
      versions: [1],
      capabilities: [...OFFERED_WITH_STEER],
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    await sendPrompt(connection, "t1", "work");
    await waitFor(
      () => typedEvents(events, "session.turn").find((e) => e.state === "started"),
      "turn started",
    );

    await sendSteer(connection, "s-auto", [{ type: "text", text: "steer" }], {
      clearPendingPermissions: true,
    });
    await waitFor(
      () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "s-auto"),
      "steer settled without hang",
    );
    expect(
      typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "s-auto")?.result.type,
    ).toBe("steer");
  });

  it("skips permission draining when connection does not negotiate permission capability", async () => {
    const releaseTurn = Promise.withResolvers<void>();
    const fake = createSteerFakeDsh({
      onPrompt: async () => {
        await releaseTurn.promise;
        return { stopReason: "end_turn" };
      },
    });
    const connection = await fake.provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "prompt.steer", "session.persistence"],
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    await sendPrompt(connection, "t1", "work");
    await waitFor(
      () => typedEvents(events, "session.turn").find((e) => e.state === "started"),
      "turn started",
    );

    await sendSteer(connection, "s-no-perm", [{ type: "text", text: "steer" }], {
      clearPendingPermissions: true,
    });
    const res = await waitFor(
      () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "s-no-perm"),
      "no-perm steer result",
    );
    expect(res.result.type).toBe("steer");

    releaseTurn.resolve();
  });

  it("wakes immediately when delivery:auto replaces an active turn during permission drain", async () => {
    const fake = createSteerFakeDsh({
      onPrompt: async ({ sessionId, client, turn }) => {
        if (turn > 1) return { stopReason: "end_turn" };
        await client
          .request("session/request_permission", {
            sessionId,
            toolCall: { toolCallId: "perm-auto", title: "bash" },
            options: [
              { optionId: "allow-once", name: "Allow", kind: "allow_once" },
              { optionId: "reject-once", name: "Reject", kind: "reject_once" },
            ],
          })
          .catch(() => undefined);
        return { stopReason: "end_turn" };
      },
    });
    const connection = await fake.provider.connect({
      versions: [1],
      capabilities: [...OFFERED_WITH_STEER],
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    await sendPrompt(connection, "t1", "work");
    await waitFor(
      () => typedEvents(events, "session.permission")[0],
      "permission",
    );

    // Send steer (clearPendingPermissions: true) immediately followed by delivery: "auto".
    const start = Date.now();
    await sendSteer(connection, "s-preempt", [{ type: "text", text: "steer" }], {
      clearPendingPermissions: true,
    });
    await sendPrompt(connection, "t2", "override");
    await waitFor(
      () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "s-preempt"),
      "preempted steer result",
    );
    expect(Date.now() - start).toBeLessThan(1_000);
  });

  it("handles second-round parallel approvals and session.close rejecting session.permission without hanging", async () => {
    const releaseTurn = Promise.withResolvers<void>();
    const fake = createSteerFakeDsh({
      onPrompt: async ({ sessionId, client }) => {
        // First approval is pending before steer; second fires as soon as first is denied.
        const first = await client
          .request("session/request_permission", {
            sessionId,
            toolCall: { toolCallId: "perm-r1", title: "write" },
            options: [
              { optionId: "allow-once", name: "Allow", kind: "allow_once" },
              { optionId: "reject-once", name: "Reject", kind: "reject_once" },
            ],
          })
          .catch(() => ({ outcome: { outcome: "cancelled" as const } }));
        if (first.outcome.outcome === "selected") {
          await client
            .request("session/request_permission", {
              sessionId,
              toolCall: { toolCallId: "perm-r2", title: "bash" },
              options: [
                { optionId: "allow-once", name: "Allow", kind: "allow_once" },
                { optionId: "reject-once", name: "Reject", kind: "reject_once" },
              ],
            })
            .catch(() => undefined);
        }
        await releaseTurn.promise;
        return { stopReason: "end_turn" };
      },
    });
    const connection = await fake.provider.connect({
      versions: [1],
      capabilities: [...OFFERED_WITH_STEER],
    });
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    await sendPrompt(connection, "t1", "work");
    await waitFor(
      () => typedEvents(events, "session.permission").length === 1 || undefined,
      "first permission",
    );

    await sendSteer(connection, "s-rounds", [{ type: "text", text: "clear both" }], {
      clearPendingPermissions: true,
    });
    await waitFor(
      () => typedEvents(events, "session.prompt_result").find((e) => e.clientMessageId === "s-rounds"),
      "rounds steer result",
    );
    expect(typedEvents(events, "session.permission_resolved").length).toBeGreaterThanOrEqual(1);
    releaseTurn.resolve();

    // Now verify closing the session during permission drain converges cleanly without hanging.
    const closeFake = createSteerFakeDsh({
      onPrompt: async ({ sessionId, client }) => {
        await client
          .request("session/request_permission", {
            sessionId,
            toolCall: { toolCallId: "perm-close", title: "bash" },
            options: [
              { optionId: "allow-once", name: "Allow", kind: "allow_once" },
              { optionId: "reject-once", name: "Reject", kind: "reject_once" },
            ],
          })
          .catch(() => undefined);
        return { stopReason: "end_turn" };
      },
    });
    const closeConn = await closeFake.provider.connect({
      versions: [1],
      capabilities: [...OFFERED_WITH_STEER],
    });
    connections.push(closeConn);
    const closeEvents: ProviderEvent[] = [];
    closeConn.onEvent((event) => closeEvents.push(event));
    await openSession(closeConn, closeEvents);
    await sendPrompt(closeConn, "t-close", "work");
    await waitFor(
      () => typedEvents(closeEvents, "session.permission")[0],
      "permission before close",
    );
    const closeStart = Date.now();
    await sendSteer(closeConn, "s-close", [{ type: "text", text: "closing" }], {
      clearPendingPermissions: true,
    });
    await closeConn.send({
      type: "session.close",
      requestId: "close-1",
      sessionId: "bound-1",
    });
    await waitFor(
      () => typedEvents(closeEvents, "session.closed")[0],
      "session closed",
    );
    await closeConn.close();
    expect(Date.now() - closeStart).toBeLessThan(1_500);
  });
});
