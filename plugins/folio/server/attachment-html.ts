import type { FolioStatus } from "../shared/contract.js";
import {
  MAX_HTML_PREVIEW_BYTES,
  type FolioAttachmentHtmlOutput,
  type FolioHtmlPreviewErrorCode,
} from "../shared/review-brief.js";
import { SAFE_ENTITY_ID_RE } from "../shared/timeline-cards.js";
import { resolveFolioAccess, TOKEN_SITE_MISMATCH } from "./access.js";
import type { AccessInput } from "./create.js";
import type { FetchLike } from "./probe.js";
import { isStalePreviewRequest, previewSiteProblem, previewTokenBaseProblem, type PreviewScopeExpectation } from "./preview-access.js";
import { StaticPreviewError, buildStaticPreview } from "./static-preview.js";
import { readResponseBytesCapped } from "./timeline-proxy.js";

const DEFAULT_HTML_PROXY_TIMEOUT_MS = 15_000;
const SVG_ROOT_RE = /^(?:<!--[\s\S]*?-->|\s)*(?:<\?xml[\s\S]*?\?>\s*)*(?:<!doctype\s+svg\b[\s\S]*?>\s*)*<svg\b/i;

function invalidSite(input: AccessInput, message: string): FolioStatus {
  return {
    state: "error",
    url: "",
    healthUrl: "",
    urlSource: "settings",
    demo: null,
    sdk: "",
    message,
    checkedAt: (input.now ?? (() => new Date()))().toISOString(),
  };
}

function fail(
  site: FolioStatus,
  code: FolioHtmlPreviewErrorCode,
  message: string,
): FolioAttachmentHtmlOutput {
  return { site, result: { state: "error", code, message } };
}

function isAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === "AbortError");
}

function normalizeMediaType(contentType: string): string {
  return contentType.split(";")[0]?.trim().toLowerCase() ?? "";
}

function staticPreviewErrorCode(error: StaticPreviewError): FolioHtmlPreviewErrorCode {
  switch (error.code) {
    case "empty":
      return "empty";
    case "invalid_input":
      return "invalid_input";
    case "not_html":
    case "unsafe_style":
    case "too_complex":
      return "not_html";
    case "too_large":
      return "too_large";
  }
}


/**
 * Decodes raw HTML bytes strictly as UTF-8 with zero NUL characters and non-empty text.
 * Rejects SVG/XML payloads masquerading as HTML.
 */
export function decodeStrictHtmlBytes(
  bytes: Uint8Array,
): { ok: true; html: string } | { ok: false; code: "empty" | "invalid_utf8" | "not_html"; message: string } {
  if (bytes.byteLength === 0) {
    return { ok: false, code: "empty", message: "HTML 附件内容为空，无法内联预览。" };
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, code: "invalid_utf8", message: "HTML 附件不是有效的 UTF-8 文本，无法内联预览。" };
  }
  if (text.startsWith("\uFEFF")) text = text.slice(1);
  if (text.includes("\u0000")) {
    return { ok: false, code: "invalid_utf8", message: "HTML 附件包含非法空字节，已拒绝内联预览。" };
  }
  if (text.trim().length === 0) {
    return { ok: false, code: "empty", message: "HTML 附件内容为空，无法内联预览。" };
  }
  if (SVG_ROOT_RE.test(text)) {
    return { ok: false, code: "not_html", message: "SVG 不开放内联预览，请在 Folio 中打开查看。" };
  }
  return { ok: true, html: text };
}

/**
 * Securely fetches a self-contained HTML attachment directly from Folio over the authenticated
 * agent API with zero local disk copies, strict `text/html` MIME enforcement (excluding SVG/XHTML),
 * a hard 2 MiB streaming cap (never trusting Content-Length), and strict UTF-8 / no-NUL checks.
 */
export async function fetchFolioAttachmentHtml(
  input: AccessInput & PreviewScopeExpectation & {
    taskId: string;
    attachmentId: string;
    maxBytes?: number;
    proxyTimeoutMs?: number;
  },
): Promise<FolioAttachmentHtmlOutput> {
  const taskId = input.taskId.trim();
  const attachmentId = input.attachmentId.trim();
  if (!SAFE_ENTITY_ID_RE.test(taskId) || !SAFE_ENTITY_ID_RE.test(attachmentId)) {
    const message = "任务或附件编号格式非法。";
    return fail(invalidSite(input, message), "invalid_input", message);
  }

  if (isStalePreviewRequest(input)) {
    const message = "当前 Folio 站点配置代已变化，已停止本次预览请求，请重新打开预览。";
    return fail(invalidSite(input, message), "site_changed", message);
  }

  const access = await resolveFolioAccess({
    savedUrl: input.savedUrl,
    savedHealthUrl: input.savedHealthUrl,
    savedToken: input.savedToken,
    env: input.env,
    fetchImpl: input.fetchImpl,
    now: input.now,
    timeoutMs: input.timeoutMs,
    readFile: input.readFile,
    home: input.home,
  });
  if (!access.ok) {
    const code: FolioHtmlPreviewErrorCode =
      access.problem.state === "missing_token"
        ? "unauthorized"
        : access.problem.message === TOKEN_SITE_MISMATCH
          ? "site_changed"
          : "offline";
    return fail(access.site, code, access.problem.message);
  }

  const siteProblem = previewSiteProblem(input, access.site) ?? await previewTokenBaseProblem(input, access);
  if (siteProblem) return fail(access.site, "site_changed", siteProblem);

  const fetchImpl: FetchLike = input.fetchImpl ?? fetch;
  const maxBytes = input.maxBytes ?? MAX_HTML_PREVIEW_BYTES;
  const timeoutMs = input.proxyTimeoutMs ?? DEFAULT_HTML_PROXY_TIMEOUT_MS;
  const base = access.site.healthUrl.replace(/\/+$/, "");
  const url = `${base}/api/agent/v1/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}`;

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort();
  if (input.signal?.aborted) controller.abort();
  else input.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "GET",
        headers: {
          authorization: `Bearer ${access.token}`,
        },
        redirect: "manual",
        credentials: "omit",
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut || isAbort(error, controller.signal)) {
        return fail(access.site, "timeout", "HTML 原型拉取超时（15s），请重试。");
      }
      return fail(access.site, "offline", "无法连接 Folio 附件接口，请检查网络或服务状态。");
    }

    if (
      response.type === "opaqueredirect" ||
      response.status === 0 ||
      (response.status >= 300 && response.status < 400)
    ) {
      return fail(access.site, "redirect", "附件接口返回了重定向，插件不会跟随带令牌的跳转。");
    }
    if (response.status === 401) {
      return fail(access.site, "unauthorized", "Folio 令牌无效或已吊销。");
    }
    if (response.status === 403) {
      return fail(access.site, "forbidden", "没有权限访问该 HTML 附件。");
    }
    if (response.status === 404) {
      return fail(access.site, "not_found", "该附件不存在或已删除。");
    }
    if (response.status === 410) {
      return fail(access.site, "gone", "该附件存储已不可访问（HTTP 410）。");
    }
    if (response.status < 200 || response.status >= 300) {
      return fail(access.site, "offline", `附件接口返回错误（HTTP ${response.status}）。`);
    }

    const mediaType = normalizeMediaType(response.headers?.get?.("content-type") ?? "");
    if (mediaType === "image/svg+xml") {
      await response.body?.cancel?.().catch(() => {});
      controller.abort();
      return fail(access.site, "not_html", "SVG 不开放内联预览，请在 Folio 中打开查看。");
    }
    if (mediaType !== "text/html") {
      await response.body?.cancel?.().catch(() => {});
      controller.abort();
      return fail(access.site, "not_html", "仅支持纯 text/html 原型内联沙箱预览。");
    }

    let readResult: { ok: true; bytes: Uint8Array } | { ok: false; reason: "too_large" };
    try {
      readResult = await readResponseBytesCapped(response, maxBytes, controller);
    } catch (error) {
      if (timedOut || isAbort(error, controller.signal)) {
        return fail(access.site, "timeout", "HTML 原型拉取超时（15s），请重试。");
      }
      return fail(access.site, "offline", "读取 HTML 附件流失败。");
    }

    if (!readResult.ok) {
      return fail(access.site, "too_large", "超出 2 MiB 沙箱内联预览上限，请在 Folio 中查看或下载。");
    }

    const decoded = decodeStrictHtmlBytes(readResult.bytes);
    if (!decoded.ok) {
      return fail(access.site, decoded.code, decoded.message);
    }

    // Build a separate non-executable static preview copy from the validated original bytes.
    // The original stays in Folio for the existing original action; raw author HTML is never
    // returned as a fallback when the copy cannot be built safely.
    let previewHtml: string;
    try {
      previewHtml = buildStaticPreview(decoded.html);
    } catch (error) {
      if (error instanceof StaticPreviewError) {
        return fail(access.site, staticPreviewErrorCode(error), error.message);
      }
      return fail(access.site, "not_html", "无法可靠构造静态预览，请在 Folio 中打开原件。");
    }

    return {
      site: access.site,
      result: {
        state: "ready",
        attachmentId,
        html: previewHtml,
        sizeBytes: readResult.bytes.byteLength,
        mimeType: "text/html",
      },
    };
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", onAbort);
  }
}
