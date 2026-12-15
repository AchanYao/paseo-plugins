import { afterEach, describe, expect, it } from "vitest";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import {
  connectProvider,
  createFakeDsh,
  openSession,
  sendPrompt,
  typedEvents,
  waitFor,
  waitUntil,
} from "./fake-agent.js";

const connections: ProviderConnection[] = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

describe("DSH prompt stream", () => {
  it("streams thoughts, text, and a readable tool row, then configures model and thinking", async () => {
    const { provider, state } = createFakeDsh();
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    const opened = await waitFor(
      () => typedEvents(events, "session.config")[0]?.config,
      "opening config",
    );
    expect(opened.modes.find((mode) => mode.id === "full")?.isUnattended).toBe(true);

    await sendPrompt(connection, "m1", "hello");
    const turn = await waitFor(
      () => typedEvents(events, "session.turn").find((event) => event.state === "completed"),
      "completed turn",
    );
    expect(turn.turnId).toBe("acp:m1");
    expect(state.prompts).toEqual([{ sessionId: "dsh-1", text: "hello" }]);

    const items = typedEvents(events, "timeline.item").map((event) => event.item);
    expect(items.find((item) => item.type === "user_message" && item.text === "hello")).toBeDefined();
    expect(items.find((item) => item.type === "reasoning" && item.text === "Checking the workspace.")).toBeDefined();
    expect(
      items.some((item) => item.type === "assistant_message" && item.text === "It works."),
    ).toBe(true);
    const toolRows = items.filter(
      (item): item is Extract<ProviderTimelineItem, { type: "tool_call" }> =>
        item.type === "tool_call" && item.callId === "call-1",
    );
    expect(toolRows.map((row) => row.status)).toEqual(["running", "completed"]);
    expect(toolRows.at(-1)).toMatchObject({
      type: "tool_call",
      callId: "call-1",
      name: "bash",
      status: "completed",
      detail: { type: "shell", command: "ls -la", cwd: "/work" },
    });

    await connection.send({
      type: "session.configure",
      requestId: "configure-1",
      sessionId: "bound-1",
      changes: { mode: "ask", thinkingOption: "high", model: JSON.stringify(["viate", "gpt-6.3"]) },
    });
    await waitFor(
      () => typedEvents(events, "session.config").find((event) => event.config.mode === "ask"),
      "configured session config",
    );
    expect(state.setModes).toEqual([{ sessionId: "dsh-1", modeId: "ask" }]);
    expect(state.setConfigs).toEqual(
      expect.arrayContaining([
        { sessionId: "dsh-1", configId: "model", value: JSON.stringify(["viate", "gpt-6.3"]) },
        { sessionId: "dsh-1", configId: "reasoning_effort", value: "high" },
      ]),
    );
    const configured = typedEvents(events, "session.config").at(-1)?.config;
    expect(configured).toMatchObject({
      mode: "ask",
      model: JSON.stringify(["viate", "gpt-6.3"]),
      thinkingOption: "high",
    });

    await connection.send({
      type: "session.configure",
      requestId: "configure-2",
      sessionId: "bound-1",
      changes: { thinkingOption: "provider-default" },
    });
    await waitUntil(
      () => state.setConfigs.some((entry) => entry.value === ""),
      "provider-default thinking level",
    );
    expect(state.setConfigs).toContainEqual({
      sessionId: "dsh-1",
      configId: "reasoning_effort",
      value: "",
    });
  });

  it("stops a running turn with session/cancel and keeps the session usable", async () => {
    const { provider, state } = createFakeDsh({
      onPrompt: async ({ turn, sessionId, client }) => {
        if (turn > 1) return { stopReason: "end_turn" };
        await client.notify("session/update", {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Working on it." },
          },
        });
        return new Promise(() => {});
      },
    });
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    await sendPrompt(connection, "m1", "long task");
    await waitFor(
      () =>
        typedEvents(events, "timeline.item").find(
          (event) => event.item.type === "assistant_message" && event.item.text === "Working on it.",
        ),
      "streamed text",
    );

    await connection.send({
      type: "session.interrupt",
      requestId: "interrupt-1",
      sessionId: "bound-1",
    });
    const canceled = await waitFor(
      () => typedEvents(events, "session.turn").find((event) => event.state === "canceled"),
      "canceled turn",
    );
    expect(canceled.error).toBeUndefined();
    await waitFor(
      () => typedEvents(events, "request.completed").find((event) => event.requestId === "interrupt-1"),
      "interrupt request completion",
    );
    expect(state.cancels).toEqual(["dsh-1"]);

    await sendPrompt(connection, "m2", "continue");
    await waitUntil(
      () => typedEvents(events, "session.turn").filter((event) => event.state === "completed").length > 0,
      "follow-up turn",
    );
    expect(state.prompts.map((prompt) => prompt.text)).toEqual(["long task", "continue"]);
  });
});