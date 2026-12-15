import { runAcpProvider, type AcpConnector, type AcpTransformer } from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { dshStatus, inspectDshInstallation } from "./diagnostics.js";
import { enrichDshCatalog, enrichDshModes } from "./modes.js";
import { appendSystemPromptMetadata } from "./session.js";
import { configureDshThinking, normalizeDshCatalog, normalizeDshConfigState } from "./thinking.js";
import { dshToolCall } from "./tool-call.js";

export const DSH_PROVIDER_ID = "dsh";
export const DSH_COMMAND: readonly [string, ...string[]] = ["dsh", "--profile", "acp"];
const DSH_DESCRIPTION = "DeepSeek harness with its headless ACP profile.";

/**
 * The ACP shim already owns the process, sessions, prompts, permissions, and
 * persistence. These transformers add only what DSH needs beyond ACP: the
 * appended prompt metadata, Paseo metadata for its three permission presets,
 * and readable tool rows for its generic `other` tool calls.
 */
const dshTransformer: AcpTransformer = {
  sessionOpen: ({ systemPrompt }) => appendSystemPromptMetadata(systemPrompt),
  discover: (catalog) => normalizeDshCatalog(enrichDshCatalog(catalog)),
  config: (state) => normalizeDshConfigState({ ...state, modes: enrichDshModes(state.modes) }),
  configure: (change, context) => configureDshThinking(change, context),
  toolCall: (call) => dshToolCall(call),
};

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
    transformers: [dshTransformer] as const,
  };
  const base = options.connector
    ? runAcpProvider({ ...shared, connector: options.connector })
    : runAcpProvider({ ...shared, command: options.command ?? DSH_COMMAND });
  return {
    ...base,
    status: dshStatus,
    installation: { inspect: inspectDshInstallation },
  };
}