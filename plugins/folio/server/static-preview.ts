import { detectImageMimeType, validateImageStructure } from "./canvas/assets.js";
import {
  childNodesOf,
  isHtmlElement,
  parseHtmlDocument,
  type HtmlAttribute,
  type HtmlNode,
} from "./html-parser/index.js";
import { MAX_HTML_PREVIEW_BYTES } from "../shared/review-brief.js";

export const STATIC_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "font-src 'none'",
  "media-src 'none'",
  "connect-src 'none'",
  "frame-src 'none'",
  "child-src 'none'",
  "worker-src 'none'",
  "manifest-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ") + ";";

const MAX_STATIC_PREVIEW_DEPTH = 128;
const MAX_DATA_RASTER_BYTES = MAX_HTML_PREVIEW_BYTES;

const SVG_ROOT_RE =
  /^(?:<!--[\s\S]*?-->|\s)*(?:<\?xml[\s\S]*?\?>\s*)*(?:<!doctype\s+svg\b[\s\S]*?>\s*)*<svg\b/i;
const XML_PROLOG_RE = /^\s*(?:<!--[\s\S]*?-->\s*)*<\?xml\b/i;

const SAFE_DATA_RASTER_URI_RE =
  /^data:image\/(png|jpeg|webp|gif|avif);base64,([A-Za-z0-9+/]+={0,2})$/i;

const DROP_SUBTREE_TAGS: Record<string, true> = {
  script: true,
  iframe: true,
  frame: true,
  frameset: true,
  object: true,
  embed: true,
  applet: true,
  portal: true,
  link: true,
  base: true,
  form: true,
  meta: true,
  svg: true,
  math: true,
  template: true,
  noscript: true,
  noembed: true,
  noframes: true,
  xmp: true,
  plaintext: true,
  textarea: true,
  select: true,
  option: true,
  optgroup: true,
  input: true,
  button: true,
  video: true,
  audio: true,
  track: true,
  canvas: true,
  dialog: true,
  source: true,
  param: true,
  map: true,
  area: true,
};

const ALLOWED_TAGS: Record<string, true> = {
  a: true,
  abbr: true,
  address: true,
  article: true,
  aside: true,
  b: true,
  bdi: true,
  bdo: true,
  blockquote: true,
  br: true,
  caption: true,
  cite: true,
  code: true,
  col: true,
  colgroup: true,
  data: true,
  dd: true,
  del: true,
  details: true,
  dfn: true,
  div: true,
  dl: true,
  dt: true,
  em: true,
  figcaption: true,
  figure: true,
  footer: true,
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  h5: true,
  h6: true,
  header: true,
  hgroup: true,
  hr: true,
  i: true,
  img: true,
  ins: true,
  kbd: true,
  li: true,
  main: true,
  mark: true,
  nav: true,
  ol: true,
  p: true,
  picture: true,
  pre: true,
  q: true,
  rp: true,
  rt: true,
  ruby: true,
  s: true,
  samp: true,
  section: true,
  small: true,
  span: true,
  strong: true,
  sub: true,
  summary: true,
  sup: true,
  table: true,
  tbody: true,
  td: true,
  tfoot: true,
  th: true,
  thead: true,
  time: true,
  tr: true,
  u: true,
  ul: true,
  var: true,
  wbr: true,
};

const VOID_TAGS: Record<string, true> = {
  br: true,
  col: true,
  hr: true,
  img: true,
  wbr: true,
};

export type StaticPreviewErrorCode =
  | "empty"
  | "invalid_input"
  | "not_html"
  | "too_large"
  | "unsafe_style"
  | "too_complex";

export class StaticPreviewError extends Error {
  constructor(
    public readonly code: StaticPreviewErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "StaticPreviewError";
  }
}

type SanitizedNode =
  | { kind: "element"; tag: string; attrs: Array<[string, string]>; children: SanitizedNode[] }
  | { kind: "text"; text: string }
  | { kind: "rawStyle"; css: string };

function isSafeDataRasterPayload(mime: string, base64: string): boolean {
  const normalizedMime = mime.toLowerCase();
  if (base64.length === 0) return false;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(base64, "base64");
  } catch {
    return false;
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_DATA_RASTER_BYTES) return false;
  const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const detected = detectImageMimeType(view);
  if (detected !== normalizedMime) return false;
  return validateImageStructure(view, detected).valid;
}

function isSafeDataRasterUri(value: string): boolean {
  const match = SAFE_DATA_RASTER_URI_RE.exec(value);
  if (!match) return false;
  const mime = `image/${match[1]!.toLowerCase()}`;
  return isSafeDataRasterPayload(mime, match[2]!);
}

const SAFE_CSS_AT_RULES: Record<string, true> = {
  media: true,
  supports: true,
  container: true,
  keyframes: true,
  "-webkit-keyframes": true,
  layer: true,
  scope: true,
};

const UNSAFE_CSS_PATTERNS: readonly RegExp[] = [
  /expression\s*\(/i,
  /javascript\s*:/i,
  /vbscript\s*:/i,
  /(?:^|[;{\s])behavior\s*:/i,
  /-moz-binding\s*:/i,
  /-webkit-binding\s*:/i,
  /\bimage-set\s*\(/i,
  /\bcross-fade\s*\(/i,
  /\belement\s*\(/i,
  /\bpaint\s*\(/i,
  /\b(?:src|image|attr)\s*\(/i,
];

function normalizeCss(css: string): string {
  if (css.includes("\u0000") || css.includes("<") || css.includes("\\")) {
    throw new StaticPreviewError("unsafe_style", "样式包含不允许的字符，已降级为不预览。");
  }
  // Escapes are disallowed above. Only consume comments outside quoted strings, and
  // validate exactly what will be rendered. Keep a separator at each comment boundary.
  let quote = "";
  let from = 0;
  let normalized = "";
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (quote) {
      if (ch === quote) quote = "";
      else if (ch === "\n" || ch === "\r" || ch === "\f") break;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end === -1) throw new StaticPreviewError("unsafe_style", "样式注释结构不合法，已降级为不预览。");
      normalized += css.slice(from, i) + " ";
      i = end + 1;
      from = i + 1;
    }
  }
  if (quote) throw new StaticPreviewError("unsafe_style", "样式字符串结构不合法，已降级为不预览。");
  const withoutComments = from ? normalized + css.slice(from) : css;
  for (const pattern of UNSAFE_CSS_PATTERNS) {
    if (pattern.test(withoutComments)) {
      throw new StaticPreviewError("unsafe_style", "样式包含可执行或可联网构造，已降级为不预览。");
    }
  }
  for (const match of withoutComments.matchAll(/@([a-zA-Z-]+)/g)) {
    const rule = match[1]!.toLowerCase();
    if (!Object.hasOwn(SAFE_CSS_AT_RULES, rule)) {
      throw new StaticPreviewError("unsafe_style", "样式包含不允许的 @ 规则，已降级为不预览。");
    }
  }
  const urlKeywordRe = /\burl\s*\(/gi;
  const urlMatchRe = /\burl\s*\(\s*(["']?)([\s\S]*?)\1\s*\)/gi;
  const keywordCount = [...withoutComments.matchAll(urlKeywordRe)].length;
  const urlMatches = [...withoutComments.matchAll(urlMatchRe)];
  if (urlMatches.length !== keywordCount) {
    throw new StaticPreviewError("unsafe_style", "样式 URL 结构不合法，已降级为不预览。");
  }
  for (const match of urlMatches) {
    const raw = match[2]!.trim();
    const payloadMatch = SAFE_DATA_RASTER_URI_RE.exec(raw);
    if (!payloadMatch) {
      throw new StaticPreviewError("unsafe_style", "样式只允许内联 data 位图 URL，已降级为不预览。");
    }
    const mime = `image/${payloadMatch[1]!.toLowerCase()}`;
    if (!isSafeDataRasterPayload(mime, payloadMatch[2]!)) {
      throw new StaticPreviewError("unsafe_style", "样式内联图片不是合法位图，已降级为不预览。");
    }
  }
  return withoutComments;
}

function collectRawText(node: HtmlNode): string {
  let out = "";
  for (const child of childNodesOf(node)) {
    if (child.nodeName === "#text") out += child.value ?? "";
    else if (child.childNodes || child.content) out += collectRawText(child);
  }
  return out;
}

function escapeText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function sanitizeAttributes(tag: string, attrs: HtmlAttribute[]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const attr of attrs) {
    if (attr.namespace) continue;
    const name = attr.name.toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(name)) continue;
    if (name.startsWith("on")) continue;
    if (name === "style") {
      out.push(["style", normalizeCss(attr.value)]);
      continue;
    }
    if (
      name === "class" ||
      name === "id" ||
      name === "title" ||
      name === "lang" ||
      name === "dir" ||
      name === "role" ||
      name === "hidden"
    ) {
      out.push([name, attr.value]);
      continue;
    }
    if (name.startsWith("aria-")) {
      out.push([name, attr.value]);
      continue;
    }
    if (name.startsWith("data-")) {
      if (name.startsWith("data-folio-preview-")) continue;
      out.push([name, attr.value]);
      continue;
    }
    if (tag === "a" && name === "href") {
      const value = attr.value.trim();
      if (value.startsWith("#") && !/[\u0000-\u001f\u007f\s]/.test(value)) {
        out.push(["href", value]);
      }
      continue;
    }
    if (tag === "img" && name === "src") {
      if (isSafeDataRasterUri(attr.value)) out.push(["src", attr.value]);
      continue;
    }
    if (tag === "img" && name === "alt") {
      out.push(["alt", attr.value]);
      continue;
    }
    if (tag === "img" && (name === "width" || name === "height")) {
      if (/^\d{1,5}$/.test(attr.value.trim())) out.push([name, attr.value.trim()]);
      continue;
    }
    if ((tag === "td" || tag === "th") && (name === "colspan" || name === "rowspan")) {
      if (/^\d{1,3}$/.test(attr.value.trim())) out.push([name, attr.value.trim()]);
      continue;
    }
    if (tag === "ol" && name === "start") {
      if (/^-?\d{1,6}$/.test(attr.value.trim())) out.push([name, attr.value.trim()]);
      continue;
    }
  }
  return out;
}

function sanitizeChildren(nodes: HtmlNode[], depth: number, out: SanitizedNode[]): void {
  if (depth > MAX_STATIC_PREVIEW_DEPTH) {
    throw new StaticPreviewError("too_complex", "HTML 嵌套过深，已降级为不预览。");
  }
  for (const node of nodes) {
    if (node.nodeName === "#text") {
      const value = node.value ?? "";
      if (value.length > 0) out.push({ kind: "text", text: value });
      continue;
    }
    if (node.nodeName === "#comment" || node.nodeName === "#documentType") continue;
    if (!node.tagName) continue;
    if (node.namespaceURI !== "http://www.w3.org/1999/xhtml") continue;
    const tag = node.tagName.toLowerCase();
    if (Object.hasOwn(DROP_SUBTREE_TAGS, tag)) continue;
    if (tag === "style") {
      out.push({ kind: "rawStyle", css: normalizeCss(collectRawText(node)) });
      continue;
    }
    if (Object.hasOwn(ALLOWED_TAGS, tag)) {
      const attrs = sanitizeAttributes(tag, node.attrs ?? []);
      const children: SanitizedNode[] = [];
      if (!Object.hasOwn(VOID_TAGS, tag)) {
        sanitizeChildren(childNodesOf(node), depth + 1, children);
      }
      out.push({ kind: "element", tag, attrs, children });
      continue;
    }
    // Unknown benign elements are unwrapped: keep sanitized text/children only.
    sanitizeChildren(childNodesOf(node), depth + 1, out);
  }
}

function renderChildren(nodes: SanitizedNode[]): string {
  let out = "";
  for (const node of nodes) {
    if (node.kind === "text") {
      out += escapeText(node.text);
    } else if (node.kind === "rawStyle") {
      out += `<style>${node.css}</style>`;
    } else {
      const attrs = node.attrs.map(([name, value]) => ` ${name}="${escapeAttr(value)}"`).join("");
      if (Object.hasOwn(VOID_TAGS, node.tag)) {
        out += `<${node.tag}${attrs}>`;
      } else {
        out += `<${node.tag}${attrs}>${renderChildren(node.children)}</${node.tag}>`;
      }
    }
  }
  return out;
}

/**
 * Builds a separate, non-executable static preview copy from Folio attachment HTML bytes that
 * already passed strict UTF-8/no-NUL/<=2 MiB checks. Rebuilds from a positive HTML allowlist
 * (WHATWG parse5), permitting only safe inline CSS and validated `data:image/*` raster payloads.
 * Never falls back to raw author HTML; unsupported/unsafe CSS or structure throws a typed
 * `StaticPreviewError` so the caller can degrade to the original-file action.
 */
export function buildStaticPreview(rawHtml: string): string {
  if (typeof rawHtml !== "string") {
    throw new StaticPreviewError("invalid_input", "HTML 预览输入必须是字符串。");
  }
  let source = rawHtml;
  if (source.startsWith("\uFEFF")) source = source.slice(1);
  if (Buffer.byteLength(source, "utf8") > MAX_HTML_PREVIEW_BYTES) {
    throw new StaticPreviewError("too_large", "超出 2 MiB 静态预览上限，请在 Folio 中打开原件。");
  }
  if (source.includes("\u0000")) {
    throw new StaticPreviewError("invalid_input", "HTML 包含非法空字节，已拒绝静态预览。");
  }
  if (source.trim().length === 0) {
    throw new StaticPreviewError("empty", "HTML 内容为空，无法生成静态预览。");
  }
  if (XML_PROLOG_RE.test(source) || SVG_ROOT_RE.test(source)) {
    throw new StaticPreviewError("not_html", "SVG/XHTML 不开放静态预览，请在 Folio 中打开原件。");
  }

  const doc = parseHtmlDocument(source);
  const htmlEl = childNodesOf(doc).find((node) => isHtmlElement(node, "html"));
  const headEl = htmlEl ? childNodesOf(htmlEl).find((node) => isHtmlElement(node, "head")) : undefined;
  const bodyEl = htmlEl ? childNodesOf(htmlEl).find((node) => isHtmlElement(node, "body")) : undefined;

  let titleText = "";
  const headStyles: string[] = [];
  if (headEl) {
    for (const child of childNodesOf(headEl)) {
      if (!child.tagName || child.namespaceURI !== "http://www.w3.org/1999/xhtml") continue;
      const tag = child.tagName.toLowerCase();
      if (tag === "title" && !titleText) {
        titleText = collectRawText(child).trim();
      } else if (tag === "style") {
        headStyles.push(normalizeCss(collectRawText(child)));
      }
    }
  }

  const bodyNodes: SanitizedNode[] = [];
  if (bodyEl) {
    sanitizeChildren(childNodesOf(bodyEl), 1, bodyNodes);
  } else {
    sanitizeChildren(childNodesOf(doc), 1, bodyNodes);
  }

  const headParts: string[] = [
    `<meta http-equiv="Content-Security-Policy" content="${STATIC_PREVIEW_CSP}">`,
    `<meta charset="utf-8">`,
  ];
  if (titleText) headParts.push(`<title>${escapeText(titleText)}</title>`);
  for (const css of headStyles) headParts.push(`<style>${css}</style>`);

  const output = [
    "<!doctype html>",
    "<html>",
    "<head>",
    ...headParts,
    "</head>",
    `<body>${renderChildren(bodyNodes)}</body>`,
    "</html>",
  ].join("\n");

  if (Buffer.byteLength(output, "utf8") > MAX_HTML_PREVIEW_BYTES) {
    throw new StaticPreviewError("too_large", "静态预览序列化结果超出 2 MiB 上限，请在 Folio 中打开原件。");
  }
  return output;
}
