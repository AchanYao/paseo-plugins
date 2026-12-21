import { z } from "zod";
import { annotationRectSchema, annotationTargetSchema, canvasModeSchema } from "./contract.js";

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
  rect: annotationRectSchema,
});
export type SandboxBadgeItem = z.infer<typeof sandboxBadgeItemSchema>;

export const sandboxToHostMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("canvas:ready"),
  }),
  z.object({
    type: z.literal("canvas:select"),
    target: annotationTargetSchema,
  }),
  z.object({
    type: z.literal("canvas:badge-click"),
    annotationId: z.string().min(1),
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
  }),
  z.object({
    type: z.literal("canvas:clear-draft"),
  }),
]);
export type HostToSandboxMessage = z.infer<typeof hostToSandboxMessageSchema>;

export function parseSandboxMessage(
  raw: unknown,
): { ok: true; message: SandboxToHostMessage } | { ok: false; error: string } {
  const parsed = sandboxToHostMessageSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid sandbox message" };
  }
  return { ok: true, message: parsed.data };
}
