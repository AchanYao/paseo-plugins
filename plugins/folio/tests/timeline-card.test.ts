import { describe, expect, it } from "vitest";
import { appendTaskCard, taskCardTimelineItem, TIMELINE_WRITE_WARNING } from "../server/timeline.js";
import type { FolioTaskCard } from "../shared/contract.js";

const CARD: FolioTaskCard = {
  taskId: "tsk_123",
  title: "标题",
  projectName: "主项目",
  started: true,
  autoStart: true,
  startError: "",
  folioUrl: "https://folio.example",
};

describe("task timeline card", () => {
  it("uses a stable per-task id so different tasks do not overwrite each other", () => {
    expect(taskCardTimelineItem(CARD)).toEqual({
      type: "plugin",
      id: "folio-task-tsk_123",
      kind: "folio-task-created",
      version: 1,
      data: CARD,
    });
    expect(taskCardTimelineItem({ ...CARD, taskId: "tsk_456" }).id).toBe("folio-task-tsk_456");
  });

  it("keeps the creation result when appending to the timeline fails", async () => {
    const appended: unknown[] = [];
    const ok = await appendTaskCard(async (item) => {
      appended.push(item);
    }, CARD);
    expect(ok).toBe("");
    expect(appended).toHaveLength(1);

    const failed = await appendTaskCard(async () => {
      throw new Error("timeline unavailable");
    }, CARD);
    expect(failed).toBe(TIMELINE_WRITE_WARNING);
  });
});
