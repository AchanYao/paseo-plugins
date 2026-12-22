import { defineAttachmentSource, defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import {
  DEFAULT_DROP_BASE_URL,
  DEFAULT_DROP_ROOT,
  DEFAULT_KITS_ROOT,
  DEFAULT_MAX_BUNDLES,
  MAX_MAX_BUNDLES,
  MIN_MAX_BUNDLES,
} from "./settings.js";

export const STUDIO_SCREEN_ID = "studio";
export const STUDIO_SIDEBAR_ITEM_ID = "studio";
export const STUDIO_SETTINGS_ID = "studio-review";
export const STUDIO_ATTACHMENT_SOURCE_ID = "studio-deliverables";

export const STUDIO_TOOL_NAMES = [
  "studio_list_deliverables",
  "studio_build_review_card",
] as const;
export type StudioToolName = (typeof STUDIO_TOOL_NAMES)[number];

export const studioReviewSettings = defineSettings({
  id: STUDIO_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: z.object({
    dropRoot: z.string().default(DEFAULT_DROP_ROOT),
    kitsRoot: z.string().default(DEFAULT_KITS_ROOT),
    dropBaseUrl: z.string().default(DEFAULT_DROP_BASE_URL),
    maxBundles: z.number().int().min(MIN_MAX_BUNDLES).max(MAX_MAX_BUNDLES).default(DEFAULT_MAX_BUNDLES),
    enableAgentTools: z.boolean().default(true),
  }),
});

export type StudioSettingsValues = z.output<typeof studioReviewSettings.schema>;
export type SaveStudioSettings = (values: StudioSettingsValues, revision: string) => Promise<boolean>;

export const deliverableSourceSchema = z.enum(["drop", "kits"]);
export type DeliverableSource = z.infer<typeof deliverableSourceSchema>;

export const deliverableKindSchema = z.enum(["video", "cover", "carousel", "audio", "web", "bundle"]);
export type DeliverableKind = z.infer<typeof deliverableKindSchema>;

export const readinessBadgesSchema = z.object({
  mp4: z.boolean(),
  cover16x9: z.boolean(),
  cover3x4: z.boolean(),
  publishMd: z.boolean(),
  sha256: z.boolean(),
});
export type ReadinessBadges = z.infer<typeof readinessBadgesSchema>;

export const deliverableFileKindSchema = z.enum([
  "video",
  "image",
  "audio",
  "html",
  "markdown",
  "json",
  "subtitle",
  "checksum",
  "other",
]);
export type DeliverableFileKind = z.infer<typeof deliverableFileKindSchema>;

export const deliverableFileSchema = z.object({
  relativePath: z.string().min(1),
  name: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  mtimeIso: z.string(),
  kind: deliverableFileKindSchema,
  previewUrl: z.string().nullable(),
  sha256: z.string().nullable().optional(),
  sha256Status: z.enum(["computed", "verified", "mismatch", "skipped-too-large", "unverified"]).optional(),
});
export type DeliverableFile = z.infer<typeof deliverableFileSchema>;

export const timelineActSummarySchema = z.object({
  id: z.string().min(1),
  startSec: z.number().nonnegative(),
  endSec: z.number().nonnegative(),
  durationSec: z.number().nonnegative(),
  lineCount: z.number().int().nonnegative(),
});
export type TimelineActSummary = z.infer<typeof timelineActSummarySchema>;

export const timelineSummarySchema = z.object({
  sourceFile: z.string().min(1),
  totalDurationSec: z.number().nonnegative(),
  engine: z.string().nullable(),
  voice: z.string().nullable(),
  lufsTarget: z.number().nullable(),
  sampleRate: z.number().int().positive().nullable(),
  actCount: z.number().int().nonnegative(),
  acts: z.array(timelineActSummarySchema),
});
export type TimelineSummary = z.infer<typeof timelineSummarySchema>;

export const deliverableSummarySchema = z.object({
  bundleId: z.string().min(1).max(320),
  source: deliverableSourceSchema,
  relativePath: z.string().min(1).max(300),
  slug: z.string().min(1).max(160),
  title: z.string().min(1).max(200),
  kind: deliverableKindSchema,
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  updatedAt: z.string(),
  previewUrl: z.string().nullable(),
  readiness: readinessBadgesSchema,
  hasTimeline: z.boolean(),
  durationSec: z.number().nonnegative().nullable(),
});
export type DeliverableSummary = z.infer<typeof deliverableSummarySchema>;

export const deliverableDetailSchema = deliverableSummarySchema.extend({
  files: z.array(deliverableFileSchema),
  timeline: timelineSummarySchema.nullable(),
  publishExcerpt: z.string().nullable(),
  publishTruncated: z.boolean(),
  primaryVideoUrl: z.string().nullable(),
  primaryAudioUrl: z.string().nullable(),
  cover16x9Url: z.string().nullable(),
  cover3x4Url: z.string().nullable(),
  compareImageUrls: z.array(
    z.object({
      label: z.string(),
      relativePath: z.string(),
      url: z.string(),
    }),
  ),
  sha256ManifestFile: z.string().nullable(),
  sha256CheckedCount: z.number().int().nonnegative(),
  sha256MismatchCount: z.number().int().nonnegative(),
});
export type DeliverableDetail = z.infer<typeof deliverableDetailSchema>;

export const rootStatusSchema = z.object({
  source: deliverableSourceSchema,
  configured: z.string(),
  resolvedPath: z.string().nullable(),
  exists: z.boolean(),
  error: z.string().nullable(),
});
export type RootStatus = z.infer<typeof rootStatusSchema>;

export const studioListDeliverablesRpc = defineRpc({
  name: "studio.deliverables.list",
  input: z.object({
    source: z.enum(["all", "drop", "kits"]).optional(),
    forceRefresh: z.boolean().optional(),
  }),
  output: z.object({
    deliverables: z.array(deliverableSummarySchema),
    roots: z.array(rootStatusSchema),
    dropBaseUrl: z.string(),
    maxBundles: z.number().int().positive(),
    scannedAt: z.string(),
    settingsError: z.string().nullable(),
  }),
});

export const studioInspectDeliverableRpc = defineRpc({
  name: "studio.deliverables.inspect",
  input: z.object({
    bundleId: z.string().min(1).max(320),
    verifySha256: z.boolean().optional(),
  }),
  output: z.object({
    found: z.boolean(),
    detail: deliverableDetailSchema.nullable(),
    error: z.string().nullable(),
  }),
});

export const studioRootsInfoRpc = defineRpc({
  name: "studio.roots.info",
  input: z.object({}),
  output: z.object({
    roots: z.array(rootStatusSchema),
    dropBaseUrl: z.string(),
    maxBundles: z.number().int().positive(),
    settingsError: z.string().nullable(),
  }),
});

export const studioAttachmentItemSchema = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  url: z.url(),
  text: z.string(),
  resourceType: z.string(),
});
export type StudioAttachmentItem = z.infer<typeof studioAttachmentItemSchema>;

export const studioSearchAttachmentsRpc = defineRpc({
  name: "studio.attachments.search",
  input: z.object({
    query: z.string().max(200),
  }),
  output: z.object({
    items: z.array(studioAttachmentItemSchema),
  }),
});

export const studioAttachmentSource = defineAttachmentSource({
  id: STUDIO_ATTACHMENT_SOURCE_ID,
  title: "Studio Deliverables",
  icon: "Film",
  pickerTitle: "Attach Studio Deliverable",
  searchPlaceholder: "Search staged drops or kits by title or slug",
  search: studioSearchAttachmentsRpc,
});
