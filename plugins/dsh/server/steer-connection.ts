import {
  runAcpProvider,
  type AcpConnector,
  type AcpTransformer,
  type RunAcpProviderOptions,
} from "@getpaseo/plugin/server/acp";
import {
  parseProviderInput,
  requireProviderCapabilities,
  type ProviderConnectRequest,
  type ProviderConnection,
  type ProviderContent,
  type ProviderError,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderPersistence,
} from "@getpaseo/plugin/server/provider";
import { parseDshSteerMethod } from "./session.js";
import {
  createMultiplexedDshStream,
  DshSteerRpcError,
  spawnDshTransport,
  type AcpContentBlock,
  type DshLaunchConfig,
  type DshTransportHandle,
} from "./transport.js";

const DENY_PERMISSION_MESSAGE =
  "The user answered with a message instead of approving. Their message follows.";
const PERMISSION_DRAIN_MAX_ROUNDS = 2;
const PERMISSION_DRAIN_TIMEOUT_MS = 2_000;

interface ActiveLaunch {
  kind: "probe" | "catalog" | "sessions" | "session.open";
  sessionId?: string;
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  wrap?: readonly [string, ...string[]];
  onConsumed: () => void;
}

interface SessionState {
  sessionId: string;
  transport: DshTransportHandle | null;
  capabilities: readonly string[];
  nativeSessionId: string | null;
  ready: boolean;
  closed: boolean;
  failed: boolean;
  activeTurnId: string | null;
  cancellingTurnId: string | null;
  pendingPermissions: Set<string>;
  permissionWaiters: Set<() => void>;
  steerLane: Promise<void>;
}

export interface ConnectDshProviderOptions {
  id: string;
  label: string;
  description?: string;
  icon?: string;
  command?: readonly [string, ...string[]];
  connector?: AcpConnector;
  createTransformer: (isPromptSteerEnabled: (agentMetadata: unknown) => boolean) => AcpTransformer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function waitMacrotask(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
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

function resolveDshLaunch(
  requestLaunch: ProviderLaunch | undefined,
  defaultCommand: readonly [string, ...string[]],
): DshLaunchConfig {
  if (requestLaunch) {
    return {
      command: requestLaunch.command,
      args: [...requestLaunch.args],
      env: copyStringEnv(requestLaunch.env),
    };
  }
  return {
    command: defaultCommand[0],
    args: defaultCommand.slice(1),
    env: copyStringEnv(process.env),
  };
}

function extractNativeSessionId(persistence: ProviderPersistence | undefined): string | null {
  if (!persistence || !isRecord(persistence.data)) return null;
  const sessionId = persistence.data.sessionId;
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
}

function isAcceptedSteerResult(value: unknown): value is { accepted: true; messageId: string } {
  return (
    isRecord(value) &&
    value.accepted === true &&
    typeof value.messageId === "string" &&
    value.messageId.trim().length > 0
  );
}

function formatDiagnostic(data: unknown): string | undefined {
  if (data === undefined || data === null) return undefined;
  if (typeof data === "string") return data.length > 0 ? data : undefined;
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

function mapSteerError(error: unknown): ProviderError {
  if (error instanceof DshSteerRpcError) {
    const diagnostic = formatDiagnostic(error.data);
    return {
      message: error.message,
      code: String(error.rpcCode),
      ...(diagnostic !== undefined ? { diagnostic } : {}),
    };
  }
  if (error instanceof Error) {
    return { message: error.message };
  }
  return { message: String(error) };
}

function formatAttachmentText(part: Exclude<ProviderContent, { type: "text" } | { type: "image" }>): string {
  switch (part.type) {
    case "forge_change_request": {
      const label = part.forge ? `${part.forge} CR` : "Change request";
      const header = `${label} #${part.number}: ${part.title}\n${part.url}`;
      const branches =
        part.baseRefName || part.headRefName
          ? `\nBranches: ${part.headRefName ?? "?"} -> ${part.baseRefName ?? "?"}`
          : "";
      const body = part.body ? `\n\n${part.body}` : "";
      return `${header}${branches}${body}`;
    }
    case "forge_issue": {
      const label = part.forge ? `${part.forge} issue` : "Issue";
      const body = part.body ? `\n\n${part.body}` : "";
      return `${label} #${part.number}: ${part.title}\n${part.url}${body}`;
    }
    case "github_pr": {
      const branches =
        part.baseRefName || part.headRefName
          ? `\nBranches: ${part.headRefName ?? "?"} -> ${part.baseRefName ?? "?"}`
          : "";
      const body = part.body ? `\n\n${part.body}` : "";
      return `GitHub PR #${part.number}: ${part.title}\n${part.url}${branches}${body}`;
    }
    case "github_issue": {
      const body = part.body ? `\n\n${part.body}` : "";
      return `GitHub issue #${part.number}: ${part.title}\n${part.url}${body}`;
    }
    case "review": {
      const header = `Review (${part.mode}${part.baseRef ? ` vs ${part.baseRef}` : ""}) in ${part.cwd}`;
      if (part.comments.length === 0) return header;
      const lines = part.comments.map(
        (comment) => `- ${comment.filePath}:${comment.lineNumber} (${comment.side}): ${comment.body}`,
      );
      return `${header}\n${lines.join("\n")}`;
    }
    case "uploaded_file":
      return `Uploaded file: ${part.fileName} (${part.mimeType}, ${part.size} bytes)\nPath: ${part.path}`;
  }
}

function convertContentToAcpBlocks(content: readonly ProviderContent[]): {
  blocks: AcpContentBlock[];
  textParts: string[];
} {
  const blocks: AcpContentBlock[] = [];
  const textParts: string[] = [];

  for (const part of content) {
    if (part.type === "text") {
      blocks.push({ type: "text", text: part.text });
      textParts.push(part.text);
    } else if (part.type === "image") {
      blocks.push({ type: "image", data: part.data, mimeType: part.mimeType });
    } else {
      const text = formatAttachmentText(part);
      blocks.push({ type: "text", text });
      textParts.push(text);
    }
  }

  return { blocks, textParts };
}

function wakePermissionWaiters(session: SessionState): void {
  if (session.permissionWaiters.size === 0) return;
  for (const waiter of [...session.permissionWaiters]) {
    waiter();
  }
}

export async function connectDshProviderConnection(
  options: ConnectDshProviderOptions,
  request: ProviderConnectRequest,
): Promise<ProviderConnection> {
  const hasCommand = options.command !== undefined;
  const hostWantsLaunchWrap = hasCommand && request.capabilities.includes("session.launch_wrap");
  const hostWantsPromptSteer = request.capabilities.includes("prompt.steer");

  let outerClosed = false;
  let closePromise: Promise<void> | null = null;
  let connectionHasPromptSteer = false;
  let connectionCapabilities: readonly string[] = [];
  let activeLaunch: ActiveLaunch | null = null;
  let probeTransport: DshTransportHandle | null = null;
  let launchGate: Promise<void> = Promise.resolve();

  const activeTransports = new Set<DshTransportHandle>();
  const queuedLaunchRejectors = new Set<(error: Error) => void>();
  const queuedLaunchRequestIds = new Set<string>();
  const canceledRequestIds = new Set<string>();
  const openingSessionIds = new Set<string>();
  const pendingOpenTransports = new Map<string, DshTransportHandle>();
  const openRequestToSessionId = new Map<string, string>();
  const sessions = new Map<string, SessionState>();
  const inFlightSteers = new Set<Promise<void>>();
  const listeners = new Set<(event: ProviderEvent) => void>();

  function emit(event: ProviderEvent): void {
    if (outerClosed) return;
    for (const listener of listeners) {
      listener(event);
    }
  }

  function cleanupFailedOpen(sessionId: string, requestId?: string): void {
    if (requestId) {
      openRequestToSessionId.delete(requestId);
    }
    openingSessionIds.delete(sessionId);
    const pendingTransport = pendingOpenTransports.get(sessionId);
    pendingOpenTransports.delete(sessionId);
    if (pendingTransport) {
      void pendingTransport.teardown(true);
    }
    const session = sessions.get(sessionId);
    if (session && !session.ready) {
      sessions.delete(sessionId);
    }
  }

  function acquireLaunchGate(): Promise<() => void> {
    if (outerClosed) {
      return Promise.reject(new Error("DSH provider connection is closed"));
    }
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = launchGate;
    launchGate = previous.then(() => next);
    return new Promise<() => void>((resolve, reject) => {
      let settled = false;
      const onAbort = (error: Error) => {
        if (settled) return;
        settled = true;
        queuedLaunchRejectors.delete(onAbort);
        release();
        reject(error);
      };
      queuedLaunchRejectors.add(onAbort);
      void previous.then(() => {
        if (settled) return;
        settled = true;
        queuedLaunchRejectors.delete(onAbort);
        if (outerClosed) {
          release();
          reject(new Error("DSH provider connection is closed"));
          return;
        }
        resolve(release);
      });
    });
  }

  async function runWithLaunch(
    launch: Omit<ActiveLaunch, "onConsumed">,
    dispatch: () => Promise<void>,
  ): Promise<void> {
    let resolveConsumed!: () => void;
    const consumedPromise = new Promise<void>((resolve) => {
      resolveConsumed = resolve;
    });
    activeLaunch = {
      ...launch,
      onConsumed: resolveConsumed,
    };
    try {
      await dispatch();
      await Promise.race([consumedPromise, waitMacrotask()]);
    } finally {
      activeLaunch = null;
    }
  }

  const connector: AcpConnector = async () => {
    const launch = activeLaunch;
    activeLaunch = null;
    launch?.onConsumed();

    let transport!: DshTransportHandle;
    const onSettled = () => {
      activeTransports.delete(transport);
    };

    if (options.connector) {
      const rawStream = await options.connector();
      transport = createMultiplexedDshStream(rawStream, { onSettled });
    } else {
      const launchConfig = resolveDshLaunch(request.launch, options.command!);
      transport = spawnDshTransport({
        launch: launchConfig,
        cwd: launch?.cwd,
        env: launch?.env,
        wrap: launch?.wrap,
        onSettled,
      });
    }

    if (outerClosed) {
      await transport.teardown(true);
      throw new Error("DSH provider connection is closed");
    }

    activeTransports.add(transport);
    if (launch?.kind === "probe") {
      probeTransport = transport;
    } else if (launch?.kind === "session.open" && launch.sessionId) {
      const session = sessions.get(launch.sessionId);
      if (session) {
        session.transport = transport;
      }
      pendingOpenTransports.set(launch.sessionId, transport);
    }

    return transport.stream;
  };

  const transformer = options.createTransformer(
    (agentMetadata) => connectionHasPromptSteer && parseDshSteerMethod(agentMetadata) !== null,
  );

  const innerOptions: RunAcpProviderOptions = {
    id: options.id,
    label: options.label,
    description: options.description,
    icon: options.icon,
    transformers: [transformer],
    connector,
  };

  const innerRegistration = runAcpProvider(innerOptions);
  let innerConnection: ProviderConnection;

  activeLaunch = {
    kind: "probe",
    onConsumed: () => undefined,
  };
  try {
    innerConnection = await innerRegistration.connect(request);
  } catch (error) {
    activeLaunch = null;
    const remaining = [...activeTransports];
    activeTransports.clear();
    await Promise.allSettled(remaining.map((transport) => transport.teardown(true)));
    throw error;
  } finally {
    activeLaunch = null;
  }

  const currentProbe = probeTransport as DshTransportHandle | null;
  connectionHasPromptSteer =
    hostWantsPromptSteer && currentProbe !== null && currentProbe.steerMethod !== null;

  const negotiated = [...innerConnection.capabilities];
  if (hostWantsLaunchWrap && !negotiated.includes("session.launch_wrap")) {
    negotiated.push("session.launch_wrap");
  }
  if (connectionHasPromptSteer && !negotiated.includes("prompt.steer")) {
    negotiated.push("prompt.steer");
  }
  connectionCapabilities = negotiated;

  const unsubscribe = innerConnection.onEvent((event) => {
    let forwarded: ProviderEvent = event;

    switch (event.type) {
      case "session.opened": {
        const session = sessions.get(event.sessionId);
        const transport = session?.transport ?? pendingOpenTransports.get(event.sessionId) ?? null;
        const nativeSessionId = extractNativeSessionId(event.persistence);
        const caps = [...event.capabilities];
        if (hostWantsLaunchWrap && !caps.includes("session.launch_wrap")) {
          caps.push("session.launch_wrap");
        }
        if (
          connectionHasPromptSteer &&
          transport !== null &&
          transport.steerMethod !== null &&
          !caps.includes("prompt.steer")
        ) {
          caps.push("prompt.steer");
        }
        if (session) {
          session.nativeSessionId = nativeSessionId;
          session.capabilities = caps;
        }
        forwarded = { ...event, capabilities: caps };
        break;
      }
      case "session.ready": {
        openingSessionIds.delete(event.sessionId);
        pendingOpenTransports.delete(event.sessionId);
        if (event.requestId) {
          openRequestToSessionId.delete(event.requestId);
        }
        const session = sessions.get(event.sessionId);
        if (session) {
          session.ready = true;
        }
        break;
      }
      case "request.failed": {
        const openSessionId = openRequestToSessionId.get(event.requestId);
        if (openSessionId) {
          cleanupFailedOpen(openSessionId, event.requestId);
        }
        break;
      }
      case "session.turn": {
        const session = sessions.get(event.sessionId);
        if (session) {
          if (event.state === "started") {
            session.activeTurnId = event.turnId;
            session.cancellingTurnId = null;
          } else if (session.activeTurnId === event.turnId) {
            session.activeTurnId = null;
            session.cancellingTurnId = null;
            wakePermissionWaiters(session);
          }
        }
        break;
      }
      case "session.permission": {
        const session = sessions.get(event.sessionId);
        if (session) {
          session.pendingPermissions.add(event.request.id);
        }
        break;
      }
      case "session.permission_resolved": {
        const session = sessions.get(event.sessionId);
        if (session) {
          session.pendingPermissions.delete(event.permissionId);
          wakePermissionWaiters(session);
        }
        break;
      }
      case "session.runtime_failed": {
        const session = sessions.get(event.sessionId);
        if (session) {
          session.failed = true;
          session.activeTurnId = null;
          session.cancellingTurnId = null;
          session.pendingPermissions.clear();
          wakePermissionWaiters(session);
        }
        break;
      }
      case "session.closed": {
        openingSessionIds.delete(event.sessionId);
        pendingOpenTransports.delete(event.sessionId);
        const session = sessions.get(event.sessionId);
        if (session) {
          session.closed = true;
          session.activeTurnId = null;
          session.cancellingTurnId = null;
          session.pendingPermissions.clear();
          wakePermissionWaiters(session);
          sessions.delete(event.sessionId);
        }
        break;
      }
    }

    emit(forwarded);
  });

  async function drainPendingPermissions(session: SessionState, capturedTurnId: string): Promise<void> {
    const shouldStop = () =>
      outerClosed ||
      session.closed ||
      session.failed ||
      session.activeTurnId !== capturedTurnId ||
      session.cancellingTurnId === capturedTurnId;

    await waitMacrotask();
    if (shouldStop()) return;

    const attempted = new Set<string>();
    for (let round = 0; round < PERMISSION_DRAIN_MAX_ROUNDS; round++) {
      const targetIds = [...session.pendingPermissions].filter((id) => !attempted.has(id));
      if (targetIds.length === 0) break;
      for (const id of targetIds) attempted.add(id);

      const targetSet = new Set(targetIds);
      const allSettled = () =>
        shouldStop() || [...targetSet].every((id) => !session.pendingPermissions.has(id));

      let resolveWaiter!: () => void;
      const waiterPromise = new Promise<void>((resolve) => {
        resolveWaiter = resolve;
      });
      const check = () => {
        if (allSettled()) resolveWaiter();
      };
      session.permissionWaiters.add(check);

      let timeout: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, PERMISSION_DRAIN_TIMEOUT_MS);
        timeout.unref?.();
      });

      try {
        await Promise.all(
          targetIds.map(async (permissionId) => {
            try {
              await innerConnection.send({
                type: "session.permission",
                sessionId: session.sessionId,
                permissionId,
                response: {
                  behavior: "deny",
                  message: DENY_PERMISSION_MESSAGE,
                },
              });
            } catch {
              targetSet.delete(permissionId);
              check();
            }
          }),
        );
        check();
        if (!allSettled()) {
          await Promise.race([waiterPromise, timeoutPromise]);
        }
      } finally {
        if (timeout) clearTimeout(timeout);
        session.permissionWaiters.delete(check);
      }

      if (shouldStop()) return;
      const hasNew = [...session.pendingPermissions].some((id) => !attempted.has(id));
      if (!hasNew) break;
    }
  }

  async function executeSteer(
    session: SessionState,
    input: Extract<ProviderInput, { type: "session.prompt" }>,
  ): Promise<void> {
    const emitFailed = (error: ProviderError) => {
      if (outerClosed || session.closed) return;
      emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: { type: "failed", error },
      });
    };

    if (outerClosed || session.closed) return;
    if (session.failed) {
      emitFailed({ message: "Session runtime has failed" });
      return;
    }
    if (!session.nativeSessionId || !session.transport) {
      emitFailed({ message: "Session is not ready for mid-turn steer" });
      return;
    }
    if (!session.activeTurnId) {
      emitFailed({ message: "No active turn to steer" });
      return;
    }
    if (session.cancellingTurnId === session.activeTurnId) {
      emitFailed({ message: "Active turn is being cancelled" });
      return;
    }
    if (input.prompt.input.type !== "message") {
      emitFailed({ message: "Commands cannot be sent as mid-turn steer" });
      return;
    }

    const { blocks, textParts } = convertContentToAcpBlocks(input.prompt.input.content);
    if (blocks.length === 0) {
      emitFailed({ message: "Cannot steer with empty content" });
      return;
    }

    const capturedTurnId = session.activeTurnId;
    let rpcResult: unknown;
    try {
      rpcResult = await session.transport.requestSteer(session.nativeSessionId, blocks);
    } catch (error) {
      emitFailed(mapSteerError(error));
      return;
    }

    if (!isAcceptedSteerResult(rpcResult)) {
      emitFailed({ message: "DSH did not accept the mid-turn steer request" });
      return;
    }

    if (outerClosed || session.closed) return;
    if (
      session.failed ||
      session.activeTurnId !== capturedTurnId ||
      session.cancellingTurnId === capturedTurnId
    ) {
      emitFailed({ message: "Active turn changed before steer could be confirmed" });
      return;
    }

    // Step A: record the steered user message on the timeline.
    emit({
      type: "timeline.item",
      sessionId: input.sessionId,
      item: {
        type: "user_message",
        id: input.prompt.clientMessageId,
        text: textParts.join("\n"),
        clientMessageId: input.prompt.clientMessageId,
      },
    });

    // Step B: drain pending approvals when requested and supported.
    if (input.prompt.clearPendingPermissions === true && session.capabilities.includes("permission")) {
      await drainPendingPermissions(session, capturedTurnId);
    }

    // Step C: confirm the steer result.
    if (outerClosed || session.closed) return;
    emit({
      type: "session.prompt_result",
      sessionId: input.sessionId,
      clientMessageId: input.prompt.clientMessageId,
      result: { type: "steer", turnId: capturedTurnId },
    });
  }

  return {
    version: innerConnection.version,
    get capabilities() {
      return connectionCapabilities;
    },
    async send(rawInput) {
      if (outerClosed) {
        throw new Error("DSH provider connection is closed");
      }
      const input = parseProviderInput(rawInput);

      switch (input.type) {
        case "request.cancel": {
          requireProviderCapabilities(connectionCapabilities, input);
          if (queuedLaunchRequestIds.has(input.requestId)) {
            canceledRequestIds.add(input.requestId);
            return;
          }
          await innerConnection.send(input);
          return;
        }
        case "catalog":
        case "sessions": {
          requireProviderCapabilities(connectionCapabilities, input);
          queuedLaunchRequestIds.add(input.requestId);
          let release: (() => void) | undefined;
          try {
            release = await acquireLaunchGate();
            queuedLaunchRequestIds.delete(input.requestId);
            if (canceledRequestIds.delete(input.requestId)) {
              return;
            }
            if (outerClosed) {
              throw new Error("DSH provider connection is closed");
            }
            await runWithLaunch(
              {
                kind: input.type,
                cwd: input.cwd,
              },
              () => innerConnection.send(input),
            );
          } finally {
            queuedLaunchRequestIds.delete(input.requestId);
            canceledRequestIds.delete(input.requestId);
            release?.();
          }
          return;
        }
        case "session.open": {
          if (sessions.has(input.sessionId) || openingSessionIds.has(input.sessionId)) {
            throw new Error(`Session already exists: ${input.sessionId}`);
          }
          requireProviderCapabilities(connectionCapabilities, input);

          openingSessionIds.add(input.sessionId);
          openRequestToSessionId.set(input.requestId, input.sessionId);
          sessions.set(input.sessionId, {
            sessionId: input.sessionId,
            transport: null,
            capabilities: [],
            nativeSessionId: null,
            ready: false,
            closed: false,
            failed: false,
            activeTurnId: null,
            cancellingTurnId: null,
            pendingPermissions: new Set(),
            permissionWaiters: new Set(),
            steerLane: Promise.resolve(),
          });

          const { wrap, ...configWithoutWrap } = input.config;
          const forwarded: ProviderInput = {
            ...input,
            config: configWithoutWrap,
          };

          let release: (() => void) | undefined;
          try {
            release = await acquireLaunchGate();
            if (outerClosed) {
              cleanupFailedOpen(input.sessionId, input.requestId);
              throw new Error("DSH provider connection is closed");
            }
            await runWithLaunch(
              {
                kind: "session.open",
                sessionId: input.sessionId,
                cwd: input.config.cwd,
                env: input.config.env,
                wrap,
              },
              () => innerConnection.send(forwarded),
            );
          } catch (error) {
            cleanupFailedOpen(input.sessionId, input.requestId);
            throw error;
          } finally {
            release?.();
          }
          return;
        }
        case "session.interrupt": {
          await innerConnection.send(input);
          const session = sessions.get(input.sessionId);
          if (session && session.activeTurnId !== null) {
            session.cancellingTurnId = session.activeTurnId;
            wakePermissionWaiters(session);
          }
          return;
        }
        case "session.prompt": {
          if (input.prompt.delivery !== "steer") {
            await innerConnection.send(input);
            const session = sessions.get(input.sessionId);
            if (session && session.activeTurnId !== null) {
              session.cancellingTurnId = session.activeTurnId;
              wakePermissionWaiters(session);
            }
            return;
          }

          const session = sessions.get(input.sessionId);
          if (!session || !session.ready || session.closed) {
            throw new Error(`Unknown session: ${input.sessionId}`);
          }
          requireProviderCapabilities(session.capabilities, input);

          const task = session.steerLane.then(() => executeSteer(session, input));
          session.steerLane = task.catch(() => undefined);
          inFlightSteers.add(task);
          void task.finally(() => {
            inFlightSteers.delete(task);
          });
          return;
        }
        default: {
          await innerConnection.send(input);
        }
      }
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async close() {
      if (closePromise) return closePromise;
      outerClosed = true;
      closePromise = (async () => {
        const closedError = new Error("DSH provider connection is closed");
        for (const session of sessions.values()) {
          wakePermissionWaiters(session);
        }
        for (const rejectQueued of [...queuedLaunchRejectors]) {
          rejectQueued(closedError);
        }
        const pendingOpens = [...pendingOpenTransports.values()];
        pendingOpenTransports.clear();
        await Promise.allSettled(pendingOpens.map((transport) => transport.teardown(true)));
        await innerConnection.close();
        await Promise.allSettled([...inFlightSteers]);
        const remaining = [...activeTransports];
        activeTransports.clear();
        await Promise.allSettled(remaining.map((transport) => transport.teardown(true)));
        unsubscribe();
        listeners.clear();
      })();
      return closePromise;
    },
  };
}
