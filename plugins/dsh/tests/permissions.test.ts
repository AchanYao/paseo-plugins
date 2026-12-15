import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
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

describe("DSH permissions", () => {
  it("asks for a delegated write with the root session id and returns the allow-once option", async () => {
    const asked: { request: Record<string, unknown>; outcome: unknown }[] = [];
    const { provider } = createFakeDsh({
      onPrompt: async ({ sessionId, client }) => {
        const request: RequestPermissionRequest = {
          sessionId,
          toolCall: { toolCallId: "sub-call-9", title: "write" },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" as const },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" as const },
          ],
        };
        const response = await client.request("session/request_permission", request);
        asked.push({ request, outcome: response.outcome });
        return { stopReason: "end_turn" };
      },
    });
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    await sendPrompt(connection, "m1", "edit the file");
    const permission = await waitFor(
      () => typedEvents(events, "session.permission")[0]?.request,
      "permission request",
    );
    expect(permission).toMatchObject({ name: "write", kind: "tool", title: "write" });
    expect(permission.actions).toEqual([
      { id: "allow-once", label: "Allow once", behavior: "allow" },
      { id: "reject-once", label: "Reject", behavior: "deny" },
    ]);

    await connection.send({
      type: "session.permission",
      sessionId: "bound-1",
      permissionId: permission.id,
      response: { behavior: "allow" },
    });
    await waitUntil(() => asked.length > 0, "permission answer");
    expect(asked[0]?.outcome).toEqual({ outcome: "selected", optionId: "allow-once" });
    await waitFor(
      () => typedEvents(events, "session.turn").find((event) => event.state === "completed"),
      "completed turn",
    );
  });

  it("returns the reject option when the user denies", async () => {
    const outcomes: unknown[] = [];
    const { provider } = createFakeDsh({
      onPrompt: async ({ sessionId, client }) => {
        const response = await client.request("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "sub-call-10", title: "bash" },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" as const },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" as const },
          ],
        });
        outcomes.push(response.outcome);
        return { stopReason: "end_turn" };
      },
    });
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    await sendPrompt(connection, "m1", "run it");
    const permission = await waitFor(
      () => typedEvents(events, "session.permission")[0]?.request,
      "permission request",
    );
    await connection.send({
      type: "session.permission",
      sessionId: "bound-1",
      permissionId: permission.id,
      response: { behavior: "deny", selectedActionId: "reject-once" },
    });

    await waitUntil(() => outcomes.length > 0, "permission answer");
    expect(outcomes[0]).toEqual({ outcome: "selected", optionId: "reject-once" });
  });

  it("cancels a pending approval when the turn is stopped", async () => {
    const outcomes: unknown[] = [];
    const { provider } = createFakeDsh({
      onPrompt: async ({ sessionId, client }) => {
        const response = await client.request("session/request_permission", {
          sessionId,
          toolCall: { toolCallId: "sub-call-11", title: "write" },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" as const },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" as const },
          ],
        });
        outcomes.push(response.outcome);
        return { stopReason: "end_turn" };
      },
    });
    const connection = await connectProvider(provider);
    connections.push(connection);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    await openSession(connection, events);

    await sendPrompt(connection, "m1", "edit the file");
    await waitFor(() => typedEvents(events, "session.permission").length > 0, "permission request");

    await connection.send({
      type: "session.interrupt",
      requestId: "interrupt-1",
      sessionId: "bound-1",
    });
    await waitUntil(() => outcomes.length > 0, "permission cancellation");
    expect(outcomes[0]).toEqual({ outcome: "cancelled" });
  });
});