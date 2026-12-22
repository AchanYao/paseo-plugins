import type { PluginComposer } from "@getpaseo/plugin/client";
import type { DeliverableKind, DeliverableSummary, ReadinessBadges } from "../shared/contract.js";
import { STUDIO_ATTACHMENT_SOURCE_ID } from "../shared/contract.js";

export type StudioSourceFilter = "all" | "drop" | "kits";
export type StudioReadinessFilter = "all" | "mp4" | "publish" | "complete" | "missing";

export interface FilterDeliverablesInput {
  deliverables: readonly DeliverableSummary[];
  source: StudioSourceFilter;
  readiness: StudioReadinessFilter;
  query: string;
}

export function isDeliverableComplete(readiness: ReadinessBadges): boolean {
  return readiness.mp4 && readiness.cover16x9 && readiness.cover3x4 && readiness.publishMd;
}

export function readinessScore(readiness: ReadinessBadges): number {
  let score = 0;
  if (readiness.mp4) score += 1;
  if (readiness.cover16x9) score += 1;
  if (readiness.cover3x4) score += 1;
  if (readiness.publishMd) score += 1;
  if (readiness.sha256) score += 1;
  return score;
}

export function filterDeliverables(input: FilterDeliverablesInput): DeliverableSummary[] {
  const needle = input.query.trim().toLowerCase();
  return input.deliverables.filter((item) => {
    if (input.source !== "all" && item.source !== input.source) return false;
    if (input.readiness === "mp4" && !item.readiness.mp4) return false;
    if (input.readiness === "publish" && !item.readiness.publishMd) return false;
    if (input.readiness === "complete" && !isDeliverableComplete(item.readiness)) return false;
    if (input.readiness === "missing" && isDeliverableComplete(item.readiness)) return false;
    if (needle) {
      const hay = `${item.title} ${item.slug} ${item.relativePath} ${item.kind}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

export function kindLabel(kind: DeliverableKind): string {
  switch (kind) {
    case "video":
      return "Video";
    case "cover":
      return "Covers";
    case "carousel":
      return "Carousel";
    case "audio":
      return "Audio";
    case "web":
      return "Playable Web";
    case "bundle":
      return "Bundle";
  }
}

export function formatShortTimestamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`;
}

export function toggleTagSelection(current: readonly string[], tag: string): string[] {
  if (current.includes(tag)) {
    return current.filter((item) => item !== tag);
  }
  return [...current, tag];
}

export function resolveFocusedComposer(focused: readonly PluginComposer[]): PluginComposer | null {
  return focused[0] ?? null;
}

export function attachDeliverableToComposer(input: {
  composer: PluginComposer;
  bundleId: string;
  item: {
    id: string;
    identifier: string;
    title: string;
    subtitle?: string;
    url: string;
    text: string;
    resourceType: string;
  };
}): void {
  const expectedId = `studio-${input.bundleId}`;
  for (const existing of input.composer.attachments) {
    if (existing.sourceId === STUDIO_ATTACHMENT_SOURCE_ID && existing.item.id === expectedId) {
      input.composer.removeAttachment({
        sourceId: STUDIO_ATTACHMENT_SOURCE_ID,
        itemId: existing.item.id,
      });
    }
  }
  input.composer.addAttachment({
    sourceId: STUDIO_ATTACHMENT_SOURCE_ID,
    item: input.item,
  });
}
