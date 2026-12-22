import type { PluginTheme, PluginTimelineTransformResult } from "@getpaseo/plugin";
import type {
  PluginComposer,
  PluginTimelineTransformerContribution,
} from "@getpaseo/plugin/client";
import {
  VISUAL_LENS_ATTACHMENT_SOURCE_ID,
  VISUAL_LENS_TOOL_TIMELINE_KIND,
  VISUAL_LENS_TOOL_TIMELINE_VERSION,
  visualLensToolTimelineDataSchema,
  type ToolLensTone,
  type VisualLensTab,
  type VisualLensToolTimelineData,
} from "../shared/contract.js";
import type { DiagramThemeTokens } from "../shared/diagram-sandbox.js";
import type { PatchAttachmentItem } from "../shared/diff-parser.js";
import { classifyToolCall, type TimelineToolCarrier } from "../shared/tool-lens.js";

export type RawToolCallTimelineItem = Parameters<
  PluginTimelineTransformerContribution<"tool_call">["transform"]
>[0]["item"];

const DELEGATED_PLUGIN_TOOL_RE =
  /(?:^|[_.:/-])(?:canvas_(?:create|read|patch|get_annotations)|folio_(?:list_projects|create_task))$/i;

export function isHtmlFrameAvailable(frameComponent: unknown): boolean {
  return Boolean(frameComponent);
}

export function extractDiagramThemeTokens(theme: PluginTheme): DiagramThemeTokens {
  return {
    surface0: theme.colors.surface0,
    surface1: theme.colors.surface1,
    surface2: theme.colors.surface2,
    border: theme.colors.border,
    foreground: theme.colors.foreground,
    foregroundMuted: theme.colors.foregroundMuted,
    accent: theme.colors.accent,
    accentForeground: theme.colors.accentForeground,
    statusSuccess: theme.colors.statusSuccess,
    statusWarning: theme.colors.statusWarning,
    statusDanger: theme.colors.statusDanger,
  };
}

/**
 * Resolves the target Paseo composer for an agent panel action.
 * Never falls back to an unrelated focused composer when `agentId` is bound.
 */
export function resolveAgentComposer<T>(input: {
  agentId: string;
  byAgent: readonly T[];
  focused: readonly T[];
}): T | null {
  if (input.agentId.trim()) {
    return input.byAgent[0] ?? null;
  }
  return input.focused[0] ?? null;
}

export async function attachPatchHunkToComposer(input: {
  composer: Pick<
    PluginComposer,
    "attachments" | "addAttachment" | "removeAttachment" | "insertText" | "focus"
  >;
  item: PatchAttachmentItem;
  rememberRpc?: (arg: { item: PatchAttachmentItem }) => Promise<unknown>;
}): Promise<{ ok: true; notice: string } | { ok: false; error: string }> {
  const { composer, item, rememberRpc } = input;
  try {
    if (rememberRpc) {
      await rememberRpc({ item }).catch(() => undefined);
    }

    if (typeof composer.addAttachment === "function") {
      for (const existing of composer.attachments ?? []) {
        if (
          existing.sourceId === VISUAL_LENS_ATTACHMENT_SOURCE_ID &&
          existing.item.id === item.id
        ) {
          composer.removeAttachment({
            sourceId: VISUAL_LENS_ATTACHMENT_SOURCE_ID,
            itemId: existing.item.id,
          });
        }
      }
      composer.addAttachment({
        sourceId: VISUAL_LENS_ATTACHMENT_SOURCE_ID,
        item,
      });
    } else {
      composer.insertText(`\n${item.text}\n`);
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "附加代码片段到输入框失败。",
    };
  }

  try {
    await composer.focus();
    return {
      ok: true,
      notice: `已将 ${item.title} 附加到输入框草稿，可直接输入修改意见。`,
    };
  } catch {
    return {
      ok: true,
      notice: `已将 ${item.title} 附加到输入框草稿（请切回会话输入框查看）。`,
    };
  }
}

export function toneColor(tone: ToolLensTone, theme: PluginTheme): string {
  switch (tone) {
    case "danger":
      return theme.colors.statusDanger;
    case "warning":
      return theme.colors.statusWarning;
    case "success":
      return theme.colors.statusSuccess;
    case "accent":
      return theme.colors.accent;
    case "neutral":
      return theme.colors.foregroundMuted;
  }
}

export function parseSlashLensTab(rawArgs: string): VisualLensTab | undefined {
  const token = rawArgs.trim().toLowerCase();
  if (token === "patch" || token === "diff" || token === "改动" || token === "补丁") {
    return "patch";
  }
  if (token === "diagrams" || token === "diagram" || token === "mermaid" || token === "svg" || token === "图表") {
    return "diagrams";
  }
  if (token === "tools" || token === "tool" || token === "lens" || token === "工具") {
    return "tools";
  }
  return undefined;
}

export function shouldRefetchOnWatchStatus(
  previousStatus: string | null,
  nextStatus: string,
): boolean {
  return nextStatus === "live" && previousStatus !== "live";
}

/**
 * Pure, exception-safe timeline transformer that collapses noisy raw-JSON `unknown` tool calls
 * into compact expandable Tool Lens rows, while leaving typed built-in tools and `canvas_*` / `folio_*`
 * plugin tools untouched.
 */
export function transformNoisyRawToolCall(input: {
  item: RawToolCallTimelineItem;
  phase: "streaming" | "complete";
}): PluginTimelineTransformResult | undefined {
  try {
    const { item, phase } = input;
    if (!item || item.type !== "tool_call") return undefined;
    if (item.detail?.type !== "unknown") return undefined;

    const rawName = typeof item.name === "string" ? item.name.trim() : "";
    const mcpTool = typeof item.mcp?.tool === "string" ? item.mcp.tool.trim() : "";
    if (
      DELEGATED_PLUGIN_TOOL_RE.test(rawName) ||
      (mcpTool && DELEGATED_PLUGIN_TOOL_RE.test(mcpTool))
    ) {
      return undefined;
    }

    const classified = classifyToolCall(item as unknown as TimelineToolCarrier);
    const payload: VisualLensToolTimelineData = {
      callId: classified.callId.slice(0, 200),
      category: classified.category,
      rawName: classified.rawName.slice(0, 240),
      title: classified.title.slice(0, 240),
      status: classified.status,
      phase,
      ...(classified.durationMs !== undefined ? { durationMs: classified.durationMs } : {}),
      isSlow: classified.isSlow,
      ...(classified.errorMessage ? { errorMessage: classified.errorMessage.slice(0, 800) } : {}),
      ...(classified.rawInputPreview ? { rawInputPreview: classified.rawInputPreview.slice(0, 1200) } : {}),
      ...(classified.rawOutputPreview ? { rawOutputPreview: classified.rawOutputPreview.slice(0, 1200) } : {}),
    };

    const parsed = visualLensToolTimelineDataSchema.safeParse(payload);
    if (!parsed.success) return undefined;

    return {
      items: [
        {
          type: "plugin",
          id: `vl-tool:${parsed.data.callId}`,
          kind: VISUAL_LENS_TOOL_TIMELINE_KIND,
          version: VISUAL_LENS_TOOL_TIMELINE_VERSION,
          data: parsed.data,
        },
      ],
    };
  } catch {
    return undefined;
  }
}
