import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { DSH_STEER_METHOD, parseDshSteerMethod } from "./session.js";

export const MAX_NDJSON_LINE_BYTES = 64 * 1024 * 1024;
export const SIGTERM_GRACE_MS = 700;
export const SIGKILL_GRACE_MS = 800;
export const TERMINATE_SETTLE_GRACE_MS = 200;

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface DshLaunchConfig {
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

export interface SpawnDshTransportOptions {
  launch: DshLaunchConfig;
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  wrap?: readonly [string, ...string[]];
  maxLineBytes?: number;
  sigtermGraceMs?: number;
  sigkillGraceMs?: number;
  onSettled?: () => void;
}

export interface DshTransportHandle {
  readonly stream: AcpStream;
  readonly steerMethod: string | null;
  requestSteer(sessionId: string, prompt: readonly AcpContentBlock[]): Promise<unknown>;
  teardown(force: boolean): Promise<void>;
}

export class DshSteerRpcError extends Error {
  readonly rpcCode: number;
  readonly data: unknown;

  constructor(error: { code: number; message: string; data?: unknown }) {
    super(error.message);
    this.name = "DshSteerRpcError";
    this.rpcCode = error.code;
    this.data = error.data;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcMessage(value: unknown): value is AcpStreamMessage {
  return isRecord(value) && value.jsonrpc === "2.0";
}

function isJsonRpcRequest(
  message: AcpStreamMessage,
): message is Extract<AcpStreamMessage, { method: string; id: string | number | null }> {
  return "method" in message && "id" in message;
}

function isJsonRpcResponse(
  message: AcpStreamMessage,
): message is Extract<AcpStreamMessage, { id: string | number | null } & ({ result: unknown } | { error: unknown })> {
  return "id" in message && ("result" in message || "error" in message);
}

function isIgnoredPipeError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error ? (error as NodeJS.ErrnoException).code : undefined;
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED" || code === "ERR_STREAM_PREMATURE_CLOSE";
}

function toError(value: unknown, fallback: string): Error {
  if (value instanceof Error) return value;
  if (typeof value === "string" && value.length > 0) return new Error(value);
  return new Error(fallback);
}

function destroyChildStreams(child: ChildProcessWithoutNullStreams): void {
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    try {
      if (stream && !stream.destroyed) {
        stream.destroy();
      }
    } catch {
      // Best-effort cleanup after process exit or termination.
    }
  }
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<"timeout" | "aborted"> {
  if (signal?.aborted) return Promise.resolve("aborted");
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve("timeout");
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      cleanup();
      resolve("aborted");
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function copyStringEnv(source: Readonly<Record<string, unknown>>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
}

interface PendingSteer {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

/**
 * Wrap a raw ACP stream with single-writer serialization, `initialize` steer
 * capability sniffing, and isolated `"dsh-steer:<n>"` request routing.
 */
export function createMultiplexedDshStream(
  rawStream: AcpStream,
  options: {
    teardown?: (force: boolean) => Promise<void>;
    onSettled?: () => void;
  } = {},
): DshTransportHandle {
  const rawReader = rawStream.readable.getReader();
  const rawWriter = rawStream.writable.getWriter();

  const pendingSteerRequests = new Map<string, PendingSteer>();
  const initializeRequestIds = new Set<string | number>();

  let nextSteerId = 1;
  let steerMethod: string | null = null;
  let terminated = false;
  let settledNotified = false;
  let writeLane: Promise<void> = Promise.resolve();
  let gracefulTeardown: Promise<void> | null = null;
  let forceTeardown: Promise<void> | null = null;
  let terminateReject: ((error: Error) => void) | null = null;

  const terminatedPromise = new Promise<never>((_resolve, reject) => {
    terminateReject = reject;
  });
  // Prevent unhandled rejection when no write is currently racing teardown.
  terminatedPromise.catch(() => undefined);

  function notifySettled(): void {
    if (settledNotified) return;
    settledNotified = true;
    options.onSettled?.();
  }

  function rejectPendingSteers(error: Error): void {
    for (const [id, pending] of pendingSteerRequests) {
      pendingSteerRequests.delete(id);
      pending.reject(error);
    }
  }

  function markTerminated(error: Error): void {
    if (terminated) return;
    terminated = true;
    terminateReject?.(error);
    rejectPendingSteers(error);
  }

  function writeSerialized(message: AcpStreamMessage): Promise<void> {
    if (terminated) {
      return Promise.reject(new Error("DSH ACP stream is closed"));
    }
    const task = writeLane.then(async () => {
      if (terminated) {
        throw new Error("DSH ACP stream is closed");
      }
      if (isJsonRpcRequest(message) && message.method === "initialize" && message.id !== null) {
        initializeRequestIds.add(message.id);
      }
      const writePromise = rawWriter.write(message);
      // Avoid unhandled rejection if teardown wins the race against rawWriter.write().
      writePromise.catch(() => undefined);
      await Promise.race([writePromise, terminatedPromise]);
    });
    writeLane = task.catch(() => undefined);
    return task;
  }

  function teardown(force: boolean): Promise<void> {
    const reason = new Error(force ? "DSH ACP transport aborted" : "DSH ACP transport closed");
    markTerminated(reason);

    if (options.teardown) {
      const promise = options.teardown(force);
      void promise.finally(() => {
        notifySettled();
      });
      return promise;
    }

    if (force) {
      if (forceTeardown) return forceTeardown;
      forceTeardown = Promise.allSettled([
        rawReader.cancel(reason),
        rawWriter.abort(reason),
      ]).then(() => {
        notifySettled();
      });
      return forceTeardown;
    }

    if (forceTeardown) return forceTeardown;
    if (gracefulTeardown) return gracefulTeardown;
    gracefulTeardown = Promise.allSettled([
      rawReader.cancel(reason),
      rawWriter.close(),
    ]).then(() => {
      notifySettled();
    });
    return gracefulTeardown;
  }

  const readable = new ReadableStream<AcpStreamMessage>({
    async pull(controller) {
      for (;;) {
        let next: Awaited<ReturnType<typeof rawReader.read>>;
        try {
          next = await rawReader.read();
        } catch (error) {
          const failure = toError(error, "DSH ACP stream read failed");
          rejectPendingSteers(failure);
          notifySettled();
          if (terminated) {
            try {
              controller.close();
            } catch {
              // Already closed or errored.
            }
            return;
          }
          controller.error(failure);
          return;
        }

        if (next.done) {
          rejectPendingSteers(new Error("DSH ACP stream closed"));
          notifySettled();
          controller.close();
          return;
        }

        const message = next.value;
        if (isJsonRpcResponse(message)) {
          if (typeof message.id === "string") {
            const pending = pendingSteerRequests.get(message.id);
            if (pending) {
              pendingSteerRequests.delete(message.id);
              if ("error" in message) {
                pending.reject(new DshSteerRpcError(message.error));
              } else {
                pending.resolve(message.result);
              }
              continue;
            }
          }
          if (message.id !== null && initializeRequestIds.delete(message.id)) {
            if ("result" in message && isRecord(message.result)) {
              const agentCaps = message.result.agentCapabilities;
              const agentMeta = isRecord(agentCaps) ? agentCaps._meta : undefined;
              steerMethod = parseDshSteerMethod(agentMeta);
            }
          }
        }

        controller.enqueue(message);
        return;
      }
    },
    cancel: () => teardown(false),
  });

  const writable = new WritableStream<AcpStreamMessage>({
    write: (message) => writeSerialized(message),
    close: () => teardown(false),
    abort: () => teardown(true),
  });

  return {
    stream: { readable, writable },
    get steerMethod() {
      return steerMethod;
    },
    requestSteer(sessionId: string, prompt: readonly AcpContentBlock[]): Promise<unknown> {
      if (terminated) {
        return Promise.reject(new Error("DSH ACP stream is closed"));
      }
      const method = steerMethod ?? DSH_STEER_METHOD;
      const id = `dsh-steer:${nextSteerId++}`;
      return new Promise<unknown>((resolve, reject) => {
        pendingSteerRequests.set(id, { resolve, reject });
        void writeSerialized({
          jsonrpc: "2.0",
          id,
          method,
          params: {
            sessionId,
            prompt: [...prompt],
          },
        }).catch((error) => {
          const pending = pendingSteerRequests.get(id);
          if (!pending) return;
          pendingSteerRequests.delete(id);
          pending.reject(toError(error, "Failed to write steer request"));
        });
      });
    },
    teardown,
  };
}

/**
 * Spawn DSH in command mode with bounded NDJSON framing, stderr draining,
 * backpressure-safe teardown, and cross-platform orphan-free process cleanup.
 */
export function spawnDshTransport(options: SpawnDshTransportOptions): DshTransportHandle {
  const maxLineBytes = options.maxLineBytes ?? MAX_NDJSON_LINE_BYTES;
  const sigtermGraceMs = options.sigtermGraceMs ?? SIGTERM_GRACE_MS;
  const sigkillGraceMs = options.sigkillGraceMs ?? SIGKILL_GRACE_MS;

  const mergedEnv = {
    ...copyStringEnv(options.launch.env),
    ...(options.env ? copyStringEnv(options.env) : {}),
  };

  const child = spawnProcess(options.launch.command, [...options.launch.args], {
    wrap: options.wrap,
    cwd: options.cwd,
    env: mergedEnv,
    stdio: "pipe",
  });

  let spawnError: Error | null = null;
  let exitSeen = false;
  let streamTerminated = false;
  let stdoutEnded = false;
  let gracefulPromise: Promise<void> | null = null;
  let forcePromise: Promise<void> | null = null;
  let sigtermAbort: AbortController | null = null;

  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  const hasExited = () => exitSeen || child.exitCode !== null || child.signalCode !== null;

  let writeAbortReject: ((error: Error) => void) | null = null;
  const writeAbortedPromise = new Promise<never>((_resolve, reject) => {
    writeAbortReject = reject;
  });
  writeAbortedPromise.catch(() => undefined);

  const inboundQueue: AcpStreamMessage[] = [];
  let inboundError: Error | null = null;
  let inboundDone = false;
  let inboundWaiter: { resolve: () => void } | null = null;

  function wakeInbound(): void {
    const waiter = inboundWaiter;
    if (!waiter) return;
    inboundWaiter = null;
    waiter.resolve();
  }

  function failInbound(error: Error): void {
    if (inboundError || inboundDone) return;
    inboundError = error;
    inboundQueue.length = 0;
    wakeInbound();
  }

  function closeInbound(): void {
    if (inboundError || inboundDone) return;
    inboundDone = true;
    wakeInbound();
  }

  function abortPendingWrites(reason: Error): void {
    writeAbortReject?.(reason);
  }

  // Mount synchronously before any async tick so ENOENT / spawn errors are never missed.
  child.once("error", (error) => {
    const failure = toError(error, "Failed to spawn DSH process");
    spawnError = failure;
    abortPendingWrites(failure);
    failInbound(failure);
  });

  child.once("exit", () => {
    exitSeen = true;
    resolveExit();
  });

  child.once("close", () => {
    exitSeen = true;
    resolveExit();
  });

  child.stderr.on("data", () => undefined);
  child.stderr.on("error", () => undefined);

  child.stdin.on("error", (error) => {
    if (isIgnoredPipeError(error)) return;
    const failure = toError(error, "DSH stdin write failed");
    abortPendingWrites(failure);
    failInbound(failure);
  });

  // Byte-accurate bounded NDJSON parser.
  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let lineOverflowed = false;

  function handleLine(lineBuffer: Buffer): void {
    const end =
      lineBuffer.length > 0 && lineBuffer[lineBuffer.length - 1] === 0x0d
        ? lineBuffer.length - 1
        : lineBuffer.length;
    const slice = end === lineBuffer.length ? lineBuffer : lineBuffer.subarray(0, end);
    const text = slice.toString("utf8");
    if (text.trim().length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      const failure = new Error(
        `Invalid JSON-RPC frame from DSH: ${error instanceof Error ? error.message : String(error)}`,
      );
      failInbound(failure);
      void teardownChild(true);
      return;
    }

    if (!isJsonRpcMessage(parsed)) {
      const failure = new Error("Invalid JSON-RPC 2.0 frame from DSH");
      failInbound(failure);
      void teardownChild(true);
      return;
    }

    inboundQueue.push(parsed);
    wakeInbound();
  }

  child.stdout.on("data", (chunk: Buffer | string) => {
    if (lineOverflowed || inboundError || inboundDone) return;
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    let offset = 0;

    while (offset < buf.length) {
      const newlineIndex = buf.indexOf(0x0a, offset);
      if (newlineIndex === -1) {
        const remaining = buf.subarray(offset);
        if (pendingBytes + remaining.length > maxLineBytes) {
          lineOverflowed = true;
          pendingChunks = [];
          pendingBytes = 0;
          const failure = new Error(`DSH ACP message exceeded ${maxLineBytes} bytes`);
          failInbound(failure);
          void teardownChild(true);
          return;
        }
        pendingChunks.push(Buffer.from(remaining));
        pendingBytes += remaining.length;
        return;
      }

      const segment = buf.subarray(offset, newlineIndex);
      if (pendingBytes + segment.length > maxLineBytes) {
        lineOverflowed = true;
        pendingChunks = [];
        pendingBytes = 0;
        const failure = new Error(`DSH ACP message exceeded ${maxLineBytes} bytes`);
        failInbound(failure);
        void teardownChild(true);
        return;
      }

      const line =
        pendingChunks.length === 0
          ? segment
          : Buffer.concat([...pendingChunks, segment], pendingBytes + segment.length);
      pendingChunks = [];
      pendingBytes = 0;
      handleLine(line);
      if (inboundError || inboundDone) return;
      offset = newlineIndex + 1;
    }
  });

  child.stdout.on("error", (error) => {
    const failure = toError(error, "DSH stdout read failed");
    failInbound(failure);
  });

  child.stdout.on("end", () => {
    stdoutEnded = true;
    // Defer one tick so v0.22.3's fake missing-command child (which ends stdout
    // before emitting ENOENT) propagates spawnError instead of a clean EOF.
    process.nextTick(() => {
      if (spawnError) {
        failInbound(spawnError);
        return;
      }
      if (lineOverflowed || inboundError || inboundDone) return;
      if (pendingBytes > 0) {
        const trailing =
          pendingChunks.length === 1
            ? pendingChunks[0]!
            : Buffer.concat(pendingChunks, pendingBytes);
        pendingChunks = [];
        pendingBytes = 0;
        handleLine(trailing);
      }
      if (!inboundError) {
        closeInbound();
      }
    });
  });

  child.stdout.on("close", () => {
    if (!stdoutEnded) {
      process.nextTick(() => {
        if (spawnError) {
          failInbound(spawnError);
          return;
        }
        closeInbound();
      });
    }
  });

  async function safeTerminate(signal: NodeJS.Signals): Promise<void> {
    if (hasExited()) return;
    try {
      await terminateProcess(child, signal);
    } catch (error) {
      if (hasExited()) return;
      const outcome = await Promise.race([
        exitPromise.then(() => "exited" as const),
        waitWithSignal(TERMINATE_SETTLE_GRACE_MS).then(() => "timeout" as const),
      ]);
      if (outcome === "exited" || hasExited()) return;
      throw error;
    }
  }

  async function runForceTeardown(): Promise<void> {
    try {
      if (!hasExited()) {
        await safeTerminate("SIGKILL");
      }
    } finally {
      destroyChildStreams(child);
    }
    if (!hasExited()) {
      await Promise.race([exitPromise, waitWithSignal(sigkillGraceMs)]);
    }
  }

  async function runGracefulTeardown(): Promise<void> {
    if (hasExited()) {
      destroyChildStreams(child);
      return;
    }
    try {
      if (!child.stdin.destroyed && !child.stdin.writableEnded) {
        child.stdin.end();
      }
    } catch {
      // Ignore already-closed stdin.
    }

    if (!hasExited()) {
      sigtermAbort = new AbortController();
      await safeTerminate("SIGTERM");
      if (sigtermAbort.signal.aborted && forcePromise) {
        await forcePromise;
        return;
      }
      const outcome = await Promise.race([
        exitPromise.then(() => "exited" as const),
        waitWithSignal(sigtermGraceMs, sigtermAbort.signal),
      ]);
      if (outcome === "aborted" && forcePromise) {
        await forcePromise;
        return;
      }
    }

    if (hasExited()) {
      destroyChildStreams(child);
      return;
    }

    await teardownChild(true);
  }

  function teardownChild(force: boolean): Promise<void> {
    const reason = new Error(force ? "DSH process aborted" : "DSH process closed");
    if (!streamTerminated) {
      streamTerminated = true;
      abortPendingWrites(reason);
      closeInbound();
    }

    if (force) {
      if (!forcePromise) {
        sigtermAbort?.abort();
        forcePromise = runForceTeardown();
      }
      return forcePromise;
    }

    if (forcePromise) return forcePromise;
    if (!gracefulPromise) {
      gracefulPromise = runGracefulTeardown();
    }
    return gracefulPromise;
  }

  function writeLine(message: AcpStreamMessage): Promise<void> {
    if (streamTerminated || hasExited()) {
      return Promise.reject(spawnError ?? new Error("DSH process is closed"));
    }
    let payload: string;
    try {
      payload = `${JSON.stringify(message)}\n`;
    } catch (error) {
      return Promise.reject(toError(error, "Failed to serialize JSON-RPC frame"));
    }

    const writePromise = new Promise<void>((resolve, reject) => {
      if (child.stdin.destroyed || !child.stdin.writable) {
        reject(spawnError ?? new Error("DSH stdin is closed"));
        return;
      }
      let settled = false;
      let waitingDrain = false;

      const finish = (err?: Error | null) => {
        if (settled) return;
        settled = true;
        child.stdin.removeListener("drain", onDrain);
        child.stdin.removeListener("close", onClose);
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };

      const onDrain = () => {
        waitingDrain = false;
        finish();
      };

      const onClose = () => {
        finish(spawnError ?? new Error("DSH stdin closed"));
      };

      child.stdin.once("close", onClose);

      try {
        const flushed = child.stdin.write(payload, "utf8", (err) => {
          if (err) {
            finish(isIgnoredPipeError(err) ? (spawnError ?? new Error("DSH stdin closed")) : err);
            return;
          }
          if (!waitingDrain) {
            finish();
          }
        });
        if (!flushed) {
          waitingDrain = true;
          child.stdin.once("drain", onDrain);
        }
      } catch (error) {
        finish(toError(error, "DSH stdin write threw"));
      }
    });

    writePromise.catch(() => undefined);
    return Promise.race([writePromise, writeAbortedPromise]);
  }

  const rawStream: AcpStream = {
    readable: new ReadableStream<AcpStreamMessage>({
      async pull(controller) {
        for (;;) {
          if (inboundQueue.length > 0) {
            controller.enqueue(inboundQueue.shift()!);
            return;
          }
          if (inboundError) {
            controller.error(inboundError);
            return;
          }
          if (inboundDone) {
            controller.close();
            return;
          }
          await new Promise<void>((resolve) => {
            inboundWaiter = { resolve };
          });
        }
      },
      cancel: () => teardownChild(false),
    }),
    writable: new WritableStream<AcpStreamMessage>({
      write: (message) => writeLine(message),
      close: () => teardownChild(false),
      abort: () => teardownChild(true),
    }),
  };

  return createMultiplexedDshStream(rawStream, {
    teardown: teardownChild,
    onSettled: options.onSettled,
  });
}
