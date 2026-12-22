import type {
  DeliverableDetail,
  DeliverableSummary,
  ReadinessBadges,
  StudioAttachmentItem,
} from "./contract.js";
import { sanitizeHttpUrl } from "./settings.js";

export const QUICK_REVIEW_TAGS = [
  "Hook / Pacing",
  "Audio / LUFS",
  "Subtitle Sync",
  "Cover 16:9",
  "Cover 3:4",
  "Typography / Layout",
  "Approved",
] as const;

export type QuickReviewTag = (typeof QUICK_REVIEW_TAGS)[number];

const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(input: string): string {
  return input.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

export function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/&/g, "\\u0026")
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return `${value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[unitIdx]}`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return "—";
  }
  const totalSec = Math.floor(seconds);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  const tenths = Math.floor((seconds - totalSec) * 10);
  const mm = String(mins).padStart(2, "0");
  const ss = String(secs).padStart(2, "0");
  return tenths > 0 ? `${mm}:${ss}.${tenths}` : `${mm}:${ss}`;
}

export function readinessBadgeList(readiness: ReadinessBadges): Array<{ key: keyof ReadinessBadges; label: string; ready: boolean }> {
  return [
    { key: "mp4", label: "MP4", ready: readiness.mp4 },
    { key: "cover16x9", label: "16:9", ready: readiness.cover16x9 },
    { key: "cover3x4", label: "3:4", ready: readiness.cover3x4 },
    { key: "publishMd", label: "PUBLISH.md", ready: readiness.publishMd },
    { key: "sha256", label: "SHA256", ready: readiness.sha256 },
  ];
}

export function readinessSummaryText(readiness: ReadinessBadges): string {
  const readyLabels = readinessBadgeList(readiness)
    .filter((b) => b.ready)
    .map((b) => b.label);
  return readyLabels.length > 0 ? readyLabels.join(" · ") : "No readiness badges";
}

export interface ReviewFeedbackInput {
  detail: DeliverableDetail;
  tags?: readonly string[];
  timecode?: string;
  note?: string;
  requestCanvasCard?: boolean;
}

export function formatStudioReviewPrompt(input: ReviewFeedbackInput): string {
  const { detail } = input;
  const safePreview = sanitizeHttpUrl(detail.previewUrl);
  const tags = (input.tags ?? []).map((t) => t.trim()).filter(Boolean);
  const timecode = input.timecode?.trim() ?? "";
  const note = input.note?.trim() ?? "";

  const lines: string[] = [
    `[Studio Review] ${detail.title} (${detail.bundleId})`,
    `- Source: ${detail.source} / ${detail.relativePath} (${detail.kind})`,
    `- Readiness: ${readinessSummaryText(detail.readiness)}`,
    `- Files: ${detail.fileCount} files (${formatBytes(detail.totalBytes)})`,
  ];

  if (detail.timeline) {
    lines.push(
      `- Timeline: ${formatDuration(detail.timeline.totalDurationSec)} · ${detail.timeline.actCount} acts${detail.timeline.voice ? ` · ${detail.timeline.voice}` : ""}`,
    );
  }
  if (safePreview) {
    lines.push(`- Preview URL: ${safePreview}`);
  }
  if (tags.length > 0) {
    lines.push(`- Review Tags: ${tags.join(", ")}`);
  }
  if (timecode) {
    lines.push(`- Pinned Timecode: ${timecode}`);
  }
  if (note) {
    lines.push("", "Reviewer Feedback:", note);
  }

  if (input.requestCanvasCard) {
    lines.push(
      "",
      `Action: Call \`studio_build_review_card\` with bundleId="${detail.bundleId}" and render it via \`canvas_create\` for multimodal review (timecode pinning, A/B comparison, and quick tags).`,
    );
  }

  return lines.join("\n");
}

export function buildStudioAttachmentItem(
  item: DeliverableSummary | DeliverableDetail,
  feedback?: { tags?: readonly string[]; timecode?: string; note?: string; requestCanvasCard?: boolean },
): StudioAttachmentItem {
  const safeUrl = sanitizeHttpUrl(item.previewUrl);
  const attachmentUrl = safeUrl ?? `paseo://studio-review/${encodeURIComponent(item.bundleId)}`;
  const isDetail = "files" in item;
  const text = isDetail
    ? formatStudioReviewPrompt({
        detail: item,
        tags: feedback?.tags,
        timecode: feedback?.timecode,
        note: feedback?.note,
        requestCanvasCard: feedback?.requestCanvasCard,
      })
    : [
        `[Studio Deliverable] ${item.title} (${item.bundleId})`,
        `- Source: ${item.source} / ${item.relativePath} (${item.kind})`,
        `- Readiness: ${readinessSummaryText(item.readiness)}`,
        `- Files: ${item.fileCount} files (${formatBytes(item.totalBytes)})`,
        ...(safeUrl ? [`- Preview URL: ${safeUrl}`] : []),
      ].join("\n");

  return {
    id: `studio-${item.bundleId}`,
    identifier: item.bundleId,
    title: item.title,
    subtitle: `${item.source.toUpperCase()} · ${readinessSummaryText(item.readiness)}`,
    url: attachmentUrl,
    text,
    resourceType: "studio-deliverable",
  };
}

export interface BuildReviewCardOptions {
  detail: DeliverableDetail;
  compareDetail?: DeliverableDetail | null;
  focusTags?: readonly string[];
  reviewerNotes?: string;
}

export interface BuiltReviewCard {
  title: string;
  summary: string;
  html: string;
}

export function buildCanvasReviewCard(options: BuildReviewCardOptions): BuiltReviewCard {
  const { detail, compareDetail, reviewerNotes } = options;
  const safePreviewUrl = sanitizeHttpUrl(detail.previewUrl);
  const safeVideoUrl = sanitizeHttpUrl(detail.primaryVideoUrl);
  const safeAudioUrl = sanitizeHttpUrl(detail.primaryAudioUrl);
  const safeCover16x9 = sanitizeHttpUrl(detail.cover16x9Url);
  const safeCover3x4 = sanitizeHttpUrl(detail.cover3x4Url);

  const safeComparePreview = compareDetail ? sanitizeHttpUrl(compareDetail.previewUrl) : null;
  const safeCompareCover = compareDetail
    ? sanitizeHttpUrl(compareDetail.cover16x9Url ?? compareDetail.cover3x4Url ?? compareDetail.compareImageUrls[0]?.url)
    : null;

  const focusTagSet = new Set((options.focusTags ?? []).map((t) => t.trim()).filter(Boolean));
  const badges = readinessBadgeList(detail.readiness);

  const badgeHtml = badges
    .map((b) => {
      const cls = b.ready ? "badge badge-ready" : "badge badge-missing";
      const icon = b.ready ? "✓" : "○";
      return `<span class="${cls}" data-canvas-id="badge-${escapeHtml(b.key)}" data-canvas-label="Readiness: ${escapeHtml(b.label)}" data-canvas-role="badge">${icon} ${escapeHtml(b.label)}</span>`;
    })
    .join("");

  const mediaHtml = safeVideoUrl
    ? `<video id="studio-player" class="media-player" controls preload="metadata" src="${escapeHtml(safeVideoUrl)}"></video>`
    : safeAudioUrl
      ? `<audio id="studio-player" class="audio-player" controls preload="metadata" src="${escapeHtml(safeAudioUrl)}"></audio>`
      : `<div class="media-placeholder">No HTTP(S) playable video/audio stream URL configured for this ${escapeHtml(detail.source)} bundle.</div>`;

  const actsHtml =
    detail.timeline && detail.timeline.acts.length > 0
      ? detail.timeline.acts
          .map(
            (act, index) => `
          <button
            type="button"
            class="act-chip"
            data-seek="${act.startSec.toFixed(2)}"
            data-act-id="${escapeHtml(act.id)}"
            data-canvas-id="act-${index + 1}"
            data-canvas-label="Act ${index + 1}: ${escapeHtml(act.id)} (${escapeHtml(formatDuration(act.startSec))})"
            data-canvas-role="timeline-act"
          >
            <span class="act-tc">${escapeHtml(formatDuration(act.startSec))}</span>
            <span class="act-name">${escapeHtml(act.id)}</span>
            <span class="act-meta">${escapeHtml(formatDuration(act.durationSec))} · ${act.lineCount} lines</span>
          </button>`,
          )
          .join("")
      : `<div class="muted-note">No timeline.json acts detected for this bundle.</div>`;

  // Build A/B comparison slots:
  // Priority 1: compareDetail provided (Primary vs Candidate B)
  // Priority 2: cover16x9 vs cover3x4
  // Priority 3: first two compareImageUrls
  const compareSlots: Array<{ label: string; url: string; caption: string }> = [];
  if (compareDetail && (safeCover16x9 || safeCover3x4 || detail.compareImageUrls[0]) && safeCompareCover) {
    const primaryImg = safeCover16x9 ?? safeCover3x4 ?? sanitizeHttpUrl(detail.compareImageUrls[0]?.url);
    if (primaryImg) {
      compareSlots.push({
        label: `A · ${detail.slug}`,
        url: primaryImg,
        caption: detail.title,
      });
      compareSlots.push({
        label: `B · ${compareDetail.slug}`,
        url: safeCompareCover,
        caption: compareDetail.title,
      });
    }
  } else {
    if (safeCover16x9) {
      compareSlots.push({ label: "A · 16:9 Cover", url: safeCover16x9, caption: "Landscape 16:9" });
    }
    if (safeCover3x4) {
      compareSlots.push({ label: "B · 3:4 Cover", url: safeCover3x4, caption: "Portrait 3:4" });
    }
    if (compareSlots.length < 2) {
      for (const img of detail.compareImageUrls) {
        const clean = sanitizeHttpUrl(img.url);
        if (!clean || compareSlots.some((s) => s.url === clean)) continue;
        compareSlots.push({
          label: `${compareSlots.length === 0 ? "A" : "B"} · ${img.label}`,
          url: clean,
          caption: img.relativePath,
        });
        if (compareSlots.length >= 2) break;
      }
    }
  }

  const abHtml =
    compareSlots.length > 0
      ? `<div class="ab-grid">
          ${compareSlots
            .map(
              (slot, idx) => `
            <figure class="ab-card" data-ab-slot="${idx}" data-canvas-id="ab-slot-${idx === 0 ? "a" : "b"}" data-canvas-label="${escapeHtml(slot.label)}" data-canvas-role="compare-card">
              <figcaption class="ab-head">
                <strong>${escapeHtml(slot.label)}</strong>
                <span class="muted">${escapeHtml(slot.caption)}</span>
              </figcaption>
              <img class="ab-img" src="${escapeHtml(slot.url)}" alt="${escapeHtml(slot.label)}" loading="lazy" />
            </figure>`,
            )
            .join("")}
        </div>`
      : `<div class="muted-note">No HTTP(S) cover or comparison images available to preview inline.</div>`;

  const allTags = Array.from(new Set([...QUICK_REVIEW_TAGS, ...focusTagSet]));
  const tagChipsHtml = allTags
    .map((tag, idx) => {
      const active = focusTagSet.has(tag);
      return `<button type="button" class="tag-chip${active ? " is-active" : ""}" data-tag="${escapeHtml(tag)}" data-canvas-id="tag-${idx + 1}" data-canvas-label="Tag: ${escapeHtml(tag)}" data-canvas-role="quick-tag">${escapeHtml(tag)}</button>`;
    })
    .join("");

  const fileRowsHtml = detail.files
    .slice(0, 30)
    .map((file) => {
      const safeFileUrl = sanitizeHttpUrl(file.previewUrl);
      const nameCell = safeFileUrl
        ? `<a class="file-link" href="${escapeHtml(safeFileUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(file.relativePath)}</a>`
        : `<span>${escapeHtml(file.relativePath)}</span>`;
      const hashText = file.sha256 ? escapeHtml(file.sha256.slice(0, 12)) : escapeHtml(file.sha256Status ?? "—");
      return `<tr>
        <td>${nameCell}</td>
        <td><span class="kind-pill">${escapeHtml(file.kind)}</span></td>
        <td class="num">${escapeHtml(formatBytes(file.sizeBytes))}</td>
        <td class="mono">${hashText}</td>
      </tr>`;
    })
    .join("");

  const publishBlockHtml = detail.publishExcerpt
    ? `<pre class="excerpt">${escapeHtml(detail.publishExcerpt)}</pre>${detail.publishTruncated ? `<div class="muted-note">Excerpt truncated to bounded preview length.</div>` : ""}`
    : `<div class="muted-note">No PUBLISH.md found in this bundle.</div>`;

  const reviewerNoteHtml =
    reviewerNotes && reviewerNotes.trim()
      ? `<div class="note-callout" data-canvas-id="reviewer-notes" data-canvas-label="Reviewer Notes" data-canvas-role="note"><strong>Reviewer Note:</strong> ${escapeHtml(reviewerNotes.trim())}</div>`
      : "";

  const bootstrapData = escapeJsonForScript({
    bundleId: detail.bundleId,
    title: detail.title,
    initialTags: Array.from(focusTagSet),
  });

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Studio Review — ${escapeHtml(detail.title)}</title>
<style>
  :root, :host, .stack {
    --bg: var(--paseo-surface-0, #161918);
    --card: var(--paseo-surface-1, #1e2321);
    --card-2: var(--paseo-surface-2, #262c29);
    --border: var(--paseo-border, #333b37);
    --fg: var(--paseo-foreground, #f2f5f3);
    --muted: var(--paseo-foreground-muted, #9aa6a0);
    --accent: var(--paseo-accent, #228855);
    --ok: #2da468;
    --warn: #d9922b;
  }
  * { box-sizing: border-box; }
  :host, body {
    margin: 0;
    background: var(--bg);
    color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    line-height: 1.45;
  }
  .stack {
    display: flex;
    flex-direction: column;
    gap: 14px;
    max-width: 980px;
    margin: 0 auto;
    padding: 16px;
    background: var(--bg);
    color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    line-height: 1.45;
  }
  .panel {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 16px;
  }
  .header-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 10px; }
  h1 { margin: 0; font-size: 18px; font-weight: 650; }
  h2 { margin: 0 0 10px 0; font-size: 14px; font-weight: 600; color: var(--fg); }
  .meta-line { font-size: 12px; color: var(--muted); margin-top: 4px; }
  .badges { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
  .badge {
    font-size: 11px;
    font-weight: 600;
    padding: 3px 8px;
    border-radius: 999px;
    border: 1px solid var(--border);
  }
  .badge-ready { background: rgba(45, 164, 104, 0.16); color: var(--ok); border-color: rgba(45, 164, 104, 0.45); }
  .badge-missing { background: var(--card-2); color: var(--muted); }
  .media-player { width: 100%; max-height: 400px; border-radius: 8px; background: #000; display: block; }
  .audio-player { width: 100%; display: block; }
  .media-placeholder {
    padding: 18px;
    border-radius: 8px;
    background: var(--card-2);
    border: 1px dashed var(--border);
    color: var(--muted);
    font-size: 13px;
  }
  .pin-bar { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; align-items: center; }
  .pin-input {
    flex: 1;
    min-width: 180px;
    background: var(--card-2);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 7px 10px;
    font-size: 13px;
  }
  .btn {
    background: var(--accent);
    color: #fff;
    border: none;
    border-radius: 8px;
    padding: 7px 12px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .btn-secondary {
    background: var(--card-2);
    color: var(--fg);
    border: 1px solid var(--border);
  }
  .acts { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
  .act-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 6px 9px;
    border-radius: 8px;
    background: var(--card-2);
    color: var(--fg);
    border: 1px solid var(--border);
    font-size: 12px;
    cursor: pointer;
  }
  .act-tc { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--ok); font-weight: 600; }
  .act-meta { color: var(--muted); font-size: 11px; }
  .pins-list { list-style: none; padding: 0; margin: 10px 0 0 0; display: flex; flex-direction: column; gap: 6px; }
  .pins-list li {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 6px 10px;
    border-radius: 8px;
    background: var(--card-2);
    font-size: 12px;
  }
  .ab-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; }
  .ab-card { margin: 0; background: var(--card-2); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
  .ab-head { padding: 8px 10px; display: flex; justify-content: space-between; gap: 8px; font-size: 12px; }
  .ab-img { width: 100%; max-height: 300px; object-fit: contain; background: #101211; display: block; }
  .tags { display: flex; flex-wrap: wrap; gap: 8px; }
  .tag-chip {
    background: var(--card-2);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 5px 11px;
    font-size: 12px;
    cursor: pointer;
  }
  .tag-chip.is-active { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
  .summary-box {
    margin-top: 10px;
    padding: 10px;
    border-radius: 8px;
    background: var(--card-2);
    border: 1px solid var(--border);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    white-space: pre-wrap;
  }
  .note-callout {
    margin-top: 10px;
    padding: 8px 10px;
    border-radius: 8px;
    background: rgba(217, 146, 43, 0.14);
    border: 1px solid rgba(217, 146, 43, 0.4);
    font-size: 12px;
  }
  .excerpt {
    margin: 0;
    padding: 10px;
    border-radius: 8px;
    background: var(--card-2);
    font-size: 12px;
    white-space: pre-wrap;
    overflow-x: auto;
    max-height: 220px;
  }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-weight: 600; }
  .num { text-align: right; white-space: nowrap; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--muted); }
  .kind-pill { padding: 2px 6px; border-radius: 6px; background: var(--card-2); font-size: 11px; }
  .file-link { color: var(--fg); text-decoration: underline; }
  .muted, .muted-note { color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
  <main class="stack">
    <section class="panel" data-canvas-id="studio-header" data-canvas-label="Deliverable Header & Readiness" data-canvas-role="header" data-canvas-meta="${escapeHtml(JSON.stringify({ bundleId: detail.bundleId, source: detail.source, kind: detail.kind }))}">
      <div class="header-top">
        <div>
          <h1>${escapeHtml(detail.title)}</h1>
          <div class="meta-line">${escapeHtml(detail.source.toUpperCase())} · ${escapeHtml(detail.relativePath)} · ${detail.fileCount} files (${escapeHtml(formatBytes(detail.totalBytes))})${detail.timeline ? ` · ${escapeHtml(formatDuration(detail.timeline.totalDurationSec))}` : ""}</div>
        </div>
        ${safePreviewUrl ? `<a class="btn btn-secondary" href="${escapeHtml(safePreviewUrl)}" target="_blank" rel="noopener noreferrer">Open Preview</a>` : ""}
      </div>
      <div class="badges" data-canvas-id="studio-readiness" data-canvas-label="Readiness Badges" data-canvas-role="readiness">${badgeHtml}</div>
      ${reviewerNoteHtml}
    </section>

    <section class="panel" data-canvas-id="studio-timecode-stage" data-canvas-label="Media Player & Timecode Pinning" data-canvas-role="media-stage">
      <h2>Media Stage &amp; Timecode Pinning</h2>
      ${mediaHtml}
      <div class="pin-bar">
        <button type="button" id="pin-btn" class="btn">Pin Timecode (<span id="tc-readout">00:00</span>)</button>
        <input id="pin-note" class="pin-input" type="text" placeholder="Add frame/audio note at current timecode…" />
      </div>
      <div class="acts">${actsHtml}</div>
      <ul id="pins-list" class="pins-list"></ul>
    </section>

    <section class="panel" data-canvas-id="studio-ab-compare" data-canvas-label="A/B Visual Comparison" data-canvas-role="ab-compare">
      <h2>A/B Visual Comparison${compareDetail ? ` — vs ${escapeHtml(compareDetail.title)}` : ""}</h2>
      ${safeComparePreview ? `<div class="meta-line" style="margin-bottom:8px;">Candidate B Preview: <a class="file-link" href="${escapeHtml(safeComparePreview)}" target="_blank" rel="noopener noreferrer">${escapeHtml(safeComparePreview)}</a></div>` : ""}
      ${abHtml}
    </section>

    <section class="panel" data-canvas-id="studio-quick-tags" data-canvas-label="Quick Review Tags & Summary" data-canvas-role="review-tags">
      <h2>Quick Review Tags</h2>
      <div class="tags">${tagChipsHtml}</div>
      <div id="review-summary" class="summary-box"></div>
    </section>

    <section class="panel" data-canvas-id="studio-publish" data-canvas-label="PUBLISH.md Excerpt" data-canvas-role="publish-excerpt">
      <h2>PUBLISH.md Excerpt</h2>
      ${publishBlockHtml}
    </section>

    <section class="panel" data-canvas-id="studio-manifest" data-canvas-label="Bundle File Manifest" data-canvas-role="manifest">
      <h2>Files (${detail.files.length})</h2>
      <table>
        <thead><tr><th>File</th><th>Type</th><th class="num">Size</th><th>SHA256</th></tr></thead>
        <tbody>${fileRowsHtml}</tbody>
      </table>
    </section>
  </main>

  <script id="studio-bootstrap" type="application/json">${bootstrapData}</script>
  <script>
    (function () {
      var bootEl = document.getElementById("studio-bootstrap");
      var boot = bootEl ? JSON.parse(bootEl.textContent || "{}") : {};
      var player = document.getElementById("studio-player");
      var readout = document.getElementById("tc-readout");
      var pinBtn = document.getElementById("pin-btn");
      var pinNote = document.getElementById("pin-note");
      var pinsList = document.getElementById("pins-list");
      var summaryEl = document.getElementById("review-summary");

      var selectedTags = new Set(Array.isArray(boot.initialTags) ? boot.initialTags : []);
      var pinned = [];

      function fmtTime(sec) {
        var s = isFinite(sec) && sec >= 0 ? sec : 0;
        var m = Math.floor(s / 60);
        var r = Math.floor(s % 60);
        var t = Math.floor((s - Math.floor(s)) * 10);
        return String(m).padStart(2, "0") + ":" + String(r).padStart(2, "0") + (t > 0 ? "." + t : "");
      }

      function renderSummary() {
        var lines = ["Bundle: " + (boot.bundleId || "")];
        lines.push("Tags: " + (selectedTags.size ? Array.from(selectedTags).join(", ") : "None"));
        if (pinned.length) {
          lines.push("Timecodes:");
          pinned.forEach(function (p) {
            lines.push("  - " + p.tc + (p.note ? " — " + p.note : ""));
          });
        }
        if (summaryEl) summaryEl.textContent = lines.join("\\n");
      }

      function renderPins() {
        if (!pinsList) return;
        pinsList.textContent = "";
        pinned.forEach(function (item, idx) {
          var li = document.createElement("li");
          var left = document.createElement("span");
          left.textContent = item.tc + (item.note ? " — " + item.note : "");
          var rm = document.createElement("button");
          rm.type = "button";
          rm.className = "btn btn-secondary";
          rm.textContent = "Remove";
          rm.addEventListener("click", function () {
            pinned.splice(idx, 1);
            renderPins();
            renderSummary();
          });
          li.appendChild(left);
          li.appendChild(rm);
          pinsList.appendChild(li);
        });
      }

      if (player && readout) {
        player.addEventListener("timeupdate", function () {
          readout.textContent = fmtTime(player.currentTime);
        });
      }

      document.querySelectorAll(".act-chip").forEach(function (btn) {
        btn.addEventListener("click", function () {
          var target = parseFloat(btn.getAttribute("data-seek") || "0");
          if (player && isFinite(target)) {
            player.currentTime = target;
          }
          if (readout) readout.textContent = fmtTime(target);
        });
      });

      if (pinBtn) {
        pinBtn.addEventListener("click", function () {
          var tc = player ? fmtTime(player.currentTime) : (readout ? readout.textContent : "00:00");
          var note = pinNote ? String(pinNote.value || "").trim() : "";
          pinned.push({ tc: tc, note: note });
          if (pinNote) pinNote.value = "";
          renderPins();
          renderSummary();
        });
      }

      document.querySelectorAll(".tag-chip").forEach(function (chip) {
        chip.addEventListener("click", function () {
          var tag = chip.getAttribute("data-tag") || "";
          if (!tag) return;
          if (selectedTags.has(tag)) {
            selectedTags.delete(tag);
            chip.classList.remove("is-active");
          } else {
            selectedTags.add(tag);
            chip.classList.add("is-active");
          }
          renderSummary();
        });
      });

      renderSummary();
    })();
  </script>
</body>
</html>`;

  const rawTitle = compareDetail
    ? `Studio A/B Review: ${detail.title} vs ${compareDetail.title}`
    : `Studio Review: ${detail.title}`;
  const title = rawTitle.length > 160 ? `${rawTitle.slice(0, 159)}…` : rawTitle;
  const rawSummary = `Multimodal review card for ${detail.bundleId} (${readinessSummaryText(detail.readiness)})`;
  const summary = rawSummary.length > 240 ? `${rawSummary.slice(0, 239)}…` : rawSummary;

  return { title, summary, html };
}
