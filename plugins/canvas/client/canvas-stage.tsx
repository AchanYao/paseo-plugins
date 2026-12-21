import type { PluginTheme } from "@getpaseo/plugin";
import { HtmlFrame, type HtmlFrameErrorEvent, type HtmlFrameHandle } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  parseSandboxMessage,
  type HostToSandboxMessage,
  type SandboxBadgeItem,
} from "../shared/bridge.js";
import type { AnnotationRect, AnnotationTarget, CanvasMode } from "../shared/contract.js";
import { buildSandboxDocument } from "../shared/sandbox-document.js";
import { extractThemeTokens, isHtmlFrameSupported } from "./logic.js";

export interface CanvasStageProps {
  cardId: string;
  activeVersion: number;
  totalVersions: number;
  html: string;
  mode: CanvasMode;
  theme: PluginTheme;
  badges: readonly SandboxBadgeItem[];
  selectedAnnotationId: string | null;
  draftRect: AnnotationRect | null;
  viewportWidth: number | null;
  openCount: number;
  resolvedCount: number;
  scrollToSignal: { annotationId: string; nonce: number } | null;
  clearDraftNonce: number;
  minHeight?: number;
  maxHeight?: number;
  onSelectTarget: (target: AnnotationTarget) => void;
  onBadgeClick: (annotationId: string) => void;
}

export function CanvasStage({
  cardId,
  activeVersion,
  totalVersions,
  html,
  mode,
  theme,
  badges,
  selectedAnnotationId,
  draftRect,
  viewportWidth,
  openCount,
  resolvedCount,
  scrollToSignal,
  clearDraftNonce,
  minHeight = 220,
  maxHeight = 560,
  onSelectTarget,
  onBadgeClick,
}: CanvasStageProps) {
  const frameRef = useRef<HtmlFrameHandle>(null);
  const readyRef = useRef(false);
  const pendingScrollRef = useRef<{ annotationId: string; nonce: number } | null>(null);
  const [frameError, setFrameError] = useState<string>("");
  const themeTokens = useMemo(() => extractThemeTokens(theme), [theme]);
  const supported = isHtmlFrameSupported(HtmlFrame);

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
      html,
      mode: initialModeRef.current,
      theme: initialThemeRef.current,
      annotations: initialBadgesRef.current,
      selectedAnnotationId: initialSelectedRef.current,
      viewportWidth: initialViewportRef.current,
    });
  }, [supported, cardId, activeVersion, html]);

  useEffect(() => {
    readyRef.current = false;
    pendingScrollRef.current = null;
    setFrameError("");
  }, [cardId, activeVersion, html]);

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
    if (!readyRef.current) return;
    frameRef.current?.postMessage(latestSyncPayload);
  }, [latestSyncPayload]);

  useEffect(() => {
    if (!scrollToSignal) return;
    if (!readyRef.current) {
      pendingScrollRef.current = scrollToSignal;
      return;
    }
    pendingScrollRef.current = null;
    frameRef.current?.postMessage({
      type: "canvas:scroll-to",
      annotationId: scrollToSignal.annotationId,
    } satisfies HostToSandboxMessage);
  }, [scrollToSignal]);

  useEffect(() => {
    if (clearDraftNonce === 0 || !readyRef.current) return;
    frameRef.current?.postMessage({
      type: "canvas:clear-draft",
    } satisfies HostToSandboxMessage);
  }, [clearDraftNonce]);

  const handleMessage = useCallback(
    (raw: unknown) => {
      const parsed = parseSandboxMessage(raw);
      if (!parsed.ok) return;
      const msg = parsed.message;
      if (msg.type === "canvas:ready") {
        readyRef.current = true;
        setFrameError("");
        frameRef.current?.postMessage(latestSyncRef.current);
        if (pendingScrollRef.current) {
          const queued = pendingScrollRef.current;
          pendingScrollRef.current = null;
          frameRef.current?.postMessage({
            type: "canvas:scroll-to",
            annotationId: queued.annotationId,
          } satisfies HostToSandboxMessage);
        }
      } else if (msg.type === "canvas:select") {
        onSelectTarget(msg.target);
      } else if (msg.type === "canvas:badge-click") {
        onBadgeClick(msg.annotationId);
      } else if (msg.type === "canvas:error") {
        setFrameError(msg.message);
      }
    },
    [onBadgeClick, onSelectTarget],
  );

  const handleFrameError = useCallback((event: HtmlFrameErrorEvent) => {
    setFrameError(event.message);
  }, []);

  if (!supported) {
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
          当前 Paseo 客户端低于 0.21.3，暂不支持沙箱交互画布
        </Text>
        <Text
          style={{
            color: theme.colors.foregroundMuted,
            fontSize: 13,
            lineHeight: 19,
          }}
        >
          为避免非沙箱执行风险，插件不会直接内嵌未隔离 HTML。请升级至 Paseo 0.21.3 及以上客户端，以启用交互预览、语义点选与框选标注；当前仍可查看版本信息并管理已有批注。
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

  return (
    <View style={{ width: "100%" }}>
      <HtmlFrame
        key={`${cardId}:v${activeVersion}`}
        ref={frameRef}
        html={documentHtml}
        autoHeight={{ min: minHeight, max: maxHeight }}
        onMessage={handleMessage}
        onError={handleFrameError}
      />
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
