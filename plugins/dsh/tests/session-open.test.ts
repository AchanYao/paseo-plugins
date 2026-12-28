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
  it("receives committed replies and resumes the original session when DSH ignores the streaming preference", async () => {
    const committedReply = [
      { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Earlier reasoning." } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Earlier answer." } },
    ];
    const { provider, state } = createFakeDsh({
      // Legacy server: ignore session metadata and publish only complete blocks.
      onPrompt: async ({ sessionId, client, turn }) => {
        if (turn === 1) {
          for (const block of committedReply) await update(client, sessionId, block);
        } else {
          await update(client, sessionId, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Complete follow-up answer." },
          });
        }
        return { stopReason: "end_turn" };
      },
      onLoad: async ({ sessionId, client }) => {
        for (const block of committedReply) await update(client, sessionId, block);
      },
    });
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await openSession(connection, events);
    await sendPrompt(connection, "m1", "first prompt");
    await waitFor(
      () => typedEvents(events, "session.turn").find((event) => event.state === "completed"),
      "completed first turn",
    );
    const firstReply = [
      { type: "reasoning", text: "Earlier reasoning." },
      { type: "assistant_message", text: "Earlier answer." },
    ];
    expect(assistantOutput(events)).toEqual(firstReply);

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
    });

    expect(assistantOutput(replayEvents)).toEqual(firstReply);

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
    expect(assistantOutput(replayEvents)).toEqual([
      ...firstReply,
      { type: "assistant_message", text: "Complete follow-up answer." },
    ]);
    expect(state.prompts).toEqual([
      { sessionId: "dsh-1", text: "first prompt" },
      { sessionId: "dsh-1", text: "continue after restore" },
    ]);
  });
});

function assistantOutput(events: readonly ProviderEvent[]) {
  return typedEvents(events, "timeline.item")
    .map(({ item }) => item)
    .filter((item) => item.type === "reasoning" || item.type === "assistant_message")
    .map(({ type, text }) => ({ type, text }));
}