import { afterEach, describe, expect, it } from "vitest";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { connectProvider, createFakeDsh, openSession } from "./fake-agent.js";

const connections: ProviderConnection[] = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

describe.each(["new", "load"] as const)("DSH session/%s metadata", (method) => {
  it.each([
    { name: "omitted", systemPrompt: undefined, expected: { streamAssistantChunks: true } },
    { name: "empty", systemPrompt: "", expected: { streamAssistantChunks: true } },
    { name: "whitespace-only", systemPrompt: " \t\n ", expected: { streamAssistantChunks: true } },
    {
      name: "non-blank",
      systemPrompt: "  Follow the team guide.\n",
      expected: { streamAssistantChunks: true, appendSystemPrompt: "  Follow the team guide.\n" },
    },
  ])("opts in with system prompt: $name", async ({ systemPrompt, expected }) => {
    const { provider, state } = createFakeDsh();
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    if (method === "new") {
      await openSession(connection, events, { systemPrompt });
      expect(state.newSessions).toHaveLength(1);
      expect(state.newSessions[0]?._meta).toEqual(expected);
    } else {
      await openSession(connection, events);
      await connection.close();

      const reopened = await connectProvider(provider);
      connections.push(reopened);
      const replayEvents: ProviderEvent[] = [];
      reopened.onEvent((event) => replayEvents.push(event));
      await openSession(reopened, replayEvents, {
        persistence: { version: 1, data: { sessionId: "dsh-1" } },
        history: "replay",
        systemPrompt,
      });

      expect(state.loadedSessions).toEqual([
        { sessionId: "dsh-1", request: expect.objectContaining({ _meta: expected }) },
      ]);
    }
  });
});
