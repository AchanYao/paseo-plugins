import {
  agent,
  PROTOCOL_VERSION,
  type AgentApp,
  type AgentContext,
  type AnyMessage,
  type NewSessionRequest,
  type PromptResponse,
  type SessionConfigOption,
  type SessionModeState,
  type Stream,
} from "@agentclientprotocol/sdk";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderMcpServerConfig,
  ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { createDshProvider } from "../server/provider.js";

export const PROVIDER_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "session.configure",
  "session.list",
  "session.persistence",
  "permission",
  "request.cancel",
] as const;

export interface RecordedSession {
  sessionId: string;
  cwd: string;
  modes: SessionModeState;
  configOptions: SessionConfigOption[];
}

export interface FakeDshState {
  sessions: Map<string, RecordedSession>;
  newSessions: NewSessionRequest[];
  loadedSessions: { sessionId: string; request: unknown }[];
  prompts: { sessionId: string; text: string }[];
  setModes: { sessionId: string; modeId: string }[];
  setConfigs: { sessionId: string; configId: string; value: unknown }[];
  cancels: string[];
  permissions: { request: unknown; outcome: unknown }[];
  closedSessions: string[];
}

export interface FakePromptInput {
  sessionId: string;
  text: string;
  /** 1-based prompt number on this connection. */
  turn: number;
  client: AgentContext;
  state: FakeDshState;
}

export interface FakeDshOptions {
  modes?: SessionModeState;
  configOptions?: () => SessionConfigOption[];
  /** Resolve the reply for one prompt; the default answers with thought, text, and a bash call. */
  onPrompt?: (input: FakePromptInput) => Promise<PromptResponse>;
  /** Announce `session/load` support; a build without it drops persistence. */
  supportsLoad?: boolean;
  /** Payloads the agent replays before resolving `session/load`. */
  onLoad?: (input: { sessionId: string; client: AgentContext }) => Promise<void>;
}

const DEFAULT_MODES: SessionModeState = {
  currentModeId: "write",
  availableModes: [
    { id: "full", name: "Full access" },
    { id: "write", name: "Write" },
    { id: "ask", name: "Ask" },
  ],
};

function defaultConfigOptions(): SessionConfigOption[] {
  const model = JSON.stringify(["viate", "deepseek-v4.1-flash"]);
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: model,
      options: [
        {
          group: "viate",
          name: "Viate",
          options: [
            { value: model, name: "deepseek-v4.1-flash" },
            { value: JSON.stringify(["viate", "gpt-6.3"]), name: "gpt-6.3" },
          ],
        },
      ],
    },
    {
      id: "reasoning_effort",
      name: "Reasoning effort",
      category: "thought_level",
      type: "select",
      currentValue: "",
      options: [
        { value: "", name: "Provider default" },
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

export function createStreamPair(): { agent: Stream; client: Stream } {
  const toAgent = new TransformStream<AnyMessage, AnyMessage>();
  const toClient = new TransformStream<AnyMessage, AnyMessage>();
  return {
    agent: { writable: toClient.writable, readable: toAgent.readable },
    client: { writable: toAgent.writable, readable: toClient.readable },
  };
}

export interface FakeDsh {
  provider: ProviderRegistration;
  state: FakeDshState;
}

/**
 * A scripted DSH agent speaking ACP over in-memory streams. Every `connect`
 * call creates its own agent, as a spawned process would, while the recorded
 * state is shared so a test can assert on what the shim sent over the wire.
 */
export function createFakeDsh(options: FakeDshOptions = {}): FakeDsh {
  const state: FakeDshState = {
    sessions: new Map(),
    newSessions: [],
    loadedSessions: [],
    prompts: [],
    setModes: [],
    setConfigs: [],
    cancels: [],
    permissions: [],
    closedSessions: [],
  };
  const pendingCancels = new Map<string, (response: PromptResponse) => void>();
  const connector = async () => {
    const pair = createStreamPair();
    createAgentApp(state, options, pendingCancels).connect(pair.agent);
    return pair.client;
  };
  return { provider: createDshProvider({ connector }), state };
}

function createAgentApp(
  state: FakeDshState,
  options: FakeDshOptions,
  pendingCancels: Map<string, (response: PromptResponse) => void>,
): AgentApp {
  const reply = options.onPrompt ?? defaultPrompt;

  return agent()
    .onRequest("initialize", () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: "fake-dsh", version: "0.0.0-test" },
      agentCapabilities: {
        loadSession: options.supportsLoad ?? true,
        mcpCapabilities: { http: true },
        promptCapabilities: { image: true, audio: false, embeddedContext: false },
        sessionCapabilities: { close: {}, list: {}, resume: {} },
      },
    }))
    .onRequest("session/new", ({ params }) => {
      state.newSessions.push(params);
      const session = {
        sessionId: `dsh-${state.sessions.size + 1}`,
        cwd: params.cwd,
        modes: structuredClone(options.modes ?? DEFAULT_MODES),
        configOptions: options.configOptions?.() ?? defaultConfigOptions(),
      };
      state.sessions.set(session.sessionId, session);
      return {
        sessionId: session.sessionId,
        modes: session.modes,
        configOptions: session.configOptions,
      };
    })
    .onRequest("session/load", async ({ params, client }) => {
      state.loadedSessions.push({ sessionId: params.sessionId, request: params });
      const session = state.sessions.get(params.sessionId);
      if (!session) throw new Error(`unknown session: ${params.sessionId}`);
      await options.onLoad?.({ sessionId: params.sessionId, client });
      return { modes: session.modes, configOptions: session.configOptions };
    })
    .onRequest("session/list", () => ({
      sessions: [...state.sessions.values()].map((session) => ({
        sessionId: session.sessionId,
        cwd: session.cwd,
        title: `session ${session.sessionId}`,
        updatedAt: "2026-12-15T00:00:00.000Z",
      })),
    }))
    .onRequest("session/set_mode", ({ params }) => {
      state.setModes.push({ sessionId: params.sessionId, modeId: params.modeId });
      const session = state.sessions.get(params.sessionId);
      if (session) session.modes.currentModeId = params.modeId;
      return {};
    })
    .onRequest("session/set_config_option", ({ params }) => {
      state.setConfigs.push({
        sessionId: params.sessionId,
        configId: params.configId,
        value: params.value,
      });
      const session = state.sessions.get(params.sessionId);
      if (!session) return { configOptions: [] };
      session.configOptions = session.configOptions.map((option) =>
        option.id === params.configId && option.type === "select" && typeof params.value === "string"
          ? { ...option, currentValue: params.value }
          : option,
      );
      return { configOptions: session.configOptions };
    })
    .onNotification("session/cancel", ({ params }) => {
      state.cancels.push(params.sessionId);
      pendingCancels.get(params.sessionId)?.({ stopReason: "cancelled" });
    })
    .onRequest("session/close", ({ params }) => {
      state.closedSessions.push(params.sessionId);
      return {};
    })
    .onRequest("session/prompt", ({ params, client, signal }) => {
      const text = params.prompt
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("")
        .trim();
      state.prompts.push({ sessionId: params.sessionId, text });
      const turn = state.prompts.length;
      const interrupted = Promise.withResolvers<PromptResponse>();
      pendingCancels.set(params.sessionId, interrupted.resolve);
      const answered = reply({ sessionId: params.sessionId, text, turn, client, state }).catch(
        (error: unknown) => {
          if (signal.aborted) return { stopReason: "cancelled" } satisfies PromptResponse;
          throw error;
        },
      );
      return Promise.race([answered, interrupted.promise]).finally(() => {
        pendingCancels.delete(params.sessionId);
      });
    });
}

async function defaultPrompt({
  sessionId,
  turn,
  client,
}: FakePromptInput): Promise<PromptResponse> {
  await update(client, sessionId, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "Checking the workspace." },
  });
  await update(client, sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Running the check." },
  });
  await update(client, sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: `call-${turn}`,
    title: "bash",
    kind: "other",
    status: "in_progress",
    rawInput: { description: "List files", command: "ls -la", workdir: "/work" },
  });
  await update(client, sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: `call-${turn}`,
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "a.txt" } }],
  });
  await update(client, sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "It works." },
  });
  return {
    stopReason: "end_turn",
    usage: {
      inputTokens: 1000 * turn,
      outputTokens: 100 * turn,
      cachedReadTokens: 400 * turn,
      cachedWriteTokens: 50 * turn,
      totalTokens: 1550 * turn,
    },
  };
}

export function update(client: AgentContext, sessionId: string, payload: unknown): Promise<void> {
  return client.notify("session/update", { sessionId, update: payload });
}

export async function connectProvider(
  provider: ProviderRegistration,
  requested: readonly string[] = PROVIDER_CAPABILITIES,
): Promise<ProviderConnection> {
  return provider.connect({
    versions: [1],
    capabilities: [...requested],
  });
}

export async function waitFor<T>(
  read: () => T | undefined,
  description: string,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Polls a condition until it holds or the deadline passes. */
export async function waitUntil(
  condition: () => boolean,
  description: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
export function typedEvents<T extends ProviderEvent["type"]>(
  events: readonly ProviderEvent[],
  type: T,
): Extract<ProviderEvent, { type: T }>[] {
  return events.filter((event): event is Extract<ProviderEvent, { type: T }> => event.type === type);
}

export interface OpenSessionOptions {
  cwd?: string;
  systemPrompt?: string;
  persistence?: { version: number; data: { sessionId: string } };
  history?: "replay" | "skip";
  mcpServers?: Readonly<Record<string, ProviderMcpServerConfig>>;
  requestId?: string;
  sessionId?: string;
}

/** Opens one Paseo session on the connection and waits for `session.ready`. */
export async function openSession(
  connection: ProviderConnection,
  events: ProviderEvent[],
  options: OpenSessionOptions = {},
): Promise<void> {
  const requestId = options.requestId ?? "open-1";
  const sessionId = options.sessionId ?? "bound-1";
  await connection.send({
    type: "session.open",
    requestId,
    sessionId,
    history: options.history ?? "skip",
    ...(options.persistence ? { persistence: options.persistence } : {}),
    config: {
      cwd: options.cwd ?? "/work",
      env: {},
      mcpServers: options.mcpServers ?? {},
      settings: {},
      persist: true,
      ...(options.systemPrompt === undefined ? {} : { systemPrompt: options.systemPrompt }),
    },
  });
  await waitFor(
    () => events.find((event) => event.type === "session.ready" && event.requestId === requestId),
    `session.ready for ${requestId}`,
  );
}

export async function sendPrompt(
  connection: ProviderConnection,
  clientMessageId: string,
  text: string,
  sessionId = "bound-1",
): Promise<void> {
  await connection.send({
    type: "session.prompt",
    sessionId,
    prompt: {
      clientMessageId,
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text }] },
    },
  });
}
