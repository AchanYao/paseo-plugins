import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const CANVAS_SETTINGS_ID = "canvas" as const;
export const CANVAS_HANDOFF_PROTOCOL_VERSION = 1 as const;
export const CANVAS_HANDOFF_KIND = "legacy-canvas-handoff" as const;
export const CANVAS_CHALLENGE_KIND = "canvas-takeover-challenge" as const;
export const CANVAS_TAKEOVER_DIR = ".migration" as const;
export const CANVAS_HANDOFF_FILE = "legacy-canvas-handoff.v1.json" as const;
export const CANVAS_TAKEOVER_CHALLENGE_FILE = "canvas-takeover.challenge.v1.json" as const;
export const CANVAS_OPERATOR_CHECK_COMMAND = "paseo plugin ls canvas" as const;
export const CANVAS_HANDOFF_MAX_BYTES = 16 * 1024;
export const CANVAS_CHALLENGE_MAX_BYTES = 16 * 1024;
export const CANVAS_CHALLENGE_ID_REGEX = /^[A-Za-z0-9_-]{16,80}$/;

/**
 * Transition package only: reads its own legacy settings through the public SDK.
 * It never registers canvas tools, hooks, RPCs, commands, panels or storage writers.
 */
export const canvasSettings = defineSettings({
  id: CANVAS_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: z.object({
    enableAgentTools: z.boolean().default(true),
    allowFolioStageAgents: z.boolean().default(true),
    storageDir: z.string().default(""),
  }),
});

export type CanvasSettingsValues = z.output<typeof canvasSettings.schema>;
