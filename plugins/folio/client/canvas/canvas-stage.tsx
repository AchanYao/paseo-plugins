import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { HtmlFrame, type HtmlFrameErrorEvent, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { useQueries } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  parseSandboxMessage,
  type HostToSandboxMessage,
  type SandboxBadgeItem,
} from "../../shared/canvas/bridge.js";
import {
  ASSET_CHUNK_MAX_BASE64_CHARS,
  canvasGetAssetRpc,
  type AnnotationRect,
  type AnnotationTarget,
  type CanvasCardAsset,
  type CanvasMode,
  type DecisionChoice,
} from "../../shared/canvas/contract.js";
import { buildSandboxDocument } from "../../shared/canvas/sandbox-document.js";
import {
  bytesToBase64Chunks,
  extractReferencedAssetIds,
  extractThemeTokens,
  isHtmlFrameSupported,
} from "./logic.js";
import { PreviewFrame, type PreviewFrameFallbackInfo } from "../preview-frame.js";
import { useCanvasStorageGeneration } from "./storage-generation.js";

function CanvasPreviewUnavailable({
  theme,
  activeVersion,
  totalVersions,
  openCount,
  resolvedCount,
  reason,
}: {
  theme: PluginTheme;
  activeVersion: number;
  totalVersions: number;
  openCount: number;
  resolvedCount: number;
  reason: PreviewFrameFallbackInfo["reason"];
}) {
  const title =
    reason === "timeout"
      ? "沙箱 HtmlFrame 未完成就绪握手（可能是 GPUI 占位帧），已降级为不渲染"
      : "当前 Paseo 客户端未提供可用的沙箱 HtmlFrame，已降级为不渲染";
  return (
    <View
      style={{
        padding: 14,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: theme.colors.statusWarning,
        backgroundColor: theme.colors.surface2,
        gap: 8,
      }}
    >
      <Text
        style={{
          color: theme.colors.statusWarning,
          fontSize: 14,
          fontWeight: "600",
        }}
      >
        {title}
      </Text>
      <Text
        style={{
          color: theme.colors.foregroundMuted,
          fontSize: 13,
          lineHeight: 19,
        }}
      >
        为避免非沙箱执行风险，插件不会直接内嵌未隔离 HTML，也不会回退到不安全的容器；当前仍可查看版本信息并管理已有批注。
      </Text>
      <Text
        style={{
          color: theme.colors.foreground,
          fontSize: 12,
        }}
      >
        版本：v{activeVersion}（共 {totalVersions} 版） · 待发批注：{openCount} 条 · 已处理：{resolvedCount} 条
      </Text>
    </View>
  );
}

function CanvasAssetBridge({
  workspaceId,
  cardId,
  assets,
  isReady,
  readyCount,
  retryNonce,
  postMessage,
  onAssetStatusChange,
}: {
  workspaceId: string;
  cardId: string;
  assets: readonly CanvasCardAsset[];
  isReady: boolean;
  readyCount: number;
  retryNonce: number;
  postMessage: (message: HostToSandboxMessage) => void;
  onAssetStatusChange: (status: { failedCount: number; lastError: string; retryFailed: () => void }) => void;
}) {
  const getAsset = useRpc(canvasGetAssetRpc);
  const storage = useCanvasStorageGeneration();
  const sentForReadyCountRef = useRef<number>(-1);
  const sentAssetIdsRef = useRef<Set<string>>(new Set());
  const prevRetryNonceRef = useRef<number>(retryNonce);
  const onAssetStatusChangeRef = useRef(onAssetStatusChange);
  onAssetStatusChangeRef.current = onAssetStatusChange;

  const queries = useQueries({
    queries: assets.map((asset) => ({
      queryKey: ["canvas", "asset", workspaceId, cardId, asset.assetId, storage] as const,
      queryFn: () =>
        getAsset({
          workspaceId,
          cardId,
          assetId: asset.assetId,
          storageGeneration: storage,
        }),
      staleTime: Infinity,
      gcTime: 10 * 60 * 1000,
    })),
  });

  const queriesRef = useRef(queries);
  queriesRef.current = queries;

  const retryFailed = useCallback(() => {
    for (const q of queriesRef.current) {
      if (q.isError) {
        void q.refetch();
      }
    }
  }, []);

  // Retry ONLY failed asset queries when retryNonce increments (e.g. subscription error -> live).
  useEffect(() => {
    if (retryNonce === prevRetryNonceRef.current) return;
    prevRetryNonceRef.current = retryNonce;
    retryFailed();
  }, [retryNonce, retryFailed]);

  // Surface failed asset count and retry callback to CanvasStage (primitives only as deps to avoid render loops).
  let failedCount = 0;
  let lastError = "";
  for (const q of queries) {
    if (q.isError) {
      failedCount += 1;
      if (!lastError) {
        lastError = q.error instanceof Error ? q.error.message : String(q.error ?? "");
      }
    }
  }
  useEffect(() => {
    onAssetStatusChangeRef.current({ failedCount, lastError, retryFailed });
  }, [failedCount, lastError, retryFailed]);

  useEffect(() => {
    return () => {
      onAssetStatusChangeRef.current({ failedCount: 0, lastError: "", retryFailed: () => undefined });
    };
  }, []);

  useEffect(() => {
    if (!isReady || readyCount <= 0) return;
    if (sentForReadyCountRef.current !== readyCount) {
      sentForReadyCountRef.current = readyCount;
      sentAssetIdsRef.current = new Set();
    }
    for (let i = 0; i < assets.length; i += 1) {
      const asset = assets[i]!;
      if (sentAssetIdsRef.current.has(asset.assetId)) continue;
      const bytes = queries[i]?.data;
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) continue;

      const chunks = bytesToBase64Chunks(bytes, ASSET_CHUNK_MAX_BASE64_CHARS);
      for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
        postMessage({
          type: "canvas:asset-chunk",
          assetId: asset.assetId,
          mimeType: asset.mimeType,
          chunkIndex,
          totalChunks: chunks.length,
          dataBase64: chunks[chunkIndex]!,
        });
      }
      sentAssetIdsRef.current.add(asset.assetId);
    }
  }, [assets, postMessage, isReady, queries, readyCount]);

  return null;
}

export interface CanvasSelectionMeta {
  timecodeSec?: number;
  timecodeLabel?: string;
  decisionChoice?: DecisionChoice;
}

export interface CanvasScrollSignal {
  cardId: string;
  version: number;
  storage: string;
  html: string;
  annotationId: string;
  timecodeSec?: number;
}

export interface CanvasStageProps {
  cardId: string;
  workspaceId?: string;
  activeVersion: number;
  totalVersions: number;
  html: string;
  assets?: readonly CanvasCardAsset[];
  mode: CanvasMode;
  theme: PluginTheme;
  badges: readonly SandboxBadgeItem[];
  selectedAnnotationId: string | null;
  draftRect: AnnotationRect | null;
  viewportWidth: number | null;
  openCount: number;
  resolvedCount: number;
  scrollToSignal: CanvasScrollSignal | null;
  onScrollHandled: (signal: CanvasScrollSignal) => void;
  clearDraftNonce: number;
  pinTimecodeNonce?: number;
  retryAssetNonce?: number;
  minHeight?: number;
  maxHeight?: number;
  onSelectTarget: (target: AnnotationTarget, meta?: CanvasSelectionMeta) => void;
  onBadgeClick: (annotationId: string) => void;
  onMediaStateChange?: (state: { hasMedia: boolean; mediaCount: number }) => void;
}

export function CanvasStage({
  cardId,
  workspaceId,
  activeVersion,
  totalVersions,
  html,
  assets,
  mode,
  theme,
  badges,
  selectedAnnotationId,
  draftRect,
  viewportWidth,
  openCount,
  resolvedCount,
  scrollToSignal,
  onScrollHandled,
  clearDraftNonce,
  pinTimecodeNonce = 0,
  retryAssetNonce = 0,
  minHeight = 220,
  maxHeight = 560,
  onSelectTarget,
  onBadgeClick,
  onMediaStateChange,
}: CanvasStageProps) {
  const frameRef = useRef<HtmlFrameHandle>(null);
  const readyRef = useRef(false);
  const handledScroll = useRef<CanvasScrollSignal | null>(null);
  const pendingPinRef = useRef(false);
  const lastHandledPinNonceRef = useRef(pinTimecodeNonce);
  const onMediaStateChangeRef = useRef(onMediaStateChange);
  onMediaStateChangeRef.current = onMediaStateChange;
  const [frameError, setFrameError] = useState<string>("");
  const [decodeErrorIds, setDecodeErrorIds] = useState<Record<string, string>>({});
  const [readyState, setReadyState] = useState<{ docKey: string; count: number }>({ docKey: "", count: 0 });
  const [assetStatus, setAssetStatus] = useState<{
    failedCount: number;
    lastError: string;
    retryFailed: () => void;
  }>({ failedCount: 0, lastError: "", retryFailed: () => undefined });
  const instanceId = useId();
  const storageGeneration = useCanvasStorageGeneration();
  const [doc, setDoc] = useState({ serial: 0, workspaceId, cardId, activeVersion, html, storageGeneration });
  if (
    doc.workspaceId !== workspaceId || doc.cardId !== cardId || doc.activeVersion !== activeVersion ||
    doc.html !== html || doc.storageGeneration !== storageGeneration
  ) {
    setDoc({ serial: doc.serial + 1, workspaceId, cardId, activeVersion, html, storageGeneration });
  }
  const docInstanceKey = `${instanceId}:${cardId}:v${activeVersion}:${doc.serial}`;
  const docInstanceKeyRef = useRef<string | null>(null);
  const isDocReady = readyState.docKey === docInstanceKey;
  const postMessage = useCallback((message: HostToSandboxMessage) => {
    if (docInstanceKeyRef.current === docInstanceKey && readyRef.current) {
      frameRef.current?.postMessage({ ...message, frameId: docInstanceKey });
    }
  }, [docInstanceKey]);

  const themeTokens = useMemo(() => extractThemeTokens(theme), [theme]);
  const supported = isHtmlFrameSupported(HtmlFrame);
  const referencedAssets = useMemo(() => {
    if (!assets || assets.length === 0) return [];
    const referencedIds = new Set(extractReferencedAssetIds(html));
    if (referencedIds.size === 0) return [];
    return assets.filter((asset) => referencedIds.has(asset.assetId));
  }, [assets, html]);

  const initialThemeRef = useRef(themeTokens);
  const initialModeRef = useRef(mode);
  const initialBadgesRef = useRef(badges);
  const initialSelectedRef = useRef(selectedAnnotationId);
  const initialViewportRef = useRef(viewportWidth);
  initialThemeRef.current = themeTokens;
  initialModeRef.current = mode;
  initialBadgesRef.current = badges;
  initialSelectedRef.current = selectedAnnotationId;
  initialViewportRef.current = viewportWidth;

  // Rebuild iframe document only when card, version, or HTML changes (and HtmlFrame is available).
  // Mode, badges, theme, and viewport width sync via postMessage without reloading the iframe.
  const documentHtml = useMemo(() => {
    if (!supported) return "";
    return buildSandboxDocument({
      frameId: docInstanceKey,
      html,
      mode: initialModeRef.current,
      theme: initialThemeRef.current,
      annotations: initialBadgesRef.current,
      selectedAnnotationId: initialSelectedRef.current,
      viewportWidth: initialViewportRef.current,
    });
  }, [supported, docInstanceKey, html]);

  useLayoutEffect(() => {
    docInstanceKeyRef.current = docInstanceKey;
    readyRef.current = false;
    pendingPinRef.current = false;
    setFrameError("");
    setDecodeErrorIds({});
    onMediaStateChangeRef.current?.({ hasMedia: false, mediaCount: 0 });
    return () => { docInstanceKeyRef.current = null; };
  }, [docInstanceKey]);

  const latestSyncPayload = useMemo<HostToSandboxMessage>(
    () => ({
      type: "canvas:sync",
      mode,
      theme: themeTokens,
      annotations: [...badges],
      selectedAnnotationId,
      draftRect,
      viewportWidth,
    }),
    [mode, themeTokens, badges, selectedAnnotationId, draftRect, viewportWidth],
  );

  const latestSyncRef = useRef(latestSyncPayload);
  latestSyncRef.current = latestSyncPayload;

  useEffect(() => {
    postMessage(latestSyncPayload);
  }, [latestSyncPayload, postMessage]);

  useEffect(() => {
    if (!scrollToSignal || handledScroll.current === scrollToSignal) return;
    const current = scrollToSignal.cardId === cardId && scrollToSignal.version === activeVersion &&
      scrollToSignal.storage === storageGeneration && scrollToSignal.html === html;
    if (current && !isDocReady) return;
    handledScroll.current = scrollToSignal;
    if (current) {
      postMessage({
        type: "canvas:scroll-to",
        annotationId: scrollToSignal.annotationId,
        timecodeSec: scrollToSignal.timecodeSec,
      });
    }
    onScrollHandled(scrollToSignal);
  }, [activeVersion, cardId, html, isDocReady, onScrollHandled, postMessage, scrollToSignal, storageGeneration]);

  useEffect(() => {
    if (clearDraftNonce === 0 || !readyRef.current) return;
    postMessage({
      type: "canvas:clear-draft",
    });
  }, [clearDraftNonce, postMessage]);

  useEffect(() => {
    if (pinTimecodeNonce === 0) {
      lastHandledPinNonceRef.current = 0;
      pendingPinRef.current = false;
      return;
    }
    if (pinTimecodeNonce === lastHandledPinNonceRef.current) return;
    lastHandledPinNonceRef.current = pinTimecodeNonce;
    if (!readyRef.current) {
      pendingPinRef.current = true;
      return;
    }
    pendingPinRef.current = false;
    postMessage({
      type: "canvas:pin-timecode",
    });
  }, [pinTimecodeNonce, postMessage]);

  const isReadyMessage = (raw: unknown) => {
    if (docInstanceKeyRef.current !== docInstanceKey) return false;
    const parsed = parseSandboxMessage(raw, docInstanceKey);
    return parsed.ok && parsed.message.type === "canvas:ready";
  };

  const handleMessage = useCallback(
    (raw: unknown) => {
      if (docInstanceKeyRef.current !== docInstanceKey) return;
      const parsed = parseSandboxMessage(raw, docInstanceKey);
      if (!parsed.ok) return;
      const msg = parsed.message;
      if (msg.type === "canvas:ready") {
        readyRef.current = true;
        setFrameError("");
        setDecodeErrorIds({});
        setReadyState((prev) => ({
          docKey: docInstanceKey,
          count: prev.count + 1,
        }));
        postMessage(latestSyncRef.current);
        if (pendingPinRef.current) {
          pendingPinRef.current = false;
          postMessage({
            type: "canvas:pin-timecode",
          });
        }
      } else if (!readyRef.current) {
        return;
      } else if (msg.type === "canvas:media-state") {
        onMediaStateChange?.({ hasMedia: msg.hasMedia, mediaCount: msg.mediaCount });
      } else if (msg.type === "canvas:select") {
        const meta: CanvasSelectionMeta | undefined =
          msg.timecodeSec !== undefined || msg.timecodeLabel || msg.decisionChoice
            ? {
                ...(msg.timecodeSec !== undefined ? { timecodeSec: msg.timecodeSec } : {}),
                ...(msg.timecodeLabel ? { timecodeLabel: msg.timecodeLabel } : {}),
                ...(msg.decisionChoice ? { decisionChoice: msg.decisionChoice } : {}),
              }
            : undefined;
        onSelectTarget(msg.target, meta);
      } else if (msg.type === "canvas:decision-select") {
        onSelectTarget(msg.target, { decisionChoice: msg.decisionChoice });
      } else if (msg.type === "canvas:badge-click") {
        onBadgeClick(msg.annotationId);
      } else if (msg.type === "canvas:asset-error") {
        setDecodeErrorIds((prev) =>
          prev[msg.assetId] === msg.message ? prev : { ...prev, [msg.assetId]: msg.message },
        );
      } else if (msg.type === "canvas:error") {
        setFrameError(msg.message);
      }
    },
    [docInstanceKey, onBadgeClick, onMediaStateChange, onSelectTarget, postMessage],
  );

  const handleAssetStatusChange = useCallback(
    (next: { failedCount: number; lastError: string; retryFailed: () => void }) => {
      setAssetStatus((prev) =>
        prev.failedCount === next.failedCount &&
        prev.lastError === next.lastError &&
        prev.retryFailed === next.retryFailed
          ? prev
          : next,
      );
    },
    [],
  );

  const decodeErrorEntries = Object.entries(decodeErrorIds);
  const totalFailedAssets = assetStatus.failedCount + decodeErrorEntries.length;
  const assetErrorMessage = assetStatus.lastError || decodeErrorEntries[0]?.[1] || "";

  const handleRetryAssets = useCallback(() => {
    setDecodeErrorIds({});
    assetStatus.retryFailed();
    if (decodeErrorEntries.length > 0 && readyRef.current) {
      setReadyState((prev) => ({
        docKey: docInstanceKey,
        count: prev.count + 1,
      }));
    }
  }, [assetStatus, decodeErrorEntries.length, docInstanceKey]);

  const handleFrameError = useCallback((event: HtmlFrameErrorEvent) => {
    if (docInstanceKeyRef.current === docInstanceKey) setFrameError(event.message);
  }, [docInstanceKey]);

  if (!supported) {
    return (
      <CanvasPreviewUnavailable
        theme={theme}
        activeVersion={activeVersion}
        totalVersions={totalVersions}
        openCount={openCount}
        resolvedCount={resolvedCount}
        reason="missing"
      />
    );
  }

  return (
    <View style={{ width: "100%" }}>
      {workspaceId && referencedAssets.length > 0 ? (
        <CanvasAssetBridge
          key={`assets:${docInstanceKey}`}
          workspaceId={workspaceId}
          cardId={cardId}
          assets={referencedAssets}
          isReady={isDocReady}
          readyCount={isDocReady ? readyState.count : 0}
          retryNonce={retryAssetNonce}
          postMessage={postMessage}
          onAssetStatusChange={handleAssetStatusChange}
        />
      ) : null}
      <PreviewFrame
        trust="local"
        key={`frame:${docInstanceKey}`}
        frameRef={frameRef}
        html={documentHtml}
        theme={theme}
        autoHeight={{ min: minHeight, max: maxHeight }}
        onMessage={handleMessage}
        onError={handleFrameError}
        isReadyMessage={isReadyMessage}
        compact={false}
        fallback={(info: PreviewFrameFallbackInfo) => (
          <CanvasPreviewUnavailable
            theme={theme}
            activeVersion={activeVersion}
            totalVersions={totalVersions}
            openCount={openCount}
            resolvedCount={resolvedCount}
            reason={info.reason}
          />
        )}
      />
      {totalFailedAssets > 0 ? (
        <View
          style={{
            marginTop: 6,
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderRadius: 6,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12, flexShrink: 1 }}>
            图片加载失败（{totalFailedAssets} 张）{assetErrorMessage ? `：${assetErrorMessage}` : ""}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重试加载图片"
            onPress={handleRetryAssets}
            style={{
              minHeight: 28,
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.accent,
              backgroundColor: theme.colors.surface1,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: "600" }}>
              重试
            </Text>
          </Pressable>
        </View>
      ) : null}
      {frameError ? (
        <View
          style={{
            marginTop: 6,
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 6,
            backgroundColor: theme.colors.surface2,
            borderWidth: 1,
            borderColor: theme.colors.statusDanger,
          }}
        >
          <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>
            沙箱提示：{frameError}
          </Text>
        </View>
      ) : null}
    </View>
  );
}
