import type { FetchLike } from "./probe.js";

export type SseFrame = {
  event: string;
  data: string;
  id: string;
};

export type SseStreamOutcome =
  | { kind: "closed" }
  | { kind: "unsupported"; status?: number }
  | { kind: "auth_error"; status: number }
  | { kind: "error"; reason: "network" | "timeout" | "status"; status?: number };

export const DEFAULT_SSE_HEARTBEAT_TIMEOUT_MS = 45_000;

/**
 * Incremental SSE line parser supporting chunk splits, CRLF/LF/CR endings,
 * comment heartbeats (`: ping`), and multi-line `data:` fields.
 */
export function createSseLineParser(handlers: {
  onFrame: (frame: SseFrame) => void;
  onHeartbeat?: () => void;
}): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let buffer = "";
  let currentEvent = "";
  let currentId = "";
  let dataLines: string[] = [];

  function dispatchFrame() {
    if (dataLines.length === 0 && !currentEvent) {
      currentId = "";
      return;
    }
    const frame: SseFrame = {
      event: currentEvent,
      data: dataLines.join("\n"),
      id: currentId,
    };
    currentEvent = "";
    currentId = "";
    dataLines = [];
    handlers.onHeartbeat?.();
    handlers.onFrame(frame);
  }

  function processLine(line: string) {
    if (line === "") {
      dispatchFrame();
      return;
    }
    if (line.startsWith(":")) {
      handlers.onHeartbeat?.();
      return;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "data") {
      dataLines.push(value);
    } else if (field === "event") {
      currentEvent = value;
    } else if (field === "id" && !value.includes("\0")) {
      currentId = value;
    }
  }

  function drain(final: boolean) {
    let index = 0;
    while (index < buffer.length) {
      const cr = buffer.indexOf("\r", index);
      const lf = buffer.indexOf("\n", index);
      let end = -1;
      let skip = 1;
      if (cr !== -1 && (lf === -1 || cr < lf)) {
        if (cr === buffer.length - 1 && !final) {
          // Wait for possible following `\n` in next chunk.
          break;
        }
        end = cr;
        skip = buffer[cr + 1] === "\n" ? 2 : 1;
      } else if (lf !== -1) {
        end = lf;
        skip = 1;
      } else {
        break;
      }
      processLine(buffer.slice(index, end));
      index = end + skip;
    }
    buffer = buffer.slice(index);
    if (final) {
      if (buffer.length > 0) {
        processLine(buffer);
        buffer = "";
      }
      dispatchFrame();
    }
  }

  return {
    push(chunk: string) {
      buffer += chunk;
      drain(false);
    },
    flush() {
      drain(true);
    },
  };
}

/**
 * Safely extracts an optional `taskId` from an SSE JSON payload for targeted cache invalidation.
 * Returns `null` for non-JSON payloads or when no taskId field is present.
 */
export function extractEventTaskId(data: string): string | null {
  const trimmed = data.trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const direct = record.taskId;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const payload = record.payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const nested = (payload as Record<string, unknown>).taskId;
    if (typeof nested === "string" && nested.trim()) return nested.trim();
  }
  const task = record.task;
  if (task && typeof task === "object" && !Array.isArray(task)) {
    const nested = (task as Record<string, unknown>).id;
    if (typeof nested === "string" && nested.trim()) return nested.trim();
  }
  return null;
}

/**
 * Opens a single SSE tail stream (`GET /api/agent/v1/task-events/stream?tail=1`) with manual
 * redirect handling, no credentials, bearer auth, and a heartbeat watchdog timer.
 */
export async function openTaskEventStream(input: {
  healthUrl: string;
  token: string;
  fetchImpl?: FetchLike;
  signal: AbortSignal;
  heartbeatTimeoutMs?: number;
  onConnected?: () => void;
  onFrame: (frame: SseFrame) => void;
  onHeartbeat?: () => void;
}): Promise<SseStreamOutcome> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const heartbeatTimeoutMs = input.heartbeatTimeoutMs ?? DEFAULT_SSE_HEARTBEAT_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;

  const onOuterAbort = () => controller.abort();
  if (input.signal.aborted) return { kind: "closed" };
  input.signal.addEventListener("abort", onOuterAbort, { once: true });

  let watchdog: ReturnType<typeof setTimeout> | null = null;
  const clearWatchdog = () => {
    if (watchdog !== null) {
      clearTimeout(watchdog);
      watchdog = null;
    }
  };
  const armWatchdog = () => {
    clearWatchdog();
    if (heartbeatTimeoutMs <= 0) return;
    watchdog = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, heartbeatTimeoutMs);
  };

  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    armWatchdog();
    const response = await fetchImpl(`${input.healthUrl}/api/agent/v1/task-events/stream?tail=1`, {
      method: "GET",
      headers: {
        accept: "text/event-stream",
        authorization: `Bearer ${input.token}`,
      },
      redirect: "manual",
      credentials: "omit",
      signal: controller.signal,
    });

    if (
      response.type === "opaqueredirect" ||
      response.status === 0 ||
      (response.status >= 300 && response.status < 400)
    ) {
      return { kind: "unsupported", status: response.status };
    }
    if (response.status === 401) {
      return { kind: "auth_error", status: response.status };
    }
    if (response.status === 403 || response.status === 404 || response.status === 405 || response.status === 501) {
      return { kind: "unsupported", status: response.status };
    }
    if (response.status !== 200) {
      return { kind: "error", reason: "status", status: response.status };
    }

    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("text/event-stream")) {
      return { kind: "unsupported", status: response.status };
    }
    if (!response.body || typeof response.body.getReader !== "function") {
      return { kind: "unsupported", status: response.status };
    }

    input.onConnected?.();
    armWatchdog();

    reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const parser = createSseLineParser({
      onFrame: input.onFrame,
      onHeartbeat: () => {
        armWatchdog();
        input.onHeartbeat?.();
      },
    });

    let onAbortRead: (() => void) | null = null;
    const abortPromise = new Promise<{ done: true; value: undefined }>((resolve) => {
      if (controller.signal.aborted) {
        resolve({ done: true, value: undefined });
        return;
      }
      onAbortRead = () => resolve({ done: true, value: undefined });
      controller.signal.addEventListener("abort", onAbortRead, { once: true });
    });
    try {
      while (!controller.signal.aborted) {
        const { value, done } = await Promise.race([reader.read(), abortPromise]);
        if (done || controller.signal.aborted) break;
        if (value && value.byteLength > 0) {
          armWatchdog();
          parser.push(decoder.decode(value, { stream: true }));
        }
      }
    } finally {
      if (onAbortRead) {
        controller.signal.removeEventListener("abort", onAbortRead);
      }
    }
    if (timedOut) return { kind: "error", reason: "timeout" };
    if (input.signal.aborted) return { kind: "closed" };
    const tail = decoder.decode();
    if (tail) parser.push(tail);
    parser.flush();
    return { kind: "error", reason: "network" };
  } catch {
    if (timedOut) return { kind: "error", reason: "timeout" };
    if (input.signal.aborted) return { kind: "closed" };
    return { kind: "error", reason: "network" };
  } finally {
    clearWatchdog();
    input.signal.removeEventListener("abort", onOuterAbort);
    if (reader) {
      // Do not await cancellation indefinitely if the underlying stream is wedged.
      void reader.cancel().catch(() => {});
    }
  }
}
