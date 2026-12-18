import type { FolioTaskCard } from "../shared/contract.js";
import { FOLIO_TASK_CARD_KIND, FOLIO_TASK_CARD_VERSION } from "../shared/contract.js";

export const TIMELINE_WRITE_WARNING = "任务已创建，但结果卡片未能写入当前对话时间线。";

type CardTimelineItem = {
  type: "plugin";
  id: string;
  kind: string;
  version: number;
  data: FolioTaskCard;
};

export function taskCardTimelineItem(card: FolioTaskCard): CardTimelineItem {
  return {
    type: "plugin",
    id: `folio-task-${card.taskId}`,
    kind: FOLIO_TASK_CARD_KIND,
    version: FOLIO_TASK_CARD_VERSION,
    data: card,
  };
}

/** A timeline failure must not make a created task look like a failed creation. */
export async function appendTaskCard(
  append: (item: CardTimelineItem) => Promise<unknown>,
  card: FolioTaskCard,
): Promise<string> {
  try {
    await append(taskCardTimelineItem(card));
    return "";
  } catch {
    return TIMELINE_WRITE_WARNING;
  }
}
