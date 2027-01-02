export const DSH_STEER_METHOD = "_dsh/session/steer";
export const DSH_STEER_VERSION = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse DSH's v1 mid-turn steer advertisement from ACP `initialize`
 * `agentCapabilities._meta`. Any missing, non-object, or mismatched value
 * degrades safely to `null`.
 */
export function parseDshSteerMethod(agentMetadata: unknown): typeof DSH_STEER_METHOD | null {
  if (!isRecord(agentMetadata)) return null;
  const dsh = agentMetadata.dsh;
  if (!isRecord(dsh)) return null;
  const steer = dsh.steer;
  if (!isRecord(steer)) return null;
  if (steer.version === DSH_STEER_VERSION && steer.method === DSH_STEER_METHOD) {
    return DSH_STEER_METHOD;
  }
  return null;
}

/**
 * Opt in to live assistant chunks on every ACP session activation. Only a
 * non-blank appended prompt changes DSH's own prompt, and `promptSteer: true`
 * is emitted only when both Paseo and this DSH session negotiate v1 steer.
 */
export function dshSessionOpenMetadata(
  systemPrompt: string | undefined,
  options?: { promptSteer?: boolean },
) {
  const metadata: {
    streamAssistantChunks: true;
    appendSystemPrompt?: string;
    promptSteer?: true;
  } = {
    streamAssistantChunks: true,
  };
  if (typeof systemPrompt === "string" && systemPrompt.trim().length > 0) {
    metadata.appendSystemPrompt = systemPrompt;
  }
  if (options?.promptSteer === true) {
    metadata.promptSteer = true;
  }
  return { metadata };
}
