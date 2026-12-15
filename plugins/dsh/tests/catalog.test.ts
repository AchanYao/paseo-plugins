import { afterEach, describe, expect, it } from "vitest";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { connectProvider, createFakeDsh, openSession, typedEvents, waitFor } from "./fake-agent.js";

const connections: ProviderConnection[] = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

describe("DSH catalog", () => {
  it("advertises models, thinking levels, and Paseo metadata for the three presets", async () => {
    const { provider, state } = createFakeDsh();
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    await connection.send({ type: "catalog", requestId: "catalog-1" });
    const catalog = await waitFor(
      () => typedEvents(events, "catalog").find((event) => event.requestId === "catalog-1")?.catalog,
      "catalog",
    );

    expect(state.newSessions).toHaveLength(1);
    expect(state.newSessions[0]?._meta).toBeUndefined();
    expect(catalog.modes.map((mode) => mode.id)).toEqual(["full", "write", "ask"]);
    expect(catalog.modes[0]).toMatchObject({
      id: "full",
      label: "Full access",
      isUnattended: true,
      icon: "ShieldOff",
      colorTier: "dangerous",
    });
    expect(catalog.modes[1]).toMatchObject({ icon: "ShieldAlert", colorTier: "moderate" });
    expect(catalog.modes[2]).toMatchObject({ icon: "ShieldCheck", colorTier: "safe" });
    expect(catalog.defaultMode).toBe("write");
    expect(catalog.models.map((model) => model.label)).toEqual(["deepseek-v4.1-flash", "gpt-6.3"]);
    expect(catalog.thinkingOptions?.map((option) => option.id)).toEqual([
      "provider-default",
      "low",
      "high",
    ]);
    expect(catalog.defaultThinkingOption).toBe("provider-default");
  });

  it("lists recorded sessions with a persistence handle that reopens them", async () => {
    const { provider } = createFakeDsh();
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    await connection.send({ type: "sessions", requestId: "list-1", cwd: "/work" });
    const listed = await waitFor(
      () => typedEvents(events, "sessions").find((event) => event.requestId === "list-1")?.sessions,
      "session list",
    );

    const session = listed.find((entry) => entry.cwd === "/work");
    expect(session?.persistence).toEqual({ version: 1, data: { sessionId: "dsh-1" } });
    expect(session?.title).toBe("session dsh-1");
  });
});