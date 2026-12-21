import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  buildCanvasReviewCard,
  formatBytes,
  formatDuration,
  readinessSummaryText,
} from "../shared/review-card.js";
import type { StudioScanner } from "./scanner.js";

export const FOLIO_STAGE_LABELS = [
  "folio.task_id",
  "folio.run_id",
  "folio.stage_id",
  "folio.spawn_nonce",
] as const;

export const STUDIO_SYSTEM_PROMPT = [
  "You have Paseo Studio Review tools (`studio_list_deliverables` and `studio_build_review_card`) to inspect local staged media drops and content-factory kits safely.",
  "Guidelines:",
  "1. Use `studio_list_deliverables` to browse staged deliverables, check readiness badges (MP4, 16:9, 3:4, PUBLISH.md, SHA256), and locate bundleIds.",
  "2. Use `studio_build_review_card` for a bundleId (and optional compareBundleId for A/B review) to generate an HTML-escaped Canvas v2 multimodal review card (timecode pinning, A/B comparison, quick review tags, and file manifest).",
  "3. When the user wants an interactive review card in the conversation, pass the returned `suggestedCanvasCreateArgs` (`title`, `html`, `summary`) directly into `canvas_create`.",
].join("\n");

export type SessionOpenLike = {
  purpose: string;
  background: boolean;
  labels: Readonly<Record<string, string>>;
  capabilities?: {
    tools?: boolean;
    disabledTools?: readonly string[];
    appendSystemPrompt?: boolean;
  };
};

export function shouldAttachStudioTools(request: SessionOpenLike): boolean {
  if (request.purpose !== "interactive") return false;
  if (request.background) return false;
  if (request.capabilities?.tools === false) return false;
  for (const label of FOLIO_STAGE_LABELS) {
    const value = request.labels[label];
    if (typeof value === "string" && value.trim().length > 0) return false;
  }
  return true;
}

export async function studioToolsAndPromptForSession(input: {
  request: SessionOpenLike;
  readEnabled: () => Promise<boolean>;
  tools: readonly AgentToolDefinition[];
}): Promise<{ tools: AgentToolDefinition[]; systemPrompt: string | null } | null> {
  if (!shouldAttachStudioTools(input.request)) return null;
  if (!(await input.readEnabled())) return null;
  const disabled = new Set(input.request.capabilities?.disabledTools ?? []);
  const filteredTools = input.tools.filter((tool) => !disabled.has(tool.name));
  if (filteredTools.length === 0) return null;
  return {
    tools: filteredTools,
    systemPrompt: input.request.capabilities?.appendSystemPrompt === false ? null : STUDIO_SYSTEM_PROMPT,
  };
}

export interface StudioToolsDeps {
  scanner: StudioScanner;
}

export function buildStudioTools(deps: StudioToolsDeps): AgentToolDefinition[] {
  const listTool = defineAgentTool({
    name: "studio_list_deliverables",
    title: "List Studio Deliverables",
    description:
      "Scan configured local drop previews and content-factory kits (read-only, path-confined) and return deliverable summaries with MP4, 16:9, 3:4, PUBLISH.md, and SHA256 readiness badges.",
    input: z.object({
      source: z.enum(["all", "drop", "kits"]).default("all").optional().describe("Filter by source root: all, drop, or kits"),
      query: z.string().max(160).optional().describe("Optional case-insensitive filter on title, slug, or relativePath"),
      readiness: z
        .enum(["all", "mp4", "publish", "complete"])
        .default("all")
        .optional()
        .describe("Filter by readiness status"),
      limit: z.number().int().min(1).max(100).optional().describe("Max items to return"),
      forceRefresh: z.boolean().optional().describe("Bypass short scan cache"),
    }),
    async execute(input) {
      try {
        const res = await deps.scanner.listDeliverables({
          source: input.source ?? "all",
          forceRefresh: input.forceRefresh ?? false,
        });

        const needle = input.query?.trim().toLowerCase() ?? "";
        const readinessMode = input.readiness ?? "all";
        let items = res.deliverables.filter((item) => {
          if (needle) {
            const haystack = `${item.title} ${item.slug} ${item.relativePath} ${item.bundleId}`.toLowerCase();
            if (!haystack.includes(needle)) return false;
          }
          if (readinessMode === "mp4") return item.readiness.mp4;
          if (readinessMode === "publish") return item.readiness.publishMd;
          if (readinessMode === "complete") {
            return item.readiness.mp4 && item.readiness.cover16x9 && item.readiness.cover3x4 && item.readiness.publishMd;
          }
          return true;
        });

        if (input.limit) {
          items = items.slice(0, input.limit);
        }

        const lines = items.map(
          (item) =>
            `- ${item.bundleId} | ${item.title} (${item.kind}, ${item.fileCount} files, ${formatBytes(item.totalBytes)}, ${formatDuration(item.durationSec)}) [${readinessSummaryText(item.readiness)}]${item.previewUrl ? ` -> ${item.previewUrl}` : ""}`,
        );

        const header =
          items.length > 0
            ? `Found ${items.length} studio deliverable(s):`
            : "No matching studio deliverables found.";

        const warningLines = res.roots
          .filter((r) => r.error || !r.exists)
          .map((r) => `Warning (${r.source}): ${r.error ?? `Root directory not found (${r.configured})`}`);

        return {
          text: [header, ...lines, ...(warningLines.length > 0 ? ["", ...warningLines] : [])].join("\n"),
          structuredContent: {
            deliverables: items,
            roots: res.roots,
            dropBaseUrl: res.dropBaseUrl,
            scannedAt: res.scannedAt,
            ...(res.settingsError ? { settingsError: res.settingsError } : {}),
          },
        };
      } catch (err) {
        return {
          text: `Failed to list studio deliverables: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    },
  });

  const buildReviewCardTool = defineAgentTool({
    name: "studio_build_review_card",
    title: "Build Studio Canvas v2 Review Card",
    description:
      "Inspect a staged deliverable bundle (and optional comparison bundle) and generate a safe, HTML-escaped Canvas v2 multimodal review card with timecode pinning, A/B comparison, quick review tags, and PUBLISH.md summary.",
    input: z.object({
      bundleId: z
        .string()
        .trim()
        .min(1)
        .max(320)
        .describe('Deliverable bundleId from studio_list_deliverables, e.g. "drop:content-factory/kit-01" or "kits:kit-01"'),
      compareBundleId: z
        .string()
        .trim()
        .min(1)
        .max(320)
        .optional()
        .describe("Optional second bundleId for side-by-side A/B visual comparison"),
      focusTags: z.array(z.string().trim().min(1).max(60)).max(12).optional().describe("Pre-selected quick review tags"),
      reviewerNotes: z.string().max(2000).optional().describe("Optional initial reviewer notes shown in the card"),
      verifySha256: z.boolean().optional().describe("Compute bounded SHA256 hashes for bundle files"),
    }),
    async execute(input) {
      try {
        const primary = await deps.scanner.inspectDeliverable(input.bundleId, input.verifySha256 ?? false);
        if (!primary.found || !primary.detail) {
          return {
            text: `Deliverable not found (${input.bundleId}): ${primary.error ?? "unknown error"}`,
            isError: true,
          };
        }

        let compareDetail = null;
        if (input.compareBundleId) {
          const secondary = await deps.scanner.inspectDeliverable(input.compareBundleId, false);
          if (!secondary.found || !secondary.detail) {
            return {
              text: `Comparison deliverable not found (${input.compareBundleId}): ${secondary.error ?? "unknown error"}`,
              isError: true,
            };
          }
          compareDetail = secondary.detail;
        }

        const card = buildCanvasReviewCard({
          detail: primary.detail,
          compareDetail,
          focusTags: input.focusTags,
          reviewerNotes: input.reviewerNotes,
        });

        return {
          text: [
            `Built Canvas v2 multimodal review card for ${primary.detail.bundleId} (${readinessSummaryText(primary.detail.readiness)}).`,
            `Title: ${card.title}`,
            `HTML size: ${Buffer.byteLength(card.html, "utf8")} bytes`,
            "Pass `suggestedCanvasCreateArgs` (`title`, `html`, `summary`) into `canvas_create` to render the interactive review card in the conversation.",
          ].join("\n"),
          structuredContent: {
            bundleId: primary.detail.bundleId,
            compareBundleId: compareDetail?.bundleId ?? null,
            readiness: primary.detail.readiness,
            previewUrl: primary.detail.previewUrl,
            timeline: primary.detail.timeline,
            suggestedCanvasCreateArgs: {
              title: card.title,
              html: card.html,
              summary: card.summary,
            },
          },
        };
      } catch (err) {
        return {
          text: `Failed to build studio review card: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
    },
  });

  return [listTool, buildReviewCardTool];
}
