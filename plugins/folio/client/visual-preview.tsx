import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { HtmlFrame, Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Image, Pressable, Text, View } from "react-native";
import {
  folioAttachmentHtmlRpc,
  type FolioReviewBriefAttachment,
} from "../shared/review-brief.js";
import {
  ATTACHMENT_ERROR_PREFIXES,
  folioAttachmentBytesRpc,
} from "../shared/timeline-cards.js";
import {
  HTML_VIEWPORT_PRESETS,
  type HtmlViewportPresetId,
  buildSandboxedHtmlDocument,
  detectThemeMode,
  isHtmlFrameAvailable,
  isModalHtmlFrameActive,
  subscribeModalHtmlFrame,
} from "./html-sandbox.js";
import { partitionBriefAttachments } from "./review-brief-logic.js";
import {
  buildImageDataUri,
  classifyAttachmentError,
  formatBytes,
} from "./timeline-card-logic.js";
import { subscribeLightboxKeys } from "./web.js";

export type LightboxCompareMode = "single" | "ab" | "side_by_side";

function useRasterImageUri(taskId: string, attachmentId: string, enabled: boolean) {
  const fetchBytes = useRpc(folioAttachmentBytesRpc);
  return useQuery({
    queryKey: ["folio-timeline-attachment", taskId, attachmentId],
    queryFn: async () => {
      const bytes = await fetchBytes({ taskId, attachmentId });
      const uri = buildImageDataUri(bytes);
      if (!uri) {
        throw new Error("[NOT_RASTER] 文件已损坏或解码失败");
      }
      return uri;
    },
    enabled: Boolean(enabled && taskId && attachmentId),
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    retry: false,
  });
}

function LightboxImagePane({
  taskId,
  meta,
  badgeLabel,
  zoomed,
  theme,
  compact,
  onOpenFolio,
}: {
  taskId: string;
  meta: FolioReviewBriefAttachment;
  badgeLabel?: string;
  zoomed: boolean;
  theme: PluginTheme;
  compact: boolean;
  onOpenFolio: () => void;
}) {
  const query = useRasterImageUri(taskId, meta.id, true);
  const smFont = theme.fontSize?.sm ?? 12;

  return (
    <View
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: compact ? 220 : 320,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
          {badgeLabel ? (
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: 4,
                backgroundColor: theme.colors.surface2,
                borderWidth: 1,
                borderColor: theme.colors.accent,
              }}
            >
              <Text style={{ color: theme.colors.accent, fontSize: Math.max(10, smFont - 1), fontWeight: "700" }}>
                {badgeLabel}
              </Text>
            </View>
          ) : null}
          <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500", flex: 1 }} numberOfLines={1}>
            {meta.filename || meta.id}
          </Text>
        </View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
          {formatBytes(meta.sizeBytes)}
        </Text>
      </View>

      {query.isPending ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 8, padding: 20 }}>
          <ActivityIndicator size="small" color={theme.colors.accent} />
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>加载高清原图…</Text>
        </View>
      ) : query.isError ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 8, padding: 16 }}>
          <Icon name="ImageOff" size={24} color={theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foreground, fontSize: smFont, textAlign: "center" }}>
            {classifyAttachmentError(query.error).message}
          </Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              onPress={() => void query.refetch()}
              style={{
                minHeight: compact ? 44 : 30,
                paddingHorizontal: 12,
                justifyContent: "center",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface2,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smFont }}>重试</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              onPress={onOpenFolio}
              style={{
                minHeight: compact ? 44 : 30,
                paddingHorizontal: 12,
                justifyContent: "center",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.accent,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <Text style={{ color: theme.colors.accent, fontSize: smFont }}>打开 Folio ↗</Text>
            </Pressable>
          </View>
        </View>
      ) : zoomed ? (
        <ScrollView style={{ flex: 1 }} horizontal contentContainerStyle={{ minWidth: "200%" }}>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ minHeight: 560, padding: 8 }}>
            <Image
              source={{ uri: query.data }}
              resizeMode="contain"
              style={{ width: "100%", height: 560 }}
            />
          </ScrollView>
        </ScrollView>
      ) : (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 8 }}>
          <Image
            source={{ uri: query.data }}
            resizeMode="contain"
            style={{ width: "100%", height: compact ? 260 : 380 }}
          />
        </View>
      )}
    </View>
  );
}

/**
 * Shared image lightbox Modal supporting Single view, A/B instant toggle, Side-by-side comparison,
 * 100%/200% zoom, clickable Prev/Next navigation, and Web keyboard shortcuts (Left/Right/Space/Esc).
 */
export function FolioImageLightboxModal({
  taskId,
  images,
  open,
  initialIndex,
  initialMode = "single",
  theme,
  compact,
  onClose,
  onOpenFolio,
}: {
  taskId: string;
  images: readonly FolioReviewBriefAttachment[];
  open: boolean;
  initialIndex: number;
  initialMode?: LightboxCompareMode;
  theme: PluginTheme;
  compact: boolean;
  onClose: () => void;
  onOpenFolio: () => void;
}) {
  const [indexA, setIndexA] = useState(0);
  const [indexB, setIndexB] = useState(1);
  const [abShowingB, setAbShowingB] = useState(false);
  const [mode, setMode] = useState<LightboxCompareMode>(initialMode);
  const [zoomed, setZoomed] = useState(false);

  const canCompare = images.length >= 2;
  const smFont = theme.fontSize?.sm ?? 12;

  useEffect(() => {
    if (!open) return;
    const clamped = Math.max(0, Math.min(initialIndex, Math.max(0, images.length - 1)));
    setIndexA(clamped);
    setIndexB(images.length >= 2 ? (clamped + 1) % images.length : 0);
    setAbShowingB(false);
    setMode(canCompare ? initialMode : "single");
    setZoomed(false);
  }, [open, initialIndex, initialMode, images.length, canCompare]);

  const handlePrev = useCallback(() => {
    if (images.length <= 1) return;
    setIndexA((prev) => (prev - 1 + images.length) % images.length);
  }, [images.length]);

  const handleNext = useCallback(() => {
    if (images.length <= 1) return;
    setIndexA((prev) => (prev + 1) % images.length);
  }, [images.length]);

  const handleToggleAb = useCallback(() => {
    if (!canCompare) return;
    if (mode === "ab") {
      setAbShowingB((prev) => !prev);
    } else if (mode === "single") {
      setMode("ab");
      setAbShowingB(true);
    }
  }, [canCompare, mode]);

  useEffect(() => {
    if (!open) return;
    return subscribeLightboxKeys({
      onPrev: handlePrev,
      onNext: handleNext,
      onClose,
      onToggleAb: canCompare ? handleToggleAb : undefined,
    });
  }, [open, handlePrev, handleNext, onClose, canCompare, handleToggleAb]);

  const itemA = images[indexA] ?? images[0] ?? null;
  const itemB = images[indexB] ?? images[1] ?? itemA;
  const activeAbItem = abShowingB ? itemB : itemA;

  const btnMinH = compact ? 44 : 30;

  return (
    <Modal
      title={`图片灯箱${canCompare ? " · A/B 对比" : ""}（${Math.min(indexA + 1, images.length)} / ${images.length}）`}
      open={open && Boolean(itemA)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <Modal.Content scrollable={false} style={{ flex: 1, padding: compact ? 12 : 16, gap: 10 }}>
        {/* Top control strip */}
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          {/* Mode segmented buttons */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              borderRadius: 7,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              padding: 2,
              gap: 2,
            }}
          >
            {(
              [
                { id: "single", label: "单图" },
                ...(canCompare
                  ? [
                      { id: "ab", label: "A/B 切换" },
                      { id: "side_by_side", label: "并排对比" },
                    ]
                  : []),
              ] as Array<{ id: LightboxCompareMode; label: string }>
            ).map((opt) => {
              const active = mode === opt.id;
              return (
                <Pressable
                  key={opt.id}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  onPress={() => setMode(opt.id)}
                  style={{
                    minHeight: compact ? 44 : 26,
                    paddingHorizontal: 10,
                    justifyContent: "center",
                    borderRadius: 5,
                    backgroundColor: active ? theme.colors.surface2 : "transparent",
                  }}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                      fontSize: smFont,
                      fontWeight: active ? "600" : "500",
                    }}
                  >
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {/* Zoom + Open Folio + Close */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <View
              style={{
                flexDirection: "row",
                borderRadius: 7,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                padding: 2,
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: !zoomed }}
                onPress={() => setZoomed(false)}
                style={{
                  minHeight: compact ? 44 : 26,
                  paddingHorizontal: 8,
                  justifyContent: "center",
                  borderRadius: 5,
                  backgroundColor: !zoomed ? theme.colors.surface2 : "transparent",
                }}
              >
                <Text style={{ color: !zoomed ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: smFont }}>
                  100%
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: zoomed }}
                onPress={() => setZoomed(true)}
                style={{
                  minHeight: compact ? 44 : 26,
                  paddingHorizontal: 8,
                  justifyContent: "center",
                  borderRadius: 5,
                  backgroundColor: zoomed ? theme.colors.surface2 : "transparent",
                }}
              >
                <Text style={{ color: zoomed ? theme.colors.foreground : theme.colors.foregroundMuted, fontSize: smFont }}>
                  200%
                </Text>
              </Pressable>
            </View>

            <Pressable
              accessibilityRole="button"
              onPress={onOpenFolio}
              style={{
                minHeight: btnMinH,
                paddingHorizontal: 10,
                justifyContent: "center",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <Text style={{ color: theme.colors.accent, fontSize: smFont, fontWeight: "500" }}>
                打开 Folio ↗
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭图片灯箱"
              onPress={onClose}
              style={{
                minHeight: btnMinH,
                paddingHorizontal: 10,
                justifyContent: "center",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                × 关闭
              </Text>
            </Pressable>
          </View>
        </View>

        {/* Image comparison canvas */}
        <ScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ flexGrow: 1, gap: 10 }}>
          {mode === "side_by_side" && canCompare && itemA && itemB ? (
            <View
              style={{
                flex: 1,
                flexDirection: compact ? "column" : "row",
                gap: 10,
              }}
            >
              <LightboxImagePane
                taskId={taskId}
                meta={itemA}
                badgeLabel={`A · ${indexA + 1}`}
                zoomed={zoomed}
                theme={theme}
                compact={compact}
                onOpenFolio={onOpenFolio}
              />
              <LightboxImagePane
                taskId={taskId}
                meta={itemB}
                badgeLabel={`B · ${indexB + 1}`}
                zoomed={zoomed}
                theme={theme}
                compact={compact}
                onOpenFolio={onOpenFolio}
              />
            </View>
          ) : mode === "ab" && canCompare && activeAbItem ? (
            <View style={{ flex: 1, gap: 8 }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "center", gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setAbShowingB(false)}
                  style={{
                    minHeight: btnMinH,
                    maxWidth: "100%",
                    flexShrink: 1,
                    paddingHorizontal: 14,
                    justifyContent: "center",
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: !abShowingB ? theme.colors.accent : theme.colors.border,
                    backgroundColor: !abShowingB ? theme.colors.surface2 : theme.colors.surface1,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      color: !abShowingB ? theme.colors.accent : theme.colors.foregroundMuted,
                      fontSize: smFont,
                      fontWeight: "600",
                    }}
                  >
                    A · {itemA?.filename || `#${indexA + 1}`}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setAbShowingB(true)}
                  style={{
                    minHeight: btnMinH,
                    maxWidth: "100%",
                    flexShrink: 1,
                    paddingHorizontal: 14,
                    justifyContent: "center",
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: abShowingB ? theme.colors.accent : theme.colors.border,
                    backgroundColor: abShowingB ? theme.colors.surface2 : theme.colors.surface1,
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      color: abShowingB ? theme.colors.accent : theme.colors.foregroundMuted,
                      fontSize: smFont,
                      fontWeight: "600",
                    }}
                  >
                    B · {itemB?.filename || `#${indexB + 1}`}
                  </Text>
                </Pressable>
              </View>
              <LightboxImagePane
                taskId={taskId}
                meta={activeAbItem}
                badgeLabel={abShowingB ? `B · ${indexB + 1}` : `A · ${indexA + 1}`}
                zoomed={zoomed}
                theme={theme}
                compact={compact}
                onOpenFolio={onOpenFolio}
              />
            </View>
          ) : itemA ? (
            <LightboxImagePane
              taskId={taskId}
              meta={itemA}
              zoomed={zoomed}
              theme={theme}
              compact={compact}
              onOpenFolio={onOpenFolio}
            />
          ) : null}
        </ScrollView>

        {/* Bottom navigation bar */}
        {images.length > 1 ? (
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              paddingTop: 8,
              borderTopWidth: 1,
              borderTopColor: theme.colors.border,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="上一张图片"
                onPress={handlePrev}
                style={{
                  minHeight: btnMinH,
                  paddingHorizontal: 12,
                  justifyContent: "center",
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smFont }}>‹ 上一张</Text>
              </Pressable>

              {images.map((img, idx) => {
                const isA = idx === indexA;
                const isB = canCompare && mode !== "single" && idx === indexB;
                return (
                  <Pressable
                    key={img.id}
                    accessibilityRole="button"
                    onPress={() => {
                      if (mode === "single") {
                        setIndexA(idx);
                      } else if (idx !== indexA) {
                        setIndexB(idx);
                      }
                    }}
                    style={{
                      minHeight: btnMinH,
                      minWidth: 36,
                      paddingHorizontal: 8,
                      justifyContent: "center",
                      alignItems: "center",
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: isA || isB ? theme.colors.accent : theme.colors.border,
                      backgroundColor: isA || isB ? theme.colors.surface2 : theme.colors.surface1,
                    }}
                  >
                    <Text
                      style={{
                        color: isA || isB ? theme.colors.accent : theme.colors.foregroundMuted,
                        fontSize: smFont,
                        fontWeight: isA || isB ? "700" : "500",
                      }}
                    >
                      {isA && mode !== "single" ? `A · ${idx + 1}` : isB ? `B · ${idx + 1}` : String(idx + 1)}
                    </Text>
                  </Pressable>
                );
              })}

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="下一张图片"
                onPress={handleNext}
                style={{
                  minHeight: btnMinH,
                  paddingHorizontal: 12,
                  justifyContent: "center",
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smFont }}>下一张 ›</Text>
              </Pressable>
            </View>

            {!compact ? (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
                ← → 切换{canCompare ? " · Space 切 A/B" : ""} · Esc 关闭
              </Text>
            ) : null}
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

/**
 * Sandboxed self-contained HTML prototype stage reusing Paseo's native `<HtmlFrame>`.
 * Enforces single-frame discipline (inline frame pauses while fullscreen viewport Modal is open),
 * zero external network domains, and automatic light/dark 13-token `--paseo-*` synchronization.
 */
export function FolioHtmlPreviewStage({
  taskId,
  htmlItems,
  defaultExpanded,
  surface = "workbench",
  theme,
  compact,
  onOpenFolio,
  onAttachmentGone,
}: {
  taskId: string;
  htmlItems: readonly FolioReviewBriefAttachment[];
  defaultExpanded: boolean;
  surface?: "workbench" | "timeline" | "modal";
  theme: PluginTheme;
  compact: boolean;
  onOpenFolio: () => void;
  onAttachmentGone?: (attachmentId: string) => void;
}) {
  const fetchHtml = useRpc(folioAttachmentHtmlRpc);
  const [selectedId, setSelectedId] = useState(() => htmlItems[0]?.id ?? "");
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
  const [viewportPreset, setViewportPreset] = useState<HtmlViewportPresetId>("fit");
  const [frameError, setFrameError] = useState("");
  const [modalFrameOverlayActive, setModalFrameOverlayActive] = useState(() =>
    isModalHtmlFrameActive(),
  );

  useEffect(() => {
    if (surface !== "timeline") return;
    setModalFrameOverlayActive(isModalHtmlFrameActive());
    return subscribeModalHtmlFrame(setModalFrameOverlayActive);
  }, [surface]);

  const pausedByExternalModal = surface === "timeline" && modalFrameOverlayActive;

  useEffect(() => {
    if (!htmlItems.some((item) => item.id === selectedId)) {
      setSelectedId(htmlItems[0]?.id ?? "");
    }
  }, [htmlItems, selectedId]);

  useEffect(() => {
    setExpanded(defaultExpanded);
  }, [defaultExpanded, taskId]);

  const activeItem = useMemo(
    () => htmlItems.find((item) => item.id === selectedId) ?? htmlItems[0] ?? null,
    [htmlItems, selectedId],
  );

  const shouldFetch = Boolean(activeItem && (expanded || fullscreenOpen));
  const query = useQuery({
    queryKey: ["folio", "attachment-html", taskId, activeItem?.id ?? ""],
    queryFn: () => fetchHtml({ taskId, attachmentId: activeItem!.id }),
    enabled: shouldFetch,
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    retry: false,
  });

  useEffect(() => {
    if (
      activeItem &&
      query.data?.result.state === "error" &&
      query.data.result.code === "gone"
    ) {
      onAttachmentGone?.(activeItem.id);
    }
  }, [activeItem, query.data, onAttachmentGone]);

  const rawHtml = query.data?.result.state === "ready" ? query.data.result.html : "";
  const sandboxedHtml = useMemo(
    () => (rawHtml ? buildSandboxedHtmlDocument(rawHtml, theme) : ""),
    [rawHtml, theme],
  );
  const themeMode = useMemo(() => detectThemeMode(theme), [theme]);
  const htmlFrameReady = isHtmlFrameAvailable(HtmlFrame);
  const smFont = theme.fontSize?.sm ?? 12;
  const btnMinH = compact ? 44 : 28;

  if (!activeItem) return null;

  const errorMessage = query.isError
    ? query.error instanceof Error
      ? query.error.message
      : "拉取 HTML 原型失败"
    : query.data?.result.state === "error"
      ? query.data.result.message
      : frameError;

  const activePresetObj =
    HTML_VIEWPORT_PRESETS.find((preset) => preset.id === viewportPreset) ?? HTML_VIEWPORT_PRESETS[0]!;

  return (
    <View
      style={{
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        overflow: "hidden",
      }}
    >
      {/* Top prototype switcher & action bar */}
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          paddingHorizontal: 10,
          paddingVertical: 8,
          backgroundColor: theme.colors.surface1,
          borderBottomWidth: expanded ? 1 : 0,
          borderBottomColor: theme.colors.border,
        }}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, flex: 1, minWidth: 180 }}>
          {htmlItems.length > 1 ? (
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                borderRadius: 6,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
                padding: 2,
                gap: 2,
              }}
            >
              {htmlItems.map((item) => {
                const isSelected = item.id === activeItem.id;
                return (
                  <Pressable
                    key={item.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected: isSelected }}
                    onPress={() => {
                      setFrameError("");
                      setSelectedId(item.id);
                    }}
                    style={{
                      minHeight: compact ? 44 : 24,
                      paddingHorizontal: 8,
                      justifyContent: "center",
                      borderRadius: 4,
                      backgroundColor: isSelected ? theme.colors.surface2 : "transparent",
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        color: isSelected ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: smFont - 0.5,
                        fontWeight: isSelected ? "600" : "500",
                        maxWidth: compact ? 130 : 180,
                      }}
                    >
                      {item.filename}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : (
            <Text
              numberOfLines={1}
              style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600", flexShrink: 1 }}
            >
              {activeItem.filename}
            </Text>
          )}
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
            {formatBytes(activeItem.sizeBytes)} · 沙箱预览 · 零外网 · {themeMode === "dark" ? "暗色同步" : "浅色同步"}
          </Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="全屏与视口切换预览"
            onPress={() => {
              setFrameError("");
              setFullscreenOpen(true);
            }}
            style={{
              minHeight: btnMinH,
              paddingHorizontal: 10,
              justifyContent: "center",
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smFont - 0.5, fontWeight: "500" }}>
              全屏 / 视口
            </Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? "收起内联预览" : "展开内联预览"}
            onPress={() => setExpanded((v) => !v)}
            style={{
              minHeight: btnMinH,
              paddingHorizontal: 8,
              justifyContent: "center",
              borderRadius: 6,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
              {expanded ? "收起 ▴" : "展开预览 ▾"}
            </Text>
          </Pressable>
        </View>
      </View>

      {/* Inline sandbox stage — paused automatically while fullscreen Modal is active */}
      {expanded ? (
        <View
          style={{
            minHeight: compact ? 240 : 320,
            backgroundColor: theme.colors.surface0,
          }}
        >
          {!htmlFrameReady ? (
            <View style={{ padding: 16, gap: 8, alignItems: "center", justifyContent: "center", minHeight: 160 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, textAlign: "center" }}>
                当前 Paseo 客户端版本不支持内联 HtmlFrame 预览，请在 Folio 中打开查看。
              </Text>
              <Pressable
                accessibilityRole="button"
                onPress={onOpenFolio}
                style={{
                  minHeight: btnMinH,
                  paddingHorizontal: 12,
                  justifyContent: "center",
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.accent,
                }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: smFont }}>打开 Folio ↗</Text>
              </Pressable>
            </View>
          ) : fullscreenOpen || pausedByExternalModal ? (
            <View style={{ padding: 16, alignItems: "center", justifyContent: "center", minHeight: 140 }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                {fullscreenOpen
                  ? "正在全屏视口弹窗中预览，关闭弹窗后自动恢复内联画面。"
                  : "正在审阅弹窗中预览，关闭弹窗后自动恢复内联画面。"}
              </Text>
            </View>
          ) : query.isPending ? (
            <View style={{ padding: 24, gap: 8, alignItems: "center", justifyContent: "center", minHeight: 200 }}>
              <ActivityIndicator size="small" color={theme.colors.accent} />
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                正在通过 Folio 安全通道加载 HTML 原型…
              </Text>
            </View>
          ) : errorMessage ? (
            <View style={{ padding: 16, gap: 8, alignItems: "center", justifyContent: "center", minHeight: 160 }}>
              <Icon name="AlertTriangle" size={20} color={theme.colors.statusWarning} />
              <Text style={{ color: theme.colors.statusWarning, fontSize: smFont, textAlign: "center" }}>
                {errorMessage}
              </Text>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    setFrameError("");
                    void query.refetch();
                  }}
                  style={{
                    minHeight: btnMinH,
                    paddingHorizontal: 12,
                    justifyContent: "center",
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  }}
                >
                  <Text style={{ color: theme.colors.foreground, fontSize: smFont }}>重试</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={onOpenFolio}
                  style={{
                    minHeight: btnMinH,
                    paddingHorizontal: 12,
                    justifyContent: "center",
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                  }}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: smFont }}>打开 Folio ↗</Text>
                </Pressable>
              </View>
            </View>
          ) : sandboxedHtml ? (
            <HtmlFrame
              html={sandboxedHtml}
              csp={{}}
              height={compact ? 280 : 380}
              scrollEnabled={true}
              active={true}
              onError={(event) => {
                if (event.type === "load") {
                  setFrameError(`沙箱渲染异常：${event.message}`);
                }
              }}
            />
          ) : null}
        </View>
      ) : null}

      {/* Fullscreen viewport switcher Modal */}
      <Modal
        title={`全屏沙箱预览 · ${activeItem.filename}`}
        open={fullscreenOpen}
        onOpenChange={(nextOpen) => setFullscreenOpen(nextOpen)}
      >
        <Modal.Content scrollable={false} style={{ flex: 1, padding: compact ? 10 : 16, gap: 10 }}>
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                borderRadius: 7,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                padding: 2,
                gap: 2,
              }}
            >
              {HTML_VIEWPORT_PRESETS.map((preset) => {
                const active = preset.id === viewportPreset;
                return (
                  <Pressable
                    key={preset.id}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    onPress={() => setViewportPreset(preset.id)}
                    style={{
                      minHeight: compact ? 44 : 28,
                      paddingHorizontal: 10,
                      justifyContent: "center",
                      borderRadius: 5,
                      backgroundColor: active ? theme.colors.surface2 : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.foreground : theme.colors.foregroundMuted,
                        fontSize: smFont,
                        fontWeight: active ? "600" : "500",
                      }}
                    >
                      {compact ? preset.shortLabel : preset.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              {!compact ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
                  CSP: default-src &apos;none&apos;
                </Text>
              ) : null}
              <Pressable
                accessibilityRole="button"
                onPress={onOpenFolio}
                style={{
                  minHeight: btnMinH,
                  paddingHorizontal: 10,
                  justifyContent: "center",
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                }}
              >
                <Text style={{ color: theme.colors.accent, fontSize: smFont }}>打开 Folio ↗</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="关闭全屏预览"
                onPress={() => setFullscreenOpen(false)}
                style={{
                  minHeight: btnMinH,
                  paddingHorizontal: 10,
                  justifyContent: "center",
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface1,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                  × 关闭
                </Text>
              </Pressable>
            </View>
          </View>

          <View
            style={{
              flex: 1,
              minHeight: 340,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              alignItems: "center",
              justifyContent: "center",
              overflow: "hidden",
              padding: activePresetObj.widthPx ? 12 : 0,
            }}
          >
            {query.isPending ? (
              <View style={{ alignItems: "center", gap: 8 }}>
                <ActivityIndicator size="small" color={theme.colors.accent} />
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>正在加载原型…</Text>
              </View>
            ) : errorMessage ? (
              <Text style={{ color: theme.colors.statusWarning, fontSize: smFont, padding: 16 }}>
                {errorMessage}
              </Text>
            ) : sandboxedHtml && htmlFrameReady ? (
              activePresetObj.widthPx ? (
                <ScrollView
                  horizontal
                  style={{ flex: 1, width: "100%" }}
                  contentContainerStyle={{ flexGrow: 1, justifyContent: "center", alignItems: "stretch" }}
                >
                  <View
                    style={{
                      flex: 1,
                      width: activePresetObj.widthPx,
                      borderRadius: 10,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      overflow: "hidden",
                      backgroundColor: theme.colors.surface0,
                    }}
                  >
                    <HtmlFrame html={sandboxedHtml} csp={{}} fill={true} scrollEnabled={true} active={true} />
                  </View>
                </ScrollView>
              ) : (
                <View
                  style={{
                    flex: 1,
                    width: "100%",
                    overflow: "hidden",
                    backgroundColor: theme.colors.surface0,
                  }}
                >
                  <HtmlFrame html={sandboxedHtml} csp={{}} fill={true} scrollEnabled={true} active={true} />
                </View>
              )
            ) : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                当前环境不支持内联 HtmlFrame，请点击「打开 Folio ↗」查看。
              </Text>
            )}
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}

function ImageGalleryCard({
  taskId,
  meta,
  theme,
  compact,
  showAbBadge,
  onOpenSingle,
  onOpenAb,
  onOpenFolio,
  onAttachmentGone,
}: {
  taskId: string;
  meta: FolioReviewBriefAttachment;
  theme: PluginTheme;
  compact: boolean;
  showAbBadge: boolean;
  onOpenSingle: () => void;
  onOpenAb: () => void;
  onOpenFolio: () => void;
  onAttachmentGone?: (attachmentId: string) => void;
}) {
  const query = useRasterImageUri(taskId, meta.id, true);
  const smFont = theme.fontSize?.sm ?? 12;

  useEffect(() => {
    if (!query.isError) return;
    const raw = query.error instanceof Error ? query.error.message : String(query.error ?? "");
    if (raw.includes(ATTACHMENT_ERROR_PREFIXES.gone)) {
      onAttachmentGone?.(meta.id);
    }
  }, [query.isError, query.error, meta.id, onAttachmentGone]);

  if (query.isError) {
    const err = classifyAttachmentError(query.error);
    return (
      <View
        style={{
          flex: 1,
          minWidth: compact ? "46%" : 180,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: theme.colors.statusWarning,
          backgroundColor: theme.colors.surface0,
          padding: 10,
          gap: 6,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }} numberOfLines={1}>
          {meta.filename}
        </Text>
        <Text style={{ color: theme.colors.statusWarning, fontSize: Math.max(10, smFont - 1) }} numberOfLines={2}>
          {err.message}
        </Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => void query.refetch()}
            style={{ minHeight: compact ? 44 : 26, justifyContent: "center" }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smFont - 1, fontWeight: "500" }}>重试</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={onOpenFolio}
            style={{ minHeight: compact ? 44 : 26, justifyContent: "center" }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: smFont - 1, fontWeight: "500" }}>打开 Folio ↗</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View
      style={{
        flex: 1,
        minWidth: compact ? "46%" : 180,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        overflow: "hidden",
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`查看大图 ${meta.filename}`}
        onPress={onOpenSingle}
        style={{ aspectRatio: 16 / 10, backgroundColor: theme.colors.surface1, alignItems: "center", justifyContent: "center" }}
      >
        {query.isPending ? (
          <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
        ) : query.data ? (
          <Image source={{ uri: query.data }} resizeMode="cover" style={{ width: "100%", height: "100%" }} />
        ) : null}
      </Pressable>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          paddingHorizontal: 8,
          paddingVertical: 6,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontSize: Math.max(10, smFont - 1), flex: 1 }} numberOfLines={1}>
          {meta.filename}
        </Text>
        {showAbBadge ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="打开图片 A/B 对比"
            onPress={onOpenAb}
            style={{
              minHeight: compact ? 44 : 22,
              paddingHorizontal: compact ? 10 : 6,
              justifyContent: "center",
              borderRadius: 4,
              backgroundColor: theme.colors.surface2,
              borderWidth: 1,
              borderColor: theme.colors.accent,
            }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: Math.max(10, smFont - 1), fontWeight: "600" }}>
              A/B 对比
            </Text>
          </Pressable>
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
            {formatBytes(meta.sizeBytes)}
          </Text>
        )}
      </View>
    </View>
  );
}

/**
 * Shared visual attachments renderer for both ReviewBrief cards and ordinary non-brief tasks.
 * Renders zero placeholder when there are no attachments.
 */
export function FolioVisualAttachments({
  taskId,
  attachmentIds,
  attachments,
  defaultHtmlExpanded,
  surface = "workbench",
  theme,
  compact,
  onOpenFolio,
}: {
  taskId: string;
  attachmentIds: readonly string[];
  attachments: readonly FolioReviewBriefAttachment[];
  defaultHtmlExpanded: boolean;
  surface?: "workbench" | "timeline" | "modal";
  theme: PluginTheme;
  compact: boolean;
  onOpenFolio: () => void;
}) {
  const [goneIds, setGoneIds] = useState<ReadonlySet<string>>(() => new Set());
  const [lightboxState, setLightboxState] = useState<{
    open: boolean;
    index: number;
    mode: LightboxCompareMode;
  }>({ open: false, index: 0, mode: "single" });

  useEffect(() => {
    setGoneIds(new Set());
  }, [taskId]);

  const handleAttachmentGone = useCallback((id: string) => {
    setGoneIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const partitioned = useMemo(
    () => partitionBriefAttachments({ attachmentIds, attachments, goneIds }),
    [attachmentIds, attachments, goneIds],
  );

  const hasAnything =
    partitioned.htmlItems.length > 0 ||
    partitioned.imageItems.length > 0 ||
    partitioned.svgItems.length > 0 ||
    partitioned.oversizedHtmlItems.length > 0 ||
    partitioned.goneItems.length > 0 ||
    partitioned.otherItems.length > 0 ||
    partitioned.deletedIds.length > 0;

  if (!hasAnything) return null;

  const smFont = theme.fontSize?.sm ?? 12;
  const rowMinH = compact ? 44 : 32;

  return (
    <View style={{ gap: 8 }}>
      {/* Self-contained HTML prototype stage */}
      {partitioned.htmlItems.length > 0 ? (
        <FolioHtmlPreviewStage
          taskId={taskId}
          htmlItems={partitioned.htmlItems}
          defaultExpanded={defaultHtmlExpanded}
          surface={surface}
          theme={theme}
          compact={compact}
          onOpenFolio={onOpenFolio}
          onAttachmentGone={handleAttachmentGone}
        />
      ) : null}

      {/* High-res raster image gallery + A/B lightbox */}
      {partitioned.imageItems.length > 0 ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {partitioned.imageItems.map((img, idx) => (
            <ImageGalleryCard
              key={img.id}
              taskId={taskId}
              meta={img}
              theme={theme}
              compact={compact}
              showAbBadge={partitioned.imageItems.length >= 2 && idx === partitioned.imageItems.length - 1}
              onOpenSingle={() => setLightboxState({ open: true, index: idx, mode: "single" })}
              onOpenAb={() => setLightboxState({ open: true, index: 0, mode: "side_by_side" })}
              onOpenFolio={onOpenFolio}
              onAttachmentGone={handleAttachmentGone}
            />
          ))}
        </View>
      ) : null}

      {/* Degraded SVG / oversized HTML / 410 gone / non-visual / deleted attachment rows */}
      {partitioned.svgItems.map((item) => (
        <Pressable
          key={item.id}
          accessibilityRole="button"
          onPress={onOpenFolio}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            minHeight: rowMinH,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: smFont, flex: 1 }} numberOfLines={1}>
            {item.filename}
            <Text style={{ color: theme.colors.statusWarning }}> · SVG 不开放内联预览</Text>
          </Text>
          <Text style={{ color: theme.colors.accent, fontSize: smFont - 0.5, fontWeight: "500" }}>
            打开 Folio ↗
          </Text>
        </Pressable>
      ))}

      {partitioned.oversizedHtmlItems.map((item) => (
        <Pressable
          key={item.id}
          accessibilityRole="button"
          onPress={onOpenFolio}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            minHeight: rowMinH,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: smFont, flex: 1 }} numberOfLines={1}>
            {item.filename}
            <Text style={{ color: theme.colors.statusWarning }}>
              {" "}
              · 超出 2 MiB 沙箱上限（{formatBytes(item.sizeBytes)}）
            </Text>
          </Text>
          <Text style={{ color: theme.colors.accent, fontSize: smFont - 0.5, fontWeight: "500" }}>
            打开 Folio ↗
          </Text>
        </Pressable>
      ))}

      {partitioned.goneItems.map((item) => (
        <Pressable
          key={item.id}
          accessibilityRole="button"
          onPress={onOpenFolio}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            minHeight: rowMinH,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: smFont, flex: 1 }} numberOfLines={1}>
            {item.filename}
            <Text style={{ color: theme.colors.statusWarning }}> · 旧存储不可访问（410）</Text>
          </Text>
          <Text style={{ color: theme.colors.accent, fontSize: smFont - 0.5, fontWeight: "500" }}>
            打开 Folio ↗
          </Text>
        </Pressable>
      ))}

      {partitioned.otherItems.map((item) => (
        <Pressable
          key={item.id}
          accessibilityRole="button"
          onPress={onOpenFolio}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            minHeight: rowMinH,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Text style={{ color: theme.colors.foreground, fontSize: smFont, flex: 1 }} numberOfLines={1}>
            {item.filename}
            <Text style={{ color: theme.colors.foregroundMuted }}> · {formatBytes(item.sizeBytes)}</Text>
          </Text>
          <Text style={{ color: theme.colors.accent, fontSize: smFont - 0.5, fontWeight: "500" }}>
            打开 ↗
          </Text>
        </Pressable>
      ))}

      {partitioned.deletedIds.map((id) => (
        <View
          key={id}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            minHeight: rowMinH,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, flex: 1 }} numberOfLines={1}>
            附件已删除 · {id}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
            已移除
          </Text>
        </View>
      ))}

      {partitioned.imageItems.length > 0 ? (
        <FolioImageLightboxModal
          taskId={taskId}
          images={partitioned.imageItems}
          open={lightboxState.open}
          initialIndex={lightboxState.index}
          initialMode={lightboxState.mode}
          theme={theme}
          compact={compact}
          onClose={() => setLightboxState((prev) => ({ ...prev, open: false }))}
          onOpenFolio={onOpenFolio}
        />
      ) : null}
    </View>
  );
}
