import type { PluginTheme } from "@getpaseo/plugin";
import {
  HtmlFrame,
  type HtmlFrameErrorEvent,
  type HtmlFrameHandle,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { Pressable, Text, View } from "react-native";
import {
  HTML_FRAME_READY_TIMEOUT_MS,
  LOCAL_PREVIEW_DISCLOSURES,
} from "../shared/html-sandbox.js";
import { buildRemotePreviewDocument, isHtmlFrameAvailable } from "./html-sandbox.js";

export type PreviewFrameProbeReason = "missing" | "timeout";

export interface PreviewFrameFallbackInfo {
  reason: PreviewFrameProbeReason;
}

export const PREVIEW_FRAME_FALLBACK_MESSAGES: Record<PreviewFrameProbeReason, string> = {
  missing: "当前 Paseo 客户端未提供可用的沙箱 HtmlFrame，已降级为不渲染。",
  timeout: "沙箱 HtmlFrame 未完成就绪握手（可能是 GPUI 占位帧），已降级为不渲染。",
};

interface PreviewFrameBaseProps {
  theme: PluginTheme;
  frameRef?: RefObject<HtmlFrameHandle | null>;
  autoHeight?: { min?: number; max?: number } | false;
  height?: number;
  fill?: boolean;
  scrollEnabled?: boolean;
  active?: boolean;
  onMessage?: (message: unknown) => void;
  onError?: (event: HtmlFrameErrorEvent) => void;
  onLoad?: () => void;
  /** Returns true when an inbound frame message proves the document's own bridge booted. */
  isReadyMessage?: (message: unknown) => boolean;
  readyTimeoutMs?: number;
  fallback?: ReactNode | ((info: PreviewFrameFallbackInfo) => ReactNode);
  /** Existing original action (e.g. open Folio) shown in the default degraded state. */
  onOpenOriginal?: () => void;
  originalActionLabel?: string;
  compact?: boolean;
}

export interface LocalPreviewFrameProps extends PreviewFrameBaseProps {
  trust: "local";
  /** Final sandbox document (13 theme variables + Canvas bridge); author scripts stay enabled. */
  html: string;
  /** Visible local limitation disclosures; default true for local previews and never remote. */
  showLocalDisclosures?: boolean;
}

export interface RemotePreviewFrameProps extends PreviewFrameBaseProps {
  trust: "remote";
  /** Server-built controlled static preview copy; composed with CSP at byte 0 + 13 theme vars. */
  previewHtml: string;
}

export type PreviewFrameProps = LocalPreviewFrameProps | RemotePreviewFrameProps;

type ProbeStatus = "probing" | "ready" | "missing" | "timeout";

/**
 * Shared preview base for local Canvas drafts and remote Folio attachment static previews.
 * Shares the public `HtmlFrame`, 13 `--paseo-*` theme variables, and honest readiness probing,
 * while keeping author execution policies separate:
 * - local: Paseo default CSP, author scripts + Canvas bridge preserved, local disclosures visible;
 * - remote: `csp={{}}` plus a controlled `script-src 'none'` CSP at byte 0 of `html`, no bridge.
 */
export function PreviewFrame(props: PreviewFrameProps) {
  const { theme } = props;
  const { colors } = theme;
  const smFont = theme.fontSize?.sm ?? 12;
  const componentAvailable = isHtmlFrameAvailable(HtmlFrame);
  const [probeStatus, setProbeStatus] = useState<ProbeStatus>(() =>
    componentAvailable ? "probing" : "missing",
  );
  const settledRef = useRef(false);
  const timeoutMs = props.readyTimeoutMs ?? HTML_FRAME_READY_TIMEOUT_MS;
  const localHtml = props.trust === "local" ? props.html : "";
  const remotePreviewHtml = props.trust === "remote" ? props.previewHtml : "";

  const frameHtml = useMemo(() => {
    if (props.trust === "remote") {
      return buildRemotePreviewDocument(remotePreviewHtml, theme);
    }
    return localHtml;
  }, [localHtml, props.trust, remotePreviewHtml, theme]);

  // Probe readiness per mounted document. GPUI exposes a truthy placeholder HtmlFrame that
  // never calls onLoad; degrade honestly after the timeout instead of trusting component presence.
  useEffect(() => {
    if (!componentAvailable) {
      settledRef.current = true;
      setProbeStatus("missing");
      return;
    }
    setProbeStatus("probing");
    settledRef.current = false;
    if (!frameHtml) return;
    const timer = setTimeout(() => {
      if (settledRef.current) return;
      settledRef.current = true;
      setProbeStatus("timeout");
    }, timeoutMs);
    return () => clearTimeout(timer);
  }, [componentAvailable, frameHtml, timeoutMs]);

  const markReady = () => {
    // A late asynchronous frame event from a timed-out/disposed document must not re-enable
    // the frame after honest degradation.
    if (settledRef.current) return;
    settledRef.current = true;
    setProbeStatus((prev) => (prev === "ready" ? prev : "ready"));
  };

  const handleLoad = () => {
    markReady();
    props.onLoad?.();
  };

  const handleError = (event: HtmlFrameErrorEvent) => {
    settledRef.current = true;
    props.onError?.(event);
  };

  const handleMessage = (message: unknown) => {
    props.onMessage?.(message);
    if (props.isReadyMessage?.(message)) {
      markReady();
    }
  };

  const unavailable = probeStatus === "missing" || probeStatus === "timeout";
  const disclosureVisible = props.trust === "local" && props.showLocalDisclosures !== false;
  const btnMinH = props.compact ? 44 : 28;

  const renderFallback = (reason: PreviewFrameProbeReason): ReactNode => {
    if (typeof props.fallback === "function") {
      return props.fallback({ reason });
    }
    if (props.fallback !== undefined && props.fallback !== null) {
      return props.fallback;
    }
    return (
      <View
        style={{
          padding: 16,
          gap: 8,
          alignItems: "center",
          justifyContent: "center",
          minHeight: 140,
          borderRadius: 8,
          borderWidth: 1,
          borderColor: theme.colors.statusWarning,
          backgroundColor: theme.colors.surface2,
        }}
      >
        <Text
          style={{
            color: theme.colors.statusWarning,
            fontSize: smFont,
            textAlign: "center",
          }}
        >
          {PREVIEW_FRAME_FALLBACK_MESSAGES[reason]}
        </Text>
        {props.onOpenOriginal ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.originalActionLabel ?? "打开 Folio ↗"}
            onPress={props.onOpenOriginal}
            style={{
              minHeight: btnMinH,
              paddingHorizontal: 12,
              justifyContent: "center",
              borderRadius: 6,
              borderWidth: 1,
              borderColor: theme.colors.accent,
              backgroundColor: theme.colors.surface1,
            }}
          >
            <Text style={{ color: theme.colors.accent, fontSize: smFont }}>
              {props.originalActionLabel ?? "打开 Folio ↗"}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  };

  return (
    <View style={{ width: "100%" }}>
      {!unavailable && frameHtml ? (
        <HtmlFrame
          ref={props.frameRef}
          html={frameHtml}
          {...(props.trust === "remote" ? { csp: {} } : {})}
          {...(props.autoHeight !== undefined ? { autoHeight: props.autoHeight } : {})}
          {...(props.height !== undefined ? { height: props.height } : {})}
          {...(props.fill !== undefined ? { fill: props.fill } : {})}
          {...(props.scrollEnabled !== undefined ? { scrollEnabled: props.scrollEnabled } : {})}
          {...(props.active !== undefined ? { active: props.active } : {})}
          {...(props.trust === "local" && props.onMessage ? { onMessage: handleMessage } : {})}
          onError={handleError}
          onLoad={handleLoad}
        />
      ) : unavailable ? (
        renderFallback(probeStatus)
      ) : null}
      {disclosureVisible ? (
        <View
          style={{
            marginTop: 8,
            paddingHorizontal: 10,
            paddingVertical: 8,
            gap: 4,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          {LOCAL_PREVIEW_DISCLOSURES.map((item) => (
            <Text
              key={item.id}
              style={{
                color: colors.foregroundMuted,
                fontSize: Math.max(10, smFont - 1),
                lineHeight: 17,
              }}
            >
              <Text style={{ color: colors.foreground, fontWeight: "600" }}>{item.label}：</Text>
              {item.text}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}
