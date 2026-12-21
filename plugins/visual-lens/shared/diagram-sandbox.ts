import {
  sanitizeSvgMarkup,
  type DiagramEdgeSummary,
  type DiagramNodeSummary,
  type ExtractedDiagram,
} from "./diagram-extractor.js";

export interface DiagramThemeTokens {
  surface0: string;
  surface1: string;
  surface2: string;
  border: string;
  foreground: string;
  foregroundMuted: string;
  accent: string;
  accentForeground: string;
  statusSuccess: string;
  statusWarning: string;
  statusDanger: string;
}

const SAFE_CSS_COLOR_RE = /^[#a-zA-Z0-9(),.%\s/+_-]{1,80}$/;

export function sanitizeDiagramCssColor(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (!trimmed || /[;{}<>\\]/.test(trimmed) || !SAFE_CSS_COLOR_RE.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function truncateLabel(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

/**
 * Deterministic, 100% offline Mermaid Flowchart / State -> SVG layout engine.
 * Zero CDN scripts, zero external fonts, and annotated with Paseo Canvas semantic attributes!
 */
function renderFlowchartSvg(
  nodes: readonly DiagramNodeSummary[],
  edges: readonly DiagramEdgeSummary[],
  direction: string,
): string {
  const horizontal = direction === "LR" || direction === "RL";
  const reverse = direction === "BT" || direction === "RL";

  const idToNode = new Map<string, DiagramNodeSummary>();
  for (const n of nodes) idToNode.set(n.id, n);

  // Compute topological rank (longest bounded path in DAG, cycle-safe)
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    outgoing.set(n.id, []);
  }
  for (const e of edges) {
    if (!idToNode.has(e.from) || !idToNode.has(e.to) || e.from === e.to) continue;
    outgoing.get(e.from)!.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  const rank = new Map<string, number>();
  const queue: string[] = [];
  for (const n of nodes) {
    if ((inDegree.get(n.id) ?? 0) === 0) {
      rank.set(n.id, 0);
      queue.push(n.id);
    }
  }
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const curRank = rank.get(cur) ?? 0;
    for (const next of outgoing.get(cur) ?? []) {
      const candidate = Math.min(nodes.length, curRank + 1);
      if (candidate > (rank.get(next) ?? -1)) {
        rank.set(next, candidate);
      }
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }
  // Assign remaining nodes (cycles) in declaration order
  let fallbackRank = 0;
  for (const n of nodes) {
    if (!rank.has(n.id)) {
      rank.set(n.id, fallbackRank);
      fallbackRank += 1;
    }
  }

  const layers = new Map<number, DiagramNodeSummary[]>();
  let maxRank = 0;
  for (const n of nodes) {
    const r = rank.get(n.id) ?? 0;
    if (r > maxRank) maxRank = r;
    const list = layers.get(r) ?? [];
    list.push(n);
    layers.set(r, list);
  }

  const nodeW = 164;
  const nodeH = 46;
  const rankGap = horizontal ? 228 : 96;
  const siblingGap = horizontal ? 72 : 196;
  const padX = 36;
  const padY = 36;

  let maxLayerSize = 1;
  for (const list of layers.values()) {
    if (list.length > maxLayerSize) maxLayerSize = list.length;
  }

  const totalWidth = horizontal
    ? padX * 2 + maxRank * rankGap + nodeW
    : padX * 2 + (maxLayerSize - 1) * siblingGap + nodeW;
  const totalHeight = horizontal
    ? padY * 2 + (maxLayerSize - 1) * siblingGap + nodeH
    : padY * 2 + maxRank * rankGap + nodeH;

  const coords = new Map<string, { x: number; y: number }>();
  for (let r = 0; r <= maxRank; r += 1) {
    const effectiveRank = reverse ? maxRank - r : r;
    const list = layers.get(r) ?? [];
    const span = (list.length - 1) * siblingGap;
    for (let idx = 0; idx < list.length; idx += 1) {
      const node = list[idx]!;
      if (horizontal) {
        const startY = (totalHeight - nodeH - span) / 2;
        coords.set(node.id, {
          x: padX + effectiveRank * rankGap,
          y: startY + idx * siblingGap,
        });
      } else {
        const startX = (totalWidth - nodeW - span) / 2;
        coords.set(node.id, {
          x: startX + idx * siblingGap,
          y: padY + effectiveRank * rankGap,
        });
      }
    }
  }

  const edgeSvg: string[] = [];
  edges.forEach((edge, idx) => {
    const fromPos = coords.get(edge.from);
    const toPos = coords.get(edge.to);
    if (!fromPos || !toPos) return;

    let x1: number;
    let y1: number;
    let x2: number;
    let y2: number;
    let d: string;

    if (horizontal) {
      const forward = toPos.x >= fromPos.x;
      x1 = forward ? fromPos.x + nodeW : fromPos.x;
      y1 = fromPos.y + nodeH / 2;
      x2 = forward ? toPos.x : toPos.x + nodeW;
      y2 = toPos.y + nodeH / 2;
      const midX = (x1 + x2) / 2;
      d = `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`;
    } else {
      const downward = toPos.y >= fromPos.y;
      x1 = fromPos.x + nodeW / 2;
      y1 = downward ? fromPos.y + nodeH : fromPos.y;
      x2 = toPos.x + nodeW / 2;
      y2 = downward ? toPos.y : toPos.y + nodeH;
      const midY = (y1 + y2) / 2;
      d = `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`;
    }

    const dash = edge.dashed ? ' stroke-dasharray="5 4"' : "";
    edgeSvg.push(
      `<g data-canvas-id="edge-${idx + 1}" data-canvas-label="${escapeHtml(`${edge.from} → ${edge.to}`)}" data-canvas-role="diagram-edge">` +
        `<path d="${d}" fill="none" stroke="var(--paseo-foreground-muted)" stroke-width="1.75"${dash} marker-end="url(#vl-arrow)" />` +
        (edge.label
          ? `<rect x="${(x1 + x2) / 2 - 42}" y="${(y1 + y2) / 2 - 11}" width="84" height="20" rx="6" fill="var(--paseo-surface-0)" stroke="var(--paseo-border)" stroke-width="1" />` +
            `<text x="${(x1 + x2) / 2}" y="${(y1 + y2) / 2 + 3}" text-anchor="middle" fill="var(--paseo-foreground-muted)" font-size="11">${escapeHtml(truncateLabel(edge.label, 14))}</text>`
          : "") +
      `</g>`,
    );
  });

  const nodeSvg = nodes.map((node) => {
    const pos = coords.get(node.id) ?? { x: padX, y: padY };
    const cx = pos.x + nodeW / 2;
    const cy = pos.y + nodeH / 2;
    let shapeEl: string;
    if (node.shape === "diamond") {
      const pts = `${cx},${pos.y - 4} ${pos.x + nodeW + 6},${cy} ${cx},${pos.y + nodeH + 4} ${pos.x - 6},${cy}`;
      shapeEl = `<polygon points="${pts}" fill="var(--paseo-surface-2)" stroke="var(--paseo-accent)" stroke-width="1.75" />`;
    } else if (node.shape === "circle") {
      shapeEl = `<rect x="${pos.x + 18}" y="${pos.y}" width="${nodeW - 36}" height="${nodeH}" rx="23" fill="var(--paseo-surface-2)" stroke="var(--paseo-accent)" stroke-width="1.75" />`;
    } else {
      const rx = node.shape === "round" ? 20 : 9;
      shapeEl = `<rect x="${pos.x}" y="${pos.y}" width="${nodeW}" height="${nodeH}" rx="${rx}" fill="var(--paseo-surface-2)" stroke="var(--paseo-border)" stroke-width="1.5" />`;
    }

    return (
      `<g data-canvas-id="node-${escapeHtml(node.id)}" data-canvas-label="${escapeHtml(node.label)}" data-canvas-role="diagram-node">` +
        shapeEl +
        `<text x="${cx}" y="${cy + 4}" text-anchor="middle" fill="var(--paseo-foreground)" font-size="12.5" font-weight="600">${escapeHtml(truncateLabel(node.label, 18))}</text>` +
      `</g>`
    );
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${Math.max(320, totalWidth)} ${Math.max(160, totalHeight)}" width="100%" style="max-width:${Math.max(420, totalWidth)}px;height:auto;display:block;margin:0 auto;">`,
    `<defs><marker id="vl-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="var(--paseo-foreground-muted)" /></marker></defs>`,
    ...edgeSvg,
    ...nodeSvg,
    `</svg>`,
  ].join("");
}

/**
 * Deterministic, 100% offline Mermaid Sequence Diagram -> SVG renderer.
 */
function renderSequenceSvg(
  participants: readonly DiagramNodeSummary[],
  messages: readonly DiagramEdgeSummary[],
): string {
  const colW = 176;
  const padX = 32;
  const topY = 24;
  const boxW = 132;
  const boxH = 38;
  const rowH = 48;

  const totalW = Math.max(360, padX * 2 + (participants.length - 1) * colW + boxW);
  const lifelineTop = topY + boxH;
  const lifelineBottom = lifelineTop + Math.max(1, messages.length) * rowH + 24;
  const totalH = lifelineBottom + boxH + 24;

  const centerMap = new Map<string, number>();
  participants.forEach((p, idx) => {
    centerMap.set(p.id, padX + idx * colW + boxW / 2);
  });

  const actorBoxes = participants.map((p) => {
    const cx = centerMap.get(p.id) ?? padX + boxW / 2;
    const bx = cx - boxW / 2;
    return [
      `<g data-canvas-id="actor-${escapeHtml(p.id)}" data-canvas-label="${escapeHtml(p.label)}" data-canvas-role="sequence-participant">`,
      `<line x1="${cx}" y1="${lifelineTop}" x2="${cx}" y2="${lifelineBottom}" stroke="var(--paseo-border)" stroke-width="1.5" stroke-dasharray="5 5" />`,
      `<rect x="${bx}" y="${topY}" width="${boxW}" height="${boxH}" rx="8" fill="var(--paseo-surface-2)" stroke="var(--paseo-accent)" stroke-width="1.5" />`,
      `<text x="${cx}" y="${topY + 23}" text-anchor="middle" fill="var(--paseo-foreground)" font-size="12.5" font-weight="600">${escapeHtml(truncateLabel(p.label, 15))}</text>`,
      `<rect x="${bx}" y="${lifelineBottom}" width="${boxW}" height="${boxH}" rx="8" fill="var(--paseo-surface-2)" stroke="var(--paseo-border)" stroke-width="1.25" />`,
      `<text x="${cx}" y="${lifelineBottom + 23}" text-anchor="middle" fill="var(--paseo-foreground-muted)" font-size="12">${escapeHtml(truncateLabel(p.label, 15))}</text>`,
      `</g>`,
    ].join("");
  });

  const msgRows = messages.map((msg, idx) => {
    const x1 = centerMap.get(msg.from) ?? padX + boxW / 2;
    const x2 = centerMap.get(msg.to) ?? x1;
    const y = lifelineTop + 32 + idx * rowH;
    const dash = msg.dashed ? ' stroke-dasharray="5 4"' : "";
    const label = msg.label ? `${idx + 1}. ${truncateLabel(msg.label, 28)}` : `步骤 ${idx + 1}`;

    if (x1 === x2) {
      return (
        `<g data-canvas-id="step-${idx + 1}" data-canvas-label="${escapeHtml(label)}" data-canvas-role="sequence-step">` +
        `<path d="M ${x1} ${y - 6} L ${x1 + 36} ${y - 6} L ${x1 + 36} ${y + 12} L ${x1} ${y + 12}" fill="none" stroke="var(--paseo-accent)" stroke-width="1.6"${dash} marker-end="url(#vl-seq-arrow)" />` +
        `<text x="${x1 + 42}" y="${y + 6}" fill="var(--paseo-foreground)" font-size="11.5">${escapeHtml(label)}</text>` +
        `</g>`
      );
    }
    const midX = (x1 + x2) / 2;
    return (
      `<g data-canvas-id="step-${idx + 1}" data-canvas-label="${escapeHtml(label)}" data-canvas-role="sequence-step">` +
      `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="var(--paseo-accent)" stroke-width="1.65"${dash} marker-end="url(#vl-seq-arrow)" />` +
      `<text x="${midX}" y="${y - 7}" text-anchor="middle" fill="var(--paseo-foreground)" font-size="11.5" font-weight="500">${escapeHtml(label)}</text>` +
      `</g>`
    );
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="100%" style="max-width:${totalW}px;height:auto;display:block;margin:0 auto;">`,
    `<defs><marker id="vl-seq-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="var(--paseo-accent)" /></marker></defs>`,
    ...actorBoxes,
    ...msgRows,
    `</svg>`,
  ].join("");
}

/**
 * Builds an offline-safe, zero-CDN HTML document for Paseo's sandboxed `HtmlFrame` (and compatible
 * with `plugins/canvas` cards via semantic `data-canvas-*` attributes).
 */
export function buildDiagramSandboxDocument(input: {
  diagram: ExtractedDiagram;
  theme: DiagramThemeTokens;
}): string {
  const { diagram, theme } = input;
  const cssVars = [
    `--paseo-surface-0:${sanitizeDiagramCssColor(theme.surface0, "Canvas")}`,
    `--paseo-surface-1:${sanitizeDiagramCssColor(theme.surface1, "Canvas")}`,
    `--paseo-surface-2:${sanitizeDiagramCssColor(theme.surface2, "Canvas")}`,
    `--paseo-border:${sanitizeDiagramCssColor(theme.border, "GrayText")}`,
    `--paseo-foreground:${sanitizeDiagramCssColor(theme.foreground, "CanvasText")}`,
    `--paseo-foreground-muted:${sanitizeDiagramCssColor(theme.foregroundMuted, "GrayText")}`,
    `--paseo-accent:${sanitizeDiagramCssColor(theme.accent, "Highlight")}`,
    `--paseo-accent-foreground:${sanitizeDiagramCssColor(theme.accentForeground, "HighlightText")}`,
    `--paseo-status-success:${sanitizeDiagramCssColor(theme.statusSuccess, "Highlight")}`,
    `--paseo-status-warning:${sanitizeDiagramCssColor(theme.statusWarning, "Mark")}`,
    `--paseo-status-danger:${sanitizeDiagramCssColor(theme.statusDanger, "Mark")}`,
  ].join(";");

  let visualStageHtml = "";
  if (diagram.kind === "svg") {
    const cleanSvg = diagram.sanitizedSvg ?? sanitizeSvgMarkup(diagram.source).svg;
    visualStageHtml = cleanSvg || `<div class="vl-empty">SVG 内容为空或已被安全策略拦截</div>`;
  } else if (diagram.kind === "mermaid") {
    if (diagram.summary.diagramType.startsWith("时序图") && diagram.summary.nodes.length > 0) {
      visualStageHtml = renderSequenceSvg(diagram.summary.nodes, diagram.summary.edges);
    } else if (diagram.summary.nodes.length > 0) {
      visualStageHtml = renderFlowchartSvg(
        diagram.summary.nodes,
        diagram.summary.edges,
        diagram.summary.direction ?? "TD",
      );
    } else {
      visualStageHtml = `<pre class="vl-code">${escapeHtml(diagram.source)}</pre>`;
    }
  } else {
    visualStageHtml = `<pre class="vl-ascii">${escapeHtml(diagram.source)}</pre>`;
  }

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<style>
  :root {
    ${cssVars};
    color-scheme: light dark;
  }
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--paseo-surface-0);
    color: var(--paseo-foreground);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  .vl-shell {
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .vl-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .vl-badge {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--paseo-foreground-muted);
    padding: 3px 8px;
    border-radius: 999px;
    background: var(--paseo-surface-1);
    border: 1px solid var(--paseo-border);
  }
  .vl-controls {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .vl-btn {
    appearance: none;
    border: 1px solid var(--paseo-border);
    background: var(--paseo-surface-2);
    color: var(--paseo-foreground);
    border-radius: 6px;
    padding: 3px 8px;
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
  }
  .vl-btn[data-active="true"] {
    background: var(--paseo-accent);
    border-color: var(--paseo-accent);
    color: var(--paseo-accent-foreground);
  }
  .vl-stage {
    border-radius: 10px;
    border: 1px solid var(--paseo-border);
    background: var(--paseo-surface-1);
    padding: 14px;
    overflow: auto;
    min-height: 120px;
  }
  .vl-zoom-target {
    transform-origin: top center;
    transition: transform 120ms ease;
  }
  .vl-stage svg {
    max-width: 100%;
    height: auto;
  }
  .vl-ascii, .vl-code {
    margin: 0;
    font-family: ui-monospace, "SF Mono", Menlo, Monaco, Consolas, monospace;
    font-size: 12px;
    line-height: 1.45;
    color: var(--paseo-foreground);
    white-space: pre;
    overflow-x: auto;
  }
  .vl-source-pane {
    display: none;
    border-radius: 10px;
    border: 1px solid var(--paseo-border);
    background: var(--paseo-surface-2);
    padding: 12px;
    overflow-x: auto;
  }
  .vl-empty {
    color: var(--paseo-foreground-muted);
    font-size: 12.5px;
    text-align: center;
    padding: 20px;
  }
</style>
</head>
<body>
  <div class="vl-shell" data-canvas-id="${escapeHtml(diagram.id)}" data-canvas-label="${escapeHtml(diagram.title)}" data-canvas-role="diagram-card">
    <div class="vl-toolbar">
      <span class="vl-badge">${escapeHtml(diagram.summary.diagramType)} · 离线安全渲染</span>
      <div class="vl-controls">
        <button type="button" class="vl-btn" id="vl-zoom-out" aria-label="缩小">−</button>
        <button type="button" class="vl-btn" id="vl-zoom-reset">100%</button>
        <button type="button" class="vl-btn" id="vl-zoom-in" aria-label="放大">+</button>
        <button type="button" class="vl-btn" id="vl-toggle-src" data-active="false">源码</button>
      </div>
    </div>
    <div class="vl-stage" id="vl-stage-wrap">
      <div class="vl-zoom-target" id="vl-zoom-box">${visualStageHtml}</div>
    </div>
    <div class="vl-source-pane" id="vl-src-wrap">
      <pre class="vl-code">${escapeHtml(diagram.source)}</pre>
    </div>
  </div>
<script>
(function () {
  var scale = 1;
  var showSrc = false;
  var zoomBox = document.getElementById("vl-zoom-box");
  var stageWrap = document.getElementById("vl-stage-wrap");
  var srcWrap = document.getElementById("vl-src-wrap");
  var resetBtn = document.getElementById("vl-zoom-reset");
  var srcBtn = document.getElementById("vl-toggle-src");

  function applyScale() {
    if (!zoomBox || !resetBtn) return;
    zoomBox.style.transform = scale === 1 ? "none" : "scale(" + scale.toFixed(2) + ")";
    resetBtn.textContent = Math.round(scale * 100) + "%";
  }

  document.getElementById("vl-zoom-out")?.addEventListener("click", function () {
    scale = Math.max(0.5, scale - 0.15);
    applyScale();
  });
  document.getElementById("vl-zoom-in")?.addEventListener("click", function () {
    scale = Math.min(2.2, scale + 0.15);
    applyScale();
  });
  resetBtn?.addEventListener("click", function () {
    scale = 1;
    applyScale();
  });
  srcBtn?.addEventListener("click", function () {
    showSrc = !showSrc;
    if (stageWrap) stageWrap.style.display = showSrc ? "none" : "block";
    if (srcWrap) srcWrap.style.display = showSrc ? "block" : "none";
    srcBtn.setAttribute("data-active", showSrc ? "true" : "false");
  });
})();
</script>
</body>
</html>`;
}
