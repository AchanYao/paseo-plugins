import type { PluginTheme } from "@getpaseo/plugin";
import * as paseoClient from "@getpaseo/plugin/client";
import { useRpc } from "@getpaseo/plugin/client";
import { HtmlFrame, Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  type ImageLoadEvent,
  type LayoutChangeEvent,
  Modal as NativeModal,
  Pressable,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { folioSettings, folioStatusRpc } from "../shared/contract.js";
import {
  buildRemotePreviewSiteScope,
  folioAttachmentHtmlRpc,
  matchesRemotePreviewSite,
  type FolioReviewBriefAttachment,
  type RemotePreviewSiteScope,
} from "../shared/review-brief.js";
import {
  ATTACHMENT_ERROR_PREFIXES,
  folioAttachmentBytesRpc,
} from "../shared/timeline-cards.js";
import {
  HTML_VIEWPORT_PRESETS,
  type HtmlViewportPresetId,
  detectThemeMode,
  findHtmlViewportPreset,
  isHtmlFrameAvailable,
  isModalHtmlFrameActive,
  subscribeModalHtmlFrame,
} from "./html-sandbox.js";
import { PreviewFrame } from "./preview-frame.js";
import {
  LIGHTBOX_COMPACT_ZOOM_PRESETS,
  LIGHTBOX_MAX_ZOOM,
  LIGHTBOX_ZOOM_PRESETS,
  type LightboxCompareMode,
  type LightboxSize,
  type LightboxZoomState,
  clampLightboxIndex,
  computeClickZoomToggle,
  computeImageDisplaySize,
  computeLightboxDialogLayout,
  computePaneViewport,
  formatNaturalDimensions,
  isValidLightboxSize,
  registerActiveLightboxCloser,
  stepLightboxZoom,
} from "./lightbox-logic.js";
import { partitionBriefAttachments } from "./review-brief-logic.js";
import {
  buildImageDataUri,
  classifyAttachmentError,
  formatBytes,
} from "./timeline-card-logic.js";
import { subscribeLightboxKeys } from "./web.js";

export type { LightboxCompareMode };

export interface FolioLightboxImageItem {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number | null;
}

export interface RemotePreviewIdentityProps {
  /** Display Folio site URL when known (never an authorization input). */
  siteUrl?: string;
  /** Same-URL Folio `/health.siteId` when already known from the parent view. */
  siteId?: string;
  /** Explicit authorization generation override (defaults to host settings revision). */
  authGeneration?: string;
}

type PaseoSettingsHook = (definition: typeof folioSettings) => {
  status?: string;
  revision?: string;
  values?: { url?: string; healthUrl?: string; token?: string };
} | null;

/** Public `useSettings` may be absent on older test doubles/hosts. */
function readPaseoSettingsHook(): PaseoSettingsHook | null {
  try {
    const candidate = paseoClient.useSettings;
    return typeof candidate === "function" ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Builds the INV-8 remote cache scope: display URL + actual API base + same-address `siteId` +
 * authorization generation (host settings revision). Paseo's per-host plugin QueryClient already
 * isolates host/installation; no token is ever placed in the cache key.
 */
export function useRemotePreviewSiteScope(input: {
  siteKey?: string;
  siteUrl?: string;
  siteId?: string;
  authGeneration?: string;
  enabled?: boolean;
}): { scope: RemotePreviewSiteScope; configRevision?: string; probing: boolean; refetchSiteStatus: () => void } {
  const readSettings = readPaseoSettingsHook();
  const settingsState = readSettings ? readSettings(folioSettings) : null;
  const hasSettingsRevision =
    settingsState?.status === "ready" || settingsState?.status === "invalid";
  const configRevision = hasSettingsRevision
    ? settingsState?.revision ?? "invalid"
    : settingsState?.status || "unavailable";
  const settingsValues = settingsState?.status === "ready" ? settingsState.values : undefined;
  const fetchStatus = useRpc(folioStatusRpc);
  const providedSiteId = (input.siteId ?? "").trim();
  const statusProbeScope = buildRemotePreviewSiteScope({
    siteKey: input.siteKey,
    apiUrl: input.siteKey,
    siteUrl: input.siteUrl,
    authGeneration: configRevision,
  });
  const statusQuery = useQuery({
    queryKey: [
      "folio",
      "remote-preview-site",
      statusProbeScope.apiUrl,
      statusProbeScope.displayUrl,
      configRevision,
    ],
    queryFn: () => (typeof fetchStatus === "function" ? fetchStatus({}) : Promise.reject(new Error("unavailable"))),
    enabled: Boolean(input.enabled !== false && !providedSiteId),
    staleTime: 15_000,
    gcTime: 60_000,
    retry: false,
  });
  const statusData =
    statusQuery?.data && typeof statusQuery.data === "object" && !Array.isArray(statusQuery.data)
      ? statusQuery.data
      : null;
  const statusUrl = statusData && "url" in statusData && typeof statusData.url === "string" ? statusData.url : "";
  const statusHealthUrl =
    statusData && "healthUrl" in statusData && typeof statusData.healthUrl === "string"
      ? statusData.healthUrl
      : "";
  const statusSiteId =
    statusData && "siteId" in statusData && typeof statusData.siteId === "string" ? statusData.siteId : "";
  const scope = buildRemotePreviewSiteScope({
    siteKey: statusHealthUrl || input.siteKey || settingsValues?.healthUrl,
    apiUrl: statusHealthUrl || input.siteKey || settingsValues?.healthUrl,
    siteUrl: input.siteUrl || statusUrl || settingsValues?.url,
    siteId: providedSiteId || statusSiteId,
    authGeneration: input.authGeneration || configRevision,
  });
  const refetchSiteStatus = () => {
    if (typeof statusQuery?.refetch === "function") void statusQuery.refetch();
  };
  return {
    scope,
    ...(hasSettingsRevision ? { configRevision } : {}),
    probing: !providedSiteId && statusQuery?.isPending === true,
    refetchSiteStatus,
  };
}

export function useRasterImageUri(
  taskId: string,
  attachmentId: string,
  enabled: boolean,
  siteKey = "",
  identity?: RemotePreviewIdentityProps,
) {
  const fetchBytes = useRpc(folioAttachmentBytesRpc);
  const { scope, configRevision, probing, refetchSiteStatus } = useRemotePreviewSiteScope({
    siteKey,
    siteUrl: identity?.siteUrl,
    siteId: identity?.siteId,
    authGeneration: identity?.authGeneration,
    enabled: Boolean(enabled && taskId && attachmentId),
  });
  const query = useQuery({
    queryKey: [
      "folio-timeline-attachment",
      taskId,
      attachmentId,
      {
        siteKey: scope.siteKey,
        displayUrl: scope.displayUrl,
        apiUrl: scope.apiUrl,
        siteId: scope.siteId,
        authGeneration: scope.authGeneration,
      },
    ],
    queryFn: async () => {
      if (!scope.displayUrl || !scope.apiUrl || !scope.siteId) {
        throw new Error("[OFFLINE] 未能核对当前 Folio 站点身份，请刷新后重试。");
      }
      const bytes = await fetchBytes({ taskId, attachmentId,
        expectedSiteUrl: scope.displayUrl,
        expectedApiUrl: scope.apiUrl,
        expectedSiteId: scope.siteId,
        ...(configRevision ? { expectedConfigRevision: configRevision } : {}),
      });
      const uri = buildImageDataUri(bytes);
      if (!uri) {
        throw new Error("[NOT_RASTER] 文件已损坏或解码失败");
      }
      return uri;
    },
    enabled: Boolean(enabled && taskId && attachmentId && !probing),
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    retry: false,
  });
  return { query, retry: () => { refetchSiteStatus(); void query.refetch(); } };
}

function LightboxThumbnailButton({
  taskId,
  siteKey = "",
  siteUrl,
  siteId,
  authGeneration,
  meta,
  active,
  badgeLabel,
  compact,
  theme,
  onPress,
}: {
  taskId: string;
  siteKey?: string;
  siteUrl?: string;
  siteId?: string;
  authGeneration?: string;
  meta: FolioLightboxImageItem;
  active: boolean;
  badgeLabel: string;
  compact: boolean;
  theme: PluginTheme;
  onPress: () => void;
}) {
  const { query } = useRasterImageUri(taskId, meta.id, true, siteKey, {
    siteUrl,
    siteId,
    authGeneration,
  });
  const smFont = theme.fontSize?.sm ?? 12;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`切换到 ${meta.filename || meta.id}`}
      accessibilityState={{ selected: active }}
      onPress={onPress}
      style={{
        width: compact ? 48 : 58,
        height: compact ? 44 : 38,
        borderRadius: 6,
        overflow: "hidden",
        borderWidth: active ? 2 : 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
        backgroundColor: theme.colors.surface0,
        opacity: active ? 1 : 0.72,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {query.data ? (
        <Image source={{ uri: query.data }} resizeMode="cover" style={{ width: "100%", height: "100%" }} />
      ) : (
        <Icon name="Image" size={14} color={theme.colors.foregroundMuted} />
      )}
      <View
        style={{
          position: "absolute",
          bottom: 2,
          right: 2,
          paddingHorizontal: 4,
          paddingVertical: 1,
          borderRadius: 3,
          backgroundColor: active ? theme.colors.accent : "rgba(0, 0, 0, 0.65)",
        }}
      >
        <Text
          style={{
            color: active ? theme.colors.accentForeground : "#FFFFFF",
            fontSize: Math.max(9, smFont - 3),
            fontWeight: "700",
          }}
        >
          {badgeLabel}
        </Text>
      </View>
    </Pressable>
  );
}

function LightboxImagePane({
  taskId,
  siteKey = "",
  siteUrl,
  siteId,
  authGeneration,
  meta,
  badgeLabel,
  zoom,
  naturalSize,
  fallbackViewport,
  theme,
  compact,
  onNaturalSize,
  onViewportMeasure,
  onToggleZoom,
  onOpenFolio,
}: {
  taskId: string;
  siteKey?: string;
  siteUrl?: string;
  siteId?: string;
  authGeneration?: string;
  meta: FolioLightboxImageItem;
  badgeLabel?: string;
  zoom: LightboxZoomState;
  naturalSize: LightboxSize | null;
  fallbackViewport: LightboxSize;
  theme: PluginTheme;
  compact: boolean;
  onNaturalSize: (attachmentId: string, size: LightboxSize) => void;
  onViewportMeasure?: (size: LightboxSize) => void;
  onToggleZoom: (attachmentId: string) => void;
  onOpenFolio: () => void;
}) {
  const { query, retry } = useRasterImageUri(taskId, meta.id, true, siteKey, {
    siteUrl,
    siteId,
    authGeneration,
  });
  const [measuredViewport, setMeasuredViewport] = useState<LightboxSize | null>(null);
  const smFont = theme.fontSize?.sm ?? 12;

  useEffect(() => {
    if (!query.data || naturalSize || typeof Image.getSize !== "function") return;
    let active = true;
    Image.getSize(
      query.data,
      (width, height) => {
        if (!active) return;
        if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
          onNaturalSize(meta.id, { width, height });
        }
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [query.data, naturalSize, meta.id, onNaturalSize]);

  const handleContainerLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      const nextWidth = Math.max(0, Math.round(width - 16));
      const nextHeight = Math.max(0, Math.round(height - 16));
      if (nextWidth < 80 || nextHeight < 80) return;
      setMeasuredViewport((prev) => {
        if (prev && Math.abs(prev.width - nextWidth) <= 2 && Math.abs(prev.height - nextHeight) <= 2) {
          return prev;
        }
        return { width: nextWidth, height: nextHeight };
      });
      onViewportMeasure?.({ width: nextWidth, height: nextHeight });
    },
    [onViewportMeasure],
  );

  // Note: `onLoad` supplies `nativeEvent.source.{width,height}` on native iOS/Android; on Web/Electron
  // `react-native-web` omits `nativeEvent.source`, so natural dimensions come from `Image.getSize` above.
  const handleImageLoad = useCallback(
    (event: ImageLoadEvent) => {
      const source = event?.nativeEvent?.source;
      if (
        source &&
        Number.isFinite(source.width) &&
        Number.isFinite(source.height) &&
        source.width > 0 &&
        source.height > 0
      ) {
        onNaturalSize(meta.id, { width: source.width, height: source.height });
      }
    },
    [meta.id, onNaturalSize],
  );

  const effectiveViewport = isValidLightboxSize(measuredViewport) ? measuredViewport : fallbackViewport;
  const geometry = computeImageDisplaySize(zoom, naturalSize, effectiveViewport);
  const metaParts = [
    formatNaturalDimensions(naturalSize),
    formatBytes(meta.sizeBytes),
  ].filter(Boolean);

  return (
    <View
      style={{
        flex: 1,
        minWidth: 0,
        minHeight: compact ? 180 : 260,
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
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }} numberOfLines={1}>
          {metaParts.join(" · ")}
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
              onPress={retry}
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
      ) : (
        <View
          onLayout={handleContainerLayout}
          style={{
            flex: 1,
            minHeight: 0,
            backgroundColor: theme.colors.surface0,
            overflow: "hidden",
          }}
        >
          {geometry.shouldScrollX || geometry.shouldScrollY ? (
            <ScrollView
              style={{ flex: 1, minHeight: 0 }}
              horizontal
              contentContainerStyle={{
                minWidth: "100%",
                height: "100%",
                flexGrow: 1,
                alignItems: "stretch",
                justifyContent: geometry.shouldScrollX ? "flex-start" : "center",
              }}
            >
              <ScrollView
                style={{
                  width: Math.max(effectiveViewport.width + 16, geometry.renderWidth + 16),
                  height: "100%",
                  flexGrow: 0,
                  flexShrink: 0,
                }}
                contentContainerStyle={{
                  minHeight: "100%",
                  flexGrow: 1,
                  alignItems: "center",
                  justifyContent: geometry.shouldScrollY ? "flex-start" : "center",
                  padding: 8,
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="放大或还原图片（当前已放大，点击适应窗口）"
                  onPress={() => onToggleZoom(meta.id)}
                  style={{
                    width: geometry.renderWidth,
                    height: geometry.renderHeight,
                    flexShrink: 0,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Image
                    source={{ uri: query.data }}
                    resizeMode="contain"
                    onLoad={handleImageLoad}
                    style={{
                      width: geometry.renderWidth,
                      height: geometry.renderHeight,
                    }}
                  />
                </Pressable>
              </ScrollView>
            </ScrollView>
          ) : (
            <View
              style={{
                flex: 1,
                alignItems: "center",
                justifyContent: "center",
                padding: 8,
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={
                  geometry.isZoomed
                    ? "放大或还原图片（当前已放大，点击适应窗口）"
                    : "放大或还原图片（点击放大查看细节）"
                }
                onPress={() => onToggleZoom(meta.id)}
                style={{
                  width: "100%",
                  height: "100%",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Image
                  source={{ uri: query.data }}
                  resizeMode="contain"
                  onLoad={handleImageLoad}
                  style={
                    naturalSize
                      ? {
                          width: geometry.renderWidth,
                          height: geometry.renderHeight,
                        }
                      : {
                          width: "100%",
                          height: "100%",
                        }
                  }
                />
              </Pressable>
            </View>
          )}
        </View>
      )}
    </View>
  );
}

/**
 * Shared full-viewport image lightbox built on React Native's native `Modal` so desktop Electron
 * renders far beyond `AdaptiveModalSheet`'s 520px cap. Supports click-to-zoom (Fit ↔ 100%/200%),
 * real natural-pixel scaling presets with 2D scrolling, thumbnail previews, A/B & Side-by-side
 * comparison, backdrop/Esc close, and Web keyboard shortcuts (←/→/Space/+/-/0/Esc).
 */
export function FolioImageLightboxModal({
  taskId,
  siteKey = "",
  siteUrl,
  siteId,
  authGeneration,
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
  siteKey?: string;
  siteUrl?: string;
  siteId?: string;
  authGeneration?: string;
  images: readonly FolioLightboxImageItem[];
  open: boolean;
  initialIndex: number;
  initialMode?: LightboxCompareMode;
  theme: PluginTheme;
  compact: boolean;
  onClose: () => void;
  onOpenFolio: () => void;
}) {
  const windowDims = useWindowDimensions();
  const [indexA, setIndexA] = useState(0);
  const [indexB, setIndexB] = useState(1);
  const [abShowingB, setAbShowingB] = useState(false);
  const [mode, setMode] = useState<LightboxCompareMode>(initialMode);
  const [zoom, setZoom] = useState<LightboxZoomState>({ mode: "fit", scale: 1 });
  const [naturalSizes, setNaturalSizes] = useState<Record<string, LightboxSize>>({});
  const [measuredPaneViewport, setMeasuredPaneViewport] = useState<LightboxSize | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const canCompare = images.length >= 2;
  const smFont = theme.fontSize?.sm ?? 12;
  const isDark = detectThemeMode(theme) === "dark";
  const sizeKey = useCallback((attachmentId: string) => `${taskId}:${attachmentId}`, [taskId]);

  useEffect(() => {
    if (!open) return;
    const clamped = clampLightboxIndex(initialIndex, images.length);
    setIndexA(clamped);
    setIndexB(images.length >= 2 ? (clamped + 1) % images.length : 0);
    setAbShowingB(false);
    setMode(canCompare ? initialMode : "single");
    setZoom({ mode: "fit", scale: 1 });
  }, [open, initialIndex, initialMode, images.length, canCompare]);

  const safeIndexA = clampLightboxIndex(indexA, images.length);
  const safeIndexB = clampLightboxIndex(indexB, images.length);
  const itemA = images[safeIndexA] ?? images[0] ?? null;
  const itemB = images[safeIndexB] ?? images[1] ?? itemA;
  const activeAbItem = abShowingB ? itemB : itemA;
  const activePrimaryItem = mode === "ab" && canCompare ? activeAbItem : itemA;
  const isLightboxOpen = open && Boolean(itemA);

  useEffect(() => {
    if (!isLightboxOpen) return;
    return registerActiveLightboxCloser(() => onCloseRef.current());
  }, [isLightboxOpen]);

  const dialogLayout = useMemo(
    () => computeLightboxDialogLayout(windowDims.width, windowDims.height, compact),
    [windowDims.width, windowDims.height, compact],
  );
  const isCompact = dialogLayout.isCompact;
  const showThumbnails = images.length > 1;
  const showAbToggleBar = mode === "ab" && canCompare;
  const showBottomShortcuts = !isCompact && dialogLayout.cardWidth >= 960;

  const fallbackPaneViewport = useMemo(
    () => computePaneViewport(dialogLayout, mode, showThumbnails, showAbToggleBar),
    [dialogLayout, mode, showThumbnails, showAbToggleBar],
  );
  const activeViewport = isValidLightboxSize(measuredPaneViewport)
    ? measuredPaneViewport
    : fallbackPaneViewport;
  const activeNaturalSize = activePrimaryItem ? naturalSizes[sizeKey(activePrimaryItem.id)] ?? null : null;

  const handleNaturalSize = useCallback((attachmentId: string, size: LightboxSize) => {
    const key = sizeKey(attachmentId);
    setNaturalSizes((prev) => {
      const existing = prev[key];
      if (
        existing &&
        Math.round(existing.width) === Math.round(size.width) &&
        Math.round(existing.height) === Math.round(size.height)
      ) {
        return prev;
      }
      return { ...prev, [key]: size };
    });
  }, [sizeKey]);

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

  const handleToggleZoom = useCallback((clickedAttachmentId?: string) => {
    const targetNatural = clickedAttachmentId
      ? naturalSizes[sizeKey(clickedAttachmentId)] ?? activeNaturalSize
      : activeNaturalSize;
    setZoom((prev) => computeClickZoomToggle(prev, targetNatural, activeViewport));
  }, [activeNaturalSize, activeViewport, naturalSizes, sizeKey]);

  const handleZoomIn = useCallback(() => {
    setZoom((prev) => stepLightboxZoom(prev, "in", activeNaturalSize, activeViewport));
  }, [activeNaturalSize, activeViewport]);

  const handleZoomOut = useCallback(() => {
    setZoom((prev) => stepLightboxZoom(prev, "out", activeNaturalSize, activeViewport));
  }, [activeNaturalSize, activeViewport]);

  const handleZoomReset = useCallback(() => {
    setZoom({ mode: "fit", scale: 1 });
  }, []);

  const handlePaneViewportMeasure = useCallback((size: LightboxSize) => {
    setMeasuredPaneViewport((prev) => {
      if (prev && Math.abs(prev.width - size.width) <= 2 && Math.abs(prev.height - size.height) <= 2) {
        return prev;
      }
      return size;
    });
  }, []);

  useEffect(() => {
    if (!open || !itemA) return;
    return subscribeLightboxKeys({
      onPrev: handlePrev,
      onNext: handleNext,
      onClose,
      onToggleAb: canCompare ? handleToggleAb : undefined,
      onZoomIn: handleZoomIn,
      onZoomOut: handleZoomOut,
      onZoomReset: handleZoomReset,
    });
  }, [open, itemA, handlePrev, handleNext, onClose, canCompare, handleToggleAb, handleZoomIn, handleZoomOut, handleZoomReset]);

  if (!open || !itemA) {
    return null;
  }

  const activeGeometry = computeImageDisplaySize(zoom, activeNaturalSize, activeViewport);
  const btnMinH = isCompact ? 44 : 28;
  const controlMinH = isCompact ? 44 : 26;
  const zoomPresets = isCompact ? LIGHTBOX_COMPACT_ZOOM_PRESETS : LIGHTBOX_ZOOM_PRESETS;
  const titleText =
    mode === "side_by_side" && canCompare
      ? `图片对比（A · ${safeIndexA + 1} / B · ${safeIndexB + 1}）`
      : activePrimaryItem?.filename || `图片预览`;
  const dimText = formatNaturalDimensions(activeNaturalSize);
  const sizeText = formatBytes(activePrimaryItem?.sizeBytes ?? null);
  const headerSubParts = [
    `${safeIndexA + 1} / ${images.length}`,
    dimText,
    sizeText,
  ].filter(Boolean);

  return (
    <NativeModal
      visible={true}
      transparent={true}
      animationType="fade"
      statusBarTranslucent={true}
      onRequestClose={onClose}
    >
      <View
        style={{
          flex: 1,
          zIndex: 1000,
          elevation: 1000,
          backgroundColor: isDark ? "rgba(0, 0, 0, 0.84)" : "rgba(0, 0, 0, 0.68)",
          alignItems: "center",
          justifyContent: "center",
          padding: dialogLayout.overlayPadding,
        }}
      >
        {/* Backdrop click target to close without interfering with inner dialog card */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭大图背景"
          onPress={onClose}
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
          }}
        />

        {/* Wide full-viewport dialog card */}
        <View
          style={{
            width: dialogLayout.cardWidth,
            height: dialogLayout.cardHeight,
            maxWidth: "100%",
            maxHeight: "100%",
            borderRadius: isCompact ? 10 : 12,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            overflow: "hidden",
            zIndex: 1,
            padding: isCompact ? 10 : 14,
            gap: 8,
          }}
        >
          {/* Header row: title, dimensions/size, Open Folio, Close */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 10,
            }}
          >
            <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text
                numberOfLines={1}
                style={{
                  color: theme.colors.foreground,
                  fontSize: (theme.fontSize?.base ?? 14),
                  fontWeight: "600",
                  flexShrink: 1,
                }}
              >
                {titleText}
              </Text>
              {!isCompact && headerSubParts.length > 0 ? (
                <Text
                  numberOfLines={1}
                  style={{
                    color: theme.colors.foregroundMuted,
                    fontSize: Math.max(10, smFont - 1),
                    flexShrink: 0,
                  }}
                >
                  {headerSubParts.join(" · ")}
                </Text>
              ) : null}
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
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

          {/* Toolbar row: compare mode + zoom presets & steppers */}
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
                      minHeight: controlMinH,
                      paddingHorizontal: isCompact ? 8 : 10,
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

            {/* Zoom controls */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                borderRadius: 7,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface1,
                padding: 2,
                gap: 2,
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="缩小图片"
                onPress={handleZoomOut}
                disabled={zoom.mode === "fit"}
                style={{
                  minHeight: controlMinH,
                  minWidth: isCompact ? 44 : 28,
                  paddingHorizontal: 6,
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: 5,
                  opacity: zoom.mode === "fit" ? 0.4 : 1,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smFont + 1, fontWeight: "600" }}>
                  −
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="适应窗口"
                accessibilityState={{ selected: zoom.mode === "fit" }}
                onPress={handleZoomReset}
                style={{
                  minHeight: controlMinH,
                  paddingHorizontal: isCompact ? 8 : 9,
                  justifyContent: "center",
                  borderRadius: 5,
                  backgroundColor: zoom.mode === "fit" ? theme.colors.surface2 : "transparent",
                }}
              >
                <Text
                  style={{
                    color: zoom.mode === "fit" ? theme.colors.foreground : theme.colors.foregroundMuted,
                    fontSize: smFont,
                    fontWeight: zoom.mode === "fit" ? "600" : "500",
                  }}
                >
                  适应
                </Text>
              </Pressable>

              {zoomPresets.map((preset) => {
                const active = zoom.mode === "scale" && Math.abs(zoom.scale - preset) < 0.01;
                return (
                  <Pressable
                    key={preset}
                    accessibilityRole="button"
                    accessibilityLabel={`缩放至 ${Math.round(preset * 100)}%`}
                    accessibilityState={{ selected: active }}
                    onPress={() => setZoom({ mode: "scale", scale: preset })}
                    style={{
                      minHeight: controlMinH,
                      paddingHorizontal: isCompact ? 8 : 9,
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
                      {`${Math.round(preset * 100)}%`}
                    </Text>
                  </Pressable>
                );
              })}

              <Pressable
                accessibilityRole="button"
                accessibilityLabel="放大图片"
                onPress={handleZoomIn}
                disabled={zoom.mode === "scale" && zoom.scale >= LIGHTBOX_MAX_ZOOM - 0.01}
                style={{
                  minHeight: controlMinH,
                  minWidth: isCompact ? 44 : 28,
                  paddingHorizontal: 6,
                  alignItems: "center",
                  justifyContent: "center",
                  borderRadius: 5,
                  opacity: zoom.mode === "scale" && zoom.scale >= LIGHTBOX_MAX_ZOOM - 0.01 ? 0.4 : 1,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smFont + 1, fontWeight: "600" }}>
                  +
                </Text>
              </Pressable>

              {!isCompact ? (
                <Text
                  style={{
                    color: theme.colors.accent,
                    fontSize: Math.max(10, smFont - 1),
                    fontWeight: "600",
                    paddingHorizontal: 6,
                  }}
                >
                  {activeGeometry.zoomLabel}
                </Text>
              ) : null}
            </View>
          </View>

          {/* Main image canvas (fills remaining dialog height) */}
          <View style={{ flex: 1, minHeight: 0 }}>
            {mode === "side_by_side" && canCompare && itemA && itemB ? (
              <View
                style={{
                  flex: 1,
                  flexDirection: isCompact ? "column" : "row",
                  gap: 10,
                }}
              >
                <LightboxImagePane
                  taskId={taskId}
                  siteKey={siteKey}
                  siteUrl={siteUrl}
                  siteId={siteId}
                  authGeneration={authGeneration}
                  meta={itemA}
                  badgeLabel={`A · ${safeIndexA + 1}`}
                  zoom={zoom}
                  naturalSize={naturalSizes[sizeKey(itemA.id)] ?? null}
                  fallbackViewport={fallbackPaneViewport}
                  theme={theme}
                  compact={isCompact}
                  onNaturalSize={handleNaturalSize}
                  onViewportMeasure={handlePaneViewportMeasure}
                  onToggleZoom={handleToggleZoom}
                  onOpenFolio={onOpenFolio}
                />
                <LightboxImagePane
                  taskId={taskId}
                  siteKey={siteKey}
                  siteUrl={siteUrl}
                  siteId={siteId}
                  authGeneration={authGeneration}
                  meta={itemB}
                  badgeLabel={`B · ${safeIndexB + 1}`}
                  zoom={zoom}
                  naturalSize={naturalSizes[sizeKey(itemB.id)] ?? null}
                  fallbackViewport={fallbackPaneViewport}
                  theme={theme}
                  compact={isCompact}
                  onNaturalSize={handleNaturalSize}
                  onToggleZoom={handleToggleZoom}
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
                      A · {itemA?.filename || `#${safeIndexA + 1}`}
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
                      B · {itemB?.filename || `#${safeIndexB + 1}`}
                    </Text>
                  </Pressable>
                </View>
                <LightboxImagePane
                  taskId={taskId}
                  siteKey={siteKey}
                  siteUrl={siteUrl}
                  siteId={siteId}
                  authGeneration={authGeneration}
                  meta={activeAbItem}
                  badgeLabel={abShowingB ? `B · ${safeIndexB + 1}` : `A · ${safeIndexA + 1}`}
                  zoom={zoom}
                  naturalSize={naturalSizes[sizeKey(activeAbItem.id)] ?? null}
                  fallbackViewport={fallbackPaneViewport}
                  theme={theme}
                  compact={isCompact}
                  onNaturalSize={handleNaturalSize}
                  onViewportMeasure={handlePaneViewportMeasure}
                  onToggleZoom={handleToggleZoom}
                  onOpenFolio={onOpenFolio}
                />
              </View>
            ) : (
              <LightboxImagePane
                taskId={taskId}
                siteKey={siteKey}
                siteUrl={siteUrl}
                siteId={siteId}
                authGeneration={authGeneration}
                meta={itemA}
                zoom={zoom}
                naturalSize={naturalSizes[sizeKey(itemA.id)] ?? null}
                fallbackViewport={fallbackPaneViewport}
                theme={theme}
                compact={isCompact}
                onNaturalSize={handleNaturalSize}
                onViewportMeasure={handlePaneViewportMeasure}
                onToggleZoom={handleToggleZoom}
                onOpenFolio={onOpenFolio}
              />
            )}
          </View>

          {/* Bottom navigation bar: Prev/Next + real thumbnail strip + shortcut legend */}
          {showThumbnails ? (
            <View
              style={{
                flexDirection: "row",
                flexWrap: showBottomShortcuts ? "nowrap" : "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                paddingTop: 8,
                borderTopWidth: 1,
                borderTopColor: theme.colors.border,
              }}
            >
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
                  flexShrink: 0,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smFont }}>‹ 上一张</Text>
              </Pressable>

              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                style={{ flex: 1, minWidth: 0 }}
                contentContainerStyle={{ gap: 6, alignItems: "center", justifyContent: "center" }}
              >
                {images.map((img, idx) => {
                  const isA = idx === safeIndexA;
                  const isB = canCompare && mode !== "single" && idx === safeIndexB;
                  const badge =
                    isA && mode !== "single" ? `A·${idx + 1}` : isB ? `B·${idx + 1}` : String(idx + 1);
                  return (
                    <LightboxThumbnailButton
                      key={img.id}
                      taskId={taskId}
                      siteKey={siteKey}
                      siteUrl={siteUrl}
                      siteId={siteId}
                      authGeneration={authGeneration}
                      meta={img}
                      active={isA || isB}
                      badgeLabel={badge}
                      compact={isCompact}
                      theme={theme}
                      onPress={() => {
                        if (mode === "single") {
                          setIndexA(idx);
                        } else if (idx !== safeIndexA) {
                          setIndexB(idx);
                        }
                      }}
                    />
                  );
                })}
              </ScrollView>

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
                  flexShrink: 0,
                }}
              >
                <Text style={{ color: theme.colors.foreground, fontSize: smFont }}>下一张 ›</Text>
              </Pressable>

              {showBottomShortcuts ? (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1), flexShrink: 0 }}>
                  ← → 切换{canCompare ? " · Space 切 A/B" : ""} · +/-/0 缩放 · Esc 关闭
                </Text>
              ) : null}
            </View>
          ) : !isCompact ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                paddingTop: 4,
              }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: Math.max(10, smFont - 1) }}>
                点击图片放大/还原 · +/-/0 缩放 · Esc 关闭
              </Text>
            </View>
          ) : null}
        </View>
      </View>
    </NativeModal>
  );
}

/**
 * Sandboxed self-contained HTML prototype stage reusing Paseo's native `<HtmlFrame>`.
 * Enforces single-frame discipline (inline frame pauses while fullscreen viewport Modal is open),
 * zero external network domains, and automatic light/dark 13-token `--paseo-*` synchronization.
 */
export function FolioHtmlPreviewStage({
  taskId,
  siteKey = "",
  siteUrl,
  siteId,
  authGeneration,
  htmlItems,
  defaultExpanded,
  surface = "workbench",
  theme,
  compact,
  onOpenFolio,
  onAttachmentGone,
}: {
  taskId: string;
  siteKey?: string;
  siteUrl?: string;
  siteId?: string;
  authGeneration?: string;
  htmlItems: readonly FolioReviewBriefAttachment[];
  defaultExpanded: boolean;
  surface?: "workbench" | "timeline" | "modal" | "panel";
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
  const { scope, configRevision, refetchSiteStatus } = useRemotePreviewSiteScope({
    siteKey,
    siteUrl,
    siteId,
    authGeneration,
    enabled: shouldFetch,
  });
  const previewSiteKey = {
    siteKey: scope.siteKey,
    displayUrl: scope.displayUrl,
    apiUrl: scope.apiUrl,
    siteId: scope.siteId,
    authGeneration: scope.authGeneration,
  };
  const query = useQuery({
    queryKey: ["folio", "attachment-html", taskId, activeItem?.id ?? "", previewSiteKey],
    queryFn: () =>
      fetchHtml({
        taskId,
        attachmentId: activeItem!.id,
        ...(scope.displayUrl ? { expectedSiteUrl: scope.displayUrl } : {}),
        ...(scope.apiUrl ? { expectedApiUrl: scope.apiUrl } : {}),
        ...(scope.siteId ? { expectedSiteId: scope.siteId } : {}),
        ...(configRevision ? { expectedConfigRevision: configRevision } : {}),
      }),
    enabled: shouldFetch,
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    retry: false,
  });

  useEffect(() => {
    setFrameError("");
  }, [
    activeItem?.id,
    taskId,
    scope.siteKey,
    scope.displayUrl,
    scope.apiUrl,
    scope.siteId,
    scope.authGeneration,
  ]);

  // Only the current query result's server-built controlled static preview copy is ever rendered.
  // Reject responses whose site identity or attachment view no longer matches the current scope.
  const result = query.data?.result;
  const readyResult = result?.state === "ready" ? result : undefined;
  const siteMatches = matchesRemotePreviewSite(query.data?.site, scope);
  const attachmentMatches = !readyResult?.attachmentId || readyResult.attachmentId === activeItem?.id;
  const staleMismatch = Boolean(query.data && (!siteMatches || !attachmentMatches));
  const previewHtml = !query.isError && !staleMismatch && readyResult ? readyResult.html : "";

  useEffect(() => {
    if (query.data && !matchesRemotePreviewSite(query.data.site, scope)) {
      refetchSiteStatus();
    }
  }, [query.data, scope.displayUrl, scope.apiUrl, scope.siteId]);

  useEffect(() => {
    if (
      activeItem &&
      !staleMismatch &&
      query.data?.result.state === "error" &&
      query.data.result.code === "gone"
    ) {
      onAttachmentGone?.(activeItem.id);
    }
  }, [activeItem, query.data, staleMismatch, onAttachmentGone]);

  const themeMode = useMemo(() => detectThemeMode(theme), [theme]);
  const htmlFrameReady = isHtmlFrameAvailable(HtmlFrame);
  const smFont = theme.fontSize?.sm ?? 12;
  const btnMinH = compact ? 44 : 28;

  if (!activeItem) return null;

  const errorMessage = staleMismatch
    ? "站点或附件身份已变化，未展示旧预览，请重试。"
    : query.isError
      ? query.error instanceof Error
        ? query.error.message
        : "拉取 HTML 原型失败"
      : result?.state === "error"
        ? result.message
        : frameError;

  const activePresetObj = findHtmlViewportPreset(viewportPreset);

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
            {formatBytes(activeItem.sizeBytes)} · 受控静态预览 · 禁脚本 · 零外网 · {themeMode === "dark" ? "暗色同步" : "浅色同步"}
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
                    refetchSiteStatus();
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
          ) : previewHtml ? (
            <PreviewFrame
              trust="remote"
              previewHtml={previewHtml}
              theme={theme}
              height={compact ? 280 : 380}
              scrollEnabled={true}
              active={true}
              compact={compact}
              onOpenOriginal={onOpenFolio}
              originalActionLabel="打开 Folio ↗"
              onError={(event) => {
                setFrameError(`沙箱渲染异常：${event.message}`);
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
                  受控静态副本 · script-src &apos;none&apos;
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
              <View style={{ padding: 16, gap: 8, alignItems: "center", justifyContent: "center" }}>
                <Icon name="AlertTriangle" size={20} color={theme.colors.statusWarning} />
                <Text style={{ color: theme.colors.statusWarning, fontSize: smFont, textAlign: "center" }}>
                  {errorMessage}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="在 Folio 中打开原件"
                  onPress={onOpenFolio}
                  style={{
                    minHeight: btnMinH,
                    paddingHorizontal: 12,
                    justifyContent: "center",
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                  }}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: smFont }}>打开 Folio ↗</Text>
                </Pressable>
              </View>
            ) : previewHtml && htmlFrameReady ? (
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
                    <PreviewFrame
                      trust="remote"
                      previewHtml={previewHtml}
                      theme={theme}
                      fill={true}
                      scrollEnabled={true}
                      active={true}
                      compact={compact}
                      onOpenOriginal={onOpenFolio}
                      originalActionLabel="打开 Folio ↗"
                      onError={(event) => {
                        setFrameError(`沙箱渲染异常：${event.message}`);
                      }}
                    />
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
                  <PreviewFrame
                    trust="remote"
                    previewHtml={previewHtml}
                    theme={theme}
                    fill={true}
                    scrollEnabled={true}
                    active={true}
                    compact={compact}
                    onOpenOriginal={onOpenFolio}
                    originalActionLabel="打开 Folio ↗"
                    onError={(event) => {
                      setFrameError(`沙箱渲染异常：${event.message}`);
                    }}
                  />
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
  siteKey = "",
  siteUrl,
  siteId,
  authGeneration,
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
  siteKey?: string;
  siteUrl?: string;
  siteId?: string;
  authGeneration?: string;
  meta: FolioReviewBriefAttachment;
  theme: PluginTheme;
  compact: boolean;
  showAbBadge: boolean;
  onOpenSingle: () => void;
  onOpenAb: () => void;
  onOpenFolio: () => void;
  onAttachmentGone?: (attachmentId: string) => void;
}) {
  const { query, retry } = useRasterImageUri(taskId, meta.id, true, siteKey, {
    siteUrl,
    siteId,
    authGeneration,
  });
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
            onPress={retry}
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
  siteKey = "",
  siteUrl,
  siteId,
  authGeneration,
  attachmentIds,
  attachments,
  defaultHtmlExpanded,
  surface = "workbench",
  theme,
  compact,
  lightboxCompact,
  onOpenFolio,
}: {
  taskId: string;
  siteKey?: string;
  siteUrl?: string;
  siteId?: string;
  authGeneration?: string;
  attachmentIds: readonly string[];
  attachments: readonly FolioReviewBriefAttachment[];
  defaultHtmlExpanded: boolean;
  surface?: "workbench" | "timeline" | "modal" | "panel";
  theme: PluginTheme;
  compact: boolean;
  lightboxCompact?: boolean;
  onOpenFolio: () => void;
}) {
  const [goneIds, setGoneIds] = useState<ReadonlySet<string>>(() => new Set());
  const [lightboxState, setLightboxState] = useState<{
    open: boolean;
    index: number;
    mode: LightboxCompareMode;
  }>({ open: false, index: 0, mode: "single" });
  const { scope } = useRemotePreviewSiteScope({
    siteKey,
    siteUrl,
    siteId,
    authGeneration,
  });
  const resolvedSiteUrl = siteUrl || scope.displayUrl;
  const resolvedSiteId = siteId || scope.siteId;
  const resolvedAuthGeneration = authGeneration || scope.authGeneration;

  useEffect(() => {
    setGoneIds(new Set());
    setLightboxState((prev) => (prev.open ? { ...prev, open: false } : prev));
  }, [taskId, scope.apiUrl, scope.displayUrl, scope.siteId, scope.authGeneration]);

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
          siteKey={siteKey}
          siteUrl={resolvedSiteUrl}
          siteId={resolvedSiteId}
          authGeneration={resolvedAuthGeneration}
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
              siteKey={siteKey}
              siteUrl={resolvedSiteUrl}
              siteId={resolvedSiteId}
              authGeneration={resolvedAuthGeneration}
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
          siteKey={siteKey}
          siteUrl={resolvedSiteUrl}
          siteId={resolvedSiteId}
          authGeneration={resolvedAuthGeneration}
          images={partitioned.imageItems}
          open={lightboxState.open}
          initialIndex={lightboxState.index}
          initialMode={lightboxState.mode}
          theme={theme}
          compact={lightboxCompact ?? compact}
          onClose={() => setLightboxState((prev) => ({ ...prev, open: false }))}
          onOpenFolio={onOpenFolio}
        />
      ) : null}
    </View>
  );
}
