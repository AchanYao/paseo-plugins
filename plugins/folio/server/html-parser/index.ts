import { parse as parse5Parse } from "./parse5.bundle.js";

export const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";

export interface HtmlSourceSpan {
  startOffset: number;
  endOffset: number;
}

export interface HtmlStartTagLocation extends HtmlSourceSpan {
  attrs?: Record<string, HtmlSourceSpan>;
}

export interface HtmlSourceLocation extends HtmlSourceSpan {
  startLine?: number;
  startCol?: number;
  endLine?: number;
  endCol?: number;
  startTag?: HtmlStartTagLocation;
  endTag?: HtmlSourceSpan;
  attrs?: Record<string, HtmlSourceSpan>;
}

export interface HtmlAttribute {
  name: string;
  value: string;
  namespace?: string;
  prefix?: string;
}

export interface HtmlNode {
  nodeName: string;
  tagName?: string;
  attrs?: HtmlAttribute[];
  namespaceURI?: string;
  childNodes?: HtmlNode[];
  value?: string;
  data?: string;
  content?: HtmlNode;
  name?: string;
  publicId?: string;
  systemId?: string;
  parentNode?: HtmlNode;
  sourceCodeLocation?: HtmlSourceLocation | null;
}

export interface HtmlDocument extends HtmlNode {
  nodeName: "#document";
}

export interface HtmlParseErrorInfo {
  code: string;
  startOffset?: number;
  endOffset?: number;
  startLine?: number;
  startCol?: number;
}

export interface ParseHtmlOptions {
  sourceCodeLocationInfo?: boolean;
  onParseError?: (error: HtmlParseErrorInfo) => void;
}

/**
 * Parses HTML with the locked, checked-in WHATWG parser (parse5) using scripting enabled
 * semantics, so script/style/comment bodies are never mistaken for real elements.
 */
export function parseHtmlDocument(html: string, options: ParseHtmlOptions = {}): HtmlDocument {
  return parse5Parse(html, {
    scriptingEnabled: true,
    sourceCodeLocationInfo: options.sourceCodeLocationInfo ?? false,
    ...(options.onParseError ? { onParseError: options.onParseError } : {}),
  }) as HtmlDocument;
}

export function isHtmlElement(
  node: HtmlNode | undefined,
  tagName?: string,
): node is HtmlNode & { tagName: string } {
  return (
    Boolean(node) &&
    typeof node?.tagName === "string" &&
    node.namespaceURI === HTML_NAMESPACE &&
    (tagName === undefined || node.tagName === tagName)
  );
}

export function getHtmlAttribute(node: HtmlNode, name: string): string | undefined {
  const attrs = node.attrs ?? [];
  for (const attr of attrs) {
    if (!attr.namespace && attr.name === name) return attr.value;
  }
  return undefined;
}

export function hasHtmlAttribute(node: HtmlNode, name: string): boolean {
  return (node.attrs ?? []).some((attr) => !attr.namespace && attr.name === name);
}

export function childNodesOf(node: HtmlNode): HtmlNode[] {
  return node.childNodes ?? [];
}

/**
 * Iterative document-order walk (bounded stack, no recursion) that also visits `<template>`
 * content fragments.
 */
export function walkHtmlNodes(
  root: HtmlNode,
  visit: (node: HtmlNode, ancestors: readonly HtmlNode[]) => void,
): void {
  type Frame = { node: HtmlNode; ancestors: readonly HtmlNode[] };
  const stack: Frame[] = [{ node: root, ancestors: [] }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    visit(frame.node, frame.ancestors);
    const children: HtmlNode[] = [];
    if (frame.node.childNodes) children.push(...frame.node.childNodes);
    if (frame.node.content?.childNodes) children.push(...frame.node.content.childNodes);
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push({ node: children[i]!, ancestors: [...frame.ancestors, frame.node] });
    }
  }
}
