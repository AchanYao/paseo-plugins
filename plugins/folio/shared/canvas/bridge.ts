import { z } from "zod";
import {
  ASSET_CHUNK_MAX_BASE64_CHARS,
  annotationRectSchema,
  annotationTargetSchema,
  assetIdSchema,
  canvasAssetMimeTypeSchema,
  canvasModeSchema,
  decisionChoiceSchema,
} from "./contract.js";

export const sandboxThemeTokensSchema = z.object({
  surface0: z.string(),
  surface1: z.string(),
  surface2: z.string(),
  border: z.string(),
  foreground: z.string(),
  foregroundMuted: z.string(),
  accent: z.string(),
  accentForeground: z.string(),
  statusSuccess: z.string(),
  statusWarning: z.string(),
  statusDanger: z.string(),
});
export type SandboxThemeTokens = z.infer<typeof sandboxThemeTokensSchema>;

export const sandboxBadgeItemSchema = z.object({
  id: z.string(),
  number: z.number().int().positive(),
  status: z.enum(["open", "resolved"]),
  kind: z.enum(["semantic", "dom", "box"]),
  label: z.string(),
  semanticId: z.string().optional(),
  selector: z.string().optional(),
  timecodeLabel: z.string().optional(),
  tag: z.string().optional(),
  decisionOptionId: z.string().optional(),
  rect: annotationRectSchema,
});
export type SandboxBadgeItem = z.infer<typeof sandboxBadgeItemSchema>;

export const sandboxToHostMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("canvas:ready"),
  }),
  z.object({
    type: z.literal("canvas:media-state"),
    hasMedia: z.boolean(),
    mediaCount: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal("canvas:select"),
    target: annotationTargetSchema,
    timecodeSec: z.number().finite().min(0).max(86_400 * 7).optional(),
    timecodeLabel: z.string().trim().min(1).max(32).optional(),
    decisionChoice: decisionChoiceSchema.optional(),
  }),
  z.object({
    type: z.literal("canvas:decision-select"),
    target: annotationTargetSchema,
    decisionChoice: decisionChoiceSchema,
  }),
  z.object({
    type: z.literal("canvas:badge-click"),
    annotationId: z.string().min(1),
  }),
  z.object({
    type: z.literal("canvas:asset-error"),
    assetId: assetIdSchema,
    message: z.string().max(400),
  }),
  z.object({
    type: z.literal("canvas:error"),
    message: z.string().max(1000),
  }),
]);
export type SandboxToHostMessage = z.infer<typeof sandboxToHostMessageSchema>;

export const hostToSandboxMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("canvas:sync"),
    mode: canvasModeSchema,
    theme: sandboxThemeTokensSchema,
    annotations: z.array(sandboxBadgeItemSchema),
    selectedAnnotationId: z.string().nullable(),
    draftRect: annotationRectSchema.nullable(),
    viewportWidth: z.number().int().positive().nullable(),
  }),
  z.object({
    type: z.literal("canvas:scroll-to"),
    annotationId: z.string().min(1),
    timecodeSec: z.number().finite().min(0).max(86_400 * 7).optional(),
  }),
  z.object({
    type: z.literal("canvas:pin-timecode"),
  }),
  z.object({
    type: z.literal("canvas:clear-draft"),
  }),
  z.object({
    type: z.literal("canvas:asset-chunk"),
    assetId: assetIdSchema,
    mimeType: canvasAssetMimeTypeSchema,
    chunkIndex: z.number().int().min(0).max(63),
    totalChunks: z.number().int().min(1).max(64),
    dataBase64: z.string().max(ASSET_CHUNK_MAX_BASE64_CHARS),
  }),
]);
export type HostToSandboxMessage = z.infer<typeof hostToSandboxMessageSchema>;

export function parseSandboxMessage(
  raw: unknown,
  frameId: string,
): { ok: true; message: SandboxToHostMessage } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || !("frameId" in raw) || raw.frameId !== frameId) {
    return { ok: false, error: "Message is not from the current Canvas document" };
  }
  const parsed = sandboxToHostMessageSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid sandbox message" };
  }
  return { ok: true, message: parsed.data };
}
