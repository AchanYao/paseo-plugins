import { runAcpProvider, type AcpConnector, type AcpTransformer } from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { dshStatus, inspectDshInstallation } from "./diagnostics.js";
import { enrichDshCatalog, enrichDshModes } from "./modes.js";
import { dshSessionOpenMetadata } from "./session.js";
import { connectDshProviderConnection } from "./steer-connection.js";
import { configureDshThinking, normalizeDshCatalog, normalizeDshConfigState } from "./thinking.js";
import { dshToolCall } from "./tool-call.js";

export const DSH_PROVIDER_ID = "dsh";
export const DSH_COMMAND: readonly [string, ...string[]] = ["dsh", "--profile", "acp"];
const DSH_DESCRIPTION = "DeepSeek harness with its headless ACP profile.";

/**
 * The ACP shim already owns standard sessions, prompts, permissions, and
 * persistence. These transformers add DSH's session-open metadata (including
 * optional v1 mid-turn steer opt-in), Paseo metadata for its three permission
 * presets, and readable tool rows for its generic `other` tool calls.
 */
function createDshTransformer(
  isPromptSteerEnabled: (agentMetadata: unknown) => boolean,
): AcpTransformer {
  return {
    sessionOpen: ({ systemPrompt, agentMetadata }) =>
      dshSessionOpenMetadata(systemPrompt, {
        promptSteer: isPromptSteerEnabled(agentMetadata),
      }),
    discover: (catalog) => normalizeDshCatalog(enrichDshCatalog(catalog)),
    config: (state) => normalizeDshConfigState({ ...state, modes: enrichDshModes(state.modes) }),
    configure: (change, context) => configureDshThinking(change, context),
    toolCall: (call) => dshToolCall(call),
  };
}

export interface DshProviderOptions {
  /** Defaults to the packaged `dsh --profile acp`; a host may override it in Paseo. */
  command?: readonly [string, ...string[]];
  /** Test seam: drive the shim over an in-memory ACP stream instead of spawning DSH. */
  connector?: AcpConnector;
}

export function createDshProvider(options: DshProviderOptions = {}): ProviderRegistration {
  const shared = {
    id: DSH_PROVIDER_ID,
    label: "DSH",
    description: DSH_DESCRIPTION,
    icon: "icon.svg",
  };
  const command = options.command ?? DSH_COMMAND;
  const base = options.connector
    ? runAcpProvider({
        ...shared,
        transformers: [createDshTransformer(() => false)],
        connector: options.connector,
      })
    : runAcpProvider({
        ...shared,
        transformers: [createDshTransformer(() => false)],
        command,
      });

  return {
    ...base,
    connect: (request) =>
      connectDshProviderConnection(
        options.connector
          ? {
              ...shared,
              connector: options.connector,
              createTransformer: createDshTransformer,
            }
          : {
              ...shared,
              command,
              createTransformer: createDshTransformer,
            },
        request,
      ),
    status: dshStatus,
    installation: { inspect: inspectDshInstallation },
  };
}
