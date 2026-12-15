/**
 * DSH reads an appended system prompt from `_meta.appendSystemPrompt` on
 * `session/new` and `session/load`, and ignores a missing, null, or blank value.
 * Sending nothing therefore keeps DSH's own prompt untouched.
 */
export function appendSystemPromptMetadata(
  systemPrompt: string | undefined,
): { metadata: Record<string, string> } | Record<string, never> {
  if (typeof systemPrompt !== "string" || systemPrompt.trim().length === 0) return {};
  return { metadata: { appendSystemPrompt: systemPrompt } };
}