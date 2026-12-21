import { describe, expect, it } from "vitest";
import type { DeliverableDetail } from "../shared/contract.js";
import {
  buildCanvasReviewCard,
  buildStudioAttachmentItem,
  escapeHtml,
  escapeJsonForScript,
  formatBytes,
  formatDuration,
  formatStudioReviewPrompt,
} from "../shared/review-card.js";

function sampleDetail(overrides: Partial<DeliverableDetail> = {}): DeliverableDetail {
  return {
    bundleId: "drop:content-factory/kit-01",
    source: "drop",
    relativePath: "content-factory/kit-01",
    slug: "kit-01",
    title: "Goodhart's Law Explainer",
    kind: "video",
    fileCount: 4,
    totalBytes: 15_000_000,
    updatedAt: "2026-12-22T00:00:00.000Z",
    previewUrl: "http://localhost/content-factory/kit-01/",
    readiness: {
      mp4: true,
      cover16x9: true,
      cover3x4: true,
      publishMd: true,
      sha256: true,
    },
    hasTimeline: true,
    durationSec: 190.8,
    files: [
      {
        relativePath: "final.mp4",
        name: "final.mp4",
        sizeBytes: 14_000_000,
        mtimeIso: "2026-12-22T00:00:00.000Z",
        kind: "video",
        previewUrl: "http://localhost/content-factory/kit-01/final.mp4",
        sha256: "abcdef0123456789".repeat(4),
        sha256Status: "verified",
      },
      {
        relativePath: "cover-16x9.png",
        name: "cover-16x9.png",
        sizeBytes: 500_000,
        mtimeIso: "2026-12-22T00:00:00.000Z",
        kind: "image",
        previewUrl: "http://localhost/content-factory/kit-01/cover-16x9.png",
      },
      {
        relativePath: "cover-3x4.png",
        name: "cover-3x4.png",
        sizeBytes: 500_000,
        mtimeIso: "2026-12-22T00:00:00.000Z",
        kind: "image",
        previewUrl: "http://localhost/content-factory/kit-01/cover-3x4.png",
      },
    ],
    timeline: {
      sourceFile: "timeline.json",
      totalDurationSec: 190.8,
      engine: "edge",
      voice: "zh-CN-YunjianNeural",
      lufsTarget: -16,
      sampleRate: 48000,
      actCount: 2,
      acts: [
        { id: "act1_hook", startSec: 0, endSec: 29, durationSec: 29, lineCount: 4 },
        { id: "act2_origin", startSec: 29, endSec: 67.2, durationSec: 38.2, lineCount: 4 },
      ],
    },
    publishExcerpt: "# Goodhart's Law\nReady for Bilibili & XHS.",
    publishTruncated: false,
    primaryVideoUrl: "http://localhost/content-factory/kit-01/final.mp4",
    primaryAudioUrl: null,
    cover16x9Url: "http://localhost/content-factory/kit-01/cover-16x9.png",
    cover3x4Url: "http://localhost/content-factory/kit-01/cover-3x4.png",
    compareImageUrls: [],
    sha256ManifestFile: "SHA256SUMS.txt",
    sha256CheckedCount: 1,
    sha256MismatchCount: 0,
    ...overrides,
  };
}

describe("review-card HTML escaping, URL filtering, Canvas v2 structure, and prompts", () => {
  it("escapes HTML and script-breakout payloads in all untrusted fields", () => {
    const xss = `</script><img src=x onerror="alert('xss')">&<b>bold</b>`;
    const evil = sampleDetail({
      title: xss,
      publishExcerpt: xss,
      files: [
        {
          relativePath: `bad-${xss}.mp4`,
          name: `bad-${xss}.mp4`,
          sizeBytes: 123,
          mtimeIso: "2026-12-22T00:00:00.000Z",
          kind: "video",
          previewUrl: "javascript:alert(1)",
        },
      ],
      previewUrl: "javascript:alert('pwn')",
      primaryVideoUrl: "data:text/html,<script>alert(1)</script>",
      cover16x9Url: "javascript:evil()",
      cover3x4Url: "file:///etc/passwd",
    });

    const card = buildCanvasReviewCard({
      detail: evil,
      focusTags: [xss],
      reviewerNotes: xss,
    });

    expect(card.html).not.toContain("<img src=x onerror=");
    expect(card.html).not.toContain("javascript:");
    expect(card.html).not.toContain("data:text/html");
    expect(card.html).not.toContain("file:///etc/passwd");
    // Script block must not have raw closing script tag injected by JSON bootstrap
    const scriptCloseCount = (card.html.match(/<\/script>/gi) ?? []).length;
    expect(scriptCloseCount).toBe(2); // bootstrap JSON script + inline interactive script only
    expect(card.html).toContain("&lt;/script&gt;&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;");
  });

  it("includes Canvas v2 semantic sections for timecode pinning, A/B comparison, and quick tags", () => {
    const primary = sampleDetail();
    const candidateB = sampleDetail({
      bundleId: "drop:content-factory/kit-01-v2",
      slug: "kit-01-v2",
      title: "Goodhart v2",
      cover16x9Url: "https://preview.example.com/kit-01-v2/cover-16x9.png",
      previewUrl: "https://preview.example.com/kit-01-v2/",
    });

    const card = buildCanvasReviewCard({
      detail: primary,
      compareDetail: candidateB,
      focusTags: ["Hook / Pacing"],
      reviewerNotes: "Check pacing at 00:29.",
    });

    expect(card.title).toContain("A/B Review");
    expect(card.html).toContain(":root, :host, .stack");
    expect(card.html).toContain('data-canvas-id="studio-header"');
    expect(card.html).toContain('data-canvas-id="studio-timecode-stage"');
    expect(card.html).toContain('data-canvas-id="studio-ab-compare"');
    expect(card.html).toContain('data-canvas-id="studio-quick-tags"');
    expect(card.html).toContain('data-canvas-id="studio-manifest"');
    expect(card.html).toContain("https://preview.example.com/kit-01-v2/cover-16x9.png");
    expect(card.html).toContain("act1_hook");
    expect(card.html).toContain("Check pacing at 00:29.");
  });

  it("clamps suggested title and summary within canvas_create Zod schema limits", () => {
    const longTitle = "Very Long Deliverable Title ".repeat(10);
    const longBundleId = `drop:${"nested-segment/".repeat(18)}bundle`;
    const primary = sampleDetail({ title: longTitle, bundleId: longBundleId });
    const secondary = sampleDetail({ title: longTitle, bundleId: "drop:other" });

    const card = buildCanvasReviewCard({ detail: primary, compareDetail: secondary });
    expect(card.title.length).toBeLessThanOrEqual(160);
    expect(card.summary.length).toBeLessThanOrEqual(240);
  });

  it("builds structured review prompts and composer attachments safely", () => {
    const detail = sampleDetail({ previewUrl: "javascript:alert(1)" });
    const prompt = formatStudioReviewPrompt({
      detail,
      tags: ["Audio / LUFS", "Cover 16:9"],
      timecode: "00:29 (act2_origin)",
      note: "Boost narration slightly.",
      requestCanvasCard: true,
    });
    expect(prompt).toContain("[Studio Review] Goodhart's Law Explainer");
    expect(prompt).not.toContain("javascript:");
    expect(prompt).toContain("Audio / LUFS, Cover 16:9");
    expect(prompt).toContain("00:29 (act2_origin)");
    expect(prompt).toContain("studio_build_review_card");

    const attachment = buildStudioAttachmentItem(detail);
    expect(attachment.url).toBe("paseo://studio-review/drop%3Acontent-factory%2Fkit-01");
    expect(attachment.id).toBe("studio-drop:content-factory/kit-01");
  });

  it("formats helpers accurately", () => {
    expect(escapeHtml(`<a href="x">&'</a>`)).toBe("&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;");
    expect(escapeJsonForScript({ s: "</script>&\u2028" })).toBe('{"s":"\\u003c/script\\u003e\\u0026\\u2028"}');
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.50 KB");
    expect(formatBytes(15 * 1024 * 1024)).toBe("15.0 MB");
    expect(formatDuration(0)).toBe("00:00");
    expect(formatDuration(190.8)).toBe("03:10.8");
    expect(formatDuration(null)).toBe("—");
  });
});
