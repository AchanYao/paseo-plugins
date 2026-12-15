import { afterEach, describe, expect, it } from "vitest";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderMcpServerConfig,
} from "@getpaseo/plugin/server/provider";
import {
  connectProvider,
  createFakeDsh,
  openSession,
  typedEvents,
  waitFor,
} from "./fake-agent.js";

const connections: ProviderConnection[] = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

const mcpServers: Record<string, ProviderMcpServerConfig> = {
  workspace: {
    type: "stdio",
    command: "npx",
    args: ["-y", "@example/mcp-server"],
    env: { API_TOKEN: "token-from-paseo" },
    alwaysLoad: true,
  },
  docs: {
    type: "http",
    url: "https://mcp.example.com/mcp",
    headers: { Authorization: "Bearer token-from-paseo" },
  },
};

const expectedPayload = [
  {
    name: "workspace",
    command: "npx",
    args: ["-y", "@example/mcp-server"],
    env: [{ name: "API_TOKEN", value: "token-from-paseo" }],
  },
  {
    type: "http",
    name: "docs",
    url: "https://mcp.example.com/mcp",
    headers: [{ name: "Authorization", value: "Bearer token-from-paseo" }],
  },
];

describe("DSH MCP passthrough", () => {
  it("sends stdio and http servers to session/new in ACP shape", async () => {
    const { provider, state } = createFakeDsh();
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events, { mcpServers });

    expect(state.newSessions).toHaveLength(1);
    expect(state.newSessions[0]?.mcpServers).toEqual(expectedPayload);
  });

  it("sends the same servers to session/load when the session is restored", async () => {
    const { provider, state } = createFakeDsh();
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events, { mcpServers });
    await connection.close();

    const reopened = await connectProvider(provider);
    connections.push(reopened);
    const replayEvents: ProviderEvent[] = [];
    reopened.onEvent((event) => replayEvents.push(event));
    await openSession(reopened, replayEvents, {
      requestId: "open-2",
      sessionId: "bound-2",
      persistence: { version: 1, data: { sessionId: "dsh-1" } },
      history: "replay",
      mcpServers,
    });

    expect(state.loadedSessions).toHaveLength(1);
    expect(state.loadedSessions[0]?.request).toMatchObject({ mcpServers: expectedPayload });
    await waitFor(() => typedEvents(replayEvents, "session.ready")[0], "restored session");
  });
});