import { afterEach, describe, expect, it } from "vitest";
import type { ProviderConnection } from "@getpaseo/plugin/server/provider";
import { connectProvider, createFakeDsh } from "./fake-agent.js";

const connections: ProviderConnection[] = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});

const OFFERED = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "prompt.output_schema",
  "prompt.steer",
  "session.can_stop_runtime",
  "session.archive",
  "session.configure",
  "session.launch_wrap",
  "session.list",
  "session.metrics",
  "session.persistence",
  "session.revert.both",
  "session.revert.conversation",
  "session.revert.files",
  "session.subsession",
  "session.unarchive",
  "permission",
  "permission.tool_policy",
  "request.cancel",
  "timeline.plugin",
];

describe("DSH capability negotiation", () => {
  it("keeps only the capabilities the ACP adapter and DSH both support", async () => {
    const { provider } = createFakeDsh();
    const connection = await connectProvider(provider, OFFERED);
    connections.push(connection);

    // The scripted agent announces image prompts, session listing, and loading.
    // A connector has no process of its own, so launch wrapping stays out even
    // though it was offered; Paseo's per-provider reverting, archiving, and
    // sub-session capabilities have no ACP counterpart at all.
    expect([...connection.capabilities].sort()).toEqual(
      [
        "permission",
        "prompt.command",
        "prompt.image",
        "prompt.message",
        "request.cancel",
        "session.configure",
        "session.list",
        "session.persistence",
      ].sort(),
    );
  });

  it("drops capabilities the agent does not announce", async () => {
    const { provider } = createFakeDsh();
    const connection = await connectProvider(provider, [
      "prompt.message",
      "prompt.image",
      "session.list",
      "session.persistence",
    ]);
    connections.push(connection);

    expect(connection.capabilities).toContain("prompt.image");

    const withoutLoad = createFakeDsh({ supportsLoad: false });
    const connection2 = await connectProvider(withoutLoad.provider, [
      "session.persistence",
      "prompt.message",
    ]);
    connections.push(connection2);
    expect([...connection2.capabilities].sort()).toEqual(["prompt.message"]);
  });
});