import { defineAttachmentSource, defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const VISUAL_LENS_PANEL_ID = "visual-lens";
export const VISUAL_LENS_EXPLORER_PANEL_ID = "visual-lens-live";
export const VISUAL_LENS_EXPLORER_QUALIFIED_PANEL_ID = "visual-lens/visual-lens-live";
export const VISUAL_LENS_CANVAS_PANEL_ID = "visual-lens-canvas";
export const VISUAL_LENS_ATTACHMENT_SOURCE_ID = "visual-lens-patch";
export const VISUAL_LENS_HEADER_TOGGLE_ID = "visual-lens-header-toggle";
export const VISUAL_LENS_CHAT_FOOTER_ID = "visual-lens-chat-footer";
export const VISUAL_LENS_TOOL_PILL_ID = "visual-lens-tools-pill";
export const VISUAL_LENS_TOOL_TIMELINE_KIND = "visual-lens-tool-call";
export const VISUAL_LENS_TOOL_TIMELINE_VERSION = 1;

export const visualLensTabSchema = z.enum(["patch", "diagrams", "tools"]);
export type VisualLensTab = z.infer<typeof visualLensTabSchema>;

export const diffSourceModeSchema = z.enum(["auto", "git", "staged", "turns"]);
export type DiffSourceMode = z.infer<typeof diffSourceModeSchema>;

export const activeDiffSourceSchema = z.enum(["git", "staged", "turns"]);
export type ActiveDiffSource = z.infer<typeof activeDiffSourceSchema>;

export const visualLensPanelParamsSchema = z.object({
  tab: visualLensTabSchema.optional(),
  diagramId: z.string().max(120).optional(),
  filePath: z.string().max(500).optional(),
});
export type VisualLensPanelParams = z.infer<typeof visualLensPanelParamsSchema>;

export const visualLensExplorerPanelParamsSchema = z.object({
  tab: visualLensTabSchema.optional(),
});
export type VisualLensExplorerPanelParams = z.infer<typeof visualLensExplorerPanelParamsSchema>;

export const visualLensCanvasPanelParamsSchema = z.object({
  agentId: z.string().min(1).max(200),
  diagramId: z.string().max(120).optional(),
});
export type VisualLensCanvasPanelParams = z.infer<typeof visualLensCanvasPanelParamsSchema>;

export const diffLineSchema = z.object({
  kind: z.enum(["context", "add", "del", "meta"]),
  content: z.string(),
  oldLineNumber: z.number().int().nullable(),
  newLineNumber: z.number().int().nullable(),
});

export const diffHunkSchema = z.object({
  id: z.string(),
  header: z.string(),
  contextLabel: z.string(),
  oldStart: z.number().int().nonnegative(),
  oldLines: z.number().int().nonnegative(),
  newStart: z.number().int().nonnegative(),
  newLines: z.number().int().nonnegative(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  lines: z.array(diffLineSchema),
  truncatedLines: z.number().int().nonnegative(),
});

export const diffFileEntrySchema = z.object({
  id: z.string(),
  oldPath: z.string(),
  newPath: z.string(),
  displayPath: z.string(),
  status: z.enum(["added", "modified", "deleted", "renamed", "binary"]),
  isBinary: z.boolean(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  hunks: z.array(diffHunkSchema),
  truncatedHunks: z.number().int().nonnegative(),
});

export const parsedUnifiedDiffSchema = z.object({
  files: z.array(diffFileEntrySchema),
  totalFiles: z.number().int().nonnegative(),
  totalAdditions: z.number().int().nonnegative(),
  totalDeletions: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

export const diagramNodeSummarySchema = z.object({
  id: z.string(),
  label: z.string(),
  shape: z.enum(["rect", "round", "diamond", "circle", "actor"]),
});

export const diagramEdgeSummarySchema = z.object({
  from: z.string(),
  to: z.string(),
  label: z.string().optional(),
  dashed: z.boolean().optional(),
});

export const diagramStructureSummarySchema = z.object({
  diagramType: z.string(),
  direction: z.string().optional(),
  nodes: z.array(diagramNodeSummarySchema),
  edges: z.array(diagramEdgeSummarySchema),
  highlights: z.array(z.string()),
  warnings: z.array(z.string()),
});

export const extractedDiagramSchema = z.object({
  id: z.string(),
  kind: z.enum(["mermaid", "svg", "ascii"]),
  title: z.string(),
  source: z.string(),
  sanitizedSvg: z.string().optional(),
  messageIndex: z.number().int().nonnegative(),
  summary: diagramStructureSummarySchema,
});

export const toolLensCategorySchema = z.enum([
  "read",
  "edit",
  "test",
  "shell",
  "search",
  "fetch",
  "subagent",
  "mcp",
]);

export const toolLensToneSchema = z.enum(["neutral", "accent", "success", "warning", "danger"]);
export type ToolLensTone = z.infer<typeof toolLensToneSchema>;
export const toolCallStatusSchema = z.enum(["running", "completed", "failed", "canceled"]);

export const toolLensCallEntrySchema = z.object({
  callId: z.string(),
  category: toolLensCategorySchema,
  rawName: z.string(),
  title: z.string(),
  targetPath: z.string().optional(),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  status: toolCallStatusSchema,
  durationMs: z.number().nonnegative().optional(),
  isSlow: z.boolean(),
  errorMessage: z.string().optional(),
  rawInputPreview: z.string().optional(),
  rawOutputPreview: z.string().optional(),
});

export const toolLensPillSchema = z.object({
  id: z.string(),
  category: toolLensCategorySchema,
  label: z.string(),
  tone: toolLensToneSchema,
  count: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  runningCount: z.number().int().nonnegative(),
  slowCount: z.number().int().nonnegative(),
  totalDurationMs: z.number().nonnegative(),
  maxDurationMs: z.number().nonnegative(),
  callIds: z.array(z.string()),
});

export const toolLensSummarySchema = z.object({
  pills: z.array(toolLensPillSchema),
  calls: z.array(toolLensCallEntrySchema),
  totalCalls: z.number().int().nonnegative(),
  failedCalls: z.number().int().nonnegative(),
  runningCalls: z.number().int().nonnegative(),
  slowCalls: z.number().int().nonnegative(),
  totalDurationMs: z.number().nonnegative(),
  uniqueFilesRead: z.number().int().nonnegative(),
  uniqueFilesModified: z.number().int().nonnegative(),
  totalAdditions: z.number().int().nonnegative(),
  totalDeletions: z.number().int().nonnegative(),
});

export const visualLensToolTimelineDataSchema = z.object({
  callId: z.string().min(1).max(200),
  category: toolLensCategorySchema,
  rawName: z.string().max(240),
  title: z.string().min(1).max(240),
  status: toolCallStatusSchema,
  phase: z.enum(["streaming", "complete"]),
  durationMs: z.number().nonnegative().optional(),
  isSlow: z.boolean(),
  errorMessage: z.string().max(800).optional(),
  rawInputPreview: z.string().max(1200).optional(),
  rawOutputPreview: z.string().max(1200).optional(),
});
export type VisualLensToolTimelineData = z.infer<typeof visualLensToolTimelineDataSchema>;

export const visualLensInspectRpc = defineRpc({
  name: "visual_lens.inspect",
  input: z.object({
    workspaceId: z.string().trim().min(1).max(200),
    agentId: z.string().trim().min(1).max(200),
    diffSource: diffSourceModeSchema.default("auto"),
    timelineLimit: z.number().int().min(10).max(500).default(200),
  }),
  output: z.object({
    isGitRepo: z.boolean(),
    activeDiffSource: activeDiffSourceSchema,
    gitFileCount: z.number().int().nonnegative(),
    stagedFileCount: z.number().int().nonnegative(),
    turnFileCount: z.number().int().nonnegative(),
    gitError: z.string().optional(),
    patch: parsedUnifiedDiffSchema,
    latestTurnPatch: parsedUnifiedDiffSchema,
    diagrams: z.array(extractedDiagramSchema),
    toolLens: toolLensSummarySchema,
    fetchedAt: z.string(),
  }),
});

export type VisualLensInspectOutput = z.output<typeof visualLensInspectRpc.output>;

export const patchAttachmentItemSchema = z.object({
  id: z.string().min(1).max(200),
  identifier: z.string().min(1).max(300),
  title: z.string().min(1).max(300),
  subtitle: z.string().max(400).optional(),
  url: z.url(),
  text: z.string().min(1).max(30_000),
  resourceType: z.string().min(1).max(100),
});

export const visualLensRememberAttachmentRpc = defineRpc({
  name: "visual_lens.attachments.remember",
  input: z.object({
    item: patchAttachmentItemSchema,
  }),
  output: z.object({
    stored: z.boolean(),
  }),
});

export const visualLensSearchAttachmentsRpc = defineRpc({
  name: "visual_lens.attachments.search",
  input: z.object({
    query: z.string().max(200),
  }),
  output: z.object({
    items: z.array(patchAttachmentItemSchema),
  }),
});

export const visualLensPatchAttachmentSource = defineAttachmentSource({
  id: VISUAL_LENS_ATTACHMENT_SOURCE_ID,
  title: "代码改动意见",
  icon: "GitCompare",
  pickerTitle: "附加代码改动片段",
  searchPlaceholder: "按文件名或行号搜索已标记的代码片段",
  search: visualLensSearchAttachmentsRpc,
});

export const visualLensOpenInCanvasRpc = defineRpc({
  name: "visual_lens.diagram.open_canvas",
  input: z.object({
    workspaceId: z.string().trim().min(1).max(200),
    agentId: z.string().trim().min(1).max(200),
    diagramId: z.string().trim().min(1).max(120),
    title: z.string().trim().min(1).max(200),
    html: z.string().min(1).max(1_500_000),
  }),
  output: z.object({
    cardId: z.string(),
    version: z.number().int().positive(),
    canvasCardSaved: z.boolean(),
  }),
});

export const visualLensWatchAgentEventSchema = z.object({
  type: z.literal("timeline-updated"),
  agentId: z.string(),
  updatedAt: z.string(),
});
export type VisualLensWatchAgentEvent = z.infer<typeof visualLensWatchAgentEventSchema>;

export const visualLensWatchAgentSub = defineSubscription({
  name: "visual_lens.agent.watch",
  input: z.object({
    agentId: z.string().trim().min(1).max(200),
  }),
  event: visualLensWatchAgentEventSchema,
});
