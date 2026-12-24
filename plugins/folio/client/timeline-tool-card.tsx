import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginTimelineItemProps,
  openExternalUrl,
  useAgent,
  useRpc,
} from "@getpaseo/plugin/client";
import { Icon, Markdown, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Image, Pressable, Text, View } from "react-native";
import { folioStatusRpc } from "../shared/contract.js";
import { folioReviewBriefListRpc } from "../shared/review-brief.js";
import { FOLIO_TASK_ID_LABEL } from "../shared/task-agents.js";
import {
  folioAttachmentBytesRpc,
  folioTimelineHydrateRpc,
  type FolioTimelineAttachmentMeta,
  type FolioToolCardData,
} from "../shared/timeline-cards.js";
import { resolveFolioTaskLink } from "../shared/url.js";
import {
  type AttachmentErrorKind,
  type CardTone,
  buildImageDataUri,
  canFetchAttachmentBytes,
  cardChromeForData,
  cardHeaderSubtitle,
  classifyAttachmentError,
  formatBytes,
  isRasterCandidateMime,
  mergeHydratedData,
  resolveSessionGuard,
  shouldCollapseBody,
  shouldTriggerHydrate,
  thumbnailGridLayout,
} from "./timeline-card-logic.js";
import {
  FolioDecisionReceiptBanner,
  FolioReviewBriefCard,
} from "./review-brief-card.js";
import {
  type ReviewDecisionReceipt,
  briefStatusBadgeMeta,
  supportsReviewBriefs,
} from "./review-brief-logic.js";
import { subscribeLightboxKeys } from "./web.js";

function toneColor(theme: PluginTheme, tone: CardTone): string {
  if (tone === "success") return theme.colors.statusSuccess;
  if (tone === "warning") return theme.colors.statusWarning;
  if (tone === "danger") return theme.colors.statusDanger;
  if (tone === "accent") return theme.colors.accent;
  return theme.colors.foregroundMuted;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return "无法打开 Folio 页面。";
}

function useOpenFolioTask(knownFolioUrl: string, taskId: string) {
  const fetchStatus = useRpc(folioStatusRpc);
  const [openError, setOpenError] = useState("");
  const [opening, setOpening] = useState(false);

  const open = useCallback(async () => {
    setOpenError("");
    setOpening(true);
    try {
      let baseUrl = knownFolioUrl.trim();
      if (!baseUrl) {
        const status = await fetchStatus({});
        baseUrl = status.url.trim();
      }
      const target = resolveFolioTaskLink(baseUrl, taskId);
      if (!target.ok) {
        setOpenError(
          target.reason === "unconfigured"
            ? "未配置 Folio 站点地址，无法跳转。"
            : target.message,
        );
        return;
      }
      await openExternalUrl(target.url);
    } catch (error) {
      setOpenError(formatErrorMessage(error));
    } finally {
      setOpening(false);
    }
  }, [fetchStatus, knownFolioUrl, taskId]);

  return { open, openError, opening };
}

function ImageAttachmentTile({
  taskId,
  meta,
  hasConfirmedMeta,
  hydratePending,
  theme,
  compact,
  single,
  overflowCount,
  onPress,
  onOpenFolio,
  onDegrade,
}: {
  taskId: string;
  meta: FolioTimelineAttachmentMeta;
  hasConfirmedMeta: boolean;
  hydratePending: boolean;
  theme: PluginTheme;
  compact: boolean;
  single: boolean;
  overflowCount: number;
  onPress: () => void;
  onOpenFolio: () => void;
  onDegrade: (attId: string, kind: AttachmentErrorKind, message: string) => void;
}) {
  const fetchBytes = useRpc(folioAttachmentBytesRpc);
  const smFont = theme.fontSize?.sm ?? 12;
  const fetchAllowed = canFetchAttachmentBytes({ meta, hasConfirmedMeta, hydratePending });

  const query = useQuery({
    queryKey: ["folio-timeline-attachment", taskId, meta.id],
    queryFn: async () => {
      const bytes = await fetchBytes({ taskId, attachmentId: meta.id });
      const uri = buildImageDataUri(bytes);
      if (!uri) {
        throw new Error("[NOT_RASTER] 非位图格式，不支持原地渲染");
      }
      return uri;
    },
    enabled: fetchAllowed,
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    retry: false,
  });

  const classifiedError = useMemo(
    () => (query.isError ? classifyAttachmentError(query.error) : null),
    [query.error, query.isError],
  );

  useEffect(() => {
    if (classifiedError && (classifiedError.kind === "too_large" || classifiedError.kind === "not_raster")) {
      onDegrade(meta.id, classifiedError.kind, classifiedError.message);
    }
  }, [classifiedError, meta.id, onDegrade]);

  const containerStyle = {
    borderRadius: 7,
    overflow: "hidden" as const,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface0,
    aspectRatio: 16 / 10,
    ...(single
      ? { width: "100%" as const, maxWidth: 340 }
      : { flex: 1, flexBasis: 0, minWidth: 0 }),
  };

  if (!fetchAllowed && hydratePending && !hasConfirmedMeta) {
    return (
      <View style={[containerStyle, { alignItems: "center", justifyContent: "center", gap: 6 }]}>
        <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }} numberOfLines={1}>
          校验类型…
        </Text>
      </View>
    );
  }

  if (query.isPending) {
    return (
      <View style={[containerStyle, { alignItems: "center", justifyContent: "center", gap: 6 }]}>
        <ActivityIndicator size="small" color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }} numberOfLines={1}>
          加载中…
        </Text>
      </View>
    );
  }

  if (query.isError && classifiedError) {
    if (classifiedError.kind === "too_large" || classifiedError.kind === "not_raster") {
      return null;
    }
    return (
      <View
        style={[
          containerStyle,
          { alignItems: "center", justifyContent: "center", padding: 10, gap: 6 },
        ]}
      >
        <Text
          style={{ color: theme.colors.foreground, fontSize: smFont - 1, fontWeight: "600" }}
          numberOfLines={1}
        >
          {meta.filename || meta.id}
        </Text>
        <Text
          style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1, textAlign: "center" }}
          numberOfLines={2}
        >
          {classifiedError.message}
        </Text>
        <View style={{ flexDirection: "row", gap: 8, marginTop: 2, flexWrap: "wrap", justifyContent: "center" }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`重试加载 ${meta.filename}`}
            onPress={() => void query.refetch()}
            style={{
              paddingHorizontal: 10,
              paddingVertical: compact ? 10 : 4,
              minHeight: compact ? 44 : 26,
              justifyContent: "center",
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smFont - 1 }}>重试</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="打开 Folio 查看附件"
            onPress={onOpenFolio}
            style={{
              paddingHorizontal: 10,
              paddingVertical: compact ? 10 : 4,
              minHeight: compact ? 44 : 26,
              justifyContent: "center",
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: smFont - 1 }}>打开 Folio ↗</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  const sizeLabel = formatBytes(meta.sizeBytes);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`预览图片 ${meta.filename || meta.id}`}
      onPress={onPress}
      style={containerStyle}
    >
      <Image
        source={{ uri: query.data }}
        resizeMode="cover"
        style={{ width: "100%", height: "100%" }}
      />
      <View
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          paddingHorizontal: 8,
          paddingVertical: 5,
          backgroundColor: "rgba(0,0,0,0.58)",
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
        }}
      >
        <Text style={{ color: "#FFFFFF", fontSize: smFont - 1, flexShrink: 1 }} numberOfLines={1}>
          {meta.filename || meta.id}
        </Text>
        {sizeLabel ? (
          <Text style={{ color: "rgba(255,255,255,0.82)", fontSize: smFont - 1 }} numberOfLines={1}>
            {sizeLabel}
          </Text>
        ) : null}
      </View>
      {overflowCount > 0 ? (
        <View
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            backgroundColor: "rgba(0,0,0,0.62)",
            alignItems: "center",
            justifyContent: "center",
            gap: 2,
          }}
        >
          <Text style={{ color: "#FFFFFF", fontSize: (theme.fontSize?.lg ?? 18) + 2, fontWeight: "700" }}>
            +{overflowCount}
          </Text>
          <Text style={{ color: "rgba(255,255,255,0.88)", fontSize: smFont - 1 }}>
            共 {overflowCount + 3} 张
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
}

function LightboxImageStage({
  taskId,
  meta,
  theme,
  compact,
  onOpenFolio,
}: {
  taskId: string;
  meta: FolioTimelineAttachmentMeta;
  theme: PluginTheme;
  compact: boolean;
  onOpenFolio: () => void;
}) {
  const fetchBytes = useRpc(folioAttachmentBytesRpc);
  const smFont = theme.fontSize?.sm ?? 12;

  const query = useQuery({
    queryKey: ["folio-timeline-attachment", taskId, meta.id],
    queryFn: async () => {
      const bytes = await fetchBytes({ taskId, attachmentId: meta.id });
      const uri = buildImageDataUri(bytes);
      if (!uri) {
        throw new Error("[NOT_RASTER] 非位图格式，不支持原地渲染");
      }
      return uri;
    },
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    retry: false,
  });

  if (query.isPending) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 8 }}>
        <ActivityIndicator size="large" color={theme.colors.accent} />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>加载原图…</Text>
      </View>
    );
  }

  if (query.isError) {
    const info = classifyAttachmentError(query.error);
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10, padding: 20 }}>
        <Icon name="ImageOff" size={28} color={theme.colors.foregroundMuted} />
        <Text style={{ color: theme.colors.foreground, fontSize: smFont + 1, fontWeight: "600" }}>
          {info.message}
        </Text>
        <View style={{ flexDirection: "row", gap: 10 }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => void query.refetch()}
            style={{
              minHeight: compact ? 44 : 34,
              paddingHorizontal: 14,
              justifyContent: "center",
              borderRadius: 8,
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
              minHeight: compact ? 44 : 34,
              paddingHorizontal: 14,
              justifyContent: "center",
              borderRadius: 8,
              backgroundColor: theme.colors.accent,
            }}
          >
            <Text style={{ color: theme.colors.accentForeground, fontSize: smFont, fontWeight: "600" }}>
              打开 Folio ↗
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <Image
      source={{ uri: query.data }}
      resizeMode="contain"
      style={{ width: "100%", height: "100%" }}
    />
  );
}

function LightboxThumbnail({
  taskId,
  meta,
  active,
  theme,
  onPress,
}: {
  taskId: string;
  meta: FolioTimelineAttachmentMeta;
  active: boolean;
  theme: PluginTheme;
  onPress: () => void;
}) {
  const fetchBytes = useRpc(folioAttachmentBytesRpc);
  const query = useQuery({
    queryKey: ["folio-timeline-attachment", taskId, meta.id],
    queryFn: async () => {
      const bytes = await fetchBytes({ taskId, attachmentId: meta.id });
      const uri = buildImageDataUri(bytes);
      if (!uri) throw new Error("[NOT_RASTER] 非位图格式");
      return uri;
    },
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    retry: false,
  });

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`切换到 ${meta.filename || meta.id}`}
      onPress={onPress}
      style={{
        width: 56,
        height: 36,
        borderRadius: 5,
        overflow: "hidden",
        borderWidth: active ? 2 : 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
        backgroundColor: theme.colors.surface0,
        opacity: active ? 1 : 0.65,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {query.data ? (
        <Image source={{ uri: query.data }} resizeMode="cover" style={{ width: "100%", height: "100%" }} />
      ) : (
        <Icon name="Image" size={14} color={theme.colors.foregroundMuted} />
      )}
    </Pressable>
  );
}

function FileChipRow({
  meta,
  reason,
  theme,
  compact,
  onOpenFolio,
}: {
  meta: FolioTimelineAttachmentMeta;
  reason?: string;
  theme: PluginTheme;
  compact: boolean;
  onOpenFolio: () => void;
}) {
  const smFont = theme.fontSize?.sm ?? 12;
  const sizeLabel = formatBytes(meta.sizeBytes);
  const isWarning = Boolean(reason);
  const detailText = reason
    ? [sizeLabel, reason].filter(Boolean).join(" · ")
    : [meta.mimeType || "附件", sizeLabel].filter(Boolean).join(" · ");

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`在 Folio 中打开 ${meta.filename || meta.id}`}
      onPress={onOpenFolio}
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        paddingHorizontal: 10,
        paddingVertical: compact ? 10 : 7,
        minHeight: compact ? 44 : 32,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: isWarning ? theme.colors.statusWarning : theme.colors.border,
        backgroundColor: theme.colors.surface0,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
        <Icon
          name={isWarning ? "AlertTriangle" : "FileText"}
          size={13}
          color={isWarning ? theme.colors.statusWarning : theme.colors.foregroundMuted}
        />
        <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500", flexShrink: 1 }} numberOfLines={1}>
          {meta.filename || meta.id}
        </Text>
        {detailText ? (
          <Text
            style={{
              color: isWarning ? theme.colors.statusWarning : theme.colors.foregroundMuted,
              fontSize: smFont - 1,
              flexShrink: 1,
            }}
            numberOfLines={1}
          >
            {detailText}
          </Text>
        ) : null}
      </View>
      <Text style={{ color: theme.colors.accent, fontSize: smFont - 1, fontWeight: "500" }}>
        打开 ↗
      </Text>
    </Pressable>
  );
}

function AttachmentGallery({
  taskId,
  attachmentIds,
  attachmentsMeta,
  hydratePending,
  theme,
  compact,
  onOpenFolio,
}: {
  taskId: string;
  attachmentIds: readonly string[];
  attachmentsMeta: readonly FolioTimelineAttachmentMeta[];
  hydratePending: boolean;
  theme: PluginTheme;
  compact: boolean;
  onOpenFolio: () => void;
}) {
  const [degradedMap, setDegradedMap] = useState<Record<string, string>>({});
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  const metaById = useMemo(
    () => new Map(attachmentsMeta.map((m) => [m.id, m])),
    [attachmentsMeta],
  );

  const allMetas = useMemo(
    () =>
      attachmentIds.map(
        (id) =>
          metaById.get(id) ?? {
            id,
            filename: id,
            mimeType: "",
            sizeBytes: null,
          },
      ),
    [attachmentIds, metaById],
  );

  const handleDegrade = useCallback((attId: string, _kind: AttachmentErrorKind, message: string) => {
    setDegradedMap((prev) => (prev[attId] === message ? prev : { ...prev, [attId]: message }));
  }, []);

  const rasterItems = useMemo(
    () => allMetas.filter((m) => isRasterCandidateMime(m) && !degradedMap[m.id]),
    [allMetas, degradedMap],
  );
  const chipItems = useMemo(
    () => allMetas.filter((m) => !isRasterCandidateMime(m) || Boolean(degradedMap[m.id])),
    [allMetas, degradedMap],
  );

  const grid = thumbnailGridLayout(rasterItems.length, compact);
  const visibleImages = rasterItems.slice(0, grid.visibleCount);
  const rows = useMemo(() => {
    const out: FolioTimelineAttachmentMeta[][] = [];
    for (let i = 0; i < visibleImages.length; i += grid.columns) {
      out.push(visibleImages.slice(i, i + grid.columns));
    }
    return out;
  }, [grid.columns, visibleImages]);

  useEffect(() => {
    if (lightboxIndex === null) return;
    if (rasterItems.length === 0) {
      setLightboxIndex(null);
    } else if (lightboxIndex >= rasterItems.length) {
      setLightboxIndex(rasterItems.length - 1);
    }
  }, [lightboxIndex, rasterItems.length]);

  const activeLightbox = lightboxIndex !== null ? rasterItems[lightboxIndex] ?? null : null;

  const goPrev = useCallback(() => {
    setLightboxIndex((prev) => {
      if (prev === null || rasterItems.length <= 1) return prev;
      return (prev - 1 + rasterItems.length) % rasterItems.length;
    });
  }, [rasterItems.length]);

  const goNext = useCallback(() => {
    setLightboxIndex((prev) => {
      if (prev === null || rasterItems.length <= 1) return prev;
      return (prev + 1) % rasterItems.length;
    });
  }, [rasterItems.length]);

  useEffect(() => {
    if (lightboxIndex === null) return;
    return subscribeLightboxKeys({
      onPrev: goPrev,
      onNext: goNext,
      onClose: () => setLightboxIndex(null),
    });
  }, [goNext, goPrev, lightboxIndex]);

  if (allMetas.length === 0) return null;

  const smFont = theme.fontSize?.sm ?? 12;

  return (
    <View style={{ gap: 8 }}>
      {rows.length > 0 ? (
        <View style={{ gap: 8 }}>
          {rows.map((row, rowIdx) => (
            <View key={`row-${rowIdx}`} style={{ flexDirection: "row", gap: 8 }}>
              {row.map((meta, colIdx) => {
                const flatIndex = rowIdx * grid.columns + colIdx;
                const isLastVisible = flatIndex === visibleImages.length - 1;
                return (
                  <ImageAttachmentTile
                    key={meta.id}
                    taskId={taskId}
                    meta={meta}
                    hasConfirmedMeta={metaById.has(meta.id)}
                    hydratePending={hydratePending}
                    theme={theme}
                    compact={compact}
                    single={rasterItems.length === 1}
                    overflowCount={isLastVisible ? grid.overflowCount : 0}
                    onPress={() => setLightboxIndex(flatIndex)}
                    onOpenFolio={onOpenFolio}
                    onDegrade={handleDegrade}
                  />
                );
              })}
              {grid.columns > 1 && row.length < grid.columns
                ? Array.from({ length: grid.columns - row.length }).map((_, fillerIdx) => (
                    <View key={`filler-${fillerIdx}`} style={{ flex: 1, flexBasis: 0, minWidth: 0 }} />
                  ))
                : null}
            </View>
          ))}
        </View>
      ) : null}

      {chipItems.length > 0 ? (
        <View style={{ gap: 6 }}>
          {chipItems.map((meta) => (
            <FileChipRow
              key={meta.id}
              meta={meta}
              reason={degradedMap[meta.id]}
              theme={theme}
              compact={compact}
              onOpenFolio={onOpenFolio}
            />
          ))}
        </View>
      ) : null}

      {activeLightbox && lightboxIndex !== null ? (
        <Modal
          title={`${activeLightbox.filename || activeLightbox.id} · ${lightboxIndex + 1} / ${rasterItems.length}`}
          open={true}
          onOpenChange={(open) => {
            if (!open) setLightboxIndex(null);
          }}
        >
          <Modal.Content scrollable={false} style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
            <View style={{ flex: 1, minHeight: 280, justifyContent: "space-between", padding: compact ? 10 : 16, gap: 12 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }} numberOfLines={1}>
                  {[
                    activeLightbox.mimeType ? activeLightbox.mimeType.replace("image/", "").toUpperCase() : "",
                    formatBytes(activeLightbox.sizeBytes),
                  ]
                    .filter(Boolean)
                    .join(" · ") || activeLightbox.id}
                </Text>
                <Pressable
                  accessibilityRole="button"
                  onPress={onOpenFolio}
                  style={{
                    minHeight: compact ? 44 : 28,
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
              </View>

              <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 8, minHeight: 220 }}>
                {!compact && rasterItems.length > 1 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="上一张图片"
                    onPress={goPrev}
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 18,
                      alignItems: "center",
                      justifyContent: "center",
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    }}
                  >
                    <Icon name="ChevronLeft" size={18} color={theme.colors.foreground} />
                  </Pressable>
                ) : null}

                <View
                  style={{
                    flex: 1,
                    alignSelf: "stretch",
                    minHeight: 220,
                    borderRadius: 8,
                    overflow: "hidden",
                    backgroundColor: theme.colors.surface1,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                  }}
                >
                  <LightboxImageStage
                    taskId={taskId}
                    meta={activeLightbox}
                    theme={theme}
                    compact={compact}
                    onOpenFolio={onOpenFolio}
                  />
                </View>

                {!compact && rasterItems.length > 1 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="下一张图片"
                    onPress={goNext}
                    style={{
                      width: 36,
                      height: 36,
                      borderRadius: 18,
                      alignItems: "center",
                      justifyContent: "center",
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                    }}
                  >
                    <Icon name="ChevronRight" size={18} color={theme.colors.foreground} />
                  </Pressable>
                ) : null}
              </View>

              {compact ? (
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={rasterItems.length <= 1}
                    onPress={goPrev}
                    style={{
                      minHeight: 44,
                      paddingHorizontal: 14,
                      justifyContent: "center",
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                      opacity: rasterItems.length <= 1 ? 0.45 : 1,
                    }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: smFont }}>‹ 上一张</Text>
                  </Pressable>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                    {lightboxIndex + 1} / {rasterItems.length}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    disabled={rasterItems.length <= 1}
                    onPress={goNext}
                    style={{
                      minHeight: 44,
                      paddingHorizontal: 14,
                      justifyContent: "center",
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface1,
                      opacity: rasterItems.length <= 1 ? 0.45 : 1,
                    }}
                  >
                    <Text style={{ color: theme.colors.foreground, fontSize: smFont }}>下一张 ›</Text>
                  </Pressable>
                </View>
              ) : (
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
                    {rasterItems.map((meta, idx) => (
                      <LightboxThumbnail
                        key={meta.id}
                        taskId={taskId}
                        meta={meta}
                        active={idx === lightboxIndex}
                        theme={theme}
                        onPress={() => setLightboxIndex(idx)}
                      />
                    ))}
                  </ScrollView>
                  <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }}>
                    ← → 切换 · Esc 关闭
                  </Text>
                </View>
              )}
            </View>
          </Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

function CollapsibleMarkdown({
  text,
  compact,
  expanded,
  collapsible,
}: {
  text: string;
  compact: boolean;
  expanded: boolean;
  collapsible: boolean;
}) {
  if (!text) return null;
  const maxHeight = compact ? 200 : 240;
  return (
    <View
      style={
        collapsible && !expanded
          ? { maxHeight, overflow: "hidden" }
          : undefined
      }
    >
      <Markdown>{text}</Markdown>
    </View>
  );
}

function InnerBox({
  label,
  labelColor,
  text,
  theme,
}: {
  label: string;
  labelColor: string;
  text: string;
  theme: PluginTheme;
}) {
  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;
  return (
    <View
      style={{
        gap: 4,
        padding: 10,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
      }}
    >
      <Text style={{ color: labelColor, fontSize: smFont - 1, fontWeight: "600" }}>{label}</Text>
      <Text style={{ color: theme.colors.foreground, fontSize: baseFont - 1, lineHeight: (baseFont - 1) * 1.48 }} selectable>
        {text}
      </Text>
    </View>
  );
}

export function FolioToolCardView({
  data,
  theme,
  layout,
  agentTaskId,
  onOpenFolioScreen,
}: {
  data: FolioToolCardData;
  theme: PluginTheme;
  layout: { compact: boolean };
  agentTaskId: string;
  onOpenFolioScreen?: (taskId: string) => void;
}) {
  const compact = layout.compact;
  const smFont = theme.fontSize?.sm ?? 12;
  const baseFont = theme.fontSize?.base ?? 14;
  const codeFont = theme.fontSize?.code ?? 12;

  const guard = useMemo(
    () => resolveSessionGuard({ data, agentTaskId }),
    [agentTaskId, data],
  );
  const hydratePlan = useMemo(
    () =>
      shouldTriggerHydrate({
        data,
        showShellFallbackOnly: guard.showShellFallbackOnly,
        effectiveTaskId: guard.effectiveTaskId,
      }),
    [data, guard.effectiveTaskId, guard.showShellFallbackOnly],
  );

  const hydrateRpc = useRpc(folioTimelineHydrateRpc);
  const hydrateQuery = useQuery({
    queryKey: [
      "folio-timeline-hydrate",
      guard.effectiveTaskId,
      data.action,
      data.entityId,
      data.stageRunId,
      hydratePlan.needContent ? "content" : "meta",
      data.attachmentIds.join(","),
    ],
    queryFn: async () => {
      const response = await hydrateRpc({
        taskId: guard.effectiveTaskId,
        action: data.action,
        ...(data.entityId ? { entityId: data.entityId } : {}),
        ...(data.stageRunId ? { stageRunId: data.stageRunId } : {}),
        ...(data.attachmentIds.length > 0 ? { attachmentIds: data.attachmentIds } : {}),
        needContent: hydratePlan.needContent,
      });
      if (response.result.state !== "ready") {
        throw new Error(response.result.message);
      }
      return response.result.data;
    },
    enabled: hydratePlan.needed,
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    retry: false,
  });

  const merged = useMemo(() => {
    if (hydrateQuery.data) {
      return mergeHydratedData(data, hydrateQuery.data);
    }
    return data;
  }, [data, hydrateQuery.data]);

  const [bodyExpanded, setBodyExpanded] = useState(false);
  const [rawOpen, setRawOpen] = useState(false);
  const [deliveryBriefOpen, setDeliveryBriefOpen] = useState(false);
  const [sectionTouched, setSectionTouched] = useState(false);
  const [openSectionIds, setOpenSectionIds] = useState<Record<string, boolean>>(() => {
    const first = merged.briefSections[0];
    return first ? { [first.id]: true } : {};
  });

  // Auto-open the first brief section once a truncated review brief finishes hydrating.
  useEffect(() => {
    if (sectionTouched || merged.briefSections.length === 0) return;
    if (Object.keys(openSectionIds).length > 0) return;
    const first = merged.briefSections[0];
    if (first) {
      setOpenSectionIds({ [first.id]: true });
    }
  }, [merged.briefSections, openSectionIds, sectionTouched]);

  const knownFolioUrl = hydrateQuery.data?.folioUrl ?? "";
  const { open: openFolio, openError } = useOpenFolioTask(knownFolioUrl, guard.effectiveTaskId);

  const loadBriefList = useRpc(folioReviewBriefListRpc);
  const canQueryLiveBrief =
    !guard.showShellFallbackOnly &&
    Boolean(guard.effectiveTaskId) &&
    data.action === "submit_review_brief" &&
    data.status === "completed";
  const liveBriefQuery = useQuery({
    queryKey: ["folio", "review-brief", guard.effectiveTaskId, "list"],
    queryFn: () => loadBriefList({ taskId: guard.effectiveTaskId }),
    enabled: canQueryLiveBrief,
    staleTime: 5_000,
    retry: false,
  });
  const [historicalBriefExpanded, setHistoricalBriefExpanded] = useState(false);
  const [reviewReceipt, setReviewReceipt] = useState<ReviewDecisionReceipt | null>(null);

  // If this timeline card is a live review brief on a capable Folio site, render the shared
  // interactive memorial card (for the active latest revision) or a collapsed read-only row (for older revisions).
  if (
    canQueryLiveBrief &&
    liveBriefQuery.data &&
    supportsReviewBriefs(liveBriefQuery.data.site.capabilities) &&
    liveBriefQuery.data.result.state === "ready"
  ) {
    const liveActive = liveBriefQuery.data.result.activeBrief;
    const liveSiteUrl = liveBriefQuery.data.site.url || knownFolioUrl;
    if (liveActive && liveActive.status === "pending_review") {
      const sameBrief = !merged.entityId || merged.entityId === liveActive.id;
      const revOlder =
        typeof merged.briefRev === "number" && merged.briefRev < liveActive.latestRev;
      const bottomLineMismatch = Boolean(
        merged.briefBottomLine.trim() &&
          liveActive.revision.bottomLine.trim() &&
          merged.briefBottomLine.trim() !== liveActive.revision.bottomLine.trim(),
      );
      const runMismatch = Boolean(
        merged.stageRunId &&
          liveActive.revision.stageRunId &&
          merged.stageRunId !== liveActive.revision.stageRunId,
      );
      const isHistoricalCall =
        !sameBrief || revOlder || (liveActive.latestRev > 1 && (bottomLineMismatch || runMismatch));

      if (!isHistoricalCall) {
        return (
          <View style={{ gap: 8 }}>
            {reviewReceipt ? (
              <FolioDecisionReceiptBanner
                receipt={reviewReceipt}
                theme={theme}
                compact={compact}
                onDismiss={() => setReviewReceipt(null)}
              />
            ) : null}
            <FolioReviewBriefCard
              taskId={guard.effectiveTaskId}
              brief={liveActive}
              siteUrl={liveSiteUrl}
              theme={theme}
              compact={compact}
              surface="timeline"
              onOpenFolioScreen={onOpenFolioScreen}
              onReceipt={(next) => setReviewReceipt(next)}
            />
          </View>
        );
      }

      const historicalRevLabel =
        typeof merged.briefRev === "number"
          ? `v${merged.briefRev}`
          : liveActive.latestRev > 1
            ? `v${Math.max(1, liveActive.latestRev - 1)}`
            : "历史版";
      return (
        <View style={{ gap: 8 }}>
          {reviewReceipt ? (
            <FolioDecisionReceiptBanner
              receipt={reviewReceipt}
              theme={theme}
              compact={compact}
              onDismiss={() => setReviewReceipt(null)}
            />
          ) : null}
          <View
            style={{
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              overflow: "hidden",
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: historicalBriefExpanded }}
              onPress={() => setHistoricalBriefExpanded((v) => !v)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                paddingHorizontal: 12,
                paddingVertical: compact ? 10 : 8,
                minHeight: compact ? 44 : 36,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600", flex: 1 }} numberOfLines={1}>
                结构化决策简报 · {historicalRevLabel} · 已替代
                <Text style={{ color: theme.colors.foregroundMuted, fontWeight: "400" }}>
                  （仅保留只读快照，默认收起不挂载 HtmlFrame）
                </Text>
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
                {historicalBriefExpanded ? "收起 ▴" : "展开查看 ▸"}
              </Text>
            </Pressable>
            {historicalBriefExpanded ? (
              <View style={{ padding: 10, borderTopWidth: 1, borderTopColor: theme.colors.border, gap: 6 }}>
                {merged.briefBottomLine ? (
                  <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                    {merged.briefBottomLine}
                  </Text>
                ) : null}
                {merged.briefSections.map((sec) => (
                  <View key={sec.id} style={{ gap: 4 }}>
                    <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, fontWeight: "600" }}>
                      {sec.heading}
                    </Text>
                    {sec.body ? <Markdown>{sec.body}</Markdown> : null}
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        </View>
      );
    }

    // Active brief already approved/superseded/revision_requested: render compact collapsed status bar.
    const matchedSummary = liveBriefQuery.data.result.briefs.find(
      (item) => (merged.entityId ? item.id === merged.entityId : true),
    );
    if (matchedSummary && matchedSummary.status !== "pending_review") {
      const badge = briefStatusBadgeMeta(matchedSummary.status);
      return (
        <View style={{ gap: 8 }}>
          {reviewReceipt ? (
            <FolioDecisionReceiptBanner
              receipt={reviewReceipt}
              theme={theme}
              compact={compact}
              onDismiss={() => setReviewReceipt(null)}
            />
          ) : null}
          <View
            style={{
              borderRadius: 10,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface1,
              overflow: "hidden",
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: historicalBriefExpanded }}
              onPress={() => setHistoricalBriefExpanded((v) => !v)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                paddingHorizontal: 12,
                paddingVertical: compact ? 10 : 8,
                minHeight: compact ? 44 : 36,
              }}
            >
              <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600", flex: 1 }} numberOfLines={1}>
                结构化决策简报 · v{matchedSummary.latestRev} · {badge.label}
                <Text style={{ color: theme.colors.foregroundMuted, fontWeight: "400" }}>
                  （默认收起不挂载 HtmlFrame）
                </Text>
              </Text>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 0.5 }}>
                {historicalBriefExpanded ? "收起 ▴" : "展开查看 ▸"}
              </Text>
            </Pressable>
            {historicalBriefExpanded ? (
              <View style={{ padding: 10, borderTopWidth: 1, borderTopColor: theme.colors.border, gap: 6 }}>
                {matchedSummary.bottomLine ? (
                  <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                    {matchedSummary.bottomLine}
                  </Text>
                ) : null}
                {onOpenFolioScreen ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => onOpenFolioScreen(guard.effectiveTaskId)}
                    style={{ minHeight: compact ? 44 : 28, justifyContent: "center", alignSelf: "flex-start" }}
                  >
                    <Text style={{ color: theme.colors.accent, fontSize: smFont, fontWeight: "600" }}>
                      在 Folio 审阅台查看完整记录 ↗
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : null}
          </View>
        </View>
      );
    }
  }

  // Layer 2 guard: ordinary non-Folio sessions show a compact single-line shell fallback with ZERO RPCs.
  if (guard.showShellFallbackOnly) {
    return (
      <View
        style={{
          gap: 6,
          padding: compact ? 10 : 10,
          borderRadius: 10,
          borderWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, flex: 1 }} numberOfLines={1}>
            POST /attachments · {data.attachmentIds.join(", ")}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => setRawOpen((v) => !v)}
            style={{ minHeight: compact ? 44 : 24, justifyContent: "center", paddingHorizontal: 4 }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }}>
              {rawOpen ? "收起命令 ▾" : "原始命令 ▸"}
            </Text>
          </Pressable>
        </View>
        {rawOpen && data.rawPreview ? (
          <View
            style={{
              padding: 8,
              borderRadius: 6,
              backgroundColor: theme.colors.surface0,
              borderWidth: 1,
              borderColor: theme.colors.border,
            }}
          >
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: codeFont - 1 }} selectable>
              {data.rawPreview}
            </Text>
          </View>
        ) : null}
      </View>
    );
  }

  const hydrateBannerState =
    hydratePlan.needed && hydrateQuery.isPending
      ? "loading"
      : hydratePlan.needed && hydrateQuery.isError
        ? "degraded"
        : "idle";

  const chrome = cardChromeForData(merged, hydrateBannerState);
  const subtitle = cardHeaderSubtitle(merged);
  const statusDotColor = toneColor(theme, chrome.statusTone);
  const leftBarColor =
    chrome.leftBarTone === "success"
      ? theme.colors.statusSuccess
      : chrome.leftBarTone === "accent"
        ? theme.colors.accent
        : chrome.leftBarTone === "danger"
          ? theme.colors.statusDanger
          : undefined;

  const mainBodyText =
    merged.action === "submit_review_brief"
      ? ""
      : merged.body || merged.summary;
  const bodyCollapsible = shouldCollapseBody(mainBodyText);

  const allSectionsOpen =
    merged.briefSections.length > 0 &&
    merged.briefSections.every((s) => Boolean(openSectionIds[s.id]));

  const toggleAllSections = () => {
    setSectionTouched(true);
    if (allSectionsOpen) {
      setOpenSectionIds({});
    } else {
      const next: Record<string, boolean> = {};
      for (const s of merged.briefSections) next[s.id] = true;
      setOpenSectionIds(next);
    }
  };

  const toggleSection = (id: string) => {
    setSectionTouched(true);
    setOpenSectionIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <View
      style={{
        gap: 10,
        padding: compact ? 10 : 12,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.border,
        ...(leftBarColor ? { borderLeftWidth: 3, borderLeftColor: leftBarColor } : {}),
        backgroundColor: theme.colors.surface1,
      }}
    >
      {/* Unified single-line header */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
          <Icon name={chrome.icon} size={14} color={leftBarColor ?? theme.colors.foregroundMuted} />
          <Text style={{ color: theme.colors.foreground, fontSize: baseFont - 1, fontWeight: "600" }} numberOfLines={1}>
            {chrome.title}
          </Text>
          {subtitle ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont, flexShrink: 1 }} numberOfLines={1}>
              {subtitle}
            </Text>
          ) : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexShrink: 0 }}>
          <View
            style={{
              width: 6,
              height: 6,
              borderRadius: 3,
              backgroundColor: statusDotColor,
            }}
          />
          <Text style={{ color: statusDotColor, fontSize: smFont, fontWeight: "500" }} numberOfLines={1}>
            {chrome.statusLabel}
          </Text>
        </View>
      </View>

      {/* Evidence command & commit header box */}
      {merged.action === "add_evidence" && (merged.command || merged.commitSha) ? (
        <View
          style={{
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 8,
          }}
        >
          {merged.command ? (
            <Text style={{ color: theme.colors.foreground, fontSize: codeFont - 1, flexShrink: 1 }} selectable>
              $ {merged.command}
            </Text>
          ) : null}
          {merged.commitSha ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: codeFont - 1 }} selectable>
              {merged.commitSha.slice(0, 8)}
            </Text>
          ) : null}
        </View>
      ) : null}

      {/* Review brief pinned bottom line + accordion sections + read-only decisions */}
      {merged.action === "submit_review_brief" ? (
        <View style={{ gap: 8 }}>
          {merged.briefBottomLine ? (
            <InnerBox
              label="核心结论"
              labelColor={theme.colors.accent}
              text={merged.briefBottomLine}
              theme={theme}
            />
          ) : null}

          {merged.briefSections.length > 0 ? (
            <View style={{ gap: 6 }}>
              {merged.briefSections.map((sec, idx) => {
                const isOpen = Boolean(openSectionIds[sec.id]);
                return (
                  <View
                    key={sec.id}
                    style={{
                      borderRadius: 7,
                      borderWidth: 1,
                      borderColor: theme.colors.border,
                      backgroundColor: theme.colors.surface0,
                      overflow: "hidden",
                    }}
                  >
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => toggleSection(sec.id)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        paddingHorizontal: 10,
                        paddingVertical: compact ? 10 : 8,
                        minHeight: compact ? 44 : 34,
                      }}
                    >
                      <Text
                        style={{ color: theme.colors.foreground, fontSize: smFont + 1, fontWeight: "500", flex: 1 }}
                        numberOfLines={1}
                      >
                        {idx + 1}. {sec.heading}
                      </Text>
                      <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }}>
                        {isOpen ? "收起 ▾" : "展开 ▸"}
                      </Text>
                    </Pressable>
                    {isOpen && sec.body ? (
                      <View
                        style={{
                          paddingHorizontal: 10,
                          paddingBottom: 10,
                          borderTopWidth: 1,
                          borderTopColor: theme.colors.border,
                          paddingTop: 8,
                        }}
                      >
                        <Markdown>{sec.body}</Markdown>
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}

          {merged.briefDecisions.length > 0 ? (
            <View
              style={{
                gap: 6,
                padding: 10,
                borderRadius: 7,
                borderWidth: 1,
                borderColor: theme.colors.border,
                backgroundColor: theme.colors.surface0,
              }}
            >
              {merged.briefDecisions.map((dec) => (
                <View key={dec.id} style={{ gap: 5 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                    待拍板 · {dec.prompt}
                  </Text>
                  {dec.options.length > 0 ? (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                      {dec.options.map((opt, optIdx) => (
                        <View
                          key={`${dec.id}-${optIdx}`}
                          style={{
                            paddingHorizontal: 8,
                            paddingVertical: 4,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: theme.colors.border,
                            backgroundColor: theme.colors.surface2,
                          }}
                        >
                          <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }}>
                            {opt}
                          </Text>
                        </View>
                      ))}
                    </View>
                  ) : null}
                </View>
              ))}
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }}>
                审阅拍板与批注请在 Folio 页面完成，时间线仅作只读预览。
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Main Markdown body for comment / delivery / reject / evidence */}
      {mainBodyText ? (
        <CollapsibleMarkdown
          text={mainBodyText}
          compact={compact}
          expanded={bodyExpanded}
          collapsible={bodyCollapsible}
        />
      ) : null}

      {/* Next step box for deliver_stage / reject_stage */}
      {merged.action === "deliver_stage" && merged.nextAction ? (
        <InnerBox
          label="下一步指引"
          labelColor={theme.colors.statusSuccess}
          text={merged.nextAction}
          theme={theme}
        />
      ) : null}
      {merged.action === "reject_stage" && merged.nextAction ? (
        <InnerBox
          label="修复后下一步"
          labelColor={theme.colors.statusDanger}
          text={merged.nextAction}
          theme={theme}
        />
      ) : null}

      {/* Optional attached delivery brief */}
      {merged.action === "deliver_stage" && merged.briefSections.length > 0 ? (
        <View
          style={{
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            overflow: "hidden",
          }}
        >
          <Pressable
            accessibilityRole="button"
            onPress={() => setDeliveryBriefOpen((v) => !v)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 10,
              paddingVertical: compact ? 10 : 7,
              minHeight: compact ? 44 : 32,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "500" }}>
              附带交付简报 · {merged.briefSections.length} 个分节
            </Text>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont - 1 }}>
              {deliveryBriefOpen ? "收起 ▾" : "展开查看 ▸"}
            </Text>
          </Pressable>
          {deliveryBriefOpen ? (
            <View style={{ padding: 10, gap: 8, borderTopWidth: 1, borderTopColor: theme.colors.border }}>
              {merged.briefBottomLine ? (
                <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                  {merged.briefBottomLine}
                </Text>
              ) : null}
              {merged.briefSections.map((sec) => (
                <View key={sec.id} style={{ gap: 4 }}>
                  <Text style={{ color: theme.colors.foreground, fontSize: smFont, fontWeight: "600" }}>
                    {sec.heading}
                  </Text>
                  {sec.body ? <Markdown>{sec.body}</Markdown> : null}
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Tool failure message */}
      {merged.status === "failed" && merged.errorText ? (
        <View
          style={{
            padding: 9,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: smFont }} selectable>
            {merged.errorText}
          </Text>
        </View>
      ) : null}

      {/* Truncation lazy-loading / degraded notice */}
      {hydrateBannerState === "loading" ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.accent,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <ActivityIndicator size="small" color={theme.colors.accent} />
          <Text style={{ color: theme.colors.accent, fontSize: smFont, flex: 1 }}>
            检测到工具入参或输出被截断，正在按记录 ID 拉取完整正文与附件…
          </Text>
        </View>
      ) : null}

      {hydrateBannerState === "degraded" ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.statusWarning,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Text style={{ color: theme.colors.statusWarning, fontSize: smFont, flex: 1, minWidth: 160 }}>
            {hydrateQuery.error instanceof Error && hydrateQuery.error.message
              ? `${hydrateQuery.error.message}；已保留已有摘要。`
              : "Folio 当前离线或令牌未授权，无法补全完整内容；已保留已有摘要。"}
          </Text>
          <Pressable
            accessibilityRole="button"
            onPress={() => void hydrateQuery.refetch()}
            style={{
              minHeight: compact ? 44 : 26,
              paddingHorizontal: 10,
              justifyContent: "center",
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface2,
            }}
          >
            <Text style={{ color: theme.colors.foreground, fontSize: smFont - 1 }}>重试</Text>
          </Pressable>
        </View>
      ) : null}

      {/* Attachments thumbnail grid + non-image / degraded file chips */}
      {guard.effectiveTaskId && merged.attachmentIds.length > 0 ? (
        <AttachmentGallery
          taskId={guard.effectiveTaskId}
          attachmentIds={merged.attachmentIds}
          attachmentsMeta={merged.attachmentsMeta}
          hydratePending={hydratePlan.needed && hydrateQuery.isPending}
          theme={theme}
          compact={compact}
          onOpenFolio={() => void openFolio()}
        />
      ) : null}

      {/* Collapsible raw JSON / shell command */}
      {rawOpen && merged.rawPreview ? (
        <View
          style={{
            padding: 10,
            borderRadius: 7,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
          }}
        >
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: codeFont - 1 }} selectable>
            {merged.rawPreview}
          </Text>
        </View>
      ) : null}

      {openError ? (
        <Text style={{ color: theme.colors.statusDanger, fontSize: smFont }}>{openError}</Text>
      ) : null}

      {/* Unified low-contrast footer */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
          paddingTop: 6,
          borderTopWidth: 1,
          borderTopColor: theme.colors.border,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 12 }}>
          {bodyCollapsible ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setBodyExpanded((v) => !v)}
              style={{ minHeight: compact ? 44 : 24, justifyContent: "center" }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                {bodyExpanded ? "收起正文 ▴" : "展开全文 ▾"}
              </Text>
            </Pressable>
          ) : null}

          {merged.action === "submit_review_brief" && merged.briefSections.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={toggleAllSections}
              style={{ minHeight: compact ? 44 : 24, justifyContent: "center" }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                {allSectionsOpen ? "收起全部分节" : `展开全部 ${merged.briefSections.length} 节`}
              </Text>
            </Pressable>
          ) : null}

          {merged.rawPreview ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => setRawOpen((v) => !v)}
              style={{ minHeight: compact ? 44 : 24, justifyContent: "center" }}
            >
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: smFont }}>
                {rawOpen ? `收起${chrome.rawToggleLabel} ▾` : `${chrome.rawToggleLabel} ▸`}
              </Text>
            </Pressable>
          ) : null}
        </View>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={chrome.folioLinkLabel}
          onPress={() => void openFolio()}
          style={{ minHeight: compact ? 44 : 24, justifyContent: "center" }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: smFont, fontWeight: "500" }}>
            {chrome.folioLinkLabel}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

export function FolioToolCardTimeline({
  agentId,
  item,
  theme,
  layout,
  onOpenFolioScreen,
}: PluginTimelineItemProps<FolioToolCardData> & {
  onOpenFolioScreen?: (taskId: string) => void;
}) {
  const agentTaskId = useAgent(agentId, (agent) => agent.labels?.[FOLIO_TASK_ID_LABEL]?.trim() ?? "");
  return (
    <View style={{ paddingVertical: 4 }}>
      <FolioToolCardView
        data={item.data}
        theme={theme}
        layout={layout}
        agentTaskId={agentTaskId ?? ""}
        onOpenFolioScreen={onOpenFolioScreen}
      />
    </View>
  );
}
