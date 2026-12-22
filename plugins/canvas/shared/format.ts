import type {
  AnnotationTarget,
  CanvasAnnotation,
  CanvasAttachmentItem,
  ViewportPreset,
} from "./contract.js";

const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/;
const WINDOWS_ROOT_ONLY_RE = /^[A-Za-z]:[\\/]+$/;
const POSIX_ROOT_ONLY_RE = /^\/+$/;
const UNC_PATH_RE = /^(?:\\\\|\/\/)/;
const TRAVERSAL_SEGMENT_RE = /(^|[\\/])\.\.([\\/]|$)/;

export type StoragePlatform = "posix" | "win32" | "any";

export type StorageDirValidation =
  | { ok: true; normalized: string; isCustom: boolean }
  | { ok: false; message: string };

/**
 * Validates custom canvas storage directory input.
 * Empty string means use the default daemon-private directory (`~/.paseo/canvas-data/`).
 * Rejects UNC paths, filesystem/drive roots (`/` or `C:\`), traversal segments (`..`),
 * and paths whose format does not match the target host platform.
 */
export function validateStorageDir(
  raw: string,
  platform: StoragePlatform = "any",
): StorageDirValidation {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, normalized: "", isCustom: false };
  }
  if (trimmed.includes("\0")) {
    return { ok: false, message: "存储目录不能包含空字符。" };
  }
  if (UNC_PATH_RE.test(trimmed)) {
    return { ok: false, message: "不支持 UNC 网络路径作为画布存储目录，请填写本机专用目录。" };
  }
  if (TRAVERSAL_SEGMENT_RE.test(trimmed)) {
    return { ok: false, message: "存储目录不能包含 `..` 路径穿越段，请填写规范化的绝对路径。" };
  }

  const isPosixAbs = trimmed.startsWith("/");
  const isWinAbs = WINDOWS_ABS_RE.test(trimmed);

  if (platform === "posix" && !isPosixAbs) {
    return {
      ok: false,
      message: "当前宿主机为 POSIX 系统，自定义存储目录必须是以 `/` 开头的绝对路径（例如 /Users/you/canvas-data）。",
    };
  }
  if (platform === "win32" && !isWinAbs) {
    return {
      ok: false,
      message: "当前宿主机为 Windows 系统，自定义存储目录必须是带盘符的绝对路径（例如 C:\\Users\\you\\canvas-data）。",
    };
  }
  if (platform === "any" && !isPosixAbs && !isWinAbs) {
    return {
      ok: false,
      message: "自定义存储目录必须是绝对路径（例如 /Users/you/canvas-data 或 C:\\canvas-data），或留空使用默认目录。",
    };
  }

  if (POSIX_ROOT_ONLY_RE.test(trimmed) || WINDOWS_ROOT_ONLY_RE.test(trimmed)) {
    return {
      ok: false,
      message: "不能将系统根目录（`/` 或盘符根目录如 `C:\\`）设为画布存储目录，请指定专用子目录。",
    };
  }

  const normalized = trimmed.replace(/[\\/]+$/, "");
  return { ok: true, normalized, isCustom: true };
}

export function targetKindLabel(kind: AnnotationTarget["kind"]): string {
  switch (kind) {
    case "semantic":
      return "语义";
    case "dom":
      return "DOM";
    case "box":
      return "框选";
  }
}

export function targetKindLongLabel(kind: AnnotationTarget["kind"]): string {
  switch (kind) {
    case "semantic":
      return "语义组件";
    case "dom":
      return "DOM 降级";
    case "box":
      return "区域框选";
  }
}

export function formatTargetChipLabel(target: AnnotationTarget, number?: number): string {
  const prefix = number !== undefined ? `#${number} ` : "";
  if (target.kind === "box") {
    const w = Math.round(target.rect.width);
    const h = Math.round(target.rect.height);
    const dims = `${w}×${h}`;
    return target.label && !target.label.includes(dims)
      ? `${prefix}框选 · ${target.label} (${dims})`
      : `${prefix}框选 · ${dims}`;
  }
  return `${prefix}${targetKindLabel(target.kind)} · ${target.label}`;
}

export function viewportPresetWidth(preset: ViewportPreset): number | null {
  switch (preset) {
    case "desktop":
      return null;
    case "tablet":
      return 768;
    case "mobile":
      return 390;
  }
}

export function viewportPresetLabel(preset: ViewportPreset): string {
  switch (preset) {
    case "desktop":
      return "桌面 100%";
    case "tablet":
      return "平板 768";
    case "mobile":
      return "手机 390";
  }
}

export function formatTimecode(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const tenthsTotal = Math.round(safe * 10);
  const tenths = tenthsTotal % 10;
  const wholeSeconds = Math.floor(tenthsTotal / 10);
  const secs = wholeSeconds % 60;
  const totalMinutes = Math.floor(wholeSeconds / 60);
  const mins = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  const pad2 = (n: number) => String(n).padStart(2, "0");
  if (hours > 0) {
    return `${pad2(hours)}:${pad2(mins)}:${pad2(secs)}.${tenths}`;
  }
  return `${pad2(mins)}:${pad2(secs)}.${tenths}`;
}

export function formatAnnotationsPrompt(input: {
  cardId: string;
  title: string;
  version: number;
  annotations: readonly CanvasAnnotation[];
}): string {
  const openList = input.annotations.filter((item) => item.status === "open");
  const hasOpen = openList.length > 0;
  const targetList = hasOpen ? openList : [...input.annotations];
  const ids = openList.map((item) => item.id);
  const formattedIds = ids.map((id) => `"${id}"`).join(", ");
  const isPureDecision = hasOpen && openList.every((item) => Boolean(item.decisionChoice));
  const isTimecodeReview =
    hasOpen &&
    !isPureDecision &&
    openList.every((item) => Boolean(item.timecodeLabel || item.timecodeSec !== undefined));

  const headerLine = !hasOpen
    ? `以下为可视化卡片「${input.title}」的历史批注参考（当前无待处理批注）：`
    : isPureDecision
      ? `用户已在可视化卡片「${input.title}」完成方案拍板：`
      : isTimecodeReview
        ? `以下为可视化卡片「${input.title}」的多模态时间码审片批注：`
        : `请根据以下画布批注局部更新可视化卡片「${input.title}」：`;

  const lines: string[] = [
    headerLine,
    `- 画布编号：${input.cardId}`,
    `- 参考版本：v${input.version}`,
    hasOpen
      ? `- 待处理批注（共 ${targetList.length} 条）：`
      : `- 历史已处理批注（共 ${targetList.length} 条）：`,
    "",
  ];

  for (const item of targetList) {
    const { target } = item;
    const rectStr = `${Math.round(target.rect.x)},${Math.round(target.rect.y)} ${Math.round(target.rect.width)}×${Math.round(target.rect.height)}`;
    const details: string[] = [];
    const effectiveTimecode =
      item.timecodeLabel ?? (item.timecodeSec !== undefined ? formatTimecode(item.timecodeSec) : undefined);
    if (effectiveTimecode) {
      details.push(
        item.timecodeSec !== undefined
          ? `时间码=${effectiveTimecode} (${item.timecodeSec}s)`
          : `时间码=${effectiveTimecode}`,
      );
    }
    if (item.tag) details.push(`标签="${item.tag}"`);
    if (item.decisionChoice) {
      details.push(`决策选择="${item.decisionChoice.optionLabel}" (${item.decisionChoice.optionId})`);
    }
    if (target.semanticId) details.push(`data-canvas-id="${target.semanticId}"`);
    if (target.semanticRole) details.push(`role="${target.semanticRole}"`);
    if (target.semanticMeta && Object.keys(target.semanticMeta).length > 0) {
      details.push(`meta=${JSON.stringify(target.semanticMeta)}`);
    }
    if (target.selector) details.push(`selector="${target.selector}"`);
    if (target.textExcerpt) details.push(`文本="${target.textExcerpt}"`);
    details.push(`区域=(${rectStr})`);

    const headerExtras: string[] = [];
    if (effectiveTimecode) headerExtras.push(`时间码 ${effectiveTimecode}`);
    if (item.tag) headerExtras.push(`标签：${item.tag}`);
    if (item.decisionChoice) headerExtras.push(`决策：${item.decisionChoice.optionLabel}`);
    const extraTag = headerExtras.length > 0 ? ` · ${headerExtras.join(" · ")}` : "";
    const statusTag = item.status === "resolved" ? `，已在 v${item.resolvedInVersion ?? item.version} 处理` : "";
    lines.push(
      `#${item.number} [${item.id}] (${targetKindLongLabel(target.kind)} · ${target.label}${extraTag}${statusTag})：${item.comment}`,
    );
    lines.push(`  定位信息：${details.join(" | ")}`);
  }

  if (hasOpen) {
    lines.push("");
    if (isPureDecision) {
      lines.push(
        `执行要求：直接按所选方案推进后续工作，无需先调用 canvas_read / canvas_get_annotations，也无需为了更新画布本身而改写 HTML；仅当确需在画布上同步状态时再调用 canvas_patch 并在 resolvedAnnotationIds 中传入 [${formattedIds}]。`,
      );
    } else if (isTimecodeReview) {
      lines.push(
        `执行要求：批注已完整列出，无需调用 canvas_get_annotations；请直接针对对应时间码与审片意见处理素材或方案，无需先调用 canvas_read 读取画布 HTML 壳子（仅当确需更新画布本身且上下文缺少源码时再按需调用 canvas_read / canvas_patch 并在 resolvedAnnotationIds 中传入 [${formattedIds}]）。`,
      );
    } else {
      lines.push(
        `执行要求：以上已包含全部待处理批注，无需再调用 canvas_get_annotations。若当前上下文已有 v${input.version} 源码，请直接乐观调用 canvas_patch 的局部 edits 做最小化修改并在 resolvedAnnotationIds 中传入 [${formattedIds}] 自动核销；仅当上下文缺少最新 HTML（如由 canvas_create_review 模板生成、跨会话或上下文已压缩）或 canvas_patch 匹配失败时，再调用 canvas_read 补读。`,
      );
    }
  }

  return lines.join("\n");
}

export function buildCanvasAttachmentItem(input: {
  cardId: string;
  title: string;
  version: number;
  annotations: readonly CanvasAnnotation[];
}): CanvasAttachmentItem {
  const openList = input.annotations.filter((item) => item.status === "open");
  const count = openList.length;
  const first = openList[0];
  let subtitle = `共 ${input.annotations.length} 条批注`;
  if (first) {
    const prefixes: string[] = [];
    const tc =
      first.timecodeLabel ?? (first.timecodeSec !== undefined ? formatTimecode(first.timecodeSec) : undefined);
    if (tc) prefixes.push(`[${tc}]`);
    if (first.tag) prefixes.push(`[${first.tag}]`);
    if (first.decisionChoice) prefixes.push(`[决策:${first.decisionChoice.optionLabel}]`);
    const metaPrefix = prefixes.length > 0 ? `${prefixes.join(" ")} ` : "";
    subtitle = `#${first.number} ${metaPrefix}${first.target.label}：${first.comment.slice(0, 60)}`;
  }
  const idSuffix = openList
    .map(
      (item) =>
        `${item.id}:${item.updatedAt}:${item.tag ?? ""}:${item.timecodeLabel ?? ""}:${item.decisionChoice?.optionId ?? ""}`,
    )
    .join("|");
  const digest = simpleStableHash(`${input.cardId}:v${input.version}:${idSuffix}`);

  return {
    id: `canvas-${input.cardId}-v${input.version}-${digest}`,
    identifier: "画布批注",
    title: `画布批注 · ${input.title} (v${input.version} · 待发 ${count} 条)`,
    subtitle,
    url: `paseo://canvas/${encodeURIComponent(input.cardId)}?v=${input.version}`,
    text: formatAnnotationsPrompt({
      cardId: input.cardId,
      title: input.title,
      version: input.version,
      annotations: openList.length > 0 ? openList : input.annotations,
    }),
    resourceType: "canvas-annotations",
  };
}

function simpleStableHash(value: string): string {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}
