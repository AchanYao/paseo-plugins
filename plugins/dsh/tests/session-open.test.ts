import { afterEach, describe, expect, it } from "vitest";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
import {
  connectProvider,
  createFakeDsh,
  openSession,
  sendPrompt,
  typedEvents,
  update,
  waitFor,
} from "./fake-agent.js";

const connections: ProviderConnection[] = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

describe("DSH session open", () => {
  it("passes the appended system prompt as session/new metadata", async () => {
    const { provider, state } = createFakeDsh();
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events, { systemPrompt: "Follow the team guide." });

    expect(state.newSessions).toHaveLength(1);
    expect(state.newSessions[0]?._meta).toEqual({ appendSystemPrompt: "Follow the team guide." });
  });

  it("sends no metadata for an empty prompt", async () => {
    const { provider, state } = createFakeDsh();
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events, { systemPrompt: "   " });

    expect(state.newSessions[0]?._meta).toBeUndefined();
  });

  it("reopens a saved session with session/load, replays history, and keeps the appended prompt", async () => {
    const { provider, state } = createFakeDsh({
      onLoad: async ({ sessionId, client }) => {
        await update(client, sessionId, {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Earlier reasoning." },
        });
        await update(client, sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Earlier answer." },
        });
      },
    });
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await openSession(connection, events);
    const native = state.sessions.keys().next().value;
    expect(native).toBe("dsh-1");
    await connection.close();

    const reopened = await connectProvider(provider);
    connections.push(reopened);
    const replayEvents: ProviderEvent[] = [];
    reopened.onEvent((event) => replayEvents.push(event));
    await openSession(reopened, replayEvents, {
      requestId: "open-2",
      sessionId: "bound-2",
      persistence: { version: 1, data: { sessionId: native ?? "" } },
      history: "replay",
      systemPrompt: "Follow the team guide.",
    });

    expect(state.loadedSessions).toHaveLength(1);
    expect(state.loadedSessions[0]?.request).toMatchObject({
      _meta: { appendSystemPrompt: "Follow the team guide." },
    });
    expect(
      typedEvents(replayEvents, "timeline.item")
        .map((event) => event.item)
        .filter((item) => item.type === "assistant_message" || item.type === "reasoning")
        .map((item) => (item.type === "assistant_message" ? item.text : item.text)),
    ).toEqual(expect.arrayContaining(["Earlier reasoning.", "Earlier answer."]));

    const restored = typedEvents(replayEvents, "session.config")[0]?.config;
    expect(restored?.modes.find((mode) => mode.id === "full")).toMatchObject({
      isUnattended: true,
      icon: "ShieldOff",
    });

    await sendPrompt(reopened, "m2", "continue after restore", "bound-2");
    await waitFor(
      () => typedEvents(replayEvents, "session.turn").find((event) => event.state === "completed"),
      "continued turn on the restored session",
    );
    expect(state.prompts).toEqual([{ sessionId: "dsh-1", text: "continue after restore" }]);
  });
});