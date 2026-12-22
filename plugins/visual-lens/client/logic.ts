import type { PluginTheme, PluginTimelineTransformResult } from "@getpaseo/plugin";
import type {
  PluginComposer,
  PluginTimelineTransformerContribution,
  PluginWorkspaceLayout,
  PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";
import {
  VISUAL_LENS_ATTACHMENT_SOURCE_ID,
  VISUAL_LENS_EXPLORER_PANEL_ID,
  VISUAL_LENS_EXPLORER_QUALIFIED_PANEL_ID,
  VISUAL_LENS_PANEL_ID,
  VISUAL_LENS_TOOL_TIMELINE_KIND,
  VISUAL_LENS_TOOL_TIMELINE_VERSION,
  visualLensToolTimelineDataSchema,
  type ToolLensTone,
  type VisualLensInspectOutput,
  type VisualLensTab,
  type VisualLensToolTimelineData,
} from "../shared/contract.js";
import type { DiagramThemeTokens } from "../shared/diagram-sandbox.js";
import type { PatchAttachmentItem } from "../shared/diff-parser.js";
import { classifyToolCall, type TimelineToolCarrier, type ToolLensSummary } from "../shared/tool-lens.js";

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

function readAgentTabParam(panelId: string, params: Readonly<Record<string, unknown>>): string | null {
  if (panelId !== "paseo/agent") return null;
  const raw = params.agentId;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed || null;
}

/**
 * Selects the agentId of the currently focused workspace tab when it is a `paseo/agent` tab.
 * Returns `null` when a file, terminal, or other non-agent tab is focused so callers can keep
 * remembering their last active agent.
 */
export function selectFocusedAgentId(state: PluginWorkspaceLayoutState): string | null {
  if (state.focusedTabId) {
    const focused = state.tabs.find((tab) => tab.id === state.focusedTabId);
    if (focused) {
      return readAgentTabParam(focused.panelId, focused.params);
    }
  }
  return null;
}

/**
 * Selects the first open `paseo/agent` tab's agentId in the workspace.
 */
export function selectFirstOpenAgentId(state: PluginWorkspaceLayoutState): string | null {
  for (const tab of state.tabs) {
    const agentId = readAgentTabParam(tab.panelId, tab.params);
    if (agentId) return agentId;
  }
  return null;
}

/**
 * Returns whether the given agentId currently has an open `paseo/agent` tab in the workspace.
 */
export function isAgentTabOpen(state: PluginWorkspaceLayoutState, agentId: string | null): boolean {
  if (!agentId) return false;
  return state.tabs.some((tab) => readAgentTabParam(tab.panelId, tab.params) === agentId);
}

/**
 * Resolves which agent the auto-following Explorer lens should display:
 * 1. Currently focused `paseo/agent` tab
 * 2. Previously remembered agent (while still open) so focusing files/terminals doesn't blank the lens
 * 3. First open `paseo/agent` tab in the workspace
 */
export function resolveAutoFollowAgentId(input: {
  focusedAgentId: string | null;
  firstOpenAgentId: string | null;
  lastAgentId: string | null;
  lastAgentStillOpen?: boolean;
}): string | null {
  if (input.focusedAgentId) return input.focusedAgentId;
  if (input.lastAgentId && input.lastAgentStillOpen !== false) {
    return input.lastAgentId;
  }
  return input.firstOpenAgentId;
}

/**
 * Returns true when the Explorer pane is currently visible and showing `visual-lens-live`.
 */
export function isVisualLensExplorerActive(state: PluginWorkspaceLayoutState): boolean {
  if (!state.explorer.visible) return false;
  const explorerPane = state.panes.find((pane) => pane.kind === "explorer");
  if (!explorerPane?.activeTabId) return false;
  const activeTab = state.tabs.find((tab) => tab.id === explorerPane.activeTabId);
  return (
    activeTab?.panelId === VISUAL_LENS_EXPLORER_QUALIFIED_PANEL_ID ||
    activeTab?.panelId === VISUAL_LENS_EXPLORER_PANEL_ID
  );
}

/**
 * Toggles the auto-following Visual Lens Explorer panel in 1 click.
 * Returns `true` if opened/shown, `false` if hidden.
 */
export function toggleVisualLensExplorer(
  layout: Pick<PluginWorkspaceLayout, "get" | "open" | "explorer">,
): boolean {
  if (isVisualLensExplorerActive(layout.get())) {
    layout.explorer.hide();
    return false;
  }
  layout.open(
    { panelId: VISUAL_LENS_EXPLORER_PANEL_ID },
    { placement: { type: "explorer" } },
  );
  layout.explorer.show();
  return true;
}

/**
 * Opens Visual Lens in the right-side Explorer dock on desktop layouts, gracefully falling back
 * to the agent panel beside the active tab on compact layouts or if Explorer open throws.
 */
export function openVisualLensExplorer(
  layout: Pick<PluginWorkspaceLayout, "open" | "explorer">,
  options: {
    agentId: string;
    tab?: VisualLensTab;
    compact?: boolean;
  },
): "explorer" | "beside" {
  if (!options.compact) {
    try {
      layout.open(
        {
          panelId: VISUAL_LENS_EXPLORER_PANEL_ID,
          ...(options.tab ? { params: { tab: options.tab } } : {}),
        },
        { placement: { type: "explorer" } },
      );
      layout.explorer.show();
      return "explorer";
    } catch {
      // Fall back to agent panel beside chat if Explorer dock is unavailable.
    }
  }
  layout.open(
    {
      panelId: VISUAL_LENS_PANEL_ID,
      params: {
        agentId: options.agentId,
        ...(options.tab ? { tab: options.tab } : {}),
      },
    },
    { placement: { type: "beside" } },
  );
  return "beside";
}

/**
 * Returns true when the live chat footer should stay completely hidden (`null`).
 */
export function isQuietVisualLensData(data: VisualLensInspectOutput | null | undefined): boolean {
  if (!data) return true;
  return (
    data.patch.totalFiles === 0 &&
    data.diagrams.length === 0 &&
    data.toolLens.failedCalls === 0 &&
    data.toolLens.slowCalls === 0
  );
}

/**
 * Formats the live session-wide tool summary label displayed directly on the pinned ComposerPill.
 * Returns an empty string when `totalCalls === 0` so the pill stays hidden.
 */
export function formatSessionToolPillLabel(toolLens: ToolLensSummary): string {
  const { totalCalls, failedCalls, slowCalls, uniqueFilesRead, uniqueFilesModified } = toolLens;
  if (totalCalls === 0) return "";
  if (failedCalls > 0 && slowCalls > 0) {
    return `工具 ${totalCalls} · 失败 ${failedCalls} · 慢 ${slowCalls}`;
  }
  if (failedCalls > 0) {
    return `工具 ${totalCalls} · 失败 ${failedCalls}`;
  }
  if (slowCalls > 0) {
    return `工具 ${totalCalls} · 慢 ${slowCalls}`;
  }
  if (uniqueFilesRead > 0 || uniqueFilesModified > 0) {
    const fileParts: string[] = [];
    if (uniqueFilesRead > 0) fileParts.push(`读 ${uniqueFilesRead}`);
    if (uniqueFilesModified > 0) fileParts.push(`改 ${uniqueFilesModified}`);
    return `工具 ${totalCalls} · ${fileParts.join(" ")}`;
  }
  return `工具 ${totalCalls}`;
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
