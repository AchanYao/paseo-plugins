import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { createDshProvider } from "../server/provider.js";
import { MAX_NDJSON_LINE_BYTES, spawnDshTransport } from "../server/transport.js";
import { typedEvents, waitFor } from "./fake-agent.js";

const connections: ProviderConnection[] = [];
const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "paseo-dsh-transport-"));
  tempDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitForPidExit(pid: number, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid)) {
    if (Date.now() > deadline) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Ignore cleanup failure.
      }
      throw new Error(`Child process ${pid} was still alive after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

afterEach(async () => {
  await Promise.all(connections.splice(0).map((c) => c.close().catch(() => undefined)));
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Minimal Node subprocess speaking ACP over NDJSON stdio. Records its PID,
 * cwd, custom env, and wrapper marker for verification.
 */
const FAKE_DSH_SCRIPT = `
const readline = require("node:readline");
const fs = require("node:fs");
const mode = process.env.FAKE_DSH_MODE || "normal";
const logFile = process.env.FAKE_DSH_LOG || "";
function log(entry) {
  if (!logFile) return;
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + "\\n");
}
log({ event: "spawn", cwd: process.cwd(), marker: process.env.SESSION_MARKER || null, wrap: process.env.WRAP_MARKER || null });

if (mode === "ignore-sigterm-no-read") {
  process.on("SIGTERM", () => {
    log({ event: "sigterm-ignored" });
  });
  setInterval(() => {}, 1000);
  return;
}

if (mode === "overflow-line") {
  const big = "x".repeat(4096);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { big } }) + "\\n");
  setInterval(() => {}, 1000);
  return;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-node-dsh", version: "1.0.0" },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          sessionCapabilities: { close: {}, list: {} },
          _meta: { dsh: { steer: { version: 1, method: "_dsh/session/steer" } } },
        },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    if (mode === "hang-session-new") {
      log({ event: "hanging-session-new" });
      return;
    }
    log({ event: "session-new", cwd: msg.params.cwd, meta: msg.params._meta || null });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "node-" + process.pid,
        modes: { currentModeId: "write", availableModes: [{ id: "write", name: "Write" }] },
        configOptions: [],
      },
    });
    return;
  }
  if (msg.method === "session/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessions: [] } });
    return;
  }
  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "_dsh/session/steer") {
    send({ jsonrpc: "2.0", id: msg.id, result: { accepted: true, messageId: "ok-1" } });
    return;
  }
});
`;

const WRAP_SCRIPT = `
const { spawn } = require("node:child_process");
const [, , cmd, ...args] = process.argv;
const child = spawn(cmd, args, {
  stdio: "inherit",
  env: { ...process.env, WRAP_MARKER: "wrapped" },
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
process.on("SIGTERM", () => child.kill("SIGTERM"));
`;

function readLog(path: string): Array<Record<string, unknown>> {
  try {
    const content = readFileSync(path, "utf8");
    return content
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

describe("DSH subprocess transport and lifecycle", () => {
  it("keeps 64 MiB default NDJSON line cap and rejects oversized frames without OOM", async () => {
    expect(MAX_NDJSON_LINE_BYTES).toBe(64 * 1024 * 1024);

    const dir = createTempDir();
    const script = join(dir, "fake.cjs");
    writeFileSync(script, FAKE_DSH_SCRIPT);

    const transport = spawnDshTransport({
      launch: {
        command: process.execPath,
        args: [script],
        env: { ...process.env, FAKE_DSH_MODE: "overflow-line" } as Record<string, string>,
      },
      maxLineBytes: 512,
    });

    const reader = transport.stream.readable.getReader();
    await expect(reader.read()).rejects.toThrow(/exceeded 512 bytes/);
    await transport.teardown(true);
  });

  it("handles backpressure and preempts SIGTERM grace on SIGTERM-ignoring child under 1500ms", async () => {
    const dir = createTempDir();
    const script = join(dir, "fake.cjs");
    const logPath = join(dir, "events.log");
    writeFileSync(script, FAKE_DSH_SCRIPT);

    const transport = spawnDshTransport({
      launch: {
        command: process.execPath,
        args: [script],
        env: {
          ...process.env,
          FAKE_DSH_MODE: "ignore-sigterm-no-read",
          FAKE_DSH_LOG: logPath,
        } as Record<string, string>,
      },
      sigtermGraceMs: 700,
      sigkillGraceMs: 800,
    });

    await waitFor(() => readLog(logPath)[0], "child spawned");
    const pid = readLog(logPath)[0]!.pid as number;

    // Queue heavy writes to trigger pipe backpressure without awaiting them forever.
    const writer = transport.stream.writable.getWriter();
    const bigPayload = "a".repeat(256 * 1024);
    const pendingWrites = Array.from({ length: 8 }, (_, i) =>
      writer
        .write({ jsonrpc: "2.0", id: i, method: "test/flood", params: { bigPayload } })
        .catch(() => "aborted"),
    );

    const started = Date.now();
    // Calling graceful close first, then preempting with force: true.
    const closePromise = transport.teardown(false);
    await new Promise((r) => setTimeout(r, 80));
    await transport.teardown(true);
    await closePromise;
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(1_500);
    await waitForPidExit(pid);
    const results = await Promise.all(pendingWrites);
    expect(results.some((r) => r === "aborted")).toBe(true);
  });

  it("propagates ENOENT quickly without leaking a running child", async () => {
    const missing = join(createTempDir(), "does-not-exist-dsh");
    const provider = createDshProvider({ command: [missing, "--profile", "acp"] });

    const started = Date.now();
    await expect(
      provider.connect({
        versions: [1],
        capabilities: ["prompt.message", "prompt.steer", "session.persistence"],
      }),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("isolates warmProbe, applies per-session cwd/env/wrap, and rejects missing launch_wrap capability", async () => {
    const dir = createTempDir();
    const cwdA = join(dir, "a");
    const cwdB = join(dir, "b");
    mkdirSync(cwdA);
    mkdirSync(cwdB);
    const script = join(dir, "fake.cjs");
    const wrapScript = join(dir, "wrap.cjs");
    const logPath = join(dir, "events.log");
    writeFileSync(script, FAKE_DSH_SCRIPT);
    writeFileSync(wrapScript, WRAP_SCRIPT);

    const provider = createDshProvider({ command: [process.execPath, script] });
    const connection = await provider.connect({
      versions: [1],
      capabilities: [
        "prompt.message",
        "prompt.command",
        "prompt.image",
        "prompt.steer",
        "session.configure",
        "session.launch_wrap",
        "session.list",
        "session.persistence",
        "permission",
        "request.cancel",
      ],
      launch: {
        command: process.execPath,
        args: [script],
        env: { ...process.env, FAKE_DSH_LOG: logPath } as Record<string, string>,
      },
    });
    connections.push(connection);

    expect(connection.capabilities).toContain("session.launch_wrap");
    expect(connection.capabilities).toContain("prompt.steer");

    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));

    // Reuse warmProbe for catalog first.
    await connection.send({ type: "catalog", requestId: "cat-warm" });
    await waitFor(
      () => typedEvents(events, "catalog").find((e) => e.requestId === "cat-warm"),
      "warm catalog",
    );

    // Open two concurrent sessions with distinct cwd, env, and wrap (A wrapped, B unwrapped).
    await Promise.all([
      connection.send({
        type: "session.open",
        requestId: "open-a",
        sessionId: "sess-a",
        history: "skip",
        config: {
          cwd: cwdA,
          env: { SESSION_MARKER: "marker-a" },
          mcpServers: {},
          settings: {},
          persist: true,
          wrap: [process.execPath, wrapScript],
        },
      }),
      connection.send({
        type: "session.open",
        requestId: "open-b",
        sessionId: "sess-b",
        history: "skip",
        config: {
          cwd: cwdB,
          env: { SESSION_MARKER: "marker-b" },
          mcpServers: {},
          settings: {},
          persist: true,
        },
      }),
    ]);

    await waitFor(
      () => typedEvents(events, "session.ready").find((e) => e.sessionId === "sess-a"),
      "sess-a ready",
    );
    await waitFor(
      () => typedEvents(events, "session.ready").find((e) => e.sessionId === "sess-b"),
      "sess-b ready",
    );

    const openedA = typedEvents(events, "session.opened").find((e) => e.sessionId === "sess-a");
    expect(openedA?.capabilities).toContain("session.launch_wrap");
    expect(openedA?.capabilities).toContain("prompt.steer");

    const logs = readLog(logPath).filter((l) => l.event === "spawn");
    const spawnA = logs.find((l) => l.marker === "marker-a");
    const spawnB = logs.find((l) => l.marker === "marker-b");
    expect(spawnA).toMatchObject({ cwd: realpathSync(cwdA), wrap: "wrapped" });
    expect(spawnB).toMatchObject({ cwd: realpathSync(cwdB), wrap: null });

    const allPids = readLog(logPath).map((l) => l.pid as number);
    await connection.close();
    for (const pid of new Set(allPids)) {
      await waitForPidExit(pid);
    }

    // Without session.launch_wrap offered, wrap is rejected synchronously.
    const noWrapConn = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
      launch: {
        command: process.execPath,
        args: [script],
        env: { ...process.env } as Record<string, string>,
      },
    });
    connections.push(noWrapConn);
    expect(noWrapConn.capabilities).not.toContain("session.launch_wrap");
    await expect(
      noWrapConn.send({
        type: "session.open",
        requestId: "open-no-wrap",
        sessionId: "sess-no-wrap",
        history: "skip",
        config: {
          cwd: cwdA,
          env: {},
          mcpServers: {},
          settings: {},
          persist: true,
          wrap: [process.execPath, wrapScript],
        },
      }),
    ).rejects.toThrow(/session\.launch_wrap/);
  });

  it("interrupts a hung session/new on outer.close() and cancels queued catalog via request.cancel", async () => {
    const dir = createTempDir();
    const script = join(dir, "fake.cjs");
    const logPath = join(dir, "events.log");
    writeFileSync(script, FAKE_DSH_SCRIPT);

    const provider = createDshProvider({ command: [process.execPath, script] });
    const connection = await provider.connect({
      versions: [1],
      capabilities: [
        "prompt.message",
        "prompt.steer",
        "session.list",
        "session.persistence",
        "request.cancel",
      ],
      launch: {
        command: process.execPath,
        args: [script],
        env: {
          ...process.env,
          FAKE_DSH_MODE: "hang-session-new",
          FAKE_DSH_LOG: logPath,
        } as Record<string, string>,
      },
    });
    connections.push(connection);

    await connection.send({
      type: "session.open",
      requestId: "open-hang",
      sessionId: "sess-hang",
      history: "skip",
      config: { cwd: dir, env: {}, mcpServers: {}, settings: {}, persist: true },
    });

    await waitFor(
      () => readLog(logPath).find((l) => l.event === "hanging-session-new"),
      "child hung in session/new",
    );
    const hungPid = readLog(logPath).find((l) => l.event === "hanging-session-new")!.pid as number;

    const closeStart = Date.now();
    await connection.close();
    expect(Date.now() - closeStart).toBeLessThan(2_000);
    await waitForPidExit(hungPid);
  });

  it("cancels a queued catalog via request.cancel without spawning an extra process", async () => {
    const dir = createTempDir();
    const script = join(dir, "fake.cjs");
    const logPath = join(dir, "events.log");
    writeFileSync(script, FAKE_DSH_SCRIPT);

    const provider = createDshProvider({ command: [process.execPath, script] });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.list", "session.persistence", "request.cancel"],
      launch: {
        command: process.execPath,
        args: [script],
        env: { ...process.env, FAKE_DSH_LOG: logPath } as Record<string, string>,
      },
    });
    connections.push(connection);

    // Hold launchGate briefly with a first catalog request while queueing and canceling a second.
    const cat1 = connection.send({ type: "catalog", requestId: "cat-1" });
    const cat2 = connection.send({ type: "catalog", requestId: "cat-2" });
    await connection.send({ type: "request.cancel", requestId: "cat-2" });
    await Promise.all([cat1, cat2]);

    await new Promise((r) => setTimeout(r, 80));
    // Only the initial probe (reused for cat-1) should have spawned.
    const spawns = readLog(logPath).filter((l) => l.event === "spawn");
    expect(spawns).toHaveLength(1);
  });
});
