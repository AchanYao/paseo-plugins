export type LightboxCompareMode = "single" | "ab" | "side_by_side";

export type LightboxZoomMode = "fit" | "scale";

export interface LightboxZoomState {
  mode: LightboxZoomMode;
  scale: number;
}

export interface LightboxSize {
  width: number;
  height: number;
}

export interface LightboxDialogLayout {
  cardWidth: number;
  cardHeight: number;
  overlayPadding: number;
  isCompact: boolean;
}

export interface LightboxCanvasGeometry {
  fitScale: number;
  effectiveScale: number;
  renderWidth: number;
  renderHeight: number;
  shouldScrollX: boolean;
  shouldScrollY: boolean;
  zoomLabel: string;
  isZoomed: boolean;
}

export const LIGHTBOX_ZOOM_PRESETS = [1, 1.5, 2, 3] as const;
export const LIGHTBOX_COMPACT_ZOOM_PRESETS = [1, 2] as const;
export const LIGHTBOX_ZOOM_STOPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4] as const;
export const LIGHTBOX_MIN_ZOOM = 0.25;
export const LIGHTBOX_MAX_ZOOM = 4;

const DEFAULT_WINDOW_WIDTH = 1280;
const DEFAULT_WINDOW_HEIGHT = 800;
const DESKTOP_MAX_CARD_WIDTH = 1440;
const DESKTOP_WIDTH_RATIO = 0.93;
const DESKTOP_HEIGHT_RATIO = 0.91;
const DESKTOP_OVERLAY_PADDING = 24;
const COMPACT_OVERLAY_PADDING = 8;
const COMPACT_BREAKPOINT = 720;

function sanitizePositive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function isValidLightboxSize(size: LightboxSize | null | undefined): size is LightboxSize {
  return Boolean(
    size &&
      Number.isFinite(size.width) &&
      Number.isFinite(size.height) &&
      size.width > 0 &&
      size.height > 0,
  );
}

/**
 * Computes full-viewport dialog dimensions so desktop screenshots expand up to ~93% viewport width
 * (capped at 1440px) × ~91% height, while compact mobile screens fill the viewport with safe margins.
 */
export function computeLightboxDialogLayout(
  windowWidth: number,
  windowHeight: number,
  compactHint?: boolean,
): LightboxDialogLayout {
  const w = sanitizePositive(windowWidth, DEFAULT_WINDOW_WIDTH);
  const h = sanitizePositive(windowHeight, DEFAULT_WINDOW_HEIGHT);
  const isCompact = Boolean(compactHint) || w < COMPACT_BREAKPOINT;

  if (isCompact) {
    const overlayPadding = COMPACT_OVERLAY_PADDING;
    const maxW = Math.max(240, w - overlayPadding * 2);
    const maxH = Math.max(280, h - overlayPadding * 2);
    return {
      cardWidth: Math.round(maxW),
      cardHeight: Math.round(maxH),
      overlayPadding,
      isCompact: true,
    };
  }

  const overlayPadding = DESKTOP_OVERLAY_PADDING;
  const maxW = Math.max(320, w - overlayPadding * 2);
  const maxH = Math.max(320, h - overlayPadding * 2);
  const cardWidth = Math.round(Math.min(maxW, DESKTOP_MAX_CARD_WIDTH, w * DESKTOP_WIDTH_RATIO));
  const cardHeight = Math.round(Math.min(maxH, h * DESKTOP_HEIGHT_RATIO));
  return {
    cardWidth: Math.max(Math.min(520, maxW), cardWidth),
    cardHeight: Math.max(Math.min(400, maxH), cardHeight),
    overlayPadding,
    isCompact: false,
  };
}

/**
 * Estimates the available inner pixel viewport for each image pane before `onLayout` fires
 * (and as a deterministic baseline on first render).
 */
export function computePaneViewport(
  layout: LightboxDialogLayout,
  mode: LightboxCompareMode,
  showThumbnails: boolean,
  showAbToggleBar: boolean,
): LightboxSize {
  const outerPadding = layout.isCompact ? 16 : 24;
  const headerBarHeight = layout.isCompact ? 48 : 42;
  const toolbarHeight = layout.isCompact ? 88 : 48;
  const abBarHeight = showAbToggleBar ? (layout.isCompact ? 50 : 40) : 0;
  const bottomBarHeight = showThumbnails ? (layout.isCompact ? 68 : 66) : layout.isCompact ? 0 : 30;
  const paneChromeHeight = 36;
  const paneInnerPadding = 16;

  const totalW = Math.max(180, layout.cardWidth - outerPadding);
  const totalH = Math.max(
    180,
    layout.cardHeight - outerPadding - headerBarHeight - toolbarHeight - abBarHeight - bottomBarHeight,
  );

  if (mode === "side_by_side") {
    if (layout.isCompact) {
      return {
        width: Math.max(140, totalW - paneInnerPadding),
        height: Math.max(120, Math.round((totalH - 10) / 2) - paneChromeHeight - paneInnerPadding),
      };
    }
    return {
      width: Math.max(160, Math.round((totalW - 10) / 2) - paneInnerPadding),
      height: Math.max(160, totalH - paneChromeHeight - paneInnerPadding),
    };
  }

  return {
    width: Math.max(160, totalW - paneInnerPadding),
    height: Math.max(160, totalH - paneChromeHeight - paneInnerPadding),
  };
}

/**
 * Fits an image inside the viewport without upscaling small images past 1:1 native pixels.
 */
export function computeFitScale(natural: LightboxSize, viewport: LightboxSize): number {
  if (!isValidLightboxSize(natural) || !isValidLightboxSize(viewport)) return 1;
  return Math.min(1, viewport.width / natural.width, viewport.height / natural.height);
}

/**
 * Toggles between Fit and zoomed state on image click:
 * - Oversized images (exceeding viewport) jump to 100% (1:1 real pixels).
 * - Small images (already fitting at 1:1) jump to 200%.
 * - Any zoomed state returns to Fit.
 */
export function computeClickZoomToggle(
  current: LightboxZoomState,
  natural: LightboxSize | null,
  viewport: LightboxSize,
): LightboxZoomState {
  if (current.mode === "scale") {
    return { mode: "fit", scale: 1 };
  }
  if (!isValidLightboxSize(natural) || !isValidLightboxSize(viewport)) {
    return { mode: "scale", scale: 2 };
  }
  const fitScale = computeFitScale(natural, viewport);
  if (fitScale < 0.99) {
    return { mode: "scale", scale: 1 };
  }
  return { mode: "scale", scale: 2 };
}

/**
 * Steps zoom in/out along crisp percentage stops, clamping at max 400% and snapping cleanly back to Fit.
 */
export function stepLightboxZoom(
  current: LightboxZoomState,
  direction: "in" | "out",
  natural: LightboxSize | null,
  viewport: LightboxSize,
): LightboxZoomState {
  const fitScale = isValidLightboxSize(natural) && isValidLightboxSize(viewport)
    ? computeFitScale(natural, viewport)
    : 1;
  const effective = current.mode === "fit" ? fitScale : clamp(current.scale, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM);

  if (direction === "in") {
    const next = LIGHTBOX_ZOOM_STOPS.find((stop) => stop > effective + 0.01);
    return { mode: "scale", scale: next ?? LIGHTBOX_MAX_ZOOM };
  }

  if (current.mode === "fit") {
    return { mode: "fit", scale: 1 };
  }

  let prev: number | null = null;
  for (const stop of LIGHTBOX_ZOOM_STOPS) {
    if (stop < effective - 0.01) prev = stop;
  }
  if (prev === null || prev <= fitScale + 0.01) {
    return { mode: "fit", scale: 1 };
  }
  return { mode: "scale", scale: prev };
}

/**
 * Resolves exact rendered image pixel dimensions and whether 2D scrollbars should activate.
 * Note: `viewport` represents the inner padded content box (excluding the pane's 8px×2 padding),
 * so comparing `renderWidth > safeViewport.width + 1` matches the outer ScrollView overflow boundary.
 */
export function computeImageDisplaySize(
  zoom: LightboxZoomState,
  natural: LightboxSize | null,
  viewport: LightboxSize,
): LightboxCanvasGeometry {
  const safeViewport: LightboxSize = {
    width: Math.max(120, Math.round(sanitizePositive(viewport.width, 800))),
    height: Math.max(120, Math.round(sanitizePositive(viewport.height, 560))),
  };

  if (!isValidLightboxSize(natural)) {
    const scale = zoom.mode === "fit" ? 1 : clamp(zoom.scale, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM);
    const renderWidth = Math.max(1, Math.round(safeViewport.width * scale));
    const renderHeight = Math.max(1, Math.round(safeViewport.height * scale));
    return {
      fitScale: 1,
      effectiveScale: scale,
      renderWidth,
      renderHeight,
      shouldScrollX: zoom.mode === "scale" && renderWidth > safeViewport.width + 1,
      shouldScrollY: zoom.mode === "scale" && renderHeight > safeViewport.height + 1,
      zoomLabel: zoom.mode === "fit" ? "适应" : `${Math.round(scale * 100)}%`,
      isZoomed: zoom.mode === "scale" && scale > 1.01,
    };
  }

  const fitScale = computeFitScale(natural, safeViewport);
  const effectiveScale = zoom.mode === "fit"
    ? fitScale
    : clamp(zoom.scale, LIGHTBOX_MIN_ZOOM, LIGHTBOX_MAX_ZOOM);
  const renderWidth = Math.max(1, Math.round(natural.width * effectiveScale));
  const renderHeight = Math.max(1, Math.round(natural.height * effectiveScale));
  const shouldScrollX = zoom.mode === "scale" && renderWidth > safeViewport.width + 1;
  const shouldScrollY = zoom.mode === "scale" && renderHeight > safeViewport.height + 1;

  return {
    fitScale,
    effectiveScale,
    renderWidth,
    renderHeight,
    shouldScrollX,
    shouldScrollY,
    zoomLabel: zoom.mode === "fit" ? "适应" : `${Math.round(effectiveScale * 100)}%`,
    isZoomed: zoom.mode === "scale" && (effectiveScale > fitScale + 0.01 || shouldScrollX || shouldScrollY),
  };
}

export function clampLightboxIndex(index: number, length: number): number {
  if (!Number.isFinite(length) || length <= 0) return 0;
  return Math.max(0, Math.min(Math.trunc(index), length - 1));
}

export function formatNaturalDimensions(natural: LightboxSize | null | undefined): string {
  if (!isValidLightboxSize(natural)) return "";
  return `${Math.round(natural.width)} × ${Math.round(natural.height)}`;
}

const activeLightboxClosers = new Set<() => void>();

/**
 * Registers the currently mounted native `Modal` image lightbox closer in LIFO order so nested
 * `@getpaseo/plugin/client/ui` Modals (e.g. `chat-footer.tsx`) can close only the lightbox on `Escape`
 * instead of letting `AdaptiveModalSheet`'s capture-phase listener dismiss the parent dialog.
 */
export function registerActiveLightboxCloser(onClose: () => void): () => void {
  activeLightboxClosers.add(onClose);
  return () => {
    activeLightboxClosers.delete(onClose);
  };
}

export function isImageLightboxActive(): boolean {
  return activeLightboxClosers.size > 0;
}

export function closeTopActiveLightbox(): boolean {
  let latest: (() => void) | undefined;
  for (const fn of activeLightboxClosers) {
    latest = fn;
  }
  if (!latest) return false;
  latest();
  return true;
}

export function resetActiveLightboxClosers(): void {
  activeLightboxClosers.clear();
}
