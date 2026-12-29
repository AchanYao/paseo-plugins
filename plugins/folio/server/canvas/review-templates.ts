import { z } from "zod";
import {
  MAX_ASSET_BYTES,
  MAX_ASSETS_PER_CARD,
  type CanvasCardAsset,
} from "../../shared/canvas/contract.js";

export const MAX_HTTP_MEDIA_URL_CHARS = 2048;
export const MAX_DATA_MEDIA_URL_CHARS = 512 * 1024;
export const MAX_DATA_IMAGE_URL_CHARS = Math.ceil(MAX_ASSET_BYTES / 3) * 4 + 64;

export const reviewMediaKindSchema = z.enum(["image", "video", "audio"]);
export type ReviewMediaKind = z.infer<typeof reviewMediaKindSchema>;

export const reviewMediaItemSchema = z
  .object({
    id: z.string().trim().min(1).max(80).optional().describe("可选稳定标识"),
    label: z.string().trim().min(1).max(120).describe("媒体项标题，例如「方案 A 封面」或「30s 样片」"),
    kind: reviewMediaKindSchema.describe("媒体类型：image、video 或 audio"),
    url: z
      .string()
      .trim()
      .min(1)
      .max(MAX_DATA_IMAGE_URL_CHARS)
      .optional()
      .describe(
        "与 filePath 二选一：http(s)://（最长 2048 字符）或安全的 base64 data:image/*（单图解码上限 8 MiB，不含 SVG）、data:video/*、data:audio/*（512 KiB 上限）URL",
      ),
    filePath: z
      .string()
      .min(1)
      .max(2048)
      .refine((v) => v.trim().length > 0, "图片文件路径不能为空。")
      .optional()
      .describe(
        "与 url 二选一（仅限 kind: image）：当前工作区 cwd 内的本机截图路径，安全复制托管至卡片私有目录，之后可清理原临时文件",
      ),
    poster: z
      .string()
      .trim()
      .min(1)
      .max(MAX_DATA_MEDIA_URL_CHARS)
      .optional()
      .describe("视频可选封面图 URL"),
    caption: z.string().trim().max(400).optional().describe("可选说明文字"),
  })
  .superRefine((item, ctx) => {
    const hasUrl = typeof item.url === "string" && item.url.length > 0;
    const hasFilePath = typeof item.filePath === "string" && item.filePath.length > 0;
    if (hasUrl === hasFilePath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "媒体项必须且只能提供 url 或 filePath 之一。",
      });
      return;
    }
    if (hasFilePath && item.kind !== "image") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "filePath 仅支持 image 类型的高清截图。",
      });
      return;
    }
    if (hasUrl && item.url) {
      const isDataUrl = item.url.toLowerCase().startsWith("data:");
      if (!isDataUrl && item.url.length > MAX_HTTP_MEDIA_URL_CHARS) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `媒体 URL 长度超出上限（http(s) URL 最多 ${MAX_HTTP_MEDIA_URL_CHARS} 字符）。`,
        });
      } else if (isDataUrl && item.kind !== "image" && item.url.length > MAX_DATA_MEDIA_URL_CHARS) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `内嵌 data: ${item.kind} 体积超出上限（最多 ${MAX_DATA_MEDIA_URL_CHARS} 字符）。`,
        });
      }
    }
  });
export type ReviewMediaItem = z.infer<typeof reviewMediaItemSchema>;

export const reviewDecisionRiskSchema = z.enum(["low", "medium", "high"]);
export type ReviewDecisionRisk = z.infer<typeof reviewDecisionRiskSchema>;

export const reviewDecisionOptionSchema = z.object({
  id: z.string().trim().min(1).max(80).describe("选项唯一标识，例如 opt_a"),
  label: z.string().trim().min(1).max(160).describe("选项名称，例如「方案 A：轻量化改造」"),
  summary: z.string().trim().max(500).optional().describe("核心方案说明"),
  recommended: z.boolean().optional().describe("是否为推荐方案"),
  risk: reviewDecisionRiskSchema.optional().describe("风险等级：low / medium / high"),
  pros: z.array(z.string().trim().min(1).max(200)).max(8).optional().describe("优点列表"),
  cons: z.array(z.string().trim().min(1).max(200)).max(8).optional().describe("缺点或代价列表"),
  meta: z.string().trim().max(160).optional().describe("可选补充元信息，如工期/成本"),
});
export type ReviewDecisionOption = z.infer<typeof reviewDecisionOptionSchema>;

export const createReviewCardInputSchema = z.object({
  title: z.string().trim().min(1).max(160).describe("审阅卡片标题"),
  description: z.string().trim().max(600).optional().describe("顶部简短背景或审阅要点说明"),
  summary: z.string().max(240).optional().describe("v1 版本简要说明"),
  media: z
    .array(reviewMediaItemSchema)
    .max(MAX_ASSETS_PER_CARD)
    .optional()
    .describe("待审阅的图片/视频/音频列表（2 项及以上自动提供 A/B 切换与并排对比）"),
  decisions: z
    .array(reviewDecisionOptionSchema)
    .max(8)
    .optional()
    .describe("结构化决策选项列表（含优缺点、风险徽章与推荐标记，点击即可提交结构化选择）"),
});
export type CreateReviewCardInput = z.infer<typeof createReviewCardInputSchema>;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,[A-Za-z0-9+/=]+$/i;
const SAFE_DATA_VIDEO_RE = /^data:video\/(?:mp4|webm|ogg);base64,[A-Za-z0-9+/=]+$/i;
const SAFE_DATA_AUDIO_RE = /^data:audio\/(?:mpeg|mp3|wav|ogg|webm|mp4|aac);base64,[A-Za-z0-9+/=]+$/i;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Validates media URLs strictly: allows only `http://`, `https://`, or safe non-executable
 * base64 `data:` URIs matching the declared media kind (explicitly rejecting `javascript:`,
 * `vbscript:`, `data:text/html`, `data:image/svg+xml`, `file:`, etc.).
 */
export function sanitizeMediaUrl(raw: string, kind: ReviewMediaKind): string {
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error("媒体 URL 不能为空且不能包含控制字符。");
  }

  const lower = trimmed.toLowerCase();
  if (lower.startsWith("data:")) {
    if (trimmed.length > MAX_DATA_MEDIA_URL_CHARS) {
      throw new Error(`内嵌 data: 媒体体积超出上限（最多 ${MAX_DATA_MEDIA_URL_CHARS} 字符）。`);
    }
    const matcher =
      kind === "image"
        ? SAFE_DATA_IMAGE_RE
        : kind === "video"
          ? SAFE_DATA_VIDEO_RE
          : SAFE_DATA_AUDIO_RE;
    if (!matcher.test(trimmed)) {
      throw new Error(`不安全的 data: URL（仅允许标准 ${kind} base64 媒体格式，禁止 SVG/HTML）。`);
    }
    return trimmed;
  }

  if (trimmed.length > MAX_HTTP_MEDIA_URL_CHARS) {
    throw new Error(`媒体 URL 长度超出上限（http(s) URL 最多 ${MAX_HTTP_MEDIA_URL_CHARS} 字符）。`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的媒体 URL：仅支持 http://、https:// 或安全的 base64 data:${kind}/* 地址。`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`拒绝不安全的媒体 URL 协议（${parsed.protocol}），仅允许 http://、https:// 或安全 data: 媒体地址。`);
  }

  return parsed.toString();
}

function safeSlug(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

function riskBadgeText(risk: ReviewDecisionRisk): string {
  switch (risk) {
    case "low":
      return "低风险";
    case "medium":
      return "中风险";
    case "high":
      return "高风险";
  }
}

function allocateUniqueSemanticId(
  used: Set<string>,
  prefix: string,
  raw: string | undefined,
  index: number,
): string {
  const base = `${prefix}-${safeSlug(raw, String(index + 1))}`;
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let suffix = index + 1;
  while (used.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  const unique = `${base}-${suffix}`;
  used.add(unique);
  return unique;
}

function renderMediaItemHtml(
  item: ReviewMediaItem,
  index: number,
  usedSemanticIds: Set<string>,
  resolvedAsset?: CanvasCardAsset,
): string {
  const safePoster = item.poster ? sanitizeMediaUrl(item.poster, "image") : undefined;
  const domId = `pc-media-${safeSlug(item.id, String(index + 1))}-${index + 1}`;
  const semanticId = allocateUniqueSemanticId(usedSemanticIds, "media", item.id, index);
  const slotLetter = String.fromCharCode(65 + (index % 26));
  const escapedLabel = escapeHtml(item.label);
  const escapedCaption = item.caption ? escapeHtml(item.caption) : "";
  const metaJson = escapeHtml(JSON.stringify({ kind: item.kind, slot: slotLetter }));

  let mediaEl = "";
  let scrubberHtml = "";

  if (item.kind === "image" && resolvedAsset) {
    const dimAttrs =
      resolvedAsset.width && resolvedAsset.height
        ? ` width="${resolvedAsset.width}" height="${resolvedAsset.height}"`
        : "";
    mediaEl = `<div class="rv-media-frame"><img class="rv-img" data-canvas-asset="${escapeHtml(resolvedAsset.assetId)}" data-canvas-mime="${escapeHtml(resolvedAsset.mimeType)}" alt="${escapedLabel}" loading="lazy"${dimAttrs} /></div>`;
  } else {
    if (!item.url) {
      throw new Error("媒体项缺少有效的 url 或已托管资产。");
    }
    const safeUrl = sanitizeMediaUrl(item.url, item.kind);
    const escapedUrl = escapeHtml(safeUrl);
    if (item.kind === "image") {
      mediaEl = `<div class="rv-media-frame"><img class="rv-img" src="${escapedUrl}" alt="${escapedLabel}" loading="lazy" /></div>`;
    } else if (item.kind === "video") {
      const posterAttr = safePoster ? ` poster="${escapeHtml(safePoster)}"` : "";
      mediaEl = `<div class="rv-media-frame"><video id="${escapeHtml(domId)}" class="rv-video" src="${escapedUrl}"${posterAttr} controls playsinline preload="metadata"></video></div>`;
      scrubberHtml = `
      <div class="rv-scrubber" data-scrubber-for="${escapeHtml(domId)}">
        <button type="button" class="rv-step-btn" data-step-for="${escapeHtml(domId)}" data-step-delta="-1">-1s</button>
        <input type="range" class="rv-range" min="0" max="100" step="0.1" value="0" aria-label="时间轴进度" data-range-for="${escapeHtml(domId)}" />
        <button type="button" class="rv-step-btn" data-step-for="${escapeHtml(domId)}" data-step-delta="1">+1s</button>
        <span class="rv-tc-readout" data-tc-for="${escapeHtml(domId)}">00:00.0</span>
        <button type="button" class="rv-pin-btn" data-canvas-pin-timecode="true" data-canvas-media-for="${escapeHtml(domId)}">📌 打点当前时间码</button>
      </div>`;
    } else {
      mediaEl = `<div class="rv-audio-wrap"><audio id="${escapeHtml(domId)}" class="rv-audio" src="${escapedUrl}" controls preload="metadata"></audio></div>`;
      scrubberHtml = `
      <div class="rv-scrubber" data-scrubber-for="${escapeHtml(domId)}">
        <button type="button" class="rv-step-btn" data-step-for="${escapeHtml(domId)}" data-step-delta="-1">-1s</button>
        <input type="range" class="rv-range" min="0" max="100" step="0.1" value="0" aria-label="时间轴进度" data-range-for="${escapeHtml(domId)}" />
        <button type="button" class="rv-step-btn" data-step-for="${escapeHtml(domId)}" data-step-delta="1">+1s</button>
        <span class="rv-tc-readout" data-tc-for="${escapeHtml(domId)}">00:00.0</span>
        <button type="button" class="rv-pin-btn" data-canvas-pin-timecode="true" data-canvas-media-for="${escapeHtml(domId)}">📌 打点当前时间码</button>
      </div>`;
    }
  }

  return `
    <article
      class="rv-media-card"
      data-media-index="${index}"
      data-canvas-id="${escapeHtml(semanticId)}"
      data-canvas-label="${escapedLabel}"
      data-canvas-role="media-item"
      data-canvas-meta="${metaJson}"
    >
      <div class="rv-media-head">
        <span class="rv-slot-badge">${slotLetter}</span>
        <span class="rv-media-title">${escapedLabel}</span>
        <span class="rv-kind-pill">${escapeHtml(item.kind.toUpperCase())}</span>
      </div>
      ${mediaEl}
      ${scrubberHtml}
      ${escapedCaption ? `<p class="rv-caption">${escapedCaption}</p>` : ""}
    </article>`;
}

function renderDecisionOptionHtml(
  option: ReviewDecisionOption,
  index: number,
  usedSemanticIds: Set<string>,
): string {
  const optionId = option.id.trim();
  const semanticId = allocateUniqueSemanticId(usedSemanticIds, "decision", optionId, index);
  const escapedId = escapeHtml(optionId);
  const escapedLabel = escapeHtml(option.label);
  const metaObj: Record<string, string | number | boolean> = {
    optionId,
    ...(option.recommended !== undefined ? { recommended: option.recommended } : {}),
    ...(option.risk ? { risk: option.risk } : {}),
  };
  const metaJson = escapeHtml(JSON.stringify(metaObj));

  const prosHtml =
    option.pros && option.pros.length > 0
      ? `<ul class="rv-list rv-pros">${option.pros.map((p) => `<li><span class="rv-dot rv-dot-pro">✓</span><span>${escapeHtml(p)}</span></li>`).join("")}</ul>`
      : "";
  const consHtml =
    option.cons && option.cons.length > 0
      ? `<ul class="rv-list rv-cons">${option.cons.map((c) => `<li><span class="rv-dot rv-dot-con">!</span><span>${escapeHtml(c)}</span></li>`).join("")}</ul>`
      : "";

  return `
    <article
      class="rv-decision-card${option.recommended ? " is-recommended" : ""}"
      data-canvas-id="${escapeHtml(semanticId)}"
      data-canvas-label="${escapedLabel}"
      data-canvas-role="decision-option"
      data-canvas-decision-option="${escapedId}"
      data-canvas-meta="${metaJson}"
    >
      <div class="rv-decision-head">
        <div class="rv-decision-title-row">
          <h3 class="rv-decision-title">${escapedLabel}</h3>
          <div class="rv-badges">
            ${option.recommended ? `<span class="rv-badge rv-badge-rec">推荐</span>` : ""}
            ${option.risk ? `<span class="rv-badge rv-badge-risk-${option.risk}">${riskBadgeText(option.risk)}</span>` : ""}
          </div>
        </div>
        ${option.summary ? `<p class="rv-decision-summary">${escapeHtml(option.summary)}</p>` : ""}
      </div>
      ${prosHtml}
      ${consHtml}
      <div class="rv-decision-foot">
        ${option.meta ? `<span class="rv-decision-meta">${escapeHtml(option.meta)}</span>` : "<span></span>"}
        <button
          type="button"
          class="rv-choose-btn"
          data-canvas-decision-option="${escapedId}"
          data-canvas-label="${escapedLabel}"
        >选择此方案</button>
      </div>
    </article>`;
}

/**
 * Generates clean, self-contained HTML for multimodal media review and/or structured decision cards.
 * Uses only Paseo CSS variables (`--paseo-*`), escapes all user/agent strings, and strictly validates URLs.
 */
export function buildReviewCardHtml(
  input: CreateReviewCardInput,
  options?: { resolvedAssets?: ReadonlyMap<number, CanvasCardAsset> },
): string {
  const media = input.media ?? [];
  const decisions = input.decisions ?? [];
  if (media.length === 0 && decisions.length === 0) {
    throw new Error("canvas_create_review 至少需要提供 media 或 decisions 之一。");
  }

  const seenDecisionIds = new Set<string>();
  for (const opt of decisions) {
    const id = opt.id.trim();
    if (seenDecisionIds.has(id)) {
      throw new Error(`决策选项 id 重复：「${id}」，每个选项需要唯一 id。`);
    }
    seenDecisionIds.add(id);
  }

  const usedSemanticIds = new Set<string>([
    "review-header",
    "review-media-section",
    "review-decisions-section",
  ]);
  const mediaCardsHtml = media
    .map((item, idx) => renderMediaItemHtml(item, idx, usedSemanticIds, options?.resolvedAssets?.get(idx)))
    .join("\n");
  const decisionCardsHtml = decisions
    .map((opt, idx) => renderDecisionOptionHtml(opt, idx, usedSemanticIds))
    .join("\n");

  const mediaToolbarHtml =
    media.length >= 2
      ? `
      <div class="rv-toolbar" data-rv-media-toolbar="true">
        <div class="rv-tabs" role="tablist">
          ${media
            .map((item, idx) => {
              const letter = String.fromCharCode(65 + (idx % 26));
              return `<button type="button" class="rv-tab${idx === 0 ? " is-active" : ""}" data-rv-tab="${idx}">${letter}: ${escapeHtml(item.label)}</button>`;
            })
            .join("")}
        </div>
        <div class="rv-view-toggle">
          <button type="button" class="rv-toggle-btn is-active" data-rv-layout="single">A/B 切换</button>
          <button type="button" class="rv-toggle-btn" data-rv-layout="grid">并排对比</button>
        </div>
      </div>`
      : "";

  const mediaSectionHtml =
    media.length > 0
      ? `
    <section class="rv-section" data-canvas-id="review-media-section" data-canvas-label="媒体审阅区" data-canvas-role="media-section">
      ${mediaToolbarHtml}
      <div class="rv-media-stage${media.length >= 2 ? " is-single" : ""}" data-rv-media-stage="true">
        ${mediaCardsHtml}
      </div>
    </section>`
      : "";

  const decisionSectionHtml =
    decisions.length > 0
      ? `
    <section class="rv-section" data-canvas-id="review-decisions-section" data-canvas-label="方案决策区" data-canvas-role="decision-section">
      <div class="rv-section-head">
        <span class="rv-section-label">点击方案卡片即可提交结构化选择</span>
      </div>
      <div class="rv-decisions-grid">
        ${decisionCardsHtml}
      </div>
    </section>`
      : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  .rv-root {
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 16px;
    color: var(--paseo-foreground);
    background: var(--paseo-surface-1);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  .rv-header {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .rv-title {
    margin: 0;
    font-size: 16px;
    font-weight: 700;
    line-height: 1.35;
    color: var(--paseo-foreground);
  }
  .rv-desc {
    margin: 0;
    font-size: 13px;
    line-height: 1.5;
    color: var(--paseo-foreground-muted);
  }
  .rv-section {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .rv-section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .rv-section-label {
    font-size: 12px;
    font-weight: 600;
    color: var(--paseo-foreground-muted);
  }
  .rv-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .rv-tabs, .rv-view-toggle {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 3px;
    border-radius: 8px;
    background: var(--paseo-surface-0);
    border: 1px solid var(--paseo-border);
  }
  .rv-tab, .rv-toggle-btn {
    border: none;
    background: transparent;
    color: var(--paseo-foreground-muted);
    font-size: 12px;
    font-weight: 600;
    padding: 5px 10px;
    border-radius: 6px;
    cursor: pointer;
  }
  .rv-tab.is-active, .rv-toggle-btn.is-active {
    background: var(--paseo-accent);
    color: var(--paseo-accent-foreground);
  }
  .rv-media-stage {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 12px;
  }
  .rv-media-stage.is-single {
    grid-template-columns: 1fr;
  }
  .rv-media-stage.is-single .rv-media-card {
    display: none;
  }
  .rv-media-stage.is-single .rv-media-card.is-active {
    display: flex;
  }
  .rv-media-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    border-radius: 10px;
    border: 1px solid var(--paseo-border);
    background: var(--paseo-surface-0);
  }
  .rv-media-head {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .rv-slot-badge {
    width: 20px;
    height: 20px;
    border-radius: 999px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 11px;
    font-weight: 700;
    background: var(--paseo-accent);
    color: var(--paseo-accent-foreground);
    flex-shrink: 0;
  }
  .rv-media-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--paseo-foreground);
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .rv-kind-pill {
    font-size: 10px;
    font-weight: 700;
    padding: 2px 6px;
    border-radius: 4px;
    border: 1px solid var(--paseo-border);
    color: var(--paseo-foreground-muted);
    background: var(--paseo-surface-2);
  }
  .rv-media-frame {
    width: 100%;
    border-radius: 8px;
    overflow: hidden;
    background: var(--paseo-surface-2);
    border: 1px solid var(--paseo-border);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .rv-img, .rv-video {
    display: block;
    object-fit: contain;
    background: var(--paseo-surface-2);
  }
  .rv-img {
    width: auto;
    max-width: 100%;
    height: auto;
  }
  .rv-img[data-canvas-asset]:not([data-asset-loaded="true"]) {
    min-height: 120px;
  }
  .rv-video {
    width: 100%;
    max-height: 360px;
  }
  .rv-audio-wrap {
    padding: 10px;
    border-radius: 8px;
    background: var(--paseo-surface-2);
    border: 1px solid var(--paseo-border);
  }
  .rv-audio {
    width: 100%;
    display: block;
  }
  .rv-scrubber {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 6px 8px;
    border-radius: 8px;
    background: var(--paseo-surface-2);
    border: 1px solid var(--paseo-border);
  }
  .rv-step-btn {
    border: 1px solid var(--paseo-border);
    background: var(--paseo-surface-1);
    color: var(--paseo-foreground);
    font-size: 11px;
    font-weight: 600;
    padding: 3px 7px;
    border-radius: 5px;
    cursor: pointer;
  }
  .rv-range {
    flex: 1;
    min-width: 90px;
    accent-color: var(--paseo-accent);
  }
  .rv-tc-readout {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11px;
    font-weight: 600;
    color: var(--paseo-foreground);
    min-width: 52px;
    text-align: right;
  }
  .rv-pin-btn {
    border: none;
    background: var(--paseo-accent);
    color: var(--paseo-accent-foreground);
    font-size: 11px;
    font-weight: 600;
    padding: 4px 9px;
    border-radius: 6px;
    cursor: pointer;
    white-space: nowrap;
  }
  .rv-caption {
    margin: 0;
    font-size: 12px;
    line-height: 1.45;
    color: var(--paseo-foreground-muted);
  }
  .rv-decisions-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 10px;
  }
  .rv-decision-card {
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    gap: 10px;
    padding: 12px;
    border-radius: 10px;
    border: 1px solid var(--paseo-border);
    background: var(--paseo-surface-0);
    cursor: pointer;
    transition: border-color 140ms ease, box-shadow 140ms ease;
  }
  .rv-decision-card.is-recommended {
    border-color: var(--paseo-accent);
  }
  .rv-decision-card[data-canvas-decision-selected="true"] {
    border-color: var(--paseo-accent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--paseo-accent) 30%, transparent);
    background: var(--paseo-surface-2);
  }
  .rv-decision-head {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .rv-decision-title-row {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
  }
  .rv-decision-title {
    margin: 0;
    font-size: 14px;
    font-weight: 700;
    line-height: 1.35;
    color: var(--paseo-foreground);
  }
  .rv-badges {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    flex-shrink: 0;
  }
  .rv-badge {
    font-size: 11px;
    font-weight: 700;
    padding: 2px 6px;
    border-radius: 999px;
    white-space: nowrap;
  }
  .rv-badge-rec {
    background: var(--paseo-accent);
    color: var(--paseo-accent-foreground);
  }
  .rv-badge-risk-low {
    background: color-mix(in srgb, var(--paseo-status-success) 16%, transparent);
    color: var(--paseo-status-success);
    border: 1px solid var(--paseo-status-success);
  }
  .rv-badge-risk-medium {
    background: color-mix(in srgb, var(--paseo-status-warning) 16%, transparent);
    color: var(--paseo-status-warning);
    border: 1px solid var(--paseo-status-warning);
  }
  .rv-badge-risk-high {
    background: color-mix(in srgb, var(--paseo-status-danger) 16%, transparent);
    color: var(--paseo-status-danger);
    border: 1px solid var(--paseo-status-danger);
  }
  .rv-decision-summary {
    margin: 0;
    font-size: 12px;
    line-height: 1.5;
    color: var(--paseo-foreground-muted);
  }
  .rv-list {
    margin: 0;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
    line-height: 1.45;
  }
  .rv-list li {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    color: var(--paseo-foreground);
  }
  .rv-dot {
    font-weight: 700;
    flex-shrink: 0;
  }
  .rv-dot-pro {
    color: var(--paseo-status-success);
  }
  .rv-dot-con {
    color: var(--paseo-status-warning);
  }
  .rv-decision-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--paseo-border);
  }
  .rv-decision-meta {
    font-size: 11px;
    color: var(--paseo-foreground-muted);
  }
  .rv-choose-btn {
    border: 1px solid var(--paseo-accent);
    background: var(--paseo-accent);
    color: var(--paseo-accent-foreground);
    font-size: 12px;
    font-weight: 600;
    padding: 5px 12px;
    border-radius: 6px;
    cursor: pointer;
    white-space: nowrap;
  }
</style>
</head>
<body>
  <div class="rv-root">
    <header class="rv-header" data-canvas-id="review-header" data-canvas-label="审阅标题区" data-canvas-role="header">
      <h2 class="rv-title">${escapeHtml(input.title)}</h2>
      ${input.description ? `<p class="rv-desc">${escapeHtml(input.description)}</p>` : ""}
    </header>
    ${mediaSectionHtml}
    ${decisionSectionHtml}
  </div>
<script>
(function () {
  function fmtTc(sec) {
    var safe = (typeof sec === "number" && Number.isFinite(sec) && sec > 0) ? sec : 0;
    var tenthsTotal = Math.round(safe * 10);
    var tenths = tenthsTotal % 10;
    var whole = Math.floor(tenthsTotal / 10);
    var s = whole % 60;
    var mTotal = Math.floor(whole / 60);
    var m = mTotal % 60;
    var h = Math.floor(mTotal / 60);
    var p = function (n) { return n < 10 ? "0" + n : String(n); };
    return h > 0 ? p(h) + ":" + p(m) + ":" + p(s) + "." + tenths : p(m) + ":" + p(s) + "." + tenths;
  }

  var stage = document.querySelector("[data-rv-media-stage]");
  var cards = stage ? Array.prototype.slice.call(stage.querySelectorAll(".rv-media-card")) : [];
  var tabs = Array.prototype.slice.call(document.querySelectorAll("[data-rv-tab]"));
  var layoutBtns = Array.prototype.slice.call(document.querySelectorAll("[data-rv-layout]"));
  var activeIdx = 0;

  function applyMediaState() {
    var isSingle = Boolean(stage && stage.classList.contains("is-single"));
    cards.forEach(function (card, idx) {
      if (idx === activeIdx) {
        card.classList.add("is-active");
      } else {
        card.classList.remove("is-active");
        if (isSingle) {
          Array.prototype.slice.call(card.querySelectorAll("video, audio")).forEach(function (m) {
            if (typeof m.pause === "function") {
              try { m.pause(); } catch (e) {}
            }
          });
        }
      }
    });
    tabs.forEach(function (btn, idx) {
      if (idx === activeIdx) btn.classList.add("is-active");
      else btn.classList.remove("is-active");
    });
  }
  if (cards.length > 0) applyMediaState();

  tabs.forEach(function (btn) {
    btn.addEventListener("click", function () {
      var idx = parseInt(btn.getAttribute("data-rv-tab") || "0", 10);
      if (!isNaN(idx)) {
        activeIdx = idx;
        if (stage) stage.classList.add("is-single");
        layoutBtns.forEach(function (lb) {
          if (lb.getAttribute("data-rv-layout") === "single") lb.classList.add("is-active");
          else lb.classList.remove("is-active");
        });
        applyMediaState();
      }
    });
  });

  layoutBtns.forEach(function (btn) {
    btn.addEventListener("click", function () {
      var mode = btn.getAttribute("data-rv-layout");
      if (stage) {
        if (mode === "grid") stage.classList.remove("is-single");
        else stage.classList.add("is-single");
      }
      layoutBtns.forEach(function (lb) {
        if (lb === btn) lb.classList.add("is-active");
        else lb.classList.remove("is-active");
      });
    });
  });

  var scrubbers = Array.prototype.slice.call(document.querySelectorAll("[data-scrubber-for]"));
  scrubbers.forEach(function (bar) {
    var mediaId = bar.getAttribute("data-scrubber-for");
    var media = mediaId ? document.getElementById(mediaId) : null;
    if (!media) return;
    var range = bar.querySelector("[data-range-for]");
    var readout = bar.querySelector("[data-tc-for]");

    function syncReadout() {
      var cur = typeof media.currentTime === "number" && Number.isFinite(media.currentTime) ? media.currentTime : 0;
      var dur = typeof media.duration === "number" && Number.isFinite(media.duration) && media.duration > 0 ? media.duration : 0;
      if (range && dur > 0) {
        range.max = String(dur);
        range.value = String(Math.min(cur, dur));
      }
      if (readout) {
        readout.textContent = dur > 0 ? fmtTc(cur) + " / " + fmtTc(dur) : fmtTc(cur);
      }
    }

    media.addEventListener("loadedmetadata", syncReadout);
    media.addEventListener("timeupdate", syncReadout);
    media.addEventListener("seeked", syncReadout);

    if (range) {
      range.addEventListener("input", function () {
        var next = parseFloat(range.value);
        if (Number.isFinite(next)) {
          media.currentTime = Math.max(0, next);
          syncReadout();
        }
      });
    }

    var steps = Array.prototype.slice.call(bar.querySelectorAll("[data-step-delta]"));
    steps.forEach(function (sbtn) {
      sbtn.addEventListener("click", function () {
        var delta = parseFloat(sbtn.getAttribute("data-step-delta") || "0");
        var cur = typeof media.currentTime === "number" && Number.isFinite(media.currentTime) ? media.currentTime : 0;
        var dur = typeof media.duration === "number" && Number.isFinite(media.duration) && media.duration > 0 ? media.duration : Infinity;
        media.currentTime = Math.min(dur, Math.max(0, cur + delta));
        syncReadout();
      });
    });

    syncReadout();
  });
})();
</script>
</body>
</html>`;
}
