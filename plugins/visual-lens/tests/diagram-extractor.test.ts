import { describe, expect, it } from "vitest";
import {
  extractDiagramsFromMarkdown,
  extractDiagramsFromTimeline,
  sanitizeSvgMarkup,
  summarizeMermaidDiagram,
} from "../shared/diagram-extractor.js";
import {
  buildDiagramSandboxDocument,
  sanitizeDiagramCssColor,
} from "../shared/diagram-sandbox.js";

const SAMPLE_THEME = {
  surface0: "#16181A",
  surface1: "#1E2225",
  surface2: "#262B2F",
  border: "#343B40",
  foreground: "#F2F4F7",
  foregroundMuted: "#98A2B3",
  accent: "#2E90FA",
  accentForeground: "#FFFFFF",
  statusSuccess: "#12B76A",
  statusWarning: "#F79009",
  statusDanger: "#F04438",
};

describe("shared/diagram-extractor & diagram-sandbox", () => {
  it("extracts Mermaid flowcharts with node shapes, edge labels, and directions", () => {
    const summary = summarizeMermaidDiagram(
      [
        "flowchart LR",
        "  subgraph Gateway",
        "    A[Client Request] -->|HTTPS| B{Auth Valid?}",
        "  end",
        "  B -->|Yes| C([Daemon RPC])",
        "  B -.->|No| D((403 Reject))",
      ].join("\n"),
    );

    expect(summary.diagramType).toBe("流程图 (LR)");
    expect(summary.direction).toBe("LR");
    expect(summary.nodes.map((n) => [n.id, n.label, n.shape])).toEqual([
      ["A", "Client Request", "rect"],
      ["B", "Auth Valid?", "diamond"],
      ["C", "Daemon RPC", "round"],
      ["D", "403 Reject", "circle"],
    ]);
    expect(summary.edges).toEqual([
      { from: "A", to: "B", label: "HTTPS", dashed: false },
      { from: "B", to: "C", label: "Yes", dashed: false },
      { from: "B", to: "D", label: "No", dashed: true },
    ]);
  });

  it("extracts Mermaid sequence diagrams with participants and sync/dashed messages", () => {
    const summary = summarizeMermaidDiagram(
      [
        "sequenceDiagram",
        "  actor User as 开发者",
        "  participant Panel as 透视镜面板",
        "  participant Daemon as Paseo Daemon",
        "  User->>Panel: 点击审阅补丁",
        "  Panel->>Daemon: visual_lens.inspect",
        "  Daemon-->>Panel: Unified Diff + 图表列表",
      ].join("\n"),
    );

    expect(summary.diagramType).toBe("时序图 (Sequence)");
    expect(summary.nodes.map((n) => n.label)).toEqual(["开发者", "透视镜面板", "Paseo Daemon"]);
    expect(summary.edges).toHaveLength(3);
    expect(summary.edges[2]).toEqual({
      from: "Daemon",
      to: "Panel",
      label: "Unified Diff + 图表列表",
      dashed: true,
    });
  });

  it("extracts fenced SVG, inline SVG (without duplicate extraction), and ASCII boxes while skipping code & file trees", () => {
    const md = [
      "```ts",
      "export const notADiagram = '+----+';",
      "```",
      "",
      "```text",
      "├── src/index.ts",
      "├── src/panel.tsx",
      "└── package.json",
      "```",
      "",
      "```ascii",
      "┌──────────────┐     ┌──────────────┐",
      "│ Paseo Client │────▶│ Plugin RPC   │",
      "└──────────────┘     └──────────────┘",
      "```",
      "",
      "```svg",
      '<svg viewBox="0 0 100 40"><title>Fenced Badge</title><rect width="100" height="40"/></svg>',
      "```",
      "",
      'Inline diagram: <svg viewBox="0 0 60 60"><circle cx="30" cy="30" r="20"/></svg>',
    ].join("\n");

    const extracted = extractDiagramsFromMarkdown(md, { messageIndex: 2 });
    expect(extracted).toHaveLength(3);
    expect(extracted.map((d) => d.kind)).toEqual(["ascii", "svg", "svg"]);
    expect(extracted[0]?.summary.nodes.map((n) => n.label)).toEqual(["Paseo Client", "Plugin RPC"]);
    expect(extracted[1]?.title).toBe("Fenced Badge");
  });

  it("strictly sanitizes SVG XSS vectors including scripts, foreignObject, on* events, SMIL mutations, and external URLs", () => {
    const hostileSvg = [
      '<?xml-stylesheet type="text/xsl" href="https://evil.example/x.xsl"?>',
      '<!DOCTYPE svg [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>',
      '<svg viewBox="0 0 200 100" onload="alert(1)" onclick="steal()">',
      '  <script>window.parent.postMessage("pwn", "*")</script>',
      '  <foreignObject width="100" height="50"><iframe src="https://evil.example"></iframe></foreignObject>',
      '  <style>@import url("https://evil.example/track.css"); .box { fill: url(#safeGrad); background: url(https://evil.example/bg.png); }</style>',
      '  <defs><linearGradient id="safeGrad"><stop offset="0%" stop-color="#2E90FA"/></linearGradient></defs>',
      '  <a href="&#106;avascript:alert(2)" xlink:href="https://evil.example/phish">',
      '    <rect id="box1" class="box" width="120" height="60" onmouseover="evil()" fill="url(#safeGrad)" />',
      "  </a>",
      '  <use href="#box1" />',
      '  <set attributeName="onload" to="alert(3)" />',
      '  <animate attributeName="href" values="javascript:alert(4)" />',
      "</svg>",
    ].join("\n");

    const res = sanitizeSvgMarkup(hostileSvg);
    expect(res.strippedCount).toBeGreaterThanOrEqual(8);
    expect(res.svg).not.toMatch(/<script/i);
    expect(res.svg).not.toMatch(/foreignObject/i);
    expect(res.svg).not.toMatch(/<iframe/i);
    expect(res.svg).not.toMatch(/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i);
    expect(res.svg).not.toMatch(/\bonload=|\bonclick=|\bonmouseover=/i);
    expect(res.svg).not.toMatch(/javascript:/i);
    expect(res.svg).not.toMatch(/evil\.example/i);
    expect(res.svg).not.toMatch(/<set\b/i);
    expect(res.svg).not.toMatch(/<animate\b/i);
    // Safe internal fragment references and vector primitives remain intact
    expect(res.svg).toContain('href="#box1"');
    expect(res.svg).toContain("url(#safeGrad)");
    expect(res.svg).toContain('xmlns="http://www.w3.org/2000/svg"');
  });

  it("defeats split-tag reassembly (<<set>script>), quoted > attributes, </style foo>, and CSS comment/escape/quote bypasses", () => {
    const splitBypassSvg = [
      '<svg viewBox="0 0 120 80">',
      '  <<set>script>window.parent.postMessage({pwn:1},"*")<<set>/script>',
      '  <scr<set>ipt>alert(9)</script>',
      '  <<set>img src="https://evil.example/x" onerror="alert(2)">',
      '  <details open ontoggle="alert(3)">x</details>',
      '  <style type="text/css">',
      '    @/**/import "https://evil.example/import.css";',
      '    .a { background: url("https://evil.example/a\'b.png"); }',
      '    .b { background: u/**/rl(https://evil.example/comment.png); }',
      '    .c { background: \\75 rl(https://evil.example/hex.png); }',
      '    .d { background-image: image-set(url("https://evil.example/1x.png") 1x); }',
      '    .ok { fill: url("#localGrad"); }',
      "  </style foo>",
      '  <rect data-note="x > y" width="80" height="40" />',
      "  <text>Node <<set>b>Alpha</text>",
      "</svg>",
    ].join("\n");

    const res = sanitizeSvgMarkup(splitBypassSvg);
    expect(res.svg).not.toMatch(/<script\b/i);
    expect(res.svg).not.toMatch(/<\/script>/i);
    expect(res.svg).not.toMatch(/<img\b/i);
    expect(res.svg).not.toMatch(/<details\b/i);
    expect(res.svg).not.toMatch(/<b>/i);
    expect(res.svg).not.toMatch(/ontoggle|onerror/i);
    expect(res.svg).not.toMatch(/evil\.example/i);
    expect(res.svg).not.toMatch(/@import/i);
    expect(res.svg).not.toMatch(/image-set/i);
    expect(res.svg).toContain("url(#localGrad)");
    expect(res.svg).toContain('data-note="x &gt; y"');
    expect(res.svg).toContain("<text>Node &lt;b&gt;Alpha</text>");
    expect(res.svg).toContain('width="80"');

    // HTML5 foreign-content <svg><style><img ...> mXSS, <@import;/style> reassembly, and Object.prototype tag names (<constructor>)
    const styleBreakoutA = sanitizeSvgMarkup(
      "<svg><style><img src=x onerror=alert(1)></style><constructor /><rect cursor=\"url(https://evil.example/c.cur), auto\" width=\"10\" height=\"10\" /></svg>",
    );
    expect(styleBreakoutA.svg).not.toMatch(/<img\b/i);
    expect(styleBreakoutA.svg).not.toMatch(/constructor|function/i);
    expect(styleBreakoutA.svg).not.toMatch(/evil\.example/i);

    const styleBreakoutB = sanitizeSvgMarkup(
      "<svg><style><@import;/style><script>alert(1)<@import;/script></style></svg>",
    );
    expect(styleBreakoutB.svg).not.toMatch(/<script\b/i);
    expect(styleBreakoutB.svg.match(/<\/style>/gi)).toHaveLength(1);
  });

  it("builds zero-CDN offline sandbox documents with CSS color sanitization and semantic Canvas attributes", () => {
    expect(sanitizeDiagramCssColor("#123456; } body { background: url(//evil)", "Canvas")).toBe("Canvas");
    expect(sanitizeDiagramCssColor("#2E90FA", "Highlight")).toBe("#2E90FA");

    const diagrams = extractDiagramsFromTimeline([
      {
        type: "assistant_message",
        text: "```mermaid\nflowchart TD\n  Start[请求入口] --> Finish[响应返回]\n```",
      },
    ]);
    expect(diagrams).toHaveLength(1);

    const html = buildDiagramSandboxDocument({
      diagram: diagrams[0]!,
      theme: {
        ...SAMPLE_THEME,
        surface0: "red; </style><script>alert(1)</script>",
      },
    });

    expect(html).toContain("--paseo-surface-0:Canvas");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toMatch(/https?:\/\/cdn|jsdelivr|unpkg|cdnjs/i);
    expect(html).toContain('data-canvas-role="diagram-node"');
    expect(html).toContain('data-canvas-label="请求入口"');
  });

  it("parses state diagrams and hyphenated sequence participants without eating arrow dashes", () => {
    const seq = summarizeMermaidDiagram(
      [
        "sequenceDiagram",
        "  api-gateway->>auth-service: verifyToken()",
        "  auth-service-->>api-gateway: 200 OK",
      ].join("\n"),
    );
    expect(seq.nodes.map((n) => n.id)).toEqual(["api-gateway", "auth-service"]);
    expect(seq.edges[1]?.dashed).toBe(true);

    const state = summarizeMermaidDiagram(
      [
        "stateDiagram-v2",
        "  [*] --> Idle",
        "  Idle --> Running : start",
        "  Running --> [*]",
      ].join("\n"),
    );
    expect(state.diagramType).toBe("状态机图 (State)");
    expect(state.edges).toHaveLength(3);
  });
});
