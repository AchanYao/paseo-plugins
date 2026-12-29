import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginWorkspacePanelProps,
  useRpc,
  useWorkspaceLayout,
} from "@getpaseo/plugin/client";
import {
  copyText,
  HtmlFrame,
  type HtmlFrameErrorEvent,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  VISUAL_LENS_CANVAS_PANEL_ID,
  visualLensInspectRpc,
  visualLensOpenInCanvasRpc,
  type VisualLensCanvasPanelParams,
} from "../shared/contract.js";
import type { ExtractedDiagram } from "../shared/diagram-extractor.js";
import { buildDiagramSandboxDocument } from "../shared/diagram-sandbox.js";
import { extractDiagramThemeTokens, isHtmlFrameAvailable } from "./logic.js";

export interface DiagramPreviewTabProps {
  workspaceId: string;
  agentId: string;
  diagrams: readonly ExtractedDiagram[];
  preferredDiagramId?: string;
  theme: PluginTheme;
  compact: boolean;
}

function DiagramStructureCard({
  diagram,
  theme,
}: {
  diagram: ExtractedDiagram;
  theme: PluginTheme;
}) {
  const smFont = theme.fontSize?.sm ?? 12;
  const codeFont = theme.fontSize?.code ?? 12;
  const { summary } = diagram;
  const nodeLabelById = useMemo(() => {
    const map = new Map<string, string>();
    for (const n of summary.nodes) map.set(n.id, n.label);
    return map;
  }, [summary.nodes]);

  return (
    <View
      style={{
        padding: 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        gap: 8,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 6,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "700" }}>
          离线结构摘要 · {summary.diagramType}
        </Text>
        {summary.highlights.length > 0 ? (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
            {summary.highlights.join(" · ")}
          </Text>
        ) : null}
      </View>

      {summary.warnings.map((warn, idx) => (
        <View
          key={`warn-${idx}`}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: smFont }}>
            安全净化：{warn}
          </Text>
        </View>
      ))}

      {summary.nodes.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {summary.nodes.slice(0, 18).map((node) => (
            <View
              key={node.id}
              style={{
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smFont }}>
                {node.label}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {summary.edges.length > 0 ? (
        <View style={{ gap: 4 }}>
          {summary.edges.slice(0, 14).map((edge, idx) => {
            const fromLabel = nodeLabelById.get(edge.from) ?? edge.from;
            const toLabel = nodeLabelById.get(edge.to) ?? edge.to;
            return (
              <Text
                key={`edge-${idx}`}
                style={{
                  color: theme.colors.foregroundMuted,
                  fontSize: codeFont,
                  lineHeight: codeFont + 5,
                }}
              >
                {idx + 1}. {fromLabel} {edge.dashed ? "╌▶" : "──▶"} {toLabel}
                {edge.label ? ` （${edge.label}）` : ""}
              </Text>
            );
          })}
          {summary.edges.length > 14 ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
              … 其余 {summary.edges.length - 14} 条连接已在图形视图展示
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

export function DiagramSandboxView({
  diagram,
  theme,
  minHeight = 240,
  maxHeight = 640,
}: {
  diagram: ExtractedDiagram;
  theme: PluginTheme;
  minHeight?: number;
  maxHeight?: number;
}) {
  const smFont = theme.fontSize?.sm ?? 12;
  const codeFont = theme.fontSize?.code ?? 12;
  const [frameError, setFrameError] = useState("");
  const htmlFrameReady = isHtmlFrameAvailable(HtmlFrame);
  const themeTokens = useMemo(() => extractDiagramThemeTokens(theme), [theme]);

  const docHtml = useMemo(
    () => buildDiagramSandboxDocument({ diagram, theme: themeTokens }),
    [diagram, themeTokens],
  );

  useEffect(() => {
    setFrameError("");
  }, [diagram.id]);

  const handleError = useCallback((event: HtmlFrameErrorEvent) => {
    setFrameError(event.message);
  }, []);

  if (!htmlFrameReady) {
    return (
      <View
        style={{
          padding: 12,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface2,
          gap: 8,
        }}
      >
        <Text style={{ color: theme.colors.statusWarning, fontSize: smFont, fontWeight: "600" }}>
          当前客户端未提供沙箱 HtmlFrame，已降级为离线原生源码与结构摘要预览
        </Text>
        <Text
          selectable
          style={{
            color: theme.colors.foreground,
            fontSize: codeFont,
            lineHeight: codeFont + 5,
          }}
        >
          {diagram.source}
        </Text>
      </View>
    );
  }

  return (
    <View style={{ width: "100%", gap: 6 }}>
      <HtmlFrame
        key={diagram.id}
        html={docHtml}
        csp={{ resourceDomains: [], connectDomains: [] }}
        autoHeight={{ min: minHeight, max: maxHeight }}
        onError={handleError}
      />
      {frameError ? (
        <View
          style={{
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 6,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
            backgroundColor: theme.colors.surface2,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: smFont }}>
            沙箱拦截提示：{frameError}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

export function DiagramPreviewTab({
  workspaceId,
  agentId,
  diagrams,
  preferredDiagramId,
  theme,
  compact,
}: DiagramPreviewTabProps) {
  const workspaceLayout = useWorkspaceLayout(workspaceId);
  const exportToCanvas = useRpc(visualLensOpenInCanvasRpc);

  const [selectedId, setSelectedId] = useState<string | null>(preferredDiagramId ?? null);
  const [showRawSource, setShowRawSource] = useState(false);
  const [actionNotice, setActionNotice] = useState("");
  const [actionError, setActionError] = useState("");
  const [openingCanvas, setOpeningCanvas] = useState(false);

  useEffect(() => {
    if (preferredDiagramId) {
      setSelectedId(preferredDiagramId);
    }
  }, [preferredDiagramId]);

  const activeDiagram =
    diagrams.find((d) => d.id === selectedId) ?? diagrams[0] ?? null;

  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;
  const codeFont = theme.fontSize?.code ?? 12;

  const handleCopySource = async (diagram: ExtractedDiagram) => {
    setActionNotice("");
    setActionError("");
    try {
      await copyText(diagram.source);
      setActionNotice(`已复制「${diagram.title}」源码到剪贴板。`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "复制源码失败，当前环境不支持剪贴板写入。");
    }
  };

  const handleOpenInCanvas = async (diagram: ExtractedDiagram) => {
    if (openingCanvas) return;
    setActionNotice("");
    setActionError("");
    setOpeningCanvas(true);
    try {
      const themeTokens = extractDiagramThemeTokens(theme);
      const html = buildDiagramSandboxDocument({ diagram, theme: themeTokens });
      const saved = await exportToCanvas({
        workspaceId,
        agentId,
        diagramId: diagram.id,
        title: diagram.title,
        html,
      });

      if (saved.canvasCardSaved) {
        for (const panelId of ["folio/canvas-review", "canvas/canvas-review"]) {
          try {
            workspaceLayout.open({ panelId, params: { cardId: saved.cardId, version: saved.version, agentId } },
              { placement: { type: "beside" } });
            setActionNotice(`已保存 v${saved.version}，已请求打开该版本。`);
            return;
          } catch {
            // An unregistered panel is not an active Canvas reader.
          }
        }
        setActionNotice(`已保存 ${saved.cardId} v${saved.version}；当前没有可用的画布审阅面板。`);
        return;
      }

      workspaceLayout.open(
        {
          panelId: VISUAL_LENS_CANVAS_PANEL_ID,
          params: { agentId, diagramId: diagram.id },
        },
        { placement: { type: "beside" } },
      );
      setActionNotice(`已在图表画布标签页展开「${diagram.title}」。`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "在画布中打开图表失败。");
    } finally {
      setOpeningCanvas(false);
    }
  };

  if (diagrams.length === 0) {
    return (
      <View
        style={{
          padding: 24,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
          alignItems: "center",
          gap: 6,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: baseFont, fontWeight: "600" }}>
          当前对话暂无架构图表
        </Text>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: smFont,
            textAlign: "center",
            lineHeight: smFont + 6,
          }}
        >
          自动提取会话中的 Mermaid 流程图与时序图、内嵌或代码块 SVG 矢量图以及 ASCII 字符架构图，零外链离线渲染并支持一键复制源码或送入画布标注。
        </Text>
      </View>
    );
  }

  return (
    <View style={{ flex: 1, gap: 10 }}>
      {/* Diagram list pills */}
      <ScrollView horizontal showsHorizontalScrollIndicator={false}>
        <View style={{ flexDirection: "row", gap: 6 }}>
          {diagrams.map((diag) => {
            const selected = activeDiagram?.id === diag.id;
            const kindBadge =
              diag.kind === "mermaid" ? "Mermaid" : diag.kind === "svg" ? "SVG" : "ASCII";
            return (
              <Pressable
                key={diag.id}
                accessibilityRole="button"
                accessibilityLabel={`选择图表 ${diag.title}`}
                onPress={() => {
                  setSelectedId(diag.id);
                  setActionNotice("");
                  setActionError("");
                }}
                style={{
                  minHeight: compact ? 40 : 32,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: selected ? theme.colors.accent : theme.colors.border,
                  backgroundColor: selected ? theme.colors.surface2 : theme.colors.surface1,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: smFont - 1, fontWeight: "700" }}>
                  {kindBadge}
                </Text>
                <Text
                  style={{
                    color: selected ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: smFont,
                    fontWeight: selected ? "600" : "500",
                    maxWidth: 210,
                  }}
                  numberOfLines={1}
                >
                  {diag.title}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </ScrollView>

      {activeDiagram ? (
        <View style={{ gap: 10 }}>
          {/* Title + 1-click actions */}
          <View
            style={{
              padding: compact ? 10 : 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              gap: 8,
            }}
          >
            <View
              style={{
                flexDirection: compact ? "column" : "row",
                alignItems: compact ? "stretch" : "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <Text
                style={{
                  color: theme.colors.foreground,
                  fontSize: baseFont,
                  fontWeight: "700",
                  flexShrink: 1,
                }}
              >
                {activeDiagram.title}
              </Text>

              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="切换原始源码视图"
                  onPress={() => setShowRawSource((prev) => !prev)}
                  style={{
                    minHeight: compact ? 40 : 30,
                    paddingHorizontal: 10,
                    paddingVertical: 4,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: showRawSource ? theme.colors.accent : theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                    {showRawSource ? "隐藏源码" : "查看源码"}
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="复制源码"
                  onPress={() => void handleCopySource(activeDiagram)}
                  style={{
                    minHeight: compact ? 40 : 30,
                    paddingHorizontal: 10,
                    paddingVertical: 4,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface2,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                    复制源码
                  </Text>
                </Pressable>

                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="在画布中打开"
                  disabled={openingCanvas}
                  onPress={() => void handleOpenInCanvas(activeDiagram)}
                  style={{
                    minHeight: compact ? 40 : 30,
                    paddingHorizontal: 12,
                    paddingVertical: 4,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.accent,
                    backgroundColor: theme.colors.accent,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: openingCanvas ? 0.6 : 1,
                  }}
                >
                  <Text
                    style={{
                      color: theme.colors.accentForeground,
                      fontSize: smFont,
                      fontWeight: "600",
                    }}
                  >
                    {openingCanvas ? "正在打开…" : "在画布中打开"}
                  </Text>
                </Pressable>
              </View>
            </View>

            {actionNotice ? (
              <Text style={{ color: theme.colors.statusSuccess, fontSize: smFont, fontWeight: "600" }}>
                {actionNotice}
              </Text>
            ) : null}

            {actionError ? (
              <Text style={{ color: theme.colors.statusDanger, fontSize: smFont, fontWeight: "600" }}>
                {actionError}
              </Text>
            ) : null}
          </View>

          <DiagramStructureCard diagram={activeDiagram} theme={theme} />

          <DiagramSandboxView diagram={activeDiagram} theme={theme} />

          {showRawSource ? (
            <View
              style={{
                padding: 12,
                borderRadius: 10,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
                gap: 6,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, fontWeight: "600" }}>
                原始图表源码
              </Text>
              <Text
                selectable
                style={{
                  color: theme.colors.foreground,
                  fontSize: codeFont,
                  lineHeight: codeFont + 5,
                }}
              >
                {activeDiagram.source}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * Built-in full-width Diagram Canvas Stage panel (`visual-lens-canvas`) used as an automatic
 * standalone fallback whenever `plugins/canvas` (`canvas/canvas-review`) is not installed on the host.
 */
export function VisualLensCanvasStagePanel({
  workspaceId,
  params,
  tab,
  theme,
  layout,
}: PluginWorkspacePanelProps<VisualLensCanvasPanelParams>) {
  const inspect = useRpc(visualLensInspectRpc);
  const query = useQuery({
    queryKey: ["visual-lens", "canvas-stage", workspaceId, params.agentId] as const,
    queryFn: () =>
      inspect({
        workspaceId,
        agentId: params.agentId,
        diffSource: "turns",
        timelineLimit: 200,
      }),
  });

  const diagrams = query.data?.diagrams ?? [];
  const activeDiagram =
    diagrams.find((d) => d.id === params.diagramId) ?? diagrams[0] ?? null;

  const { setTitle } = tab;
  useEffect(() => {
    setTitle?.(activeDiagram ? `图表画布 · ${activeDiagram.title}` : "图表画布预览");
  }, [activeDiagram?.title, setTitle]);

  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 12 : 18, gap: 12 }}
    >
      {query.isLoading ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
          正在加载图表画布…
        </Text>
      ) : !activeDiagram ? (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: baseFont }}>
          未找到对应的会话图表。
        </Text>
      ) : (
        <>
          <DiagramStructureCard diagram={activeDiagram} theme={theme} />
          <DiagramSandboxView
            diagram={activeDiagram}
            theme={theme}
            minHeight={360}
            maxHeight={1100}
          />
        </>
      )}
    </ScrollView>
  );
}
