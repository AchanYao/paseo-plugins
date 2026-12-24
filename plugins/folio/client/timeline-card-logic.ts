import {
  ALLOWED_RASTER_MIMES,
  ATTACHMENT_ERROR_PREFIXES,
  type FolioRasterMimeType,
  type FolioTimelineAttachmentMeta,
  type FolioTimelineHydratePayload,
  type FolioToolCardAction,
  type FolioToolCardData,
} from "../shared/timeline-cards.js";

export type CardTone = "muted" | "success" | "warning" | "danger" | "accent";

export interface CardChromeMeta {
  title: string;
  icon: string;
  leftBarTone: "success" | "accent" | "danger" | null;
  statusLabel: string;
  statusTone: CardTone;
  rawToggleLabel: string;
  folioLinkLabel: string;
}

const COMMENT_KIND_LABELS: Record<string, string> = {
  decision: "决策定稿",
  change_request: "修改意见",
  handoff: "交接说明",
  review: "评审意见",
  question: "待确认问题",
  note: "补充说明",
};

const BRIEF_KIND_LABELS: Record<string, string> = {
  decision: "方案决策",
  plan: "方案评审",
  review: "评审简报",
  handoff: "交接简报",
  retro: "复盘简报",
};

const APPROVAL_EFFECT_LABELS: Record<string, string> = {
  complete_stage: "审批通过后推进阶段",
  continue_stage: "审批后留在当前阶段",
};

const EVIDENCE_KIND_LABELS: Record<string, string> = {
  check: "校验",
  test: "测试",
  screenshot: "截图",
  log: "日志",
  benchmark: "基准测试",
  diff: "差异核对",
  note: "说明",
};

const EVIDENCE_STATUS_LABELS: Record<string, { label: string; tone: CardTone }> = {
  pass: { label: "通过", tone: "success" },
  passed: { label: "通过", tone: "success" },
  ok: { label: "通过", tone: "success" },
  fail: { label: "失败", tone: "danger" },
  failed: { label: "失败", tone: "danger" },
  error: { label: "失败", tone: "danger" },
  warn: { label: "警告", tone: "warning" },
  warning: { label: "警告", tone: "warning" },
  skipped: { label: "已跳过", tone: "muted" },
  info: { label: "已记录", tone: "muted" },
};

export function commentKindLabel(kind: string): string {
  const key = kind.trim().toLowerCase();
  return COMMENT_KIND_LABELS[key] ?? (key ? key : "补充说明");
}

export function briefKindLabel(kind: string): string {
  const key = kind.trim().toLowerCase();
  return BRIEF_KIND_LABELS[key] ?? "审阅简报";
}

export function approvalEffectLabel(effect: string): string {
  const key = effect.trim().toLowerCase();
  return APPROVAL_EFFECT_LABELS[key] ?? "";
}

export function evidenceKindLabel(kind: string): string {
  const key = kind.trim().toLowerCase();
  return EVIDENCE_KIND_LABELS[key] ?? (key ? key : "补充证据");
}

export function cardChromeForData(data: FolioToolCardData, hydratedState?: "loading" | "degraded" | "idle"): CardChromeMeta {
  const isShell = data.isShellUpload || data.exitCode !== null;
  const rawToggleLabel = isShell ? "原始命令" : "原始参数";
  const folioLinkLabel = data.action === "submit_review_brief" ? "前往 Folio 审阅 ↗" : "打开 Folio ↗";

  let statusLabel = "已完成";
  let statusTone: CardTone = "success";

  if (data.status === "running") {
    statusLabel = "执行中";
    statusTone = "accent";
  } else if (data.status === "failed") {
    statusLabel = "失败";
    statusTone = "danger";
  } else if (data.status === "canceled") {
    statusLabel = "已取消";
    statusTone = "muted";
  } else if (hydratedState === "loading") {
    statusLabel = "补全中…";
    statusTone = "accent";
  } else if (hydratedState === "degraded") {
    statusLabel = "仅摘要";
    statusTone = "warning";
  } else {
    switch (data.action) {
      case "add_comment":
        if (data.commentStatus === "open") {
          statusLabel = "待回应";
          statusTone = "warning";
        } else if (data.commentStatus === "addressed") {
          statusLabel = "已回应";
          statusTone = "success";
        } else if (data.commentStatus === "superseded") {
          statusLabel = "已替代";
          statusTone = "muted";
        } else {
          statusLabel = "已记录";
          statusTone = "success";
        }
        break;
      case "deliver_stage":
        statusLabel = "已交付";
        statusTone = "success";
        break;
      case "submit_review_brief":
        statusLabel = "待审阅";
        statusTone = "warning";
        break;
      case "reject_stage":
        statusLabel = "已打回";
        statusTone = "danger";
        break;
      case "add_evidence": {
        const mapped = EVIDENCE_STATUS_LABELS[data.evidenceStatus.trim().toLowerCase()];
        statusLabel = mapped?.label ?? "已记录";
        statusTone = mapped?.tone ?? "success";
        break;
      }
      case "shell_upload":
        statusLabel = "已上传";
        statusTone = "success";
        break;
    }
  }

  const metaByAction: Record<FolioToolCardAction, { title: string; icon: string; leftBarTone: "success" | "accent" | "danger" | null }> = {
    add_comment: { title: "评论", icon: "MessageSquare", leftBarTone: null },
    deliver_stage: { title: "阶段交付", icon: "CheckCircle2", leftBarTone: "success" },
    submit_review_brief: { title: "审阅简报", icon: "FileText", leftBarTone: "accent" },
    reject_stage: { title: "打回阶段", icon: "Undo2", leftBarTone: "danger" },
    add_evidence: { title: "补充证据", icon: "ShieldCheck", leftBarTone: null },
    shell_upload: { title: "上传任务附件", icon: "Paperclip", leftBarTone: null },
  };

  const base = metaByAction[data.action];
  return {
    ...base,
    statusLabel,
    statusTone,
    rawToggleLabel,
    folioLinkLabel,
  };
}

export function cardHeaderSubtitle(data: FolioToolCardData): string {
  const parts: string[] = [];
  switch (data.action) {
    case "add_comment":
      parts.push(commentKindLabel(data.commentKind));
      if (data.entityId) parts.push(data.entityId);
      if (data.scopeLabel) parts.push(data.scopeLabel);
      if (data.attachmentIds.length > 0) parts.push(`${data.attachmentIds.length} 个附件`);
      break;
    case "deliver_stage":
      if (data.fromStage && data.toStage) parts.push(`${data.fromStage} → ${data.toStage}`);
      else if (data.fromStage) parts.push(data.fromStage);
      else if (data.entityId) parts.push(data.entityId);
      break;
    case "submit_review_brief":
      parts.push(briefKindLabel(data.briefKind));
      {
        const effect = approvalEffectLabel(data.briefApprovalEffect);
        if (effect) parts.push(effect);
        else if (data.entityId) parts.push(data.entityId);
      }
      break;
    case "reject_stage":
      if (data.fromStage && data.toStage) parts.push(`${data.fromStage} → ${data.toStage}`);
      else if (data.toStage) parts.push(`退回 ${data.toStage}`);
      else if (data.entityId) parts.push(data.entityId);
      break;
    case "add_evidence":
      parts.push(evidenceKindLabel(data.evidenceKind));
      if (data.title) parts.push(data.title);
      else if (data.entityId) parts.push(data.entityId);
      break;
    case "shell_upload":
      parts.push(`共 ${data.attachmentIds.length} 项`);
      if (data.attachmentIds.length > 1) parts.push("点击缩略图查看大图");
      break;
  }
  return parts.join(" · ");
}

export function shouldCollapseBody(text: string): boolean {
  if (!text) return false;
  if (text.length > 360) return true;
  const lineCount = text.split(/\r?\n/).length;
  return lineCount > 8;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const RASTER_MIME_SET = new Set<string>(ALLOWED_RASTER_MIMES);
const NON_IMAGE_EXT_RE = /\.(svg|html?|xhtml|xml|pdf|md|txt|json|csv|zip|tar|gz|7z|rar|mp4|mov|webm|mp3|wav|exe|docx?|xlsx?|pptx?|dmg|apk|bin)$/i;

export function isRasterCandidateMime(meta: Pick<FolioTimelineAttachmentMeta, "mimeType" | "filename">): boolean {
  const mime = meta.mimeType.trim().toLowerCase();
  if (mime) {
    return RASTER_MIME_SET.has(mime);
  }
  if (meta.filename && NON_IMAGE_EXT_RE.test(meta.filename.trim())) {
    return false;
  }
  // Unknown MIME without a known non-image extension: let metadata hydration or server magic-byte sniffer verify.
  return true;
}

/**
 * Gates `folio.attachment_bytes` so unknown-MIME attachments never download binary bytes
 * before `hydrateQuery` finishes resolving real metadata from Folio.
 */
export function canFetchAttachmentBytes(input: {
  meta: Pick<FolioTimelineAttachmentMeta, "mimeType" | "filename">;
  hasConfirmedMeta: boolean;
  hydratePending: boolean;
}): boolean {
  if (!isRasterCandidateMime(input.meta)) return false;
  if (input.hydratePending && !input.hasConfirmedMeta) return false;
  return true;
}

export type AttachmentErrorKind =
  | "too_large"
  | "not_raster"
  | "timeout"
  | "unauthorized"
  | "offline"
  | "generic";

export function classifyAttachmentError(error: unknown): { kind: AttachmentErrorKind; message: string } {
  const raw = error instanceof Error ? error.message : String(error ?? "");
  if (raw.includes(ATTACHMENT_ERROR_PREFIXES.tooLarge)) {
    return { kind: "too_large", message: "超过 8 MiB 内联上限" };
  }
  if (raw.includes(ATTACHMENT_ERROR_PREFIXES.notRaster)) {
    return { kind: "not_raster", message: "非位图格式，不支持原地渲染" };
  }
  if (raw.includes(ATTACHMENT_ERROR_PREFIXES.timeout)) {
    return { kind: "timeout", message: "图片拉取超时（15s）" };
  }
  if (raw.includes(ATTACHMENT_ERROR_PREFIXES.unauthorized) || raw.includes(ATTACHMENT_ERROR_PREFIXES.forbidden)) {
    return { kind: "unauthorized", message: "无权访问附件，请检查令牌" };
  }
  if (raw.includes(ATTACHMENT_ERROR_PREFIXES.notFound)) {
    return { kind: "generic", message: "附件不存在或已删除" };
  }
  if (raw.includes(ATTACHMENT_ERROR_PREFIXES.gone)) {
    return { kind: "generic", message: "附件存储已不可访问（410）" };
  }
  if (raw.includes(ATTACHMENT_ERROR_PREFIXES.offline) || raw.includes(ATTACHMENT_ERROR_PREFIXES.redirect)) {
    return { kind: "offline", message: "Folio 离线或网络异常" };
  }
  return { kind: "generic", message: raw.replace(/^\[[A-Z_]+\]\s*/, "") || "图片加载失败" };
}

/**
 * Layer 2 session guard:
 * - For shell uploads, ONLY show full card & trigger RPCs when the live session carries `folio.task_id`.
 * - Within valid Folio sessions (or archived MCP cards), ALWAYS prefer explicit `data.taskId` over `agentTaskId`
 *   so cross-task operations from parent/review/dispatch sessions route to the target task.
 */
export function resolveSessionGuard(input: {
  data: FolioToolCardData;
  agentTaskId: string;
}): {
  showShellFallbackOnly: boolean;
  effectiveTaskId: string;
} {
  const liveTaskId = input.agentTaskId.trim();
  const explicitTaskId = input.data.taskId.trim();
  if (input.data.isShellUpload) {
    if (!liveTaskId) {
      return { showShellFallbackOnly: true, effectiveTaskId: "" };
    }
    return { showShellFallbackOnly: false, effectiveTaskId: explicitTaskId || liveTaskId };
  }
  return {
    showShellFallbackOnly: false,
    effectiveTaskId: explicitTaskId || liveTaskId,
  };
}

export function shouldTriggerHydrate(input: {
  data: FolioToolCardData;
  showShellFallbackOnly: boolean;
  effectiveTaskId: string;
}): { needed: boolean; needContent: boolean } {
  if (input.showShellFallbackOnly || !input.effectiveTaskId) {
    return { needed: false, needContent: false };
  }
  if (
    input.data.status === "running" ||
    input.data.status === "failed" ||
    input.data.status === "canceled"
  ) {
    return { needed: false, needContent: false };
  }
  const needContent = input.data.truncated && !input.data.isShellUpload;
  const knownMetaIds = new Set(input.data.attachmentsMeta.map((m) => m.id));
  const missingAttachmentMeta = input.data.attachmentIds.some((id) => !knownMetaIds.has(id));
  return {
    needed: needContent || missingAttachmentMeta,
    needContent,
  };
}

export function mergeHydratedData(
  base: FolioToolCardData,
  payload: FolioTimelineHydratePayload,
): FolioToolCardData {
  const metaById = new Map<string, FolioTimelineAttachmentMeta>();
  for (const m of base.attachmentsMeta) metaById.set(m.id, m);
  for (const m of payload.attachments) metaById.set(m.id, m);

  const ids: string[] = [...base.attachmentIds];
  for (const m of payload.attachments) {
    if (!ids.includes(m.id)) ids.push(m.id);
  }

  return {
    ...base,
    entityId: payload.entityId || base.entityId,
    title: payload.title || base.title,
    body: payload.body || base.body,
    summary: payload.summary || base.summary,
    nextAction: payload.nextAction || base.nextAction,
    commentKind: payload.commentKind || base.commentKind,
    commentStatus: payload.commentStatus || base.commentStatus,
    scopeLabel: payload.scopeLabel || base.scopeLabel,
    fromStage: payload.fromStage || base.fromStage,
    toStage: payload.toStage || base.toStage,
    briefKind: payload.briefKind || base.briefKind,
    briefApprovalEffect: payload.briefApprovalEffect || base.briefApprovalEffect,
    briefBottomLine: payload.briefBottomLine || base.briefBottomLine,
    ...(payload.briefRev !== undefined ? { briefRev: payload.briefRev } : base.briefRev !== undefined ? { briefRev: base.briefRev } : {}),
    briefSections: payload.briefSections && payload.briefSections.length > 0 ? payload.briefSections : base.briefSections,
    briefDecisions: payload.briefDecisions && payload.briefDecisions.length > 0 ? payload.briefDecisions : base.briefDecisions,
    evidenceKind: payload.evidenceKind || base.evidenceKind,
    evidenceStatus: payload.evidenceStatus || base.evidenceStatus,
    command: payload.command || base.command,
    commitSha: payload.commitSha || base.commitSha,
    attachmentIds: ids,
    attachmentsMeta: ids
      .map((id) => metaById.get(id))
      .filter((m): m is FolioTimelineAttachmentMeta => Boolean(m)),
    truncated: false,
  };
}

export function thumbnailGridLayout(count: number, compact: boolean): {
  columns: 1 | 2 | 3;
  visibleCount: number;
  overflowCount: number;
} {
  if (count <= 1) return { columns: 1, visibleCount: count, overflowCount: 0 };
  if (count === 2) return { columns: 2, visibleCount: 2, overflowCount: 0 };
  if (count === 3) return { columns: compact ? 2 : 3, visibleCount: 3, overflowCount: 0 };
  if (count === 4) return { columns: 2, visibleCount: 4, overflowCount: 0 };
  return { columns: 2, visibleCount: 4, overflowCount: count - 3 };
}

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Pure JS base64 encoder safe on Hermes, Web, and Node without relying on Node `Buffer`. */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  const out: string[] = [];
  for (let i = 0; i < len; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < len ? bytes[i + 1]! : 0;
    const c = i + 2 < len ? bytes[i + 2]! : 0;
    const triplet = (a << 16) | (b << 8) | c;
    out.push(
      BASE64_CHARS[(triplet >> 18) & 0x3f]!,
      BASE64_CHARS[(triplet >> 12) & 0x3f]!,
      i + 1 < len ? BASE64_CHARS[(triplet >> 6) & 0x3f]! : "=",
      i + 2 < len ? BASE64_CHARS[triplet & 0x3f]! : "=",
    );
  }
  return out.join("");
}

/** Lightweight client-side MIME detector matching magic bytes for constructing safe data URIs. */
export function detectClientRasterMime(bytes: Uint8Array): FolioRasterMimeType | null {
  if (bytes.byteLength < 6) return null;
  if (bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return "image/png";
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return "image/gif";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const ascii4 = (offset: number) =>
      String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
    const major = ascii4(8);
    if (major === "avif" || major === "avis") {
      return "image/avif";
    }
    if (major === "mif1" || major === "miaf") {
      const boxSize = Math.min(bytes.byteLength, view.getUint32(0, false), 64);
      for (let offset = 16; offset + 4 <= boxSize; offset += 4) {
        const compat = ascii4(offset);
        if (compat === "avif" || compat === "avis") {
          return "image/avif";
        }
      }
    }
  }
  return null;
}

export function buildImageDataUri(bytes: Uint8Array): string | null {
  const mime = detectClientRasterMime(bytes);
  if (!mime) return null;
  return `data:${mime};base64,${uint8ArrayToBase64(bytes)}`;
}
