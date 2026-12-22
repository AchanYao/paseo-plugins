import type { PluginComposer } from "@getpaseo/plugin/client";
import { describe, expect, it, vi } from "vitest";
import {
  attachDeliverableToComposer,
  filterDeliverables,
  formatShortTimestamp,
  isDeliverableComplete,
  kindLabel,
  readinessScore,
  resolveFocusedComposer,
  toggleTagSelection,
} from "../client/logic.js";
import { STUDIO_ATTACHMENT_SOURCE_ID, type DeliverableSummary } from "../shared/contract.js";

const ITEMS: DeliverableSummary[] = [
  {
    bundleId: "drop:content-factory/kit-01",
    source: "drop",
    relativePath: "content-factory/kit-01",
    slug: "kit-01",
    title: "Goodhart Explainer",
    kind: "video",
    fileCount: 8,
    totalBytes: 24_000_000,
    updatedAt: "2026-12-22T00:10:00.000Z",
    previewUrl: "http://localhost/content-factory/kit-01/",
    readiness: { mp4: true, cover16x9: true, cover3x4: true, publishMd: true, sha256: true },
    hasTimeline: true,
    durationSec: 190,
  },
  {
    bundleId: "kits:kit-06-lindy",
    source: "kits",
    relativePath: "kit-06-lindy",
    slug: "kit-06-lindy",
    title: "Lindy Effect Draft",
    kind: "carousel",
    fileCount: 5,
    totalBytes: 2_400_000,
    updatedAt: "2026-12-21T23:56:00.000Z",
    previewUrl: null,
    readiness: { mp4: false, cover16x9: true, cover3x4: false, publishMd: true, sha256: false },
    hasTimeline: false,
    durationSec: null,
  },
];

describe("client logic helpers", () => {
  it("filters deliverables by source, readiness, and search query", () => {
    expect(filterDeliverables({ deliverables: ITEMS, source: "all", readiness: "all", query: "" })).toHaveLength(2);
    expect(filterDeliverables({ deliverables: ITEMS, source: "drop", readiness: "all", query: "" })).toHaveLength(1);
    expect(filterDeliverables({ deliverables: ITEMS, source: "all", readiness: "complete", query: "" })).toHaveLength(1);
    expect(filterDeliverables({ deliverables: ITEMS, source: "all", readiness: "missing", query: "" })).toHaveLength(1);
    expect(filterDeliverables({ deliverables: ITEMS, source: "all", readiness: "all", query: "lindy" })).toHaveLength(1);
  });

  it("computes readiness completeness, scores, labels, and toggles tags", () => {
    expect(isDeliverableComplete(ITEMS[0]!.readiness)).toBe(true);
    expect(isDeliverableComplete(ITEMS[1]!.readiness)).toBe(false);
    expect(readinessScore(ITEMS[0]!.readiness)).toBe(5);
    expect(readinessScore(ITEMS[1]!.readiness)).toBe(2);
    expect(kindLabel("web")).toBe("Playable Web");
    expect(toggleTagSelection(["Audio / LUFS"], "Cover 16:9")).toEqual(["Audio / LUFS", "Cover 16:9"]);
    expect(toggleTagSelection(["Audio / LUFS"], "Audio / LUFS")).toEqual([]);
    expect(formatShortTimestamp("not-a-date")).toBe("not-a-date");
  });

  it("deduplicates existing studio attachment for the same bundle before attaching", () => {
    const removeAttachment = vi.fn();
    const addAttachment = vi.fn();
    const composer = {
      attachments: [
        {
          sourceId: STUDIO_ATTACHMENT_SOURCE_ID,
          item: { id: "studio-drop:content-factory/kit-01" },
        },
      ],
      removeAttachment,
      addAttachment,
    } as unknown as PluginComposer;

    expect(resolveFocusedComposer([composer])).toBe(composer);
    expect(resolveFocusedComposer([])).toBeNull();

    attachDeliverableToComposer({
      composer,
      bundleId: "drop:content-factory/kit-01",
      item: {
        id: "studio-drop:content-factory/kit-01",
        identifier: "drop:content-factory/kit-01",
        title: "Goodhart Explainer",
        url: "http://localhost/content-factory/kit-01/",
        text: "Review prompt",
        resourceType: "studio-deliverable",
      },
    });

    expect(removeAttachment).toHaveBeenCalledWith({
      sourceId: STUDIO_ATTACHMENT_SOURCE_ID,
      itemId: "studio-drop:content-factory/kit-01",
    });
    expect(addAttachment).toHaveBeenCalledTimes(1);
  });
});
