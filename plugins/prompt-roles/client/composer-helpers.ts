import type { PluginComposer } from "@getpaseo/plugin/client";
import {
  PROMPT_ROLES_ATTACHMENT_SOURCE_ID,
  PROMPT_ROLES_METADATA_KEY,
  type PromptTemplate,
  type RolePreset,
} from "../shared/contract.js";
import {
  buildPromptAttachmentItem,
  buildRoleAttachmentItem,
  renderPromptTemplate,
} from "../shared/template.js";

export function pickTargetComposer(
  agentComposers: readonly PluginComposer[],
  focusedComposers: readonly PluginComposer[],
): PluginComposer | null {
  return agentComposers[0] ?? focusedComposers[0] ?? null;
}

export async function insertPromptIntoComposer(
  composer: PluginComposer,
  prompt: PromptTemplate,
  values: Readonly<Record<string, string | undefined>>,
  mode: "insert" | "replace" = "insert",
): Promise<{ text: string; missingVariables: string[] }> {
  const rendered = renderPromptTemplate(prompt.body, values, {
    defaultValues: prompt.defaultValues,
  });
  if (mode === "replace") {
    composer.setPrompt(rendered.text);
  } else {
    composer.insertText(rendered.text);
  }
  await composer.focus().catch(() => undefined);
  return {
    text: rendered.text,
    missingVariables: rendered.missingVariables,
  };
}

export async function attachPromptToComposer(
  composer: PluginComposer,
  prompt: PromptTemplate,
  values: Readonly<Record<string, string | undefined>>,
): Promise<{ text: string; missingVariables: string[] }> {
  const rendered = renderPromptTemplate(prompt.body, values, {
    defaultValues: prompt.defaultValues,
  });
  const item = buildPromptAttachmentItem(prompt, rendered.text);
  composer.addAttachment({
    sourceId: PROMPT_ROLES_ATTACHMENT_SOURCE_ID,
    item,
  });
  await composer.focus().catch(() => undefined);
  return {
    text: rendered.text,
    missingVariables: rendered.missingVariables,
  };
}

export async function attachRoleToComposer(
  composer: PluginComposer,
  role: RolePreset,
): Promise<void> {
  const item = buildRoleAttachmentItem(role);
  composer.addAttachment({
    sourceId: PROMPT_ROLES_ATTACHMENT_SOURCE_ID,
    item,
  });
  await composer.focus().catch(() => undefined);
}

export async function syncRoleMetadataToComposer(
  composer: PluginComposer | null,
  roleId: string | null,
): Promise<void> {
  if (!composer) return;
  await composer
    .setMetadata({
      [PROMPT_ROLES_METADATA_KEY]: roleId,
    })
    .catch(() => undefined);
}
