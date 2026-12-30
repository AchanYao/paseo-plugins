import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const folioCanvasSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  enableAgentTools: z.boolean(),
  allowFolioStageAgents: z.boolean(),
  storageDir: z.string(),
});
export type FolioCanvasSettings = z.output<typeof folioCanvasSettingsSchema>;
export const DEFAULT_FOLIO_CANVAS_SETTINGS: Readonly<FolioCanvasSettings> = Object.freeze({
  enabled: true, enableAgentTools: true, allowFolioStageAgents: true, storageDir: "",
});

export const canvasStorageGenerationSchema = z.string().min(1).max(160);
const platform = z.enum(["win32", "posix"]);
const canvasStateSchema = folioCanvasSettingsSchema.extend({
  state: z.enum(["ready", "disabled", "invalid", "unavailable"]),
  storageRoot: z.string().nullable(),
  defaultBaseDir: z.string(),
  isCustom: z.boolean(),
  storageError: z.string().nullable(),
  invalidSettings: z.literal(true).optional(),
  hostPlatform: platform,
  storageGeneration: canvasStorageGenerationSchema,
});
export type CanvasState = z.output<typeof canvasStateSchema>;

export const folioCanvasStateSub = defineSubscription({
  name: "folio.canvas_state",
  input: z.object({}),
  event: canvasStateSchema,
});

export const canvasStorageValidateRpc = defineRpc({
  name: "canvas.storage.validate",
  input: z.object({ candidateStorageDir: z.string() }),
  output: z.object({
    ok: z.boolean(), normalized: z.string(), resolvedRoot: z.string().nullable(),
    error: z.string().nullable(), activeBaseDir: z.string().nullable(),
    isCustom: z.boolean(), hostPlatform: platform,
  }),
});
