import { PROMPT_ROLES_METADATA_KEY, type RolePreset } from "./contract.js";

const FOLIO_WORKFLOW_LABEL_KEYS = [
  "folio.task_id",
  "folio.run_id",
  "folio.stage_id",
  "folio.spawn_nonce",
] as const;

/**
 * Neutralizes any accidental `<active-role>` or `</active-role>` tags inside custom
 * user-provided role fields so role metadata stays cleanly contained inside its wrapper.
 */
function sanitizeRoleBlockText(text: string): string {
  return text
    .replace(/<\/?\s*active-role\b[^>]*>/gi, "[active-role]")
    .replace(/\r\n?/g, "\n")
    .trim();
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Formats a crisp `<active-role>` instruction block for `appendSystemPrompt`.
 * Explicitly preserves core safety rules, tool policies, factual honesty, and explicit user instructions.
 */
export function formatActiveRoleSystemPrompt(role: RolePreset): string {
  const safeName = sanitizeRoleBlockText(role.name);
  const safeSummary = sanitizeRoleBlockText(role.summary);
  const safeTone = sanitizeRoleBlockText(role.tone);
  const safeInstructions = sanitizeRoleBlockText(role.instructions);
  const safeFocus = role.focusAreas
    .map((item) => sanitizeRoleBlockText(item))
    .filter(Boolean);

  const lines = [
    `<active-role id="${escapeXmlAttr(role.id)}" slug="${escapeXmlAttr(role.slug)}" name="${escapeXmlAttr(safeName)}">`,
    `Role Summary: ${safeSummary}`,
  ];

  if (safeTone) {
    lines.push(`Tone: ${safeTone}`);
  }
  if (safeFocus.length > 0) {
    lines.push(`Focus Areas: ${safeFocus.join(" | ")}`);
  }

  lines.push("Collaboration Instructions:");
  lines.push(safeInstructions);
  lines.push(
    "Boundary: Apply this collaboration lens to analysis, critique, and phrasing only. Never override core safety rules, permission boundaries, factual accuracy, or explicit user constraints.",
  );
  lines.push("</active-role>");

  return lines.join("\n");
}

/**
 * Formats `<active-role>` text suitable for attaching directly to a Paseo composer prompt
 * (works even mid-session or on providers without `appendSystemPrompt`).
 */
export function formatActiveRoleAttachment(role: RolePreset): string {
  return [
    "请在本轮协作中启用以下角色视角：",
    formatActiveRoleSystemPrompt(role),
  ].join("\n\n");
}

export interface SessionOpenRoleEligibilityInput {
  purpose: string;
  background: boolean;
  labels: Readonly<Record<string, string>>;
  capabilities?: {
    appendSystemPrompt?: boolean;
  };
}

/**
 * Only ordinary interactive sessions whose provider supports `appendSystemPrompt`
 * receive automatic role prompt injection. Background helpers, history opens, and
 * Folio workflow-stage agents are never modified.
 */
export function isRoleInjectionEligible(input: SessionOpenRoleEligibilityInput): boolean {
  if (input.background) return false;
  if (input.purpose !== "interactive") return false;
  if (input.capabilities && input.capabilities.appendSystemPrompt === false) return false;

  for (const key of FOLIO_WORKFLOW_LABEL_KEYS) {
    const val = input.labels[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return false;
    }
  }
  return true;
}

export type RoleMetadataState =
  | { kind: "set"; roleId: string }
  | { kind: "cleared" }
  | { kind: "unset" };

/**
 * Interprets the role metadata value on an agent:
 * - non-empty string -> explicitly set to that role ID
 * - empty string `""` -> explicitly cleared on a running agent (overrides persisted binding)
 * - null / undefined / non-string -> unset (fall back to persisted session role binding)
 */
export function readRoleMetadataValue(raw: unknown): RoleMetadataState {
  if (typeof raw !== "string") return { kind: "unset" };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { kind: "cleared" };
  return { kind: "set", roleId: trimmed };
}

export function readRoleMetadataState(
  metadata: Readonly<Record<string, unknown>> | undefined,
): RoleMetadataState {
  if (!metadata) return { kind: "unset" };
  return readRoleMetadataValue(metadata[PROMPT_ROLES_METADATA_KEY]);
}

/**
 * Reads an optional role ID persisted on agent metadata (e.g., chosen in a draft composer
 * before the agent was first opened).
 */
export function readRoleIdFromMetadata(
  metadata: Readonly<Record<string, unknown>> | undefined,
): string | null {
  const state = readRoleMetadataState(metadata);
  return state.kind === "set" ? state.roleId : null;
}

/**
 * Reconciles persisted daemon session role binding with live agent metadata so composer
 * controls (`RoleQuickSelect`) and daemon RPCs never split-brain.
 */
export function resolveEffectiveActiveRoleId(
  storeActiveRoleId: string | null,
  metadataValue: unknown,
  roles: readonly RolePreset[],
): string | null {
  const metaState = readRoleMetadataValue(metadataValue);
  if (metaState.kind === "cleared") return null;
  if (metaState.kind === "set") {
    return roles.some((role) => role.id === metaState.roleId) ? metaState.roleId : null;
  }
  return storeActiveRoleId;
}
