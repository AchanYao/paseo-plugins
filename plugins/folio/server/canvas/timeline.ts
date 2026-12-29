import {
  CANVAS_CARD_TIMELINE_KIND,
  CANVAS_CARD_TIMELINE_VERSION,
  MAX_TIMELINE_DATA_BYTES,
  type CanvasTimelineCardData,
} from "../../shared/canvas/contract.js";

export interface AppendTimelineItemInput {
  type: "plugin";
  id: string;
  kind: string;
  version: number;
  data: CanvasTimelineCardData;
}

export async function appendCanvasCard(
  append: (item: AppendTimelineItemInput) => Promise<unknown>,
  data: CanvasTimelineCardData,
): Promise<string> {
  const bytes = Buffer.byteLength(JSON.stringify(data), "utf8");
  if (bytes > MAX_TIMELINE_DATA_BYTES) {
    return `时间线轻量卡片元数据体积 (${bytes} 字节) 超出安全阈值，未写入时间线。`;
  }
  try {
    await append({
      type: "plugin",
      id: data.cardId,
      kind: CANVAS_CARD_TIMELINE_KIND,
      version: CANVAS_CARD_TIMELINE_VERSION,
      data,
    });
    return "";
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return `画布已创建，但写入对话时间线失败：${detail}`;
  }
}
