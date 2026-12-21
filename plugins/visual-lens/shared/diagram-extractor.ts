export type DiagramKind = "mermaid" | "svg" | "ascii";

export type MermaidDiagramType =
  | "flowchart"
  | "sequence"
  | "state"
  | "class"
  | "er"
  | "gantt"
  | "pie"
  | "mindmap"
  | "other";

export interface DiagramNodeSummary {
  id: string;
  label: string;
  shape: "rect" | "round" | "diamond" | "circle" | "actor";
}

export interface DiagramEdgeSummary {
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
}

export interface DiagramStructureSummary {
  diagramType: string;
  direction?: string;
  nodes: DiagramNodeSummary[];
  edges: DiagramEdgeSummary[];
  highlights: string[];
  warnings: string[];
}

export interface ExtractedDiagram {
  id: string;
  kind: DiagramKind;
  title: string;
  source: string;
  sanitizedSvg?: string;
  messageIndex: number;
  summary: DiagramStructureSummary;
}

export interface SanitizedSvgResult {
  svg: string;
  strippedCount: number;
  warnings: string[];
  width?: string;
  height?: string;
  viewBox?: string;
  title?: string;
  elementCount: number;
}

export interface TimelineDiagramCarrier {
  type: string;
  text?: string;
}

const MAX_DIAGRAMS = 40;
const MAX_DIAGRAM_SOURCE_CHARS = 120_000;
const MAX_SUMMARY_NODES = 36;
const MAX_SUMMARY_EDGES = 48;

/**
 * Explicit allowlist of safe vector SVG elements (mapped from lowercase to canonical SVG tag casing).
 * Excludes `<script>`, `<foreignObject>`, SMIL animation tags (`<set>`, `<animate*>`), `<image>`, `<feImage>`,
 * and all HTML/embed elements.
 */
const CANONICAL_ALLOWED_SVG_TAGS = new Map<string, string>(
  Object.entries({
    svg: "svg",
    g: "g",
    defs: "defs",
    symbol: "symbol",
    use: "use",
    title: "title",
    desc: "desc",
    path: "path",
    rect: "rect",
    circle: "circle",
    ellipse: "ellipse",
    line: "line",
    polyline: "polyline",
    polygon: "polygon",
    text: "text",
    tspan: "tspan",
    textpath: "textPath",
    marker: "marker",
    lineargradient: "linearGradient",
    radialgradient: "radialGradient",
    stop: "stop",
    pattern: "pattern",
    clippath: "clipPath",
    mask: "mask",
    filter: "filter",
    feblend: "feBlend",
    fecolormatrix: "feColorMatrix",
    fecomponenttransfer: "feComponentTransfer",
    fecomposite: "feComposite",
    feconvolvematrix: "feConvolveMatrix",
    fediffuselighting: "feDiffuseLighting",
    fedisplacementmap: "feDisplacementMap",
    fedistantlight: "feDistantLight",
    fedropshadow: "feDropShadow",
    feflood: "feFlood",
    fefunca: "feFuncA",
    fefuncb: "feFuncB",
    fefuncg: "feFuncG",
    fefuncr: "feFuncR",
    fegaussianblur: "feGaussianBlur",
    femerge: "feMerge",
    femergenode: "feMergeNode",
    femorphology: "feMorphology",
    feoffset: "feOffset",
    fepointlight: "fePointLight",
    fespecularlighting: "feSpecularLighting",
    fespotlight: "feSpotLight",
    fetile: "feTile",
    feturbulence: "feTurbulence",
    style: "style",
    switch: "switch",
    a: "a",
  }),
);

/**
 * Disallowed container tags whose entire inner text/subtree must also be discarded rather than rendered as text.
 */
const SKIP_SUBTREE_CONTAINER_TAGS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "audio",
  "video",
  "portal",
  "form",
  "textarea",
  "select",
  "button",
  "noscript",
  "noembed",
  "xmp",
  "plaintext",
  "metadata",
]);

const URL_BEARING_ATTRS = new Set([
  "href",
  "xlink:href",
  "src",
  "data",
  "action",
  "formaction",
  "poster",
]);

const PAINT_URL_ATTRS = new Set([
  "fill",
  "stroke",
  "filter",
  "clip-path",
  "mask",
  "marker",
  "marker-start",
  "marker-mid",
  "marker-end",
  "cursor",
]);

const TEXT_CONTENT_SVG_TAGS = new Set([
  "text",
  "tspan",
  "textPath",
  "title",
  "desc",
]);

function decodeNumericHtmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    })
    .replace(/&#([0-9]+);?/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
    });
}

function isSafeSvgInternalUrl(rawValue: string): boolean {
  const decoded = decodeNumericHtmlEntities(rawValue)
    .replace(/[\u0000-\u0020]+/g, "")
    .trim();
  if (!decoded) return true;
  return /^#[A-Za-z0-9_.:-]+$/.test(decoded);
}

/**
 * Strips CSS comments, backslash escapes, `</` style-breakout sequences, `@import`, `image-set`,
 * legacy script expressions, and any `url(...)` that is not a local `#fragment` reference.
 */
export function sanitizeSvgCssText(rawCss: string): { cleaned: string; stripped: number } {
  let stripped = 0;
  let cleaned = rawCss;

  // 1. Remove CSS block comments (`u/**/rl(...)`, `@/**/import`) before keyword matching
  cleaned = cleaned.replace(/\/\*[\s\S]*?\*\//g, "");

  // 2. Decode/strip CSS backslash escapes (`\75 rl(...)`, `\url`) so escaped keywords cannot evade regexes
  if (cleaned.includes("\\")) {
    cleaned = cleaned.replace(/\\([0-9a-fA-F]{1,6}\s?|.)/g, (_m, seq: string) => {
      stripped += 1;
      const hex = seq.trim();
      if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
        const cp = Number.parseInt(hex, 16);
        return Number.isFinite(cp) && cp >= 0x20 && cp <= 0x7e ? String.fromCodePoint(cp) : "";
      }
      return seq;
    });
  }

  // 3. Prevent `</style>` breakout from inside CSS literals
  if (/<\//i.test(cleaned)) {
    cleaned = cleaned.replace(/<\//g, () => {
      stripped += 1;
      return "";
    });
  }

  // 4. Match every `url(...)` FIRST regardless of internal single/double quote combinations
  cleaned = cleaned.replace(/url\s*\(([^)]*)\)/gi, (_full, innerRaw: string) => {
    let target = decodeNumericHtmlEntities(innerRaw).trim();
    if (
      (target.startsWith('"') && target.endsWith('"') && target.length >= 2) ||
      (target.startsWith("'") && target.endsWith("'") && target.length >= 2)
    ) {
      target = target.slice(1, -1).trim();
    }
    if (/^#[A-Za-z0-9_.:-]+$/.test(target)) {
      return `url(${target})`;
    }
    stripped += 1;
    return "none";
  });

  // 5. Strip dangerous at-rules, expressions, and `image-set(...)` (after inner `url(...)` collapsed to `none`)
  const dangerousRules: RegExp[] = [
    /@import\b[^;{}]*(?:;|$)/gi,
    /@charset\b[^;{}]*(?:;|$)/gi,
    /(?:-webkit-)?image-set\s*\([^)]*\)/gi,
    /expression\s*\([^)]*\)/gi,
    /-moz-binding\s*:[^;{}]*(?:;|$)/gi,
    /behavior\s*:[^;{}]*(?:;|$)/gi,
    /javascript\s*:/gi,
    /vbscript\s*:/gi,
    /data\s*:/gi,
  ];
  for (const rule of dangerousRules) {
    cleaned = cleaned.replace(rule, () => {
      stripped += 1;
      return "";
    });
  }

  // 6. Final pass: strip all `<` and `>` characters AFTER every rule replacement so HTML5
  // foreign-content `<svg><style><img ...>` breakouts and `<@import;/style>` post-replacement
  // tag reassembly are structurally impossible inside `<style>...</style>`.
  if (/[<>]/.test(cleaned)) {
    cleaned = cleaned.replace(/[<>]/g, () => {
      stripped += 1;
      return "";
    });
  }

  return { cleaned, stripped };
}

interface ParsedXmlAttr {
  name: string;
  value: string;
}

function parseXmlAttributes(rawAttrs: string): ParsedXmlAttr[] {
  const attrs: ParsedXmlAttr[] = [];
  let i = 0;
  while (i < rawAttrs.length) {
    while (i < rawAttrs.length && /[\s/]/.test(rawAttrs[i]!)) i += 1;
    if (i >= rawAttrs.length) break;

    const nameStart = i;
    while (i < rawAttrs.length && !/[\s=/]/.test(rawAttrs[i]!)) i += 1;
    const name = rawAttrs.slice(nameStart, i);
    if (!name) {
      i += 1;
      continue;
    }

    while (i < rawAttrs.length && /\s/.test(rawAttrs[i]!)) i += 1;
    if (rawAttrs[i] !== "=") {
      attrs.push({ name, value: "" });
      continue;
    }
    i += 1;
    while (i < rawAttrs.length && /\s/.test(rawAttrs[i]!)) i += 1;

    const quoteChar = rawAttrs[i];
    if (quoteChar === '"' || quoteChar === "'") {
      i += 1;
      const valStart = i;
      while (i < rawAttrs.length && rawAttrs[i] !== quoteChar) i += 1;
      const value = rawAttrs.slice(valStart, i);
      if (rawAttrs[i] === quoteChar) i += 1;
      attrs.push({ name, value });
    } else {
      const valStart = i;
      while (i < rawAttrs.length && !/[\s/]/.test(rawAttrs[i]!)) i += 1;
      const value = rawAttrs.slice(valStart, i);
      attrs.push({ name, value });
    }
  }
  return attrs;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlTextSegment(text: string): string {
  return text.replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Quote-aware tag end finder starting right after `<tagName` or `</tagName`.
 * Returns the index of the closing `>`, or `-1` if unclosed.
 * If an unquoted `<` appears before `>`, stops before `<` and treats the malformed tag as unclosed/invalid.
 */
function findQuoteAwareTagClose(input: string, fromIndex: number): { closeIndex: number; malformedLtIndex: number } {
  let quote: '"' | "'" | null = null;
  for (let i = fromIndex; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return { closeIndex: i, malformedLtIndex: -1 };
    } else if (ch === "<") {
      return { closeIndex: -1, malformedLtIndex: i };
    }
  }
  return { closeIndex: -1, malformedLtIndex: -1 };
}

/**
 * Advances past `<!DOCTYPE ...>` / `<!ENTITY ...>` balancing `[...]` internal subsets and quotes.
 */
function findBangDeclarationEnd(input: string, fromIndex: number): number {
  let bracketDepth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = fromIndex; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "[") {
      bracketDepth += 1;
    } else if (ch === "]" && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === ">" && bracketDepth === 0) {
      return i + 1;
    }
  }
  return input.length;
}

function findMatchingClosingTag(
  input: string,
  fromIndex: number,
  lowerTagName: string,
): { contentEnd: number; afterCloseTag: number } {
  const closeRe = new RegExp(`<\\/${lowerTagName}\\b[^>]*>`, "gi");
  closeRe.lastIndex = fromIndex;
  const match = closeRe.exec(input);
  if (!match || match.index === undefined) {
    return { contentEnd: input.length, afterCloseTag: input.length };
  }
  return {
    contentEnd: match.index,
    afterCloseTag: match.index + match[0].length,
  };
}

/**
 * Offline-safe, quote-aware allowlist SVG tokenizer & sanitizer safe for both Node and React Native runtimes.
 * Invariant: Every `<` in the returned SVG belongs exclusively to a freshly constructed `<allowedSvgTag ...>`
 * or `</allowedSvgTag>`. All raw text `<` and `>` characters are escaped to `&lt;` / `&gt;`, defeating
 * nested/split tag reassembly (`<<set>script>`), unquoted/quoted `>` tricks, SMIL animations, `</style foo>`,
 * `<!DOCTYPE>`/XXE entities, `on*` event attributes, `javascript:`/`data:` URIs, and external `http(s):` fetches.
 */
export function sanitizeSvgMarkup(rawInput: string): SanitizedSvgResult {
  if (!rawInput || !rawInput.trim()) {
    return { svg: "", strippedCount: 0, warnings: ["空 SVG 内容"], elementCount: 0 };
  }

  let strippedCount = 0;
  const warnings: string[] = [];
  let text = rawInput.replace(/\0/g, "").slice(0, MAX_DIAGRAM_SOURCE_CHARS);

  const svgStart = text.search(/<svg\b/i);
  if (svgStart === -1) {
    return { svg: "", strippedCount: 0, warnings: ["未找到有效的 <svg> 根节点"], elementCount: 0 };
  }
  const closeMatches = Array.from(text.matchAll(/<\/svg\b[^>]*>/gi));
  if (closeMatches.length > 0) {
    const last = closeMatches[closeMatches.length - 1]!;
    text = text.slice(svgStart, (last.index ?? 0) + last[0].length);
  } else {
    text = text.slice(svgStart);
  }

  let width: string | undefined;
  let height: string | undefined;
  let viewBox: string | undefined;
  let extractedTitle: string | undefined;
  let insideTitle = false;
  let textContentDepth = 0;
  const titleParts: string[] = [];
  let elementCount = 0;

  const out: string[] = [];
  let cursor = 0;

  const emitTextSegment = (chunk: string) => {
    if (!chunk) return;
    if (insideTitle) titleParts.push(chunk);
    if (textContentDepth > 0) {
      out.push(escapeXmlTextSegment(chunk));
    } else if (/^\s+$/.test(chunk)) {
      out.push(chunk);
    }
  };

  while (cursor < text.length) {
    const ltIdx = text.indexOf("<", cursor);
    if (ltIdx === -1) {
      emitTextSegment(text.slice(cursor));
      break;
    }

    if (ltIdx > cursor) {
      emitTextSegment(text.slice(cursor, ltIdx));
    }

    // Comment <!-- ... -->
    if (text.startsWith("<!--", ltIdx)) {
      const endComment = text.indexOf("-->", ltIdx + 4);
      cursor = endComment === -1 ? text.length : endComment + 3;
      continue;
    }

    // Processing instruction <? ... ?>
    if (text.startsWith("<?", ltIdx)) {
      strippedCount += 1;
      const endPi = text.indexOf("?>", ltIdx + 2);
      cursor = endPi === -1 ? text.length : endPi + 2;
      continue;
    }

    // CDATA section <![CDATA[ ... ]]> -> emit strictly escaped text inside text elements only
    if (text.slice(ltIdx, ltIdx + 9).toUpperCase() === "<![CDATA[") {
      const endCdata = text.indexOf("]]>", ltIdx + 9);
      const body = endCdata === -1 ? text.slice(ltIdx + 9) : text.slice(ltIdx + 9, endCdata);
      emitTextSegment(body);
      cursor = endCdata === -1 ? text.length : endCdata + 3;
      continue;
    }

    // Bang declarations <!DOCTYPE ...>, <!ENTITY ...>, etc.
    if (text.startsWith("<!", ltIdx)) {
      strippedCount += 1;
      cursor = findBangDeclarationEnd(text, ltIdx + 2);
      continue;
    }

    // Parse opening or closing tag header
    const tagHeaderMatch = /^<(\/?)([A-Za-z][A-Za-z0-9:._-]*)/.exec(text.slice(ltIdx));
    if (!tagHeaderMatch) {
      // Bare `<` (such as the leading `<` in `<<set>script>`) -> strip bare `<` outside text or escape inside `<text>`
      strippedCount += 1;
      emitTextSegment("<");
      cursor = ltIdx + 1;
      continue;
    }

    const isClosing = tagHeaderMatch[1] === "/";
    const rawTagName = tagHeaderMatch[2]!;
    const lowerTag = rawTagName.toLowerCase();
    const afterNameIdx = ltIdx + tagHeaderMatch[0].length;
    const nextCh = text[afterNameIdx];

    // Tag name must be followed by whitespace, `/`, `>`, or end of input (otherwise e.g. `<scr<set>` is malformed)
    if (nextCh !== undefined && !/[\s/>]/.test(nextCh)) {
      strippedCount += 1;
      emitTextSegment("<");
      cursor = ltIdx + 1;
      continue;
    }

    const { closeIndex, malformedLtIndex } = findQuoteAwareTagClose(text, afterNameIdx);
    if (closeIndex === -1) {
      // Unclosed or malformed tag like `<scr<set>ipt>` -> strip the broken `<scr` prefix and continue at `<set>`!
      strippedCount += 1;
      cursor = malformedLtIndex !== -1 ? malformedLtIndex : text.length;
      continue;
    }

    const rawAttrSlice = text.slice(afterNameIdx, closeIndex);
    const trimmedAttr = rawAttrSlice.trimEnd();
    const selfClosing = !isClosing && trimmedAttr.endsWith("/");
    const cleanAttrSlice = selfClosing ? trimmedAttr.slice(0, -1) : rawAttrSlice;

    // Disallowed container subtree (`<script>`, `<foreignObject>`, `<iframe>`, etc.)
    if (SKIP_SUBTREE_CONTAINER_TAGS.has(lowerTag)) {
      strippedCount += 1;
      if (isClosing || selfClosing) {
        cursor = closeIndex + 1;
      } else {
        const { afterCloseTag } = findMatchingClosingTag(text, closeIndex + 1, lowerTag);
        cursor = afterCloseTag;
      }
      continue;
    }

    const canonicalTag = CANONICAL_ALLOWED_SVG_TAGS.get(lowerTag);
    if (!canonicalTag) {
      // Any tag outside the SVG vector allowlist (e.g. `<set>`, `<animate>`, `<img>`, `<details>`) is stripped
      strippedCount += 1;
      cursor = closeIndex + 1;
      continue;
    }

    // Handle `<style>...</style>` atomically so `</style foo>` and raw CSS are always sanitized
    if (canonicalTag === "style") {
      if (isClosing) {
        cursor = closeIndex + 1;
        continue;
      }
      if (selfClosing) {
        cursor = closeIndex + 1;
        continue;
      }
      const { contentEnd, afterCloseTag } = findMatchingClosingTag(text, closeIndex + 1, "style");
      const rawCssBody = text.slice(closeIndex + 1, contentEnd);
      const { cleaned, stripped } = sanitizeSvgCssText(rawCssBody);
      strippedCount += stripped;
      elementCount += 1;
      out.push(`<style>${cleaned}</style>`);
      cursor = afterCloseTag;
      continue;
    }

    if (isClosing) {
      if (TEXT_CONTENT_SVG_TAGS.has(canonicalTag) && textContentDepth > 0) {
        textContentDepth -= 1;
      }
      if (canonicalTag === "title") {
        insideTitle = false;
        if (!extractedTitle) {
          const joined = titleParts.join("").replace(/\s+/g, " ").trim();
          if (joined) extractedTitle = joined.slice(0, 80);
        }
      }
      out.push(`</${canonicalTag}>`);
      cursor = closeIndex + 1;
      continue;
    }

    if (TEXT_CONTENT_SVG_TAGS.has(canonicalTag) && !selfClosing) {
      textContentDepth += 1;
    }
    if (canonicalTag === "title" && !selfClosing && !extractedTitle) {
      insideTitle = true;
      titleParts.length = 0;
    }

    elementCount += 1;
    const parsedAttrs = parseXmlAttributes(cleanAttrSlice);
    const safeAttrStrings: string[] = [];
    let hasXmlns = false;

    for (const attr of parsedAttrs) {
      const lowerAttr = attr.name.toLowerCase();
      if (!/^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/.test(attr.name)) {
        strippedCount += 1;
        continue;
      }
      if (lowerAttr === "xmlns" || lowerAttr.startsWith("xmlns:")) {
        const nsVal = attr.value.trim();
        if (lowerAttr === "xmlns" && nsVal === "http://www.w3.org/2000/svg") {
          if (canonicalTag === "svg") hasXmlns = true;
          safeAttrStrings.push('xmlns="http://www.w3.org/2000/svg"');
        } else if (lowerAttr === "xmlns:xlink" && nsVal === "http://www.w3.org/1999/xlink") {
          safeAttrStrings.push('xmlns:xlink="http://www.w3.org/1999/xlink"');
        } else {
          strippedCount += 1;
        }
        continue;
      }
      if (lowerAttr.startsWith("on") || lowerAttr === "srcdoc") {
        strippedCount += 1;
        continue;
      }
      if (URL_BEARING_ATTRS.has(lowerAttr)) {
        if (!isSafeSvgInternalUrl(attr.value)) {
          strippedCount += 1;
          continue;
        }
      }
      if (
        lowerAttr !== "style" &&
        (/url\s*\(/i.test(attr.value) ||
          (PAINT_URL_ATTRS.has(lowerAttr) && /\\|\//.test(attr.value)))
      ) {
        const cleanedPaint = sanitizeSvgCssText(attr.value);
        strippedCount += cleanedPaint.stripped;
        if (cleanedPaint.stripped > 0) {
          continue;
        }
        safeAttrStrings.push(`${attr.name}="${escapeXmlAttr(cleanedPaint.cleaned)}"`);
        continue;
      }
      if (lowerAttr === "style") {
        const cleanedStyle = sanitizeSvgCssText(attr.value);
        strippedCount += cleanedStyle.stripped;
        safeAttrStrings.push(`style="${escapeXmlAttr(cleanedStyle.cleaned)}"`);
        continue;
      }

      if (canonicalTag === "svg") {
        if (lowerAttr === "xmlns") hasXmlns = true;
        if (lowerAttr === "width" && !width) width = attr.value.trim();
        if (lowerAttr === "height" && !height) height = attr.value.trim();
        if (lowerAttr === "viewbox") {
          if (!viewBox) viewBox = attr.value.trim();
          safeAttrStrings.push(`viewBox="${escapeXmlAttr(attr.value.trim())}"`);
          continue;
        }
      }
      safeAttrStrings.push(`${attr.name}="${escapeXmlAttr(attr.value)}"`);
    }

    if (canonicalTag === "svg" && !hasXmlns) {
      safeAttrStrings.unshift('xmlns="http://www.w3.org/2000/svg"');
    }

    const attrOut = safeAttrStrings.length > 0 ? ` ${safeAttrStrings.join(" ")}` : "";
    out.push(`<${canonicalTag}${attrOut}${selfClosing ? " /" : ""}>`);
    cursor = closeIndex + 1;
  }

  if (strippedCount > 0) {
    warnings.push(`已自动清理 ${strippedCount} 处潜在风险脚本、事件或外链属性`);
  }

  return {
    svg: out.join(""),
    strippedCount,
    warnings,
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    ...(viewBox ? { viewBox } : {}),
    ...(extractedTitle ? { title: extractedTitle } : {}),
    elementCount,
  };
}

function stripWrappingQuotes(text: string): string {
  const t = text.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

function parseMermaidNodeToken(rawToken: string): DiagramNodeSummary | null {
  const token = rawToken.trim().replace(/:::[\w-]+$/, "").trim();
  if (!token) return null;

  const patterns: Array<{ re: RegExp; shape: DiagramNodeSummary["shape"] }> = [
    { re: /^([A-Za-z0-9_.-]+)\s*\(\(([\s\S]+)\)\)$/, shape: "circle" },
    { re: /^([A-Za-z0-9_.-]+)\s*\(\[([\s\S]+)\]\)$/, shape: "round" },
    { re: /^([A-Za-z0-9_.-]+)\s*\[\[([\s\S]+)\]\]$/, shape: "rect" },
    { re: /^([A-Za-z0-9_.-]+)\s*\{\{([\s\S]+)\}\}$/, shape: "diamond" },
    { re: /^([A-Za-z0-9_.-]+)\s*\{([\s\S]+)\}$/, shape: "diamond" },
    { re: /^([A-Za-z0-9_.-]+)\s*\(([\s\S]+)\)$/, shape: "round" },
    { re: /^([A-Za-z0-9_.-]+)\s*\[([\s\S]+)\]$/, shape: "rect" },
    { re: /^([A-Za-z0-9_.-]+)$/, shape: "rect" },
  ];

  for (const { re, shape } of patterns) {
    const match = re.exec(token);
    if (!match) continue;
    const id = match[1]!.trim();
    if (
      !id ||
      id === "end" ||
      id === "subgraph" ||
      id === "direction" ||
      id === "classDef" ||
      id === "style" ||
      id === "linkStyle" ||
      id === "click"
    ) {
      return null;
    }
    const rawLabel = match[2] !== undefined ? stripWrappingQuotes(match[2]) : id;
    const cleanLabel = rawLabel.replace(/<br\s*\/?>/gi, " / ").replace(/\s+/g, " ").trim();
    return {
      id,
      label: cleanLabel.slice(0, 80) || id,
      shape,
    };
  }
  return null;
}

export function detectMermaidType(source: string): {
  type: MermaidDiagramType;
  label: string;
  direction?: string;
} {
  const lines = source
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("%%"));
  let idx = 0;
  if (lines[0] === "---") {
    idx = 1;
    while (idx < lines.length && lines[idx] !== "---") idx += 1;
    idx += 1;
  }
  const head = lines[idx] ?? "";

  const flowMatch = /^(?:flowchart|graph)\s*([A-Z]{2})?\b/i.exec(head);
  if (flowMatch) {
    const dir = (flowMatch[1] ?? "TD").toUpperCase();
    return { type: "flowchart", label: `流程图 (${dir})`, direction: dir };
  }
  if (/^sequenceDiagram\b/i.test(head)) {
    return { type: "sequence", label: "时序图 (Sequence)" };
  }
  if (/^stateDiagram(?:-v2)?\b/i.test(head)) {
    return { type: "state", label: "状态机图 (State)", direction: "TD" };
  }
  if (/^classDiagram\b/i.test(head)) {
    return { type: "class", label: "类图 (Class)" };
  }
  if (/^erDiagram\b/i.test(head)) {
    return { type: "er", label: "实体关系图 (ER)" };
  }
  if (/^gantt\b/i.test(head)) {
    return { type: "gantt", label: "甘特图 (Gantt)" };
  }
  if (/^pie\b/i.test(head)) {
    return { type: "pie", label: "饼图 (Pie)" };
  }
  if (/^mindmap\b/i.test(head)) {
    return { type: "mindmap", label: "思维导图 (Mindmap)" };
  }
  return { type: "other", label: "Mermaid 图表" };
}

/**
 * Parses Mermaid source offline into a clean structured summary (nodes, participants, directed edges, highlights).
 */
export function summarizeMermaidDiagram(source: string): DiagramStructureSummary {
  const detected = detectMermaidType(source);
  const nodeMap = new Map<string, DiagramNodeSummary>();
  const edges: DiagramEdgeSummary[] = [];
  const highlights: string[] = [];

  const upsertNode = (node: DiagramNodeSummary) => {
    const existing = nodeMap.get(node.id);
    if (!existing) {
      if (nodeMap.size < MAX_SUMMARY_NODES) {
        nodeMap.set(node.id, node);
      }
      return;
    }
    if (existing.label === existing.id && node.label !== node.id) {
      nodeMap.set(node.id, node);
    }
  };

  const lines = source.split(/\r?\n/);

  if (detected.type === "sequence") {
    const participantRe =
      /^(?:participant|actor)\s+([A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)(?:\s+as\s+(.+))?$/i;
    const msgRe =
      /^([A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)\s*(--?>>|--?>|--?\)|--?x)\+?-?\s*([A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)\s*:\s*(.*)$/i;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("%%")) continue;

      const pMatch = participantRe.exec(line);
      if (pMatch) {
        const id = pMatch[1]!.trim();
        const alias = pMatch[2] ? stripWrappingQuotes(pMatch[2]) : id;
        upsertNode({
          id,
          label: alias.slice(0, 80),
          shape: /^actor\b/i.test(line) ? "actor" : "round",
        });
        continue;
      }

      const mMatch = msgRe.exec(line);
      if (mMatch) {
        const from = mMatch[1]!.trim();
        const arrow = mMatch[2]!;
        const to = mMatch[3]!.trim();
        const msg = stripWrappingQuotes(mMatch[4] ?? "").slice(0, 80);
        upsertNode({ id: from, label: from, shape: "round" });
        upsertNode({ id: to, label: to, shape: "round" });
        if (edges.length < MAX_SUMMARY_EDGES) {
          edges.push({
            from,
            to,
            ...(msg ? { label: msg } : {}),
            dashed: arrow.startsWith("--"),
          });
        }
      }
    }
  } else if (detected.type === "flowchart" || detected.type === "state") {
    const arrowSplitRe =
      /\s*(<?--+>?|==+>|-\.+->|--\s+[^-=>|]+\s+-->|==\s+[^=]+\s+==>)\s*(?:\|([^|]*)\|\s*)?/;

    for (const rawLine of lines) {
      const trimmed = rawLine.trim().replace(/;$/, "");
      if (
        !trimmed ||
        trimmed.startsWith("%%") ||
        /^(?:flowchart|graph|stateDiagram(?:-v2)?|classDef|class|style|linkStyle|click|direction)\b/i.test(
          trimmed,
        ) ||
        trimmed === "end" ||
        trimmed === "---"
      ) {
        continue;
      }

      const subMatch = /^subgraph\s+(.+)$/i.exec(trimmed);
      if (subMatch) {
        const subTitle = stripWrappingQuotes(
          subMatch[1]!.replace(/^[A-Za-z0-9_.-]+\s*\[([^\]]+)\]$/, "$1"),
        );
        if (subTitle && highlights.length < 8) {
          highlights.push(`分组：${subTitle.slice(0, 48)}`);
        }
        continue;
      }

      if (detected.type === "state") {
        const stateEdge =
          /^(\[\*\]|[A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)\s*-->\s*(\[\*\]|[A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)(?:\s*:\s*(.+))?$/.exec(
            trimmed,
          );
        if (stateEdge) {
          const fromId = stateEdge[1] === "[*]" ? "START" : stateEdge[1]!;
          const toId = stateEdge[2] === "[*]" ? "END" : stateEdge[2]!;
          upsertNode({
            id: fromId,
            label: fromId === "START" ? "● 起点" : fromId,
            shape: fromId === "START" ? "circle" : "round",
          });
          upsertNode({
            id: toId,
            label: toId === "END" ? "◉ 终点" : toId,
            shape: toId === "END" ? "circle" : "round",
          });
          if (edges.length < MAX_SUMMARY_EDGES) {
            edges.push({
              from: fromId,
              to: toId,
              ...(stateEdge[3] ? { label: stateEdge[3].trim().slice(0, 60) } : {}),
            });
          }
          continue;
        }
      }

      if (/-->|==>|-\.->|---/.test(trimmed)) {
        let rest = trimmed;
        let prevNodes: DiagramNodeSummary[] = [];

        while (rest.length > 0) {
          const match = arrowSplitRe.exec(rest);
          if (!match || match.index === undefined) {
            const tailParts = rest.split(/\s*&\s*/);
            const curNodes: DiagramNodeSummary[] = [];
            for (const part of tailParts) {
              const parsed = parseMermaidNodeToken(part);
              if (parsed) {
                upsertNode(parsed);
                curNodes.push(parsed);
              }
            }
            if (prevNodes.length > 0 && curNodes.length > 0) {
              for (const p of prevNodes) {
                for (const c of curNodes) {
                  if (edges.length < MAX_SUMMARY_EDGES) {
                    edges.push({ from: p.id, to: c.id });
                  }
                }
              }
            }
            break;
          }

          const leftChunk = rest.slice(0, match.index);
          const arrowRaw = match[1]!;
          let edgeLabel = match[2]?.trim() || "";
          const inlineLabelMatch = /^(?:--|==)\s+(.+?)\s+(?:-->|==>)$/.exec(arrowRaw);
          if (!edgeLabel && inlineLabelMatch) {
            edgeLabel = inlineLabelMatch[1]!.trim();
          }

          const leftNodes: DiagramNodeSummary[] = [];
          if (prevNodes.length === 0) {
            for (const part of leftChunk.split(/\s*&\s*/)) {
              const parsed = parseMermaidNodeToken(part);
              if (parsed) {
                upsertNode(parsed);
                leftNodes.push(parsed);
              }
            }
          } else {
            leftNodes.push(...prevNodes);
          }

          const afterArrow = rest.slice(match.index + match[0].length);
          const nextMatch = arrowSplitRe.exec(afterArrow);
          const rightChunk =
            nextMatch && nextMatch.index !== undefined
              ? afterArrow.slice(0, nextMatch.index)
              : afterArrow;
          const rightNodes: DiagramNodeSummary[] = [];
          for (const part of rightChunk.split(/\s*&\s*/)) {
            const parsed = parseMermaidNodeToken(part);
            if (parsed) {
              upsertNode(parsed);
              rightNodes.push(parsed);
            }
          }

          for (const l of leftNodes) {
            for (const r of rightNodes) {
              if (edges.length < MAX_SUMMARY_EDGES) {
                edges.push({
                  from: l.id,
                  to: r.id,
                  ...(edgeLabel ? { label: stripWrappingQuotes(edgeLabel).slice(0, 60) } : {}),
                  dashed: arrowRaw.includes("."),
                });
              }
            }
          }

          if (!nextMatch || nextMatch.index === undefined) break;
          prevNodes = rightNodes;
          rest = afterArrow.slice(nextMatch.index);
        }
        continue;
      }

      const standalone = parseMermaidNodeToken(trimmed);
      if (standalone && standalone.label !== standalone.id) {
        upsertNode(standalone);
      }
    }
  } else {
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("%%")) continue;
      const titleMatch = /^title\s+(.+)$/i.exec(line);
      if (titleMatch && highlights.length < 8) {
        highlights.push(`标题：${stripWrappingQuotes(titleMatch[1]!).slice(0, 60)}`);
        continue;
      }
      const classMatch = /^class\s+([A-Za-z0-9_.-]+)/.exec(line);
      if (classMatch) {
        upsertNode({ id: classMatch[1]!, label: classMatch[1]!, shape: "rect" });
        continue;
      }
      const erEdge = /^([A-Za-z0-9_.-]+)\s+[|o}{]+--[|o}{]+\s+([A-Za-z0-9_.-]+)\s*:\s*(.+)$/.exec(
        line,
      );
      if (erEdge) {
        upsertNode({ id: erEdge[1]!, label: erEdge[1]!, shape: "rect" });
        upsertNode({ id: erEdge[2]!, label: erEdge[2]!, shape: "rect" });
        if (edges.length < MAX_SUMMARY_EDGES) {
          edges.push({
            from: erEdge[1]!,
            to: erEdge[2]!,
            label: stripWrappingQuotes(erEdge[3]!).slice(0, 48),
          });
        }
      }
    }
  }

  const nodes = Array.from(nodeMap.values());
  if (nodes.length > 0) {
    highlights.unshift(
      `${nodes.length} 个${detected.type === "sequence" ? "参与方" : "节点"} · ${edges.length} 条连接`,
    );
  }

  return {
    diagramType: detected.label,
    ...(detected.direction ? { direction: detected.direction } : {}),
    nodes,
    edges,
    highlights,
    warnings: [],
  };
}

const UNICODE_BOX_CHARS_RE = /[┌┐└┘├┤┬┴┼─│╔╗╚╝╠╣╦╩╬═║╭╮╰╯▶◀▲▼⟶⟵]/;
const ASCII_BOX_BORDER_RE = /\+[-=]{3,}\+/;
const ASCII_BOX_ARROW_RE =
  /(?:\[[^\]\n]{2,40}\]|\|[^|\n]{2,40}\|)\s*(?:--+>|==+>|<--+|<==+)\s*(?:\[[^\]\n]{2,40}\]|\|[^|\n]{2,40}\|)/;

export function isLikelyAsciiArchitectureBlock(text: string, fenceLang: string): boolean {
  const normalizedLang = fenceLang.trim().toLowerCase();
  const disallowedCodeLangs = new Set([
    "ts",
    "tsx",
    "js",
    "jsx",
    "json",
    "yaml",
    "yml",
    "toml",
    "html",
    "css",
    "scss",
    "sql",
    "py",
    "python",
    "go",
    "rust",
    "rs",
    "java",
    "kt",
    "swift",
    "c",
    "cpp",
    "sh",
    "bash",
    "zsh",
    "diff",
    "patch",
    "mermaid",
    "svg",
    "xml",
  ]);
  if (disallowedCodeLangs.has(normalizedLang)) return false;

  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 3) return false;

  const treeLines = lines.filter((l) => /^[\s│]*[├└]──\s+\S+/.test(l)).length;
  const closedBoxCorners = (text.match(/[┌┐╭╮╔╗]/g) ?? []).length;
  if (treeLines >= 2 && closedBoxCorners === 0) return false;

  let unicodeBoxLines = 0;
  let asciiBorderLines = 0;
  let arrowFlowLines = 0;

  for (const line of lines) {
    if (UNICODE_BOX_CHARS_RE.test(line)) unicodeBoxLines += 1;
    if (ASCII_BOX_BORDER_RE.test(line)) asciiBorderLines += 1;
    if (ASCII_BOX_ARROW_RE.test(line)) arrowFlowLines += 1;
  }

  if (
    normalizedLang === "ascii" ||
    normalizedLang === "diagram" ||
    normalizedLang === "architecture"
  ) {
    return unicodeBoxLines >= 1 || asciiBorderLines >= 1 || arrowFlowLines >= 1;
  }

  return (
    (unicodeBoxLines >= 3 && closedBoxCorners >= 2) ||
    asciiBorderLines >= 2 ||
    arrowFlowLines >= 2
  );
}

export function summarizeAsciiDiagram(source: string): DiagramStructureSummary {
  const nodes: DiagramNodeSummary[] = [];
  const seen = new Set<string>();
  const boxCellRe = /[│|]\s*([^│|+\-\n]{2,42}?)\s*[│|]/g;
  const bracketNodeRe = /\[([^\]\n]{2,36})\]/g;

  for (const line of source.split(/\r?\n/)) {
    let m = boxCellRe.exec(line);
    while (m) {
      const label = m[1]!.replace(/\s+/g, " ").trim();
      if (
        label &&
        !/^[-=─═\s]+$/.test(label) &&
        !seen.has(label) &&
        nodes.length < MAX_SUMMARY_NODES
      ) {
        seen.add(label);
        nodes.push({ id: `box-${nodes.length + 1}`, label, shape: "rect" });
      }
      m = boxCellRe.exec(line);
    }
    boxCellRe.lastIndex = 0;

    let bm = bracketNodeRe.exec(line);
    while (bm) {
      const label = bm[1]!.replace(/\s+/g, " ").trim();
      if (label && !seen.has(label) && nodes.length < MAX_SUMMARY_NODES) {
        seen.add(label);
        nodes.push({ id: `box-${nodes.length + 1}`, label, shape: "rect" });
      }
      bm = bracketNodeRe.exec(line);
    }
    bracketNodeRe.lastIndex = 0;
  }

  const lineCount = source.split(/\r?\n/).length;
  return {
    diagramType: "ASCII 架构图",
    nodes,
    edges: [],
    highlights: [
      nodes.length > 0
        ? `识别 ${nodes.length} 个架构模块 · ${lineCount} 行`
        : `${lineCount} 行字符架构图`,
    ],
    warnings: [],
  };
}

function deriveDiagramTitle(
  kind: DiagramKind,
  index: number,
  summary: DiagramStructureSummary,
  explicitTitle?: string,
): string {
  if (explicitTitle && explicitTitle.trim()) {
    return explicitTitle.trim().slice(0, 64);
  }
  const firstTwo = summary.nodes
    .slice(0, 2)
    .map((n) => n.label)
    .filter(Boolean);
  if (firstTwo.length === 2) {
    return `${summary.diagramType} · ${firstTwo[0]} → ${firstTwo[1]}`.slice(0, 64);
  }
  if (firstTwo.length === 1) {
    return `${summary.diagramType} · ${firstTwo[0]}`.slice(0, 64);
  }
  const kindLabel =
    kind === "mermaid" ? "Mermaid 图表" : kind === "svg" ? "SVG 矢量图" : "ASCII 架构图";
  return `${kindLabel} #${index}`;
}

/**
 * Extracts `mermaid`, `svg` (fenced or inline `<svg>`), and ASCII architecture blocks from Markdown text.
 */
export function extractDiagramsFromMarkdown(
  markdown: string,
  options: { messageIndex?: number; startIndex?: number } = {},
): ExtractedDiagram[] {
  if (!markdown || !markdown.trim()) return [];

  const messageIndex = options.messageIndex ?? 0;
  let counter = options.startIndex ?? 0;
  const results: ExtractedDiagram[] = [];

  const consumedSpans: Array<[number, number]> = [];
  const fenceRe = /```([^\r\n`]*)\r?\n([\s\S]*?)```/g;

  let match = fenceRe.exec(markdown);
  while (match && results.length < MAX_DIAGRAMS) {
    const startOffset = match.index;
    const endOffset = startOffset + match[0].length;
    consumedSpans.push([startOffset, endOffset]);

    const infoString = (match[1] ?? "").trim();
    const lang = (infoString.split(/\s+/)[0] ?? "").toLowerCase();
    const body = (match[2] ?? "").trim();
    if (!body) {
      match = fenceRe.exec(markdown);
      continue;
    }

    if (lang === "mermaid" || lang === "mmd") {
      counter += 1;
      const clipped = body.slice(0, MAX_DIAGRAM_SOURCE_CHARS);
      const summary = summarizeMermaidDiagram(clipped);
      results.push({
        id: `diag-m${messageIndex}-${counter}`,
        kind: "mermaid",
        title: deriveDiagramTitle("mermaid", counter, summary),
        source: clipped,
        messageIndex,
        summary,
      });
    } else if (
      lang === "svg" ||
      ((lang === "xml" || lang === "html") && /<svg\b[\s\S]*<\/svg\b[^>]*>/i.test(body))
    ) {
      const sanitized = sanitizeSvgMarkup(body);
      if (sanitized.svg) {
        counter += 1;
        const highlights = [
          `${sanitized.elementCount} 个矢量元素`,
          ...(sanitized.viewBox ? [`viewBox ${sanitized.viewBox}`] : []),
        ];
        const summary: DiagramStructureSummary = {
          diagramType: "SVG 矢量图",
          nodes: [],
          edges: [],
          highlights,
          warnings: sanitized.warnings,
        };
        results.push({
          id: `diag-m${messageIndex}-${counter}`,
          kind: "svg",
          title: deriveDiagramTitle("svg", counter, summary, sanitized.title),
          source: body.slice(0, MAX_DIAGRAM_SOURCE_CHARS),
          sanitizedSvg: sanitized.svg,
          messageIndex,
          summary,
        });
      }
    } else if (isLikelyAsciiArchitectureBlock(body, lang)) {
      counter += 1;
      const clipped = body.slice(0, MAX_DIAGRAM_SOURCE_CHARS);
      const summary = summarizeAsciiDiagram(clipped);
      results.push({
        id: `diag-m${messageIndex}-${counter}`,
        kind: "ascii",
        title: deriveDiagramTitle("ascii", counter, summary),
        source: clipped,
        messageIndex,
        summary,
      });
    }

    match = fenceRe.exec(markdown);
  }

  const inlineSvgRe = /<svg\b[\s\S]*?<\/svg\b[^>]*>/gi;
  let svgMatch = inlineSvgRe.exec(markdown);
  while (svgMatch && results.length < MAX_DIAGRAMS) {
    const pos = svgMatch.index;
    const insideFence = consumedSpans.some(([s, e]) => pos >= s && pos < e);
    if (!insideFence) {
      const rawSvg = svgMatch[0];
      const sanitized = sanitizeSvgMarkup(rawSvg);
      if (sanitized.svg) {
        counter += 1;
        const summary: DiagramStructureSummary = {
          diagramType: "SVG 矢量图",
          nodes: [],
          edges: [],
          highlights: [
            `${sanitized.elementCount} 个矢量元素`,
            ...(sanitized.viewBox ? [`viewBox ${sanitized.viewBox}`] : []),
          ],
          warnings: sanitized.warnings,
        };
        results.push({
          id: `diag-m${messageIndex}-${counter}`,
          kind: "svg",
          title: deriveDiagramTitle("svg", counter, summary, sanitized.title),
          source: rawSvg.slice(0, MAX_DIAGRAM_SOURCE_CHARS),
          sanitizedSvg: sanitized.svg,
          messageIndex,
          summary,
        });
      }
    }
    svgMatch = inlineSvgRe.exec(markdown);
  }

  return results;
}

/**
 * Extracts diagrams in chronological order (returning newest first for immediate visibility)
 * across an agent's timeline messages.
 */
export function extractDiagramsFromTimeline(
  items: readonly TimelineDiagramCarrier[],
): ExtractedDiagram[] {
  const all: ExtractedDiagram[] = [];
  let runningCount = 0;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || typeof item.text !== "string") continue;
    if (item.type !== "assistant_message" && item.type !== "user_message") continue;
    const extracted = extractDiagramsFromMarkdown(item.text, {
      messageIndex: i,
      startIndex: runningCount,
    });
    runningCount += extracted.length;
    all.push(...extracted);
    if (all.length >= MAX_DIAGRAMS) break;
  }

  return all.slice(0, MAX_DIAGRAMS).reverse();
}
