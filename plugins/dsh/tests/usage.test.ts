import { afterEach, describe, expect, it } from "vitest";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
import {
  connectProvider,
  createFakeDsh,
  openSession,
  sendPrompt,
  typedEvents,
  waitUntil,
} from "./fake-agent.js";

const connections: ProviderConnection[] = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

describe("DSH usage", () => {
  it("reports DSH's session-cumulative usage as a snapshot without adding turns together", async () => {
    const { provider } = createFakeDsh();
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    await sendPrompt(connection, "m1", "first");
    await waitUntil(
      () => typedEvents(events, "session.turn").filter((event) => event.state === "completed").length >= 1,
      "first turn",
    );
    await sendPrompt(connection, "m2", "second");
    await waitUntil(
      () => typedEvents(events, "session.turn").filter((event) => event.state === "completed").length >= 2,
      "second turn",
    );

    const usage = typedEvents(events, "session.usage").map((event) => event.usage);
    expect(usage).toHaveLength(2);
    expect(usage[0]).toEqual({
      inputTokens: 1000,
      outputTokens: 100,
      cachedInputTokens: 400,
    });
    expect(usage[1]).toEqual({
      inputTokens: 2000,
      outputTokens: 200,
      cachedInputTokens: 800,
    });
    expect(typedEvents(events, "session.usage").map((event) => event.turnId)).toEqual([
      "acp:m1",
      "acp:m2",
    ]);
  });
});