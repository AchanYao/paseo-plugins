/**
 * Opt in to live assistant chunks on every ACP session activation. Only a
 * non-blank appended prompt changes DSH's own prompt.
 */
export function dshSessionOpenMetadata(systemPrompt: string | undefined) {
  const metadata: { streamAssistantChunks: true; appendSystemPrompt?: string } = {
    streamAssistantChunks: true,
  };
  if (typeof systemPrompt === "string" && systemPrompt.trim().length > 0) {
    metadata.appendSystemPrompt = systemPrompt;
  }
  return { metadata };
}